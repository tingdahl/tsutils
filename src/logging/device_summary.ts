const UNKNOWN_DEVICE = 'unknown';
const UNKNOWN_OS = 'Unknown OS';
const UNKNOWN_BROWSER = 'Unknown Browser';

/**
 * Computes a coarse, zero-PII device summary string (e.g. "Chrome on Linux")
 * from a user agent string or `navigator.userAgent`.
 */
export function getDeviceSummary(userAgent?: string): string {
    if (userAgent === undefined && typeof navigator === 'undefined') {
        return UNKNOWN_DEVICE;
    }

    const ua = userAgent !== undefined ? userAgent : navigator.userAgent || '';

    let os = UNKNOWN_OS;
    if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/Windows|Win/i.test(ua)) os = 'Windows';
    else if (/Linux/i.test(ua)) os = 'Linux';

    let browser = UNKNOWN_BROWSER;
    if (/Edg/i.test(ua)) browser = 'Edge';
    else if (/CriOS|Chrome/i.test(ua)) browser = 'Chrome';
    else if (/FxiOS|Firefox/i.test(ua)) browser = 'Firefox';
    else if (/Safari/i.test(ua)) browser = 'Safari';

    return `${browser} on ${os}`;
}
