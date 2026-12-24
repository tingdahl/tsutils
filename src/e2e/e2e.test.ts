import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    attachTraceLogging,
    getApiUrl,
    waitForBackendHealth,
    mockOIDCLogin,
    triggerCron,
    assertNoHorizontalOverflow,
    type E2EPageLike,
    type E2ERequestContextLike,
} from './index.js';

function createMockPage() {
    const listeners: Record<string, ((...args: any[]) => void)[]> = {};
    const page: E2EPageLike = {
        on(event: string, listener: (...args: any[]) => void) {
            if (!listeners[event]) listeners[event] = [];
            listeners[event].push(listener);
            return page;
        },
        goto: vi.fn().mockResolvedValue({ status: () => 200 }),
        evaluate: vi.fn(),
    };
    return {
        page,
        emit(event: string, payload: any) {
            for (const fn of listeners[event] || []) {
                fn(payload);
            }
        },
    };
}

describe('e2e helpers', () => {
    afterEach(() => {
        delete process.env.E2E_API_URL;
        delete process.env.TEST_AUTH_SECRET;
        delete process.env.CRON_SECRET;
    });

    it('attachTraceLogging logs console errors, pageerror, and HTTP >= 400 with trace IDs', () => {
        const { page, emit } = createMockPage();
        const logs: string[] = [];

        attachTraceLogging(page, { logger: (m) => logs.push(m) });

        emit('console', {
            type: () => 'log',
            text: () => 'ignored info',
            location: () => ({}),
        });
        emit('console', {
            type: () => 'error',
            text: () => 'boom',
            location: () => ({ url: 'app.js', lineNumber: 42 }),
        });
        emit('pageerror', new Error('uncaught failure'));
        emit('response', {
            status: () => 200,
            url: () => '/api/ok',
            headers: () => ({}),
            request: () => ({ method: () => 'GET' }),
        });
        emit('response', {
            status: () => 500,
            url: () => '/api/fail',
            headers: () => ({ 'x-trace-id': 'trace-xyz' }),
            request: () => ({ method: () => 'POST' }),
        });

        expect(logs).toHaveLength(3);
        expect(logs[0]).toContain('[Browser Console Error] (app.js:42) boom');
        expect(logs[1]).toContain('[Browser Unhandled Exception] Error: uncaught failure');
        expect(logs[2]).toBe('[HTTP Error 500] POST /api/fail [Trace-ID: trace-xyz]');
    });

    it('getApiUrl resolves relative paths with optional base URL', () => {
        expect(getApiUrl('/api/v1/health')).toBe('/api/v1/health');

        process.env.E2E_API_URL = 'https://api.example.com/';
        expect(getApiUrl('api/v1/health')).toBe('https://api.example.com/api/v1/health');
        expect(getApiUrl('/api/v1/health', 'http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080/api/v1/health');
    });

    it('waitForBackendHealth polls until exact status "ok" and fails after maxAttempts', async () => {
        const getMock = vi.fn()
            .mockRejectedValueOnce(new Error('ECONNREFUSED'))
            .mockResolvedValueOnce({
                ok: () => false,
                status: () => 503,
                headers: () => ({}),
                json: async () => ({}),
                text: async () => 'booting',
            })
            .mockResolvedValueOnce({
                ok: () => true,
                status: () => 200,
                headers: () => ({}),
                json: async () => ({ status: 'ok' }),
                text: async () => '{"status":"ok"}',
            });

        const req: E2ERequestContextLike = { get: getMock };
        await waitForBackendHealth(req, 'http://127.0.0.1:8080/api/v1/health', {
            maxAttempts: 4,
            delayMs: 0,
            logger: () => {},
        });
        expect(getMock).toHaveBeenCalledTimes(3);

        const failingReq: E2ERequestContextLike = {
            get: vi.fn().mockResolvedValue({
                ok: () => false,
                status: () => 500,
                headers: () => ({}),
                json: async () => ({}),
                text: async () => 'down',
            }),
        };
        await expect(
            waitForBackendHealth(failingReq, 'http://127.0.0.1/health', {
                maxAttempts: 2,
                delayMs: 0,
                logger: () => {},
            })
        ).rejects.toThrow(/did not become healthy.*HTTP 500/);
    });

    it('waitForBackendHealth rejects non-canonical status spellings ("OK", "healthy", "Healthy")', async () => {
        for (const badStatus of ['OK', 'healthy', 'Healthy']) {
            const logs: string[] = [];
            const payload = { status: badStatus, version: 'abc123' };
            const req: E2ERequestContextLike = {
                get: vi.fn().mockResolvedValue({
                    ok: () => true,
                    status: () => 200,
                    headers: () => ({}),
                    json: async () => payload,
                    text: async () => JSON.stringify(payload),
                }),
            };

            await expect(
                waitForBackendHealth(req, 'http://127.0.0.1:8080/api/v1/health', {
                    maxAttempts: 2,
                    delayMs: 0,
                    logger: (msg) => logs.push(msg),
                })
            ).rejects.toThrow(new RegExp(`expected status "ok"`));

            expect(req.get).toHaveBeenCalledTimes(2);
            expect(logs[0]).toContain(JSON.stringify(payload));
            expect(logs[1]).toContain(JSON.stringify(payload));
        }
    });

    it('waitForBackendHealth logs and surfaces non-JSON HTTP 200 payloads before retrying or succeeding', async () => {
        const logs: string[] = [];
        const req: E2ERequestContextLike = {
            get: vi.fn()
                .mockResolvedValueOnce({
                    ok: () => true,
                    status: () => 200,
                    headers: () => ({}),
                    json: async () => {
                        throw new SyntaxError('Unexpected token <');
                    },
                    text: async () => '<html>error</html>',
                })
                .mockResolvedValueOnce({
                    ok: () => true,
                    status: () => 200,
                    headers: () => ({}),
                    json: async () => ({ status: 'ok' }),
                    text: async () => '{"status":"ok"}',
                }),
        };

        await waitForBackendHealth(req, 'http://127.0.0.1:8080/api/v1/health', {
            maxAttempts: 2,
            delayMs: 0,
            logger: (msg) => logs.push(msg),
        });

        expect(req.get).toHaveBeenCalledTimes(2);
        expect(logs[0]).toContain('HTTP 200');
        expect(logs[0]).toContain('<html>error</html>');
        expect(logs[0]).toContain('expected status "ok"');
        expect(logs[1]).toContain('Backend is healthy');

        const failingNonJsonReq: E2ERequestContextLike = {
            get: vi.fn().mockResolvedValue({
                ok: () => true,
                status: () => 200,
                headers: () => ({}),
                json: async () => {
                    throw new SyntaxError('Unexpected token <');
                },
                text: async () => '<html>error</html>',
            }),
        };
        await expect(
            waitForBackendHealth(failingNonJsonReq, 'http://127.0.0.1:8080/api/v1/health', {
                maxAttempts: 1,
                delayMs: 0,
                logger: () => {},
            })
        ).rejects.toThrow(/<html>error<\/html>.*expected status "ok"/);
    });

    it('mockOIDCLogin navigates to /start and retries on 5xx responses', async () => {
        const { page } = createMockPage();
        const gotoMock = vi.fn()
            .mockResolvedValueOnce({ status: () => 502 })
            .mockResolvedValueOnce({ status: () => 200 });
        page.goto = gotoMock;

        await mockOIDCLogin(page, {
            email: 'alice@example.com',
            name: 'Alice',
            provider: 'microsoft',
            returnTo: '/console.html',
            secret: 'my-secret',
            retryDelayMs: 0,
            extraParams: { accept_tc: 'false' },
        });

        expect(gotoMock).toHaveBeenCalledTimes(2);
        const targetUrl = String(gotoMock.mock.calls[0][0]);
        expect(targetUrl).toContain('/api/test/mock-idp/microsoft/start?');
        expect(targetUrl).toContain('email=alice%40example.com');
        expect(targetUrl).toContain('secret=my-secret');
        expect(targetUrl).toContain('accept_tc=false');
    });

    it('triggerCron sends Bearer token and returns status', async () => {
        const logs: string[] = [];
        const req: E2ERequestContextLike = {
            get: vi.fn()
                .mockResolvedValueOnce({
                    ok: () => true,
                    status: () => 200,
                    headers: () => ({}),
                    json: async () => ({}),
                    text: async () => '',
                })
                .mockResolvedValueOnce({
                    ok: () => false,
                    status: () => 500,
                    headers: () => ({ 'x-trace-id': 'cron-err-1' }),
                    json: async () => ({}),
                    text: async () => 'db error',
                }),
        };

        expect(await triggerCron(req, { secret: 'cron-sec', logger: (m) => logs.push(m) })).toBe(true);
        expect(req.get).toHaveBeenNthCalledWith(1, '/api/cron', {
            headers: { Authorization: 'Bearer cron-sec' },
        });

        expect(await triggerCron(req, { secret: 'cron-sec', logger: (m) => logs.push(m) })).toBe(false);
        expect(logs[0]).toContain('[Trace-ID: cron-err-1]');
    });

    it('assertNoHorizontalOverflow passes when clean and throws on element or document overflow', async () => {
        const { page } = createMockPage();
        page.evaluate = vi.fn()
            .mockResolvedValueOnce({
                windowWidth: 390,
                docScrollWidth: 390,
                bodyScrollWidth: 390,
                overflowingElements: [],
            })
            .mockResolvedValueOnce({
                windowWidth: 390,
                docScrollWidth: 420,
                bodyScrollWidth: 390,
                overflowingElements: [
                    {
                        selector: 'table.wide',
                        tagName: 'table',
                        id: '',
                        className: 'wide',
                        left: 0,
                        right: 420,
                        width: 420,
                        parentOverflow: 'visible',
                    },
                ],
            });

        await expect(assertNoHorizontalOverflow(page)).resolves.toBeUndefined();
        await expect(assertNoHorizontalOverflow(page)).rejects.toThrow(/overflowing horizontally/);
    });
});
