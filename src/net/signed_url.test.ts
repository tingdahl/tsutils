import { describe, it, expect, vi } from 'vitest';
import { fetchSignedUrl, fetchSignedBinary, fetchSignedProto, fetchSignedJson, uploadToSignedUrl, fetchSignedUrlData } from './signed_url.js';

describe('signed_url generic helpers', () => {
  describe('fetchSignedUrl', () => {
    it('returns URL when endpoint succeeds', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ url: 'https://storage.cloud/files/1?token=xyz' }),
      });

      const result = await fetchSignedUrl('/api/files/1', { fetchFn: mockFetch as any });
      expect(result).toBe('https://storage.cloud/files/1?token=xyz');
      expect(mockFetch).toHaveBeenCalledWith('/api/files/1');
    });

    it('returns null when endpoint returns 404', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
      });

      const result = await fetchSignedUrl('/api/files/99', { fetchFn: mockFetch as any });
      expect(result).toBeNull();
    });

    it('returns null when endpoint returns non-URL payload', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ error: 'none' }),
      });

      const result = await fetchSignedUrl('/api/files/1', { fetchFn: mockFetch as any });
      expect(result).toBeNull();
    });

    it('returns null on network error', async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error('Network error'));

      const result = await fetchSignedUrl('/api/files/1', { fetchFn: mockFetch as any });
      expect(result).toBeNull();
    });
  });

  describe('fetchSignedBinary', () => {
    it('fetches binary payload from resolved signed URL using bare fetch', async () => {
      const dummyData = new Uint8Array([1, 2, 3, 4]);
      const mockApiFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ url: 'https://storage.cloud/doc.bin' }),
      });
      const prevFetch = globalThis.fetch;
      const storageFetch = vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => dummyData.buffer,
      });
      globalThis.fetch = storageFetch as any;
      try {
        const bytes = await fetchSignedBinary('/api/doc', { fetchFn: mockApiFetch as any });
        expect(bytes).toEqual(dummyData);
        expect(mockApiFetch).toHaveBeenCalledTimes(1);
        expect(mockApiFetch).toHaveBeenCalledWith('/api/doc');
        expect(storageFetch).toHaveBeenCalledWith('https://storage.cloud/doc.bin');
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('returns null if storage fetch fails', async () => {
      const mockApiFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ url: 'https://storage.cloud/doc.bin' }),
      });
      const prevFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 }) as any;
      try {
        const bytes = await fetchSignedBinary('/api/doc', { fetchFn: mockApiFetch as any });
        expect(bytes).toBeNull();
      } finally {
        globalThis.fetch = prevFetch;
      }
    });
  });

  describe('fetchSignedProto', () => {
    it('decodes binary using provided decode function', async () => {
      const dummyData = new Uint8Array([10, 5, 104, 101, 108, 108, 111]);
      const mockApiFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ url: 'https://storage.cloud/entitlement.pb.br' }),
      });
      const prevFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => dummyData.buffer,
      }) as any;

      const mockDecoder = vi.fn().mockImplementation((bytes: Uint8Array) => ({
        greeting: 'hello',
        len: bytes.length,
      }));

      try {
        const result = await fetchSignedProto('/api/proto-url', mockDecoder, { fetchFn: mockApiFetch as any });
        expect(result).toEqual({ greeting: 'hello', len: dummyData.length });
        expect(mockDecoder).toHaveBeenCalledWith(dummyData);
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('returns null when decoder throws', async () => {
      const dummyData = new Uint8Array([1, 2]);
      const mockApiFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ url: 'https://storage.cloud/bad.pb' }),
      });
      const prevFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => dummyData.buffer,
      }) as any;

      const faultyDecoder = vi.fn().mockImplementation(() => {
        throw new Error('Invalid wire format');
      });

      try {
        const result = await fetchSignedProto('/api/proto-url', faultyDecoder, { fetchFn: mockApiFetch as any });
        expect(result).toBeNull();
      } finally {
        globalThis.fetch = prevFetch;
      }
    });
  });

  describe('fetchSignedJson', () => {
    it('fetches and parses JSON from storage signed URL using bare fetch', async () => {
      const mockData = { items: [1, 2, 3] };
      const mockApiFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ url: 'https://storage.cloud/data.json' }),
      });
      const prevFetch = globalThis.fetch;
      const storageFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockData,
      });
      globalThis.fetch = storageFetch as any;

      try {
        const result = await fetchSignedJson('/api/json-url', { fetchFn: mockApiFetch as any });
        expect(result).toEqual(mockData);
        expect(mockApiFetch).toHaveBeenCalledTimes(1);
        expect(storageFetch).toHaveBeenCalledWith('https://storage.cloud/data.json');
      } finally {
        globalThis.fetch = prevFetch;
      }
    });
  });

  describe('uploadToSignedUrl', () => {
    it('uploads array buffer with content-type via bare fetch and returns response', async () => {
      const ignoredAuthFetch = vi.fn();
      const prevFetch = globalThis.fetch;
      const rawFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
      });
      globalThis.fetch = rawFetch as any;

      const data = new Uint8Array([1, 2, 3, 4]);
      try {
        const resp = await uploadToSignedUrl('https://storage.cloud/upload', data, 'application/octet-stream', { fetchFn: ignoredAuthFetch as any });
        expect(resp.ok).toBe(true);
        expect(ignoredAuthFetch).not.toHaveBeenCalled();
        expect(rawFetch).toHaveBeenCalledWith('https://storage.cloud/upload', expect.objectContaining({
          method: 'PUT',
        }));
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('throws error when upload fails', async () => {
      const prevFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
      }) as any;

      const data = new Uint8Array([1, 2, 3]);
      try {
        await expect(uploadToSignedUrl('https://storage.cloud/upload', data))
          .rejects.toThrow('Direct upload to storage failed: Forbidden');
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('materializes Blob and typed-array views into ArrayBuffer and attaches SHA-256 checksum on relative URLs', async () => {
      const prevFetch = globalThis.fetch;
      let sentBody: unknown;
      let sentHeaders: Record<string, string> = {};
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        sentBody = init?.body;
        sentHeaders = (init?.headers || {}) as Record<string, string>;
        return { ok: true, status: 200 };
      }) as any;

      try {
        const pdfBlob = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' });
        await uploadToSignedUrl('/_storage/companies/1/files/1', pdfBlob, pdfBlob.type);
        expect(sentBody instanceof ArrayBuffer).toBe(true);
        expect((sentBody as ArrayBuffer).byteLength).toBe(4);
        expect(sentHeaders['Content-Type']).toBe('application/pdf');
        expect(sentHeaders['x-amz-checksum-sha256']).toBeDefined();

        const backing = new Uint8Array([0, 1, 2, 3, 4, 5]);
        const view = backing.subarray(2, 5);
        await uploadToSignedUrl('/_storage/companies/1/files/2', view, 'application/octet-stream');
        expect(sentBody instanceof ArrayBuffer).toBe(true);
        expect(Array.from(new Uint8Array(sentBody as ArrayBuffer))).toEqual([2, 3, 4]);
        expect(sentHeaders['x-amz-checksum-sha256']).toBeDefined();
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('omits x-amz-checksum-sha256 for AWS SigV4 presigned URLs that do not sign it', async () => {
      const prevFetch = globalThis.fetch;
      let sentBody: unknown;
      let sentHeaders: Record<string, string> = {};
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        sentBody = init?.body;
        sentHeaders = (init?.headers || {}) as Record<string, string>;
        return { ok: true, status: 200 };
      }) as any;

      const url = 'https://s3.nl-ams.scw.cloud/bucket/companies/1/files/1?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=key%2F20261225%2Fnl-ams%2Fs3%2Faws4_request&X-Amz-Date=20261225T081806Z&X-Amz-Expires=300&X-Amz-SignedHeaders=content-type%3Bhost&X-Amz-Signature=deadbeef';
      const pdfBlob = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' });
      try {
        await uploadToSignedUrl(url, pdfBlob, 'application/pdf');
        expect(sentBody instanceof ArrayBuffer).toBe(true);
        expect(sentHeaders['Content-Type']).toBe('application/pdf');
        expect(sentHeaders['x-amz-checksum-sha256']).toBeUndefined();
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('includes x-amz-checksum-sha256 for AWS SigV4 presigned URLs that explicitly sign it', async () => {
      const prevFetch = globalThis.fetch;
      let sentHeaders: Record<string, string> = {};
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        sentHeaders = (init?.headers || {}) as Record<string, string>;
        return { ok: true, status: 200 };
      }) as any;

      const url = 'https://s3.nl-ams.scw.cloud/bucket/key?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-SignedHeaders=content-type%3Bhost%3Bx-amz-checksum-sha256&X-Amz-Signature=deadbeef';
      const data = new TextEncoder().encode('Signed checksum payload');
      try {
        await uploadToSignedUrl(url, data, 'text/plain');
        expect(sentHeaders['Content-Type']).toBe('text/plain');
        expect(sentHeaders['x-amz-checksum-sha256']).toBeDefined();
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    it('omits x-amz-checksum-sha256 for GCS V4 presigned URLs that do not sign it', async () => {
      const prevFetch = globalThis.fetch;
      let sentHeaders: Record<string, string> = {};
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        sentHeaders = (init?.headers || {}) as Record<string, string>;
        return { ok: true, status: 200 };
      }) as any;

      const url = 'https://storage.googleapis.com/bucket/key?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-SignedHeaders=content-type%3Bhost&X-Goog-Signature=deadbeef';
      const data = new TextEncoder().encode('GCS payload');
      try {
        await uploadToSignedUrl(url, data, 'application/pdf');
        expect(sentHeaders['Content-Type']).toBe('application/pdf');
        expect(sentHeaders['x-amz-checksum-sha256']).toBeUndefined();
      } finally {
        globalThis.fetch = prevFetch;
      }
    });
  });

  describe('fetchSignedUrlData', () => {
    it('downloads binary data successfully via two-step fetch', async () => {
      const payload = new TextEncoder().encode('Sample file content');
      const mockFetch = vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/get-file') {
          return new Response(JSON.stringify({ url: 'https://storage.cloud/file.bin' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://storage.cloud/file.bin') {
          return new Response(payload, { status: 200 });
        }
        return new Response(null, { status: 404 });
      });

      global.fetch = mockFetch;
      const buffer = await fetchSignedUrlData('/api/get-file');
      expect(Array.from(new Uint8Array(buffer))).toEqual(Array.from(payload));
    });

    it('validates SHA-256 checksum when x-amz-checksum-sha256 is present', async () => {
      const payload = new TextEncoder().encode('Checksum validated payload');
      const hashBuffer = await crypto.subtle.digest('SHA-256', payload);
      const hashBytes = new Uint8Array(hashBuffer);
      let binary = '';
      for (let i = 0; i < hashBytes.length; i++) {
        binary += String.fromCharCode(hashBytes[i]);
      }
      const validSha256 = btoa(binary);

      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/get-file') {
          return new Response(JSON.stringify({ url: 'https://storage.cloud/file.bin' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://storage.cloud/file.bin') {
          return new Response(payload, {
            status: 200,
            headers: { 'x-amz-checksum-sha256': validSha256 },
          });
        }
        return new Response(null, { status: 404 });
      });

      const buffer = await fetchSignedUrlData('/api/get-file');
      expect(Array.from(new Uint8Array(buffer))).toEqual(Array.from(payload));
    });

    it('throws error when downloaded checksum mismatches', async () => {
      const payload = new TextEncoder().encode('Tampered content');

      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/get-file') {
          return new Response(JSON.stringify({ url: 'https://storage.cloud/file.bin' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://storage.cloud/file.bin') {
          return new Response(payload, {
            status: 200,
            headers: { 'x-amz-checksum-sha256': 'wrong-checksum==' },
          });
        }
        return new Response(null, { status: 404 });
      });

      await expect(fetchSignedUrlData('/api/get-file')).rejects.toThrow(/checksum mismatch/);
    });
  });
});
