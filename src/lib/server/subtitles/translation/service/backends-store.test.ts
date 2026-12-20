import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../../test/db-helper.js';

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

const { BackendKeyRequiredError, REDACTED, createBackendRow, getBackendRow, updateBackendRow } =
	await import('./backends-store.js');
const { backendCreateSchema } = await import('./api.js');

function createOpenAiBackend() {
	return createBackendRow({
		name: 'GPT',
		kind: 'openai_compatible',
		baseUrl: 'https://api.example.com/v1',
		apiKey: 'sk-test-saved-key',
		model: 'gpt-test'
	});
}

describe('AI backend key stays with its destination', () => {
	beforeEach(() => {
		process.env.BETTER_AUTH_SECRET =
			process.env.BETTER_AUTH_SECRET || 'test-secret-for-translation-backends';
		testDb.sqlite.exec('DELETE FROM subtitle_translation_backends');
	});

	afterAll(() => {
		destroyTestDb(testDb);
	});

	it('refuses a new base URL that would reuse the saved key', () => {
		const row = createOpenAiBackend();
		expect(() =>
			updateBackendRow(row.id, { baseUrl: 'https://attacker.example/v1', apiKey: REDACTED })
		).toThrow(BackendKeyRequiredError);
		expect(() => updateBackendRow(row.id, { baseUrl: 'https://attacker.example/v1' })).toThrow(
			BackendKeyRequiredError
		);
		expect(getBackendRow(row.id)?.baseUrl).toBe('https://api.example.com/v1');
	});

	it('refuses a new provider kind that would reuse the saved key', () => {
		const row = createOpenAiBackend();
		expect(() => updateBackendRow(row.id, { kind: 'openai', apiKey: REDACTED })).toThrow(
			BackendKeyRequiredError
		);
	});

	it('accepts a new base URL together with a new key', () => {
		const row = createOpenAiBackend();
		const updated = updateBackendRow(row.id, {
			baseUrl: 'https://api.example.org/v1',
			apiKey: 'sk-test-new-key'
		});
		expect(updated?.baseUrl).toBe('https://api.example.org/v1');
	});

	it('keeps the saved key for edits that do not move it', () => {
		const row = createOpenAiBackend();
		const updated = updateBackendRow(row.id, {
			name: 'Renamed',
			baseUrl: 'https://api.example.com/v1',
			apiKey: REDACTED
		});
		expect(updated?.name).toBe('Renamed');
		expect(updated?.apiKey).toBe(row.apiKey);
	});

	it('only accepts http(s) base URLs', () => {
		const base = { name: 'X', kind: 'openai_compatible', model: 'm' };
		expect(
			backendCreateSchema.safeParse({ ...base, baseUrl: 'https://h.example/v1' }).success
		).toBe(true);
		expect(backendCreateSchema.safeParse({ ...base, baseUrl: 'file:///etc/passwd' }).success).toBe(
			false
		);
		expect(backendCreateSchema.safeParse({ ...base, baseUrl: 'gopher://h.example/' }).success).toBe(
			false
		);
	});
});
