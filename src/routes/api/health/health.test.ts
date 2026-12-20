import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({
	db: { select: () => ({ from: () => ({ limit: async () => [] }) }) }
}));
vi.mock('#lib/server/services/service-manager.js', () => ({
	getServiceManager: () => ({ isStarted: () => true, allReady: () => true })
}));
vi.mock('#lib/server/version.js', () => ({ resolveAppVersion: () => '9.9.9-test' }));

const { GET: health } = await import('./+server');
const { GET: ready } = await import('../ready/+server');

function makeEvent(user: { id: string } | null) {
	return { locals: { user } } as unknown as Parameters<typeof health>[0];
}

describe('health and readiness endpoints', () => {
	it('hide version and uptime from anonymous callers', async () => {
		const body = await (await health(makeEvent(null))).json();
		expect(body.status).toBe('healthy');
		expect(body.version).toBeUndefined();
		expect(body.runtime.uptimeSeconds).toBeUndefined();
		expect(body.checks.database.status).toBe('healthy');

		const readyBody = await (
			await ready(makeEvent(null) as unknown as Parameters<typeof ready>[0])
		).json();
		expect(readyBody.status).toBe('ready');
		expect(readyBody.version).toBeUndefined();
	});

	it('show them to signed-in users', async () => {
		const body = await (await health(makeEvent({ id: 'u1' }))).json();
		expect(body.version).toBe('9.9.9-test');
		expect(typeof body.runtime.uptimeSeconds).toBe('number');

		const readyBody = await (
			await ready(makeEvent({ id: 'u1' }) as unknown as Parameters<typeof ready>[0])
		).json();
		expect(readyBody.version).toBe('9.9.9-test');
	});
});
