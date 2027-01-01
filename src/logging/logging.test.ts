import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    getDeviceSummary,
    ConsoleInterceptor,
    ClientLogQueue,
    HttpLogTransport,
    EVENT_CONSOLE_WARN,
    EVENT_UNCAUGHT_ERROR,
    EVENT_UNHANDLED_REJECTION,
    type ClientLogEntry,
} from './index.js';

describe('getDeviceSummary', () => {
    it('detects mobile OS before desktop OS and Edge before Chrome', () => {
        expect(
            getDeviceSummary('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/120.0 Mobile/15E148 Safari/604.1')
        ).toBe('Chrome on iOS');
        expect(
            getDeviceSummary('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36')
        ).toBe('Chrome on Android');
        expect(
            getDeviceSummary('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0')
        ).toBe('Edge on Windows');
        expect(
            getDeviceSummary('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15')
        ).toBe('Safari on macOS');
        expect(
            getDeviceSummary('Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0')
        ).toBe('Firefox on Linux');
        expect(getDeviceSummary('')).toBe('Unknown Browser on Unknown OS');
    });
});

describe('ConsoleInterceptor', () => {
    const originalWarn = console.warn;
    const originalError = console.error;
    let interceptor: ConsoleInterceptor | null = null;

    afterEach(() => {
        interceptor?.stop();
        interceptor = null;
        console.warn = originalWarn;
        console.error = originalError;
    });

    it('preserves native console.warn and extracts bracket event tag', () => {
        const nativeWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const onLog = vi.fn();
        interceptor = new ConsoleInterceptor(onLog);
        interceptor.start();

        console.warn('[AudioHealth] Audio starvation detected');

        expect(nativeWarnSpy).toHaveBeenCalledWith('[AudioHealth] Audio starvation detected');
        expect(onLog).toHaveBeenCalledWith('warn', 'AudioHealth', '[AudioHealth] Audio starvation detected');
    });

    it('defaults event tag when no bracket prefix is present and formats Error instances', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const onLog = vi.fn();
        interceptor = new ConsoleInterceptor(onLog);
        interceptor.start();

        console.warn('Plain warning');
        console.error('[Init]', new Error('boom'));

        expect(onLog).toHaveBeenNthCalledWith(1, 'warn', EVENT_CONSOLE_WARN, 'Plain warning');
        expect(onLog).toHaveBeenNthCalledWith(2, 'error', 'Init', '[Init] Error: boom');
    });

    it('prevents infinite recursion when handler invokes console.warn', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        let calls = 0;
        const onLog = vi.fn(() => {
            calls++;
            if (calls < 5) {
                console.warn('[Reentrant] Nested warning');
            }
        });
        interceptor = new ConsoleInterceptor(onLog);
        interceptor.start();

        console.warn('[Trigger] Initial warning');

        expect(onLog).toHaveBeenCalledTimes(1);
        expect(onLog).toHaveBeenCalledWith('warn', 'Trigger', '[Trigger] Initial warning');
    });

    it('restores original console methods on stop()', () => {
        const warnMock = vi.fn();
        console.warn = warnMock;
        const onLog = vi.fn();
        interceptor = new ConsoleInterceptor(onLog);
        interceptor.start();
        expect(interceptor.active).toBe(true);

        interceptor.stop();
        expect(interceptor.active).toBe(false);
        expect(console.warn).toBe(warnMock);

        console.warn('[AfterStop] Ignored');
        expect(onLog).not.toHaveBeenCalled();
    });

    it('captures window error and unhandledrejection events when enabled', () => {
        const onLog = vi.fn();
        interceptor = new ConsoleInterceptor(onLog, { captureGlobalErrors: true });
        interceptor.start();

        window.dispatchEvent(new ErrorEvent('error', { message: 'Script error', error: new TypeError('bad call') }));
        const rejectionEvent = new Event('unhandledrejection') as PromiseRejectionEvent;
        Object.defineProperty(rejectionEvent, 'reason', { value: new Error('rejected boom') });
        window.dispatchEvent(rejectionEvent);

        expect(onLog).toHaveBeenCalledWith('error', EVENT_UNCAUGHT_ERROR, 'TypeError: bad call');
        expect(onLog).toHaveBeenCalledWith('error', EVENT_UNHANDLED_REJECTION, 'Error: rejected boom');

        interceptor.stop();
        onLog.mockClear();
        window.dispatchEvent(new ErrorEvent('error', { message: 'After stop' }));
        expect(onLog).not.toHaveBeenCalled();
    });
});

describe('ClientLogQueue', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('buffers entries while not ready, deduplicates within window, and flushes when ready', () => {
        let ready = false;
        const dispatched: ClientLogEntry[] = [];
        const queue = new ClientLogQueue({
            isReady: () => ready,
            onDispatch: (entry) => dispatched.push(entry),
            deviceSummary: 'Chrome on Linux',
            getRoute: () => '/app/test',
        });

        queue.enqueue('warn', 'Ev', 'Msg');
        queue.enqueue('warn', 'Ev', 'Msg'); // duplicate within 60s
        expect(queue.pending).toHaveLength(1);
        expect(dispatched).toHaveLength(0);

        ready = true;
        queue.flush();

        expect(queue.pending).toHaveLength(0);
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]).toMatchObject({
            level: 'warn',
            event: 'Ev',
            message: 'Msg',
            device: 'Chrome on Linux',
            route: '/app/test',
        });

        vi.advanceTimersByTime(61_000);
        queue.enqueue('warn', 'Ev', 'Msg');
        expect(dispatched).toHaveLength(2);
        queue.destroy();
    });

    it('enforces maxPerMinute, maxPerSession, maxPendingQueue, and truncation limits', () => {
        let ready = true;
        const dispatched: ClientLogEntry[] = [];
        const queue = new ClientLogQueue({
            isReady: () => ready,
            onDispatch: (entry) => dispatched.push(entry),
            maxPerMinute: 2,
            maxPerSession: 3,
            maxPendingQueue: 2,
            maxEventLength: 5,
            maxMessageLength: 10,
        });

        queue.enqueue('error', '123456789', 'abcdefghijklmno');
        queue.enqueue('warn', 'e2', 'm2');
        queue.enqueue('warn', 'e3', 'm3'); // blocked by per-minute limit

        expect(dispatched).toHaveLength(2);
        expect(dispatched[0].event).toBe('12345');
        expect(dispatched[0].message).toBe('abcdefghij');

        vi.advanceTimersByTime(60_000);
        queue.enqueue('warn', 'e4', 'm4');
        queue.enqueue('warn', 'e5', 'm5'); // blocked by per-session limit (3)
        expect(dispatched).toHaveLength(3);

        ready = false;
        queue.enqueue('warn', 'p1', 'mp1'); // ignored because session cap reached
        expect(queue.pending).toHaveLength(0);
        queue.destroy();
    });

    it('caps pending queue when offline', () => {
        const queue = new ClientLogQueue({
            isReady: () => false,
            onDispatch: () => {},
            maxPendingQueue: 2,
        });
        queue.enqueue('warn', 'e1', 'm1');
        queue.enqueue('warn', 'e2', 'm2');
        queue.enqueue('warn', 'e3', 'm3');
        expect(queue.pending.map((e) => e.event)).toEqual(['e2', 'e3']);
        queue.destroy();
    });
});

describe('HttpLogTransport', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('batches entries and POSTs with keepalive and custom headers', async () => {
        const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
        const transport = new HttpLogTransport({
            endpoint: '/api/v1/client-logs',
            getHeaders: async () => ({ Authorization: 'Bearer tok-123' }),
            batchIntervalMs: 1_500,
            maxBatchSize: 5,
            fetchFn: fetchMock,
            attachLifecycleListeners: false,
        });

        const baseEntry: ClientLogEntry = {
            level: 'warn',
            event: 'test',
            message: 'hello',
            device: 'Chrome on Linux',
            timestamp: 123,
        };
        transport.enqueue(baseEntry);
        transport.enqueue({ ...baseEntry, event: 'test2' });

        expect(fetchMock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_500);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith('/api/v1/client-logs', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer tok-123',
            },
            body: JSON.stringify({ entries: [baseEntry, { ...baseEntry, event: 'test2' }] }),
            keepalive: true,
        });
        transport.destroy();
    });

    it('skips sending when getHeaders returns null', async () => {
        const fetchMock = vi.fn();
        const transport = new HttpLogTransport({
            endpoint: '/api/v1/client-logs',
            getHeaders: async () => null,
            fetchFn: fetchMock,
            attachLifecycleListeners: false,
        });

        transport.enqueue({
            level: 'error',
            event: 'e',
            message: 'm',
            device: 'd',
            timestamp: 1,
        });
        await transport.flush();
        expect(fetchMock).not.toHaveBeenCalled();
        transport.destroy();
    });

    it('swallows fetch errors without calling console', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
        const transport = new HttpLogTransport({
            endpoint: '/api/v1/client-logs',
            fetchFn: fetchMock,
            attachLifecycleListeners: false,
        });

        transport.enqueue({
            level: 'error',
            event: 'e',
            message: 'm',
            device: 'd',
            timestamp: 1,
        });
        await transport.flush();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        transport.destroy();
        errorSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('flushes immediately when batch reaches maxBatchSize', async () => {
        const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
        const transport = new HttpLogTransport({
            endpoint: '/api/v1/client-logs',
            maxBatchSize: 2,
            batchIntervalMs: 10_000,
            fetchFn: fetchMock,
            attachLifecycleListeners: false,
        });
        const entry: ClientLogEntry = { level: 'warn', event: 'e', message: 'm', device: 'd', timestamp: 1 };
        transport.enqueue(entry);
        expect(fetchMock).not.toHaveBeenCalled();
        transport.enqueue(entry);
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        transport.destroy();
    });

    it('flushes on visibilitychange hidden and pagehide', async () => {
        const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
        const transport = new HttpLogTransport({
            endpoint: '/api/v1/client-logs',
            batchIntervalMs: 10_000,
            fetchFn: fetchMock,
            attachLifecycleListeners: true,
        });
        const entry: ClientLogEntry = { level: 'warn', event: 'e', message: 'm', device: 'd', timestamp: 1 };

        transport.enqueue(entry);
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        transport.enqueue(entry);
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(2);

        transport.destroy();
    });
});
