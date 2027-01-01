import type { ClientLogLevel, ConsoleLogHandler } from './types.js';

export const EVENT_CONSOLE_WARN = 'console_warn';
export const EVENT_CONSOLE_ERROR = 'console_error';
export const EVENT_UNCAUGHT_ERROR = 'uncaught_error';
export const EVENT_UNHANDLED_REJECTION = 'unhandled_rejection';

const EVENT_TAG_REGEX = /^\[([a-zA-Z0-9_-]+)\]/;

export interface ConsoleInterceptorOptions {
    /**
     * When true, also listens to window `error` and `unhandledrejection` events.
     * Defaults to false.
     */
    captureGlobalErrors?: boolean;
}

/**
 * Intercepts `console.warn` and `console.error` (and optionally uncaught window errors
 * and unhandled promise rejections) and forwards formatted log events to a handler.
 *
 * Preserves the original console methods so browser DevTools output remains intact.
 * Includes a re-entrancy guard to prevent infinite recursive log loops.
 */
export class ConsoleInterceptor {
    private originalWarn: typeof console.warn | null = null;
    private originalError: typeof console.error | null = null;
    private onLog: ConsoleLogHandler;
    private captureGlobalErrors: boolean;
    private isIntercepting = false;
    private isReentrant = false;
    private errorListener: ((ev: ErrorEvent) => void) | null = null;
    private rejectionListener: ((ev: PromiseRejectionEvent) => void) | null = null;

    constructor(onLog: ConsoleLogHandler, options?: ConsoleInterceptorOptions) {
        this.onLog = onLog;
        this.captureGlobalErrors = options?.captureGlobalErrors ?? false;
    }

    start(): void {
        if (this.isIntercepting) return;
        this.isIntercepting = true;

        const origWarn = console.warn;
        const origError = console.error;
        this.originalWarn = origWarn;
        this.originalError = origError;

        console.warn = (...args: unknown[]) => {
            origWarn.apply(console, args);
            this.handleConsoleCall('warn', EVENT_CONSOLE_WARN, args);
        };

        console.error = (...args: unknown[]) => {
            origError.apply(console, args);
            this.handleConsoleCall('error', EVENT_CONSOLE_ERROR, args);
        };

        if (this.captureGlobalErrors && typeof window !== 'undefined') {
            this.errorListener = (ev: ErrorEvent) => {
                const msg = ev.error !== undefined && ev.error !== null
                    ? this.formatArg(ev.error)
                    : String(ev.message || 'Uncaught error');
                this.emit('error', EVENT_UNCAUGHT_ERROR, msg);
            };
            this.rejectionListener = (ev: PromiseRejectionEvent) => {
                const msg = this.formatArg(ev.reason);
                this.emit('error', EVENT_UNHANDLED_REJECTION, msg);
            };
            window.addEventListener('error', this.errorListener);
            window.addEventListener('unhandledrejection', this.rejectionListener);
        }
    }

    stop(): void {
        if (!this.isIntercepting) return;
        this.isIntercepting = false;

        if (this.originalWarn) {
            console.warn = this.originalWarn;
            this.originalWarn = null;
        }
        if (this.originalError) {
            console.error = this.originalError;
            this.originalError = null;
        }

        if (typeof window !== 'undefined') {
            if (this.errorListener) {
                window.removeEventListener('error', this.errorListener);
                this.errorListener = null;
            }
            if (this.rejectionListener) {
                window.removeEventListener('unhandledrejection', this.rejectionListener);
                this.rejectionListener = null;
            }
        }
    }

    get active(): boolean {
        return this.isIntercepting;
    }

    private handleConsoleCall(level: ClientLogLevel, defaultEvent: string, args: unknown[]): void {
        if (this.isReentrant) return;
        try {
            this.isReentrant = true;
            const msg = args.map((a) => this.formatArg(a)).join(' ');
            const eventMatch = msg.match(EVENT_TAG_REGEX);
            const event = eventMatch ? eventMatch[1] : defaultEvent;
            this.onLog(level, event, msg);
        } catch {
            // Never break execution
        } finally {
            this.isReentrant = false;
        }
    }

    private emit(level: ClientLogLevel, event: string, message: string): void {
        if (this.isReentrant) return;
        try {
            this.isReentrant = true;
            this.onLog(level, event, message);
        } catch {
            // Never break execution
        } finally {
            this.isReentrant = false;
        }
    }

    private formatArg(arg: unknown): string {
        if (typeof arg === 'string') return arg;
        try {
            if (arg instanceof Error) {
                return `${arg.name}: ${arg.message}`;
            }
            return JSON.stringify(arg);
        } catch {
            return String(arg);
        }
    }
}
