export interface E2EConsoleMessageLike {
    type(): string;
    text(): string;
    location(): { url?: string; lineNumber?: number };
}

export interface E2ENetworkResponseLike {
    status(): number;
    url(): string;
    headers(): Record<string, string>;
    request(): { method(): string };
}

export interface E2EPageLike {
    on(event: 'console', listener: (msg: E2EConsoleMessageLike) => void): unknown;
    on(event: 'pageerror', listener: (err: Error) => void): unknown;
    on(event: 'response', listener: (res: E2ENetworkResponseLike) => void): unknown;
    goto(
        url: string,
        options?: { timeout?: number; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' }
    ): Promise<{ status(): number } | null>;
    evaluate<R, Arg = void>(pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
}

export interface E2EApiResponseLike {
    ok(): boolean;
    status(): number;
    headers(): Record<string, string>;
    json(): Promise<any>;
    text(): Promise<string>;
}

export interface E2ERequestContextLike {
    get(
        url: string,
        options?: { headers?: Record<string, string>; timeout?: number }
    ): Promise<E2EApiResponseLike>;
}

export interface TraceLoggingOptions {
    logger?: (message: string) => void;
    minHttpErrorStatus?: number;
}

/**
 * Attaches browser console error, unhandled exception, and HTTP >= 400 (with trace/request ID)
 * listeners to a Playwright-compatible page.
 */
export function attachTraceLogging(page: E2EPageLike, options: TraceLoggingOptions = {}): void {
    const log = options.logger ?? ((msg: string) => console.error(msg));
    const minStatus = options.minHttpErrorStatus ?? 400;

    page.on('console', (msg) => {
        if (msg.type() === 'error') {
            const loc = msg.location();
            const locStr = loc?.url ? ` (${loc.url}:${loc.lineNumber ?? 0})` : '';
            log(`[Browser Console Error]${locStr} ${msg.text()}`);
        }
    });

    page.on('pageerror', (err) => {
        log(`[Browser Unhandled Exception] ${err?.name || 'Error'}: ${err?.message || String(err)}\n${err?.stack || ''}`);
    });

    page.on('response', (resp) => {
        if (resp.status() >= minStatus) {
            const headers = resp.headers();
            const traceId = headers['x-trace-id'] || headers['x-request-id'];
            const traceStr = traceId ? ` [Trace-ID: ${traceId}]` : '';
            log(`[HTTP Error ${resp.status()}] ${resp.request().method()} ${resp.url()}${traceStr}`);
        }
    });
}

/**
 * Resolves a backend API path against an optional base URL (defaulting to process.env.E2E_API_URL).
 */
export function getApiUrl(path: string, apiBaseUrl?: string): string {
    const envBase = typeof process !== 'undefined' ? process.env?.E2E_API_URL : undefined;
    const base = apiBaseUrl !== undefined ? apiBaseUrl : envBase;
    if (!base) {
        return path;
    }
    const cleanBase = base.replace(/\/+$/, '');
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    return `${cleanBase}${cleanPath}`;
}

export interface WaitForBackendHealthOptions {
    maxAttempts?: number;
    delayMs?: number;
    timeoutMs?: number;
    headers?: Record<string, string>;
    logger?: (message: string) => void;
}

export const EXPECTED_HEALTH_STATUS = 'ok';

/**
 * Polls a backend health endpoint until it responds with HTTP 2xx and exact {"status":"ok"}.
 */
export async function waitForBackendHealth(
    request: E2ERequestContextLike,
    healthUrl: string,
    options: WaitForBackendHealthOptions = {}
): Promise<void> {
    const maxAttempts = options.maxAttempts ?? 6;
    const delayMs = options.delayMs ?? 2000;
    const timeoutMs = options.timeoutMs ?? 15000;
    const log = options.logger ?? ((msg: string) => console.log(msg));
    let lastFailure = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const startTime = Date.now();
        try {
            const resp = await request.get(healthUrl, {
                headers: options.headers,
                timeout: timeoutMs,
            });
            const durationMs = Date.now() - startTime;
            if (resp.ok()) {
                const body = await resp.json().catch(() => null);
                if (body && body.status === EXPECTED_HEALTH_STATUS) {
                    log(`[E2E Global Setup] Backend is healthy at ${healthUrl} (${durationMs}ms, attempt ${attempt}/${maxAttempts}).`);
                    return;
                }
                const rawPreview = body !== null
                    ? JSON.stringify(body)
                    : await resp.text().catch(() => '<unreadable body>');
                const preview = rawPreview.length > 200 ? `${rawPreview.slice(0, 200)}...` : rawPreview;
                lastFailure = `HTTP ${resp.status()} with unexpected payload ${preview} (expected status "${EXPECTED_HEALTH_STATUS}")`;
                log(`[E2E Global Setup] Backend responded with ${lastFailure} (${durationMs}ms, attempt ${attempt}/${maxAttempts})...`);
            } else {
                lastFailure = `HTTP ${resp.status()}`;
                log(`[E2E Global Setup] Backend responded with ${lastFailure} (${durationMs}ms, attempt ${attempt}/${maxAttempts})...`);
            }
        } catch (err: any) {
            const durationMs = Date.now() - startTime;
            lastFailure = err?.message || err?.name || String(err);
            log(`[E2E Global Setup] Waiting for backend (${err?.name || 'Error'}: ${durationMs}ms, attempt ${attempt}/${maxAttempts})...`);
        }

        if (attempt < maxAttempts && delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }

    throw new Error(
        `[E2E Global Setup] Backend did not become healthy at ${healthUrl} after ${maxAttempts} attempts${lastFailure ? `: ${lastFailure}` : ''}`
    );
}

export interface MockOIDCLoginOptions {
    email: string;
    name?: string;
    provider?: string;
    returnTo?: string;
    basePath?: string;
    apiBaseUrl?: string;
    secret?: string;
    extraParams?: Record<string, string>;
    maxAttempts?: number;
    retryDelayMs?: number;
}

/**
 * Initiates mock OIDC login via a goutils/auth/mockidp /start endpoint.
 */
export async function mockOIDCLogin(page: E2EPageLike, options: MockOIDCLoginOptions): Promise<void> {
    const envTestSecret = typeof process !== 'undefined' ? process.env?.TEST_AUTH_SECRET : undefined;
    const envCronSecret = typeof process !== 'undefined' ? process.env?.CRON_SECRET : undefined;
    const secret = options.secret || envTestSecret || envCronSecret || 'test-cron-secret';
    const provider = options.provider || 'google';
    const basePath = (options.basePath || '/api/test/mock-idp').replace(/\/+$/, '');
    const maxAttempts = options.maxAttempts ?? 3;
    const retryDelayMs = options.retryDelayMs ?? 1000;

    const params = new URLSearchParams({
        email: options.email,
        secret,
        return_to: options.returnTo || '/',
        ...(options.name ? { name: options.name } : {}),
        ...(options.extraParams || {}),
    });

    const startUrl = getApiUrl(`${basePath}/${encodeURIComponent(provider)}/start?${params.toString()}`, options.apiBaseUrl);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const resp = await page.goto(startUrl);
        if (!resp || resp.status() < 500 || attempt === maxAttempts) {
            break;
        }
        if (retryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
    }
}

export interface TriggerCronOptions {
    path?: string;
    apiBaseUrl?: string;
    secret?: string;
    logger?: (message: string) => void;
}

/**
 * Triggers a cron/maintenance endpoint using an optional Bearer secret.
 */
export async function triggerCron(
    request: E2ERequestContextLike,
    options: TriggerCronOptions = {}
): Promise<boolean> {
    const envCronSecret = typeof process !== 'undefined' ? process.env?.CRON_SECRET : undefined;
    const secret = options.secret !== undefined ? options.secret : envCronSecret;
    const headers: Record<string, string> = {};
    if (secret) {
        headers['Authorization'] = `Bearer ${secret}`;
    }

    const url = getApiUrl(options.path || '/api/cron', options.apiBaseUrl);
    const resp = await request.get(url, { headers });
    if (!resp.ok()) {
        const respHeaders = resp.headers();
        const traceId = respHeaders['x-trace-id'] || respHeaders['x-request-id'] || 'none';
        const errBody = await resp.text().catch(() => '');
        const log = options.logger ?? ((msg: string) => console.error(msg));
        log(`Failed to trigger ${url} (${resp.status()}) [Trace-ID: ${traceId}]: ${errBody}`);
        return false;
    }
    return true;
}

export interface OverflowElementInfo {
    selector: string;
    tagName: string;
    id: string;
    className: string;
    left: number;
    right: number;
    width: number;
    parentOverflow: string;
}

export interface OverflowCheckResult {
    windowWidth: number;
    docScrollWidth: number;
    bodyScrollWidth: number;
    overflowingElements: OverflowElementInfo[];
}

export interface CheckOverflowOptions {
    tolerance?: number;
    ignoreSelectors?: string[];
}

/**
 * Evaluates in-page whether any visible DOM elements protrude horizontally outside the viewport,
 * or if document/body has horizontal overflow.
 */
export async function checkNoHorizontalOverflow(
    page: E2EPageLike,
    options: CheckOverflowOptions = {}
): Promise<OverflowCheckResult> {
    const tolerance = options.tolerance ?? 1.0;
    const ignoreSelectors = options.ignoreSelectors ?? [];

    return await page.evaluate(
        ({ tol, ignored }: { tol: number; ignored: string[] }) => {
            const windowWidth = window.innerWidth;
            const docScrollWidth = document.documentElement.scrollWidth;
            const bodyScrollWidth = document.body.scrollWidth;

            const overflowing: OverflowElementInfo[] = [];
            const ignoredTags = new Set([
                'script',
                'style',
                'meta',
                'link',
                'title',
                'head',
                'noscript',
                'template',
                'defs',
                'clippath',
            ]);

            const all = Array.from(document.querySelectorAll('*'));
            for (const el of all) {
                const tag = el.tagName.toLowerCase();
                if (ignoredTags.has(tag)) {
                    continue;
                }

                const htmlEl = el as HTMLElement;
                const style = window.getComputedStyle(htmlEl);
                if (
                    style.display === 'none' ||
                    style.visibility === 'hidden' ||
                    parseFloat(style.opacity || '1') === 0
                ) {
                    continue;
                }

                if (htmlEl.closest('.sidebar-container:not(.open)')) {
                    continue;
                }
                if (ignored.some((sel) => htmlEl.matches(sel) || htmlEl.closest(sel) !== null)) {
                    continue;
                }
                if (htmlEl.hasAttribute('hidden') || htmlEl.getAttribute('aria-hidden') === 'true') {
                    continue;
                }

                let parent = htmlEl.parentElement;
                let isClipped = false;
                while (parent && parent !== document.documentElement && parent !== document.body) {
                    const pStyle = window.getComputedStyle(parent);
                    if (
                        pStyle.overflowX === 'hidden' ||
                        pStyle.overflowX === 'auto' ||
                        pStyle.overflowX === 'scroll' ||
                        pStyle.overflow === 'hidden'
                    ) {
                        const pRect = parent.getBoundingClientRect();
                        if (pRect.right <= windowWidth + tol && pRect.left >= -tol) {
                            isClipped = true;
                            break;
                        }
                    }
                    parent = parent.parentElement;
                }

                if (isClipped) {
                    continue;
                }

                const rect = htmlEl.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) {
                    continue;
                }

                if (rect.right > windowWidth + tol || rect.left < -tol) {
                    const id = htmlEl.id ? `#${htmlEl.id}` : '';
                    const cls =
                        htmlEl.className && typeof htmlEl.className === 'string'
                            ? `.${htmlEl.className.trim().split(/\s+/).slice(0, 2).join('.')}`
                            : '';
                    overflowing.push({
                        selector: `${tag}${id}${cls}`,
                        tagName: tag,
                        id: htmlEl.id || '',
                        className: typeof htmlEl.className === 'string' ? htmlEl.className : '',
                        left: Math.round(rect.left),
                        right: Math.round(rect.right),
                        width: Math.round(rect.width),
                        parentOverflow: parent ? window.getComputedStyle(parent).overflowX : '',
                    });
                }
            }

            return {
                windowWidth,
                docScrollWidth,
                bodyScrollWidth,
                overflowingElements: overflowing,
            };
        },
        { tol: tolerance, ignored: ignoreSelectors }
    );
}

/**
 * Throws a descriptive error if any visible DOM element overflows or document/body scrollWidth exceeds viewport width.
 */
export async function assertNoHorizontalOverflow(
    page: E2EPageLike,
    options: CheckOverflowOptions = {}
): Promise<void> {
    const tol = options.tolerance ?? 1.0;
    const result = await checkNoHorizontalOverflow(page, options);

    if (result.overflowingElements.length > 0) {
        throw new Error(
            `Found DOM elements overflowing horizontally outside viewport (${result.windowWidth}px): ${JSON.stringify(result.overflowingElements, null, 2)}`
        );
    }
    if (result.docScrollWidth > result.windowWidth + tol) {
        throw new Error(
            `document.documentElement.scrollWidth (${result.docScrollWidth}px) exceeds window.innerWidth (${result.windowWidth}px)`
        );
    }
    if (result.bodyScrollWidth > result.windowWidth + tol) {
        throw new Error(
            `document.body.scrollWidth (${result.bodyScrollWidth}px) exceeds window.innerWidth (${result.windowWidth}px)`
        );
    }
}
