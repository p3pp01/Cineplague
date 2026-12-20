import { describe, expect, it } from 'vitest';
import { POST } from './+server';

const BODY = JSON.stringify({
	supportId: 'abc123',
	message: 'Unhandled error',
	path: '/library/movies',
	error: { name: 'Error', message: 'boom' }
});

function makeEvent(options: { origin?: string; user?: { id: string } | null; ip?: string }) {
	const headers = new Headers({ 'content-type': 'application/json' });
	if (options.origin) headers.set('origin', options.origin);

	return {
		request: new Request('http://cinephage.test/api/settings/logs/client-report', {
			method: 'POST',
			headers,
			body: BODY
		}),
		url: new URL('http://cinephage.test/api/settings/logs/client-report'),
		locals: { user: options.user ?? null },
		getClientAddress: () => options.ip ?? '203.0.113.7'
	} as unknown as Parameters<typeof POST>[0];
}

describe('POST /api/settings/logs/client-report origin gate', () => {
	it('rejects an anonymous script that omits the Origin header', async () => {
		const response = await POST(makeEvent({ user: null }));
		expect(response.status).toBe(403);
	});

	it('accepts an authenticated caller that omits the Origin header', async () => {
		const response = await POST(makeEvent({ user: { id: 'user-1' } }));
		expect(response.status).toBe(200);
	});

	it('accepts a same-origin browser crash report', async () => {
		const response = await POST(
			makeEvent({ origin: 'http://cinephage.test', user: { id: 'user-1' } })
		);
		expect(response.status).toBe(200);
	});

	it('rejects a cross-origin report even from a signed-in page', async () => {
		const response = await POST(
			makeEvent({ origin: 'http://192.168.1.5:8080', user: { id: 'user-1' } })
		);
		expect(response.status).toBe(403);
	});
});

describe('POST /api/settings/logs/client-report rate limit', () => {
	it('caps anonymous reports per client', async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 11; i++) {
			const response = await POST(
				makeEvent({ origin: 'http://cinephage.test', ip: '198.51.100.20' })
			);
			statuses.push(response.status);
		}
		expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
		expect(statuses[10]).toBe(429);

		// Another client is not affected.
		const other = await POST(makeEvent({ origin: 'http://cinephage.test', ip: '198.51.100.21' }));
		expect(other.status).toBe(200);
	});

	it('gives signed-in users more room', async () => {
		for (let i = 0; i < 11; i++) {
			const response = await POST(
				makeEvent({ origin: 'http://cinephage.test', user: { id: 'user-rl' } })
			);
			expect(response.status).toBe(200);
		}
	});
});
