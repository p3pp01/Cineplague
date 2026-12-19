import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { subtitleProviders } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

/**
 * Load the manager and the provider registry as a freshly started server
 * would: nothing has registered the built-in providers yet.
 */
async function freshServer() {
	vi.resetModules();
	const registry = await import('../providers/registry');
	const { SubtitleProviderManager } = await import('./SubtitleProviderManager');
	return { registry, manager: SubtitleProviderManager.getInstance() };
}

afterAll(() => {
	destroyTestDb(testDb);
});

describe('SubtitleProviderManager right after startup', () => {
	beforeEach(() => {
		testDb.db.delete(subtitleProviders).run();
		testDb.db
			.insert(subtitleProviders)
			.values({
				id: 'saved',
				name: 'Saved provider',
				implementation: 'opensubtitles',
				enabled: true,
				priority: 25,
				requestsPerMinute: 60
			})
			.run();
	});

	it('finds the saved providers before startup has registered the built-ins', async () => {
		const { registry, manager } = await freshServer();
		expect(registry.providerRegistry.isInitialized()).toBe(false);

		const providers = await manager.getEnabledProviders();

		expect(providers.map((p) => p.implementation)).toEqual(['opensubtitles']);
	});

	it('registers the built-ins once when several requests arrive together', async () => {
		const { registry, manager } = await freshServer();
		const register = vi.spyOn(registry.providerRegistry, 'register');

		const [startup, first, second] = await Promise.all([
			registry.ensureProvidersRegistered(),
			manager.getEnabledProviders(),
			manager.getEnabledProviders()
		]);

		expect(startup).toBeUndefined();
		expect(first.map((p) => p.implementation)).toEqual(['opensubtitles']);
		expect(second.map((p) => p.implementation)).toEqual(['opensubtitles']);
		// Every built-in is registered exactly once: no second import pass.
		expect(register).toHaveBeenCalledTimes(registry.providerRegistry.count);
	});

	it('shares one in-flight registration between concurrent callers', async () => {
		const { registry } = await freshServer();

		const a = registry.ensureProvidersRegistered();
		const b = registry.ensureProvidersRegistered();
		const c = registry.registerBuiltinProviders();

		expect(b).toBe(a);
		expect(c).toBe(a);
		await a;
		expect(registry.providerRegistry.isInitialized()).toBe(true);
	});
});
