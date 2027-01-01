import { getDeviceSummary } from './device_summary.js';
import type { ClientLogEntry, ClientLogLevel } from './types.js';

const DEFAULT_MAX_PER_MINUTE = 10;
const DEFAULT_MAX_PER_SESSION = 50;
const DEFAULT_MAX_PENDING_QUEUE = 10;
const DEFAULT_DEDUPE_WINDOW_MS = 60_000;
const DEFAULT_MAX_DEDUPE_ENTRIES = 50;
const DEFAULT_MAX_EVENT_LENGTH = 32;
const DEFAULT_MAX_MESSAGE_LENGTH = 300;
const DEFAULT_EVENT_NAME = 'unknown';
const MINUTE_MS = 60_000;

export interface ClientLogQueueOptions {
    isReady: () => boolean;
    onDispatch: (entry: ClientLogEntry) => void;
    maxPerMinute?: number;
    maxPerSession?: number;
    maxPendingQueue?: number;
    dedupeWindowMs?: number;
    maxDedupeEntries?: number;
    maxEventLength?: number;
    maxMessageLength?: number;
    deviceSummary?: string;
    getRoute?: () => string | undefined;
}

/**
 * Buffers, deduplicates, truncates, and rate-limits client log entries before
 * dispatching them through a caller-supplied transport callback.
 */
export class ClientLogQueue {
    private readonly isReady: () => boolean;
    private readonly onDispatch: (entry: ClientLogEntry) => void;
    private readonly maxPerMinute: number;
    private readonly maxPerSession: number;
    private readonly maxPendingQueue: number;
    private readonly dedupeWindowMs: number;
    private readonly maxDedupeEntries: number;
    private readonly maxEventLength: number;
    private readonly maxMessageLength: number;
    private readonly deviceSummary: string;
    private readonly getRoute?: () => string | undefined;

    private pendingQueue: ClientLogEntry[] = [];
    private recentDedupe = new Map<string, number>();
    private sentThisMinute = 0;
    private totalSent = 0;
    private minuteResetTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(options: ClientLogQueueOptions) {
        this.isReady = options.isReady;
        this.onDispatch = options.onDispatch;
        this.maxPerMinute = options.maxPerMinute ?? DEFAULT_MAX_PER_MINUTE;
        this.maxPerSession = options.maxPerSession ?? DEFAULT_MAX_PER_SESSION;
        this.maxPendingQueue = options.maxPendingQueue ?? DEFAULT_MAX_PENDING_QUEUE;
        this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
        this.maxDedupeEntries = options.maxDedupeEntries ?? DEFAULT_MAX_DEDUPE_ENTRIES;
        this.maxEventLength = options.maxEventLength ?? DEFAULT_MAX_EVENT_LENGTH;
        this.maxMessageLength = options.maxMessageLength ?? DEFAULT_MAX_MESSAGE_LENGTH;
        this.deviceSummary = options.deviceSummary ?? getDeviceSummary();
        this.getRoute = options.getRoute;
    }

    enqueue(level: ClientLogLevel, event: string, message: string): void {
        if (this.totalSent >= this.maxPerSession) {
            return;
        }

        const cleanEvent = (event || DEFAULT_EVENT_NAME).slice(0, this.maxEventLength);
        const cleanMessage = (message || '').slice(0, this.maxMessageLength);
        const dedupeKey = `${level}:${cleanEvent}:${cleanMessage}`;
        const now = Date.now();

        const lastSent = this.recentDedupe.get(dedupeKey);
        if (lastSent !== undefined && now - lastSent < this.dedupeWindowMs) {
            return;
        }
        this.recentDedupe.set(dedupeKey, now);

        if (this.recentDedupe.size > this.maxDedupeEntries) {
            for (const [k, v] of this.recentDedupe.entries()) {
                if (now - v > this.dedupeWindowMs) {
                    this.recentDedupe.delete(k);
                }
            }
        }

        const entry: ClientLogEntry = {
            level,
            event: cleanEvent,
            message: cleanMessage,
            device: this.deviceSummary,
            timestamp: now,
        };

        const route = this.getRoute?.();
        if (route) {
            entry.route = route;
        }

        if (this.isReady()) {
            this.dispatch(entry);
        } else {
            if (this.pendingQueue.length >= this.maxPendingQueue) {
                this.pendingQueue.shift();
            }
            this.pendingQueue.push(entry);
        }
    }

    flush(): void {
        while (
            this.pendingQueue.length > 0 &&
            this.isReady() &&
            this.sentThisMinute < this.maxPerMinute &&
            this.totalSent < this.maxPerSession
        ) {
            const entry = this.pendingQueue.shift();
            if (entry) {
                this.dispatch(entry);
            }
        }
    }

    get pending(): readonly ClientLogEntry[] {
        return this.pendingQueue;
    }

    clearMinuteTimer(): void {
        if (this.minuteResetTimer !== null) {
            clearTimeout(this.minuteResetTimer);
            this.minuteResetTimer = null;
        }
    }

    destroy(): void {
        this.clearMinuteTimer();
        this.pendingQueue = [];
        this.recentDedupe.clear();
    }

    private dispatch(entry: ClientLogEntry): void {
        if (this.totalSent >= this.maxPerSession) return;

        if (this.minuteResetTimer === null) {
            this.minuteResetTimer = setTimeout(() => {
                this.sentThisMinute = 0;
                this.minuteResetTimer = null;
            }, MINUTE_MS);
        }

        if (this.sentThisMinute >= this.maxPerMinute) {
            return;
        }

        try {
            this.onDispatch(entry);
            this.sentThisMinute++;
            this.totalSent++;
        } catch {
            // Never let dispatch failures propagate or trigger recursive logging
        }
    }
}
