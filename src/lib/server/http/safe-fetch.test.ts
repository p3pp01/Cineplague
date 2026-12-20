import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithTimeoutMock = vi.hoisted(() => vi.fn());

vi.mock('./ssrf-protection.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./ssrf-protection.js')>()),
	fetchWithTimeout: fetchWithTimeoutMock
}));

const { safeFetch, readBodyWithLimit, ResponseTooLargeError } = await import('./safe-fetch.js');
const { UnsafeUrlError } = await import('./ssrf-protection.js');

type Hop = { url: string; init: RequestInit & { trustedPrivateOrigin?: string } };

/** Answer each URL with a scripted response; record every hop. */
function route(responses: Record<string, () => Response>): Hop[] {
	const hops: Hop[] = [];
	fetchWithTimeoutMock.mockImplementation(async (url: string, init: Hop['init']) => {
		hops.push({ url, init });
		const answer = responses[url];
		if (!answer) throw new Error(`unexpected fetch ${url}`);
		return answer();
	});
	return hops;
}

const redirect = (location: string, status = 302) =>
	new Response(null, { status, headers: { location } });

beforeEach(() => {
	fetchWithTimeoutMock.mockReset();
});

describe('safeFetch', () => {
	it('follows redirects itself, one validated and pinned fetch per hop', async () => {
		const hops = route({
			'https://a.example/start': () => redirect('/next'),
			'https://a.example/next': () => redirect('https://b.example/file'),
			'https://b.example/file': () => new Response('ok')
		});

		const { response, url } = await safeFetch('https://a.example/start');

		expect(await response.text()).toBe('ok');
		expect(url).toBe('https://b.example/file');
		expect(hops.map((hop) => hop.url)).toEqual([
			'https://a.example/start',
			'https://a.example/next',
			'https://b.example/file'
		]);
		expect(hops.every((hop) => hop.init.redirect === 'manual')).toBe(true);
	});

	it('keeps credentials on the same origin and drops them across origins', async () => {
		const hops = route({
			'https://a.example/1': () => redirect('https://a.example/2'),
			'https://a.example/2': () => redirect('https://evil.example/3'),
			'https://evil.example/3': () => new Response('ok')
		});

		await safeFetch(
			'https://a.example/1',
			{
				headers: {
					Authorization: 'Bearer secret',
					Cookie: 'sid=1',
					'Api-Key': 'k',
					'User-Agent': 'ua'
				}
			},
			{ stripOnCrossOrigin: ['Api-Key'] }
		);

		const headersAt = (i: number) => new Headers(hops[i].init.headers);
		expect(headersAt(1).get('authorization')).toBe('Bearer secret');
		expect(headersAt(1).get('api-key')).toBe('k');
		expect(headersAt(2).get('authorization')).toBeNull();
		expect(headersAt(2).get('cookie')).toBeNull();
		expect(headersAt(2).get('api-key')).toBeNull();
		expect(headersAt(2).get('user-agent')).toBe('ua');
	});

	it('can keep only the User-Agent on a cross-origin hop', async () => {
		const hops = route({
			'https://a.example/1': () => redirect('https://b.example/2'),
			'https://b.example/2': () => new Response('ok')
		});

		await safeFetch(
			'https://a.example/1',
			{ headers: { 'User-Agent': 'ua', 'X-Token': 't' } },
			{ stripAllHeadersOnCrossOrigin: true }
		);

		expect([...new Headers(hops[1].init.headers).keys()]).toEqual(['user-agent']);
	});

	it('turns a POST into a GET without body on 303', async () => {
		const hops = route({
			'https://a.example/form': () => redirect('/done', 303),
			'https://a.example/done': () => new Response('ok')
		});

		await safeFetch('https://a.example/form', {
			method: 'POST',
			body: 'x=1',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
		});

		expect(hops[1].init.method).toBe('GET');
		expect(hops[1].init.body).toBeUndefined();
		expect(new Headers(hops[1].init.headers).get('content-type')).toBeNull();
	});

	it('refuses non-http redirects, loops and too many hops', async () => {
		route({ 'https://a.example/1': () => redirect('file:///etc/passwd') });
		await expect(safeFetch('https://a.example/1')).rejects.toBeInstanceOf(UnsafeUrlError);

		route({
			'https://a.example/1': () => redirect('https://a.example/2'),
			'https://a.example/2': () => redirect('https://a.example/1')
		});
		await expect(safeFetch('https://a.example/1')).rejects.toThrow(/loop/);

		route({
			'https://a.example/0': () => redirect('https://a.example/1'),
			'https://a.example/1': () => redirect('https://a.example/2'),
			'https://a.example/2': () => new Response('ok')
		});
		await expect(safeFetch('https://a.example/0', {}, { maxRedirects: 1 })).rejects.toThrow(
			/Too many redirects/
		);
	});

	it('propagates a hop the SSRF policy rejects', async () => {
		fetchWithTimeoutMock.mockImplementation(async (url: string) => {
			if (url === 'https://a.example/1') return redirect('http://127.0.0.1/admin');
			throw new UnsafeUrlError('Private/internal IP address');
		});

		await expect(safeFetch('https://a.example/1')).rejects.toBeInstanceOf(UnsafeUrlError);
		expect(fetchWithTimeoutMock).toHaveBeenLastCalledWith(
			'http://127.0.0.1/admin',
			expect.anything(),
			expect.any(Number)
		);
	});

	it("returns the 3xx as is when the caller asks for redirect: 'manual'", async () => {
		route({ 'https://a.example/1': () => redirect('https://b.example/2') });

		const { response } = await safeFetch('https://a.example/1', { redirect: 'manual' });

		expect(response.status).toBe(302);
		expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
	});
});

describe('readBodyWithLimit', () => {
	it('reads a body under the cap', async () => {
		const body = await readBodyWithLimit(new Response('hello'), 10);
		expect(body.toString()).toBe('hello');
	});

	it('refuses a body that grows past the cap', async () => {
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(4));
			}
		});
		await expect(readBodyWithLimit(new Response(stream), 10)).rejects.toBeInstanceOf(
			ResponseTooLargeError
		);
	});

	it('refuses a declared Content-Length over the cap before reading', async () => {
		const response = new Response('small', { headers: { 'content-length': '1000' } });
		await expect(readBodyWithLimit(response, 10)).rejects.toBeInstanceOf(ResponseTooLargeError);
	});
});
