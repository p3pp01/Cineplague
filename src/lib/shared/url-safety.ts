/**
 * Client-safe URL scheme helpers.
 *
 * Svelte does not filter `href={value}`: whatever string is bound lands in the
 * DOM verbatim, so `javascript:...` from external metadata or a URL parameter
 * becomes script execution in the app origin. Every user- or provider-derived
 * URL that reaches an anchor must pass through here first.
 */

/** Schemes that are safe to place in an href. */
const SAFE_HREF_SCHEMES = new Set(['http:', 'https:', 'magnet:', 'mailto:']);

/**
 * Return `value` when it is an absolute URL with a safe scheme, otherwise null.
 * Root-relative paths and fragments are accepted for the same-origin cases
 * callers already rely on; protocol-relative values (`//host/path`) are not,
 * because a browser treats them as a different origin (open redirect).
 */
export function safeExternalUrl(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;

	// Root-relative path or fragment: same origin, nothing to abuse - once
	// protocol-relative tricks are ruled out by safeInternalPath.
	if (trimmed.startsWith('#')) return trimmed;
	if (trimmed.startsWith('/')) return safeInternalPath(trimmed);

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	return SAFE_HREF_SCHEMES.has(parsed.protocol) ? trimmed : null;
}

/**
 * Return `value` when it is a path on this origin (`/settings/...`), else
 * null. For return-to and back-link targets taken from a URL parameter,
 * where an absolute URL would be an open redirect.
 *
 * Browsers read `//host`, `/\host` and `\\host` as another origin, and
 * strip tabs and newlines before parsing (`/\t/host` becomes `//host`),
 * so backslashes and control characters are refused outright.
 */
export function safeInternalPath(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
	// eslint-disable-next-line no-control-regex
	if (/[\\\u0000-\u001f\u007f]/.test(trimmed)) return null;
	try {
		const base = 'http://internal.invalid';
		if (new URL(trimmed, base).origin !== base) return null;
	} catch {
		return null;
	}
	return trimmed;
}

/** True when `value` is an http(s) or magnet URL. */
export function isSafeExternalUrl(value: string | null | undefined): boolean {
	return safeExternalUrl(value) !== null;
}
