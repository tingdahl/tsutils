import type { ClientLogEntry } from './types.js';

const DEFAULT_BATCH_INTERVAL_MS = 2_000;
const DEFAULT_MAX_BATCH_SIZE = 20;
const CONTENT_TYPE_HEADER = 'Content-Type';
const CONTENT_TYPE_JSON = 'application/json';
const HTTP_METHOD_POST = 'POST';

export interface HttpLogTransportOptions {
    endpoint: string;
    /**
     * Returns additional HTTP headers (e.g. Authorization).
     * Returning null skips sending the batch silently.
     */
    getHeaders?: () => Promise<Record<string, string> | null> | Record<string, string> | null;
    batchIntervalMs?: number;
    maxBatchSize?: number;
    fetchFn?: typeof fetch;
    attachLifecycleListeners?: boolean;
}

/**
 * Batches ClientLogEntry objects and POSTs them as JSON `{ entries: [...] }` with `keepalive: true`.
 * Transport errors and non-OK responses are silently swallowed so failures never trigger recursive logs.
 */
export class HttpLogTransport {
    private readonly endpoint: string;
    private readonly getHeaders?: () => Promise<Record<string, string> | null> | Record<string, string> | null;
    private readonly batchIntervalMs: number;
    private readonly maxBatchSize: number;
    private readonly fetchFn?: typeof fetch;

    private batch: ClientLogEntry[] = [];
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private visibilityHandler: (() => void) | null = null;
    private pageHideHandler: (() => void) | null = null;

    constructor(options: HttpLogTransportOptions) {
        this.endpoint = options.endpoint;
        this.getHeaders = options.getHeaders;
        this.batchIntervalMs = options.batchIntervalMs ?? DEFAULT_BATCH_INTERVAL_MS;
        this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
        this.fetchFn = options.fetchFn;

        const attach = options.attachLifecycleListeners ?? true;
        if (attach) {
            if (typeof document !== 'undefined') {
                this.visibilityHandler = () => {
                    if (document.visibilityState === 'hidden') {
                        void this.flush();
                    }
                };
                document.addEventListener('visibilitychange', this.visibilityHandler);
            }
            if (typeof window !== 'undefined') {
                this.pageHideHandler = () => {
                    void this.flush();
                };
                window.addEventListener('pagehide', this.pageHideHandler);
            }
        }
    }

    enqueue(entry: ClientLogEntry): void {
        this.batch.push(entry);
        if (this.batch.length >= this.maxBatchSize) {
            void this.flush();
            return;
        }
        this.scheduleFlush();
    }

    async flush(): Promise<void> {
        this.clearFlushTimer();
        if (this.batch.length === 0) {
            return;
        }

        const entries = this.batch.splice(0, this.maxBatchSize);
        if (this.batch.length > 0) {
            this.scheduleFlush();
        }

        const fetchImpl = this.fetchFn ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
        if (!fetchImpl) {
            return;
        }

        try {
            let extraHeaders: Record<string, string> = {};
            if (this.getHeaders) {
                const resolved = await this.getHeaders();
                if (resolved === null) {
                    return;
                }
                extraHeaders = resolved;
            }

            await fetchImpl(this.endpoint, {
                method: HTTP_METHOD_POST,
                headers: {
                    [CONTENT_TYPE_HEADER]: CONTENT_TYPE_JSON,
                    ...extraHeaders,
                },
                body: JSON.stringify({ entries }),
                keepalive: true,
            });
        } catch {
            // Silently swallow all transport errors to prevent infinite log loops
        }
    }

    destroy(): void {
        this.clearFlushTimer();
        this.batch = [];

        if (typeof document !== 'undefined' && this.visibilityHandler) {
            document.removeEventListener('visibilitychange', this.visibilityHandler);
            this.visibilityHandler = null;
        }
        if (typeof window !== 'undefined' && this.pageHideHandler) {
            window.removeEventListener('pagehide', this.pageHideHandler);
            this.pageHideHandler = null;
        }
    }

    private scheduleFlush(): void {
        if (this.flushTimer !== null) return;
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            void this.flush();
        }, this.batchIntervalMs);
    }

    private clearFlushTimer(): void {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
    }
}
