/**
 * Redirect-following fetch for URLs that come from outside the app.
 *
 * `fetchWithTimeout` (ssrf-protection.ts) validates one URL and pins the
 * socket to the address that passed, but a redirect it followed on its own
 * would skip both steps: a literal-IP Location never reaches the pinned
 * lookup. This helper therefore always asks for `redirect: 'manual'` and
 * follows each hop itself, so every hop is validated and pinned again.
 *
 * Credentials never cross origins: on a cross-origin hop the
 * Authorization, Cookie and Proxy-Authorization headers are dropped (as
 * browsers do), plus any header the caller lists in `stripOnCrossOrigin`.
 */
import { MAX_REDIRECTS, UnsafeUrlError, fetchWithTimeout } from './ssrf-protection.js';
import { PROXY_FETCH_TIMEOUT_MS } from '#lib/server/streaming/constants.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALWAYS_STRIPPED_ON_CROSS_ORIGIN = ['authorization', 'cookie', 'proxy-authorization'];

export interface SafeFetchOptions {
	/** Per-hop timeout until the response headers arrive. */
	timeoutMs?: number;
	maxRedirects?: number;
	/** Extra headers (case-insensitive) that must not follow a cross-origin redirect. */
	stripOnCrossOrigin?: readonly string[];
	/** Drop every caller header except User-Agent on a cross-origin hop. */
	stripAllHeadersOnCrossOrigin?: boolean;
	/**
	 * An operator-configured origin allowed to resolve to a LAN address
	 * (see fetchWithTimeout). Only hops on exactly this origin get it.
	 */
	trustedPrivateOrigin?: string;
}

export interface SafeFetchResult {
	response: Response;
	/** The URL that produced `response`, after redirects. */
	url: string;
}

function withoutHeaders(headers: Headers, names: readonly string[]): Headers {
	const next = new Headers(headers);
	for (const name of names) next.delete(name);
	return next;
}

function onlyUserAgent(headers: Headers): Headers {
	const next = new Headers();
	const userAgent = headers.get('user-agent');
	if (userAgent) next.set('user-agent', userAgent);
	return next;
}

/**
 * Fetch `url`, following up to `maxRedirects` redirects with SSRF validation
 * and IP pinning on every hop. With `init.redirect === 'manual'` the first
 * response is returned as is (the caller follows redirects itself), and
 * `'error'` throws on a redirect. Throws `UnsafeUrlError` for a rejected hop.
 */
export async function safeFetch(
	url: string,
	init: RequestInit = {},
	options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
	const {
		timeoutMs = PROXY_FETCH_TIMEOUT_MS,
		maxRedirects = MAX_REDIRECTS,
		stripOnCrossOrigin = [],
		stripAllHeadersOnCrossOrigin = false,
		trustedPrivateOrigin
	} = options;
	const mode = init.redirect ?? 'follow';

	let currentUrl = url;
	let method = (init.method ?? 'GET').toUpperCase();
	let body = init.body;
	let headers = new Headers(init.headers);
	const visited = new Set<string>();

	for (let hop = 0; ; hop++) {
		if (visited.has(currentUrl)) throw new UnsafeUrlError('Redirect loop detected');
		visited.add(currentUrl);

		const response = await fetchWithTimeout(
			currentUrl,
			{ ...init, method, body, headers, redirect: 'manual', trustedPrivateOrigin },
			timeoutMs
		);

		const location = response.headers.get('location');
		if (!REDIRECT_STATUSES.has(response.status) || !location || mode === 'manual') {
			return { response, url: currentUrl };
		}
		await response.body?.cancel().catch(() => {});
		if (mode === 'error') throw new TypeError(`Unexpected redirect to ${location}`);
		if (hop >= maxRedirects) throw new UnsafeUrlError('Too many redirects');

		const nextUrl = new URL(location, currentUrl);
		if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
			throw new UnsafeUrlError(`Redirect to a non-http(s) URL: ${nextUrl.protocol}`);
		}

		// Fetch spec: 303 always becomes GET; 301/302 turn a POST into GET.
		if (
			(response.status === 303 && method !== 'HEAD') ||
			((response.status === 301 || response.status === 302) && method === 'POST')
		) {
			method = 'GET';
			body = undefined;
			headers = withoutHeaders(headers, ['content-type', 'content-length']);
		}

		if (nextUrl.origin !== new URL(currentUrl).origin) {
			headers = stripAllHeadersOnCrossOrigin
				? onlyUserAgent(headers)
				: withoutHeaders(headers, [
						...ALWAYS_STRIPPED_ON_CROSS_ORIGIN,
						...stripOnCrossOrigin.map((name) => name.toLowerCase())
					]);
		}
		currentUrl = nextUrl.toString();
	}
}

/** Thrown by {@link readBodyWithLimit} when a body grows past its cap. */
export class ResponseTooLargeError extends Error {
	constructor(maxBytes: number) {
		super(`Response body exceeds ${maxBytes} bytes`);
		this.name = 'ResponseTooLargeError';
	}
}

/**
 * Read a response body into memory, refusing (and cancelling the stream)
 * once it passes `maxBytes`. A declared Content-Length over the cap is
 * refused before reading anything.
 */
export async function readBodyWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
	const declared = Number(response.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel().catch(() => {});
		throw new ResponseTooLargeError(maxBytes);
	}
	if (!response.body) return Buffer.alloc(0);

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new ResponseTooLargeError(maxBytes);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total);
}
