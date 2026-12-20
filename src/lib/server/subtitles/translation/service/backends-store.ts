/**
 * Saved translation backends: CRUD with the API key encrypted at rest, the
 * redacted view the API returns, and conversion to a live backend.
 */

import { asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '#lib/server/db/index.js';
import { subtitleTranslationBackends, subtitleTranslationSettings } from '#lib/server/db/schema.js';
import {
	decryptCredential,
	encryptCredential,
	isEncryptedCredential
} from '#lib/server/crypto/credentialsCrypto.js';
import { createBackend } from '../backends/index.js';
import type { BackendConfig, BackendKind, TranslationBackend } from '../backends/types.js';
import { MODEL_PRICES, type ModelPrice } from '../pricing.js';

/** AAD purpose for translator API keys (matches SECRET_FIELD_SPECS). */
const PURPOSE = 'subtitle-translator';
export const REDACTED = '[REDACTED]';

export type TranslationBackendRow = typeof subtitleTranslationBackends.$inferSelect;
export type TranslationBackendSettings = NonNullable<TranslationBackendRow['settings']>;

export const BACKEND_KINDS: readonly BackendKind[] = [
	'anthropic',
	'openai',
	'google',
	'openai_compatible'
];

export interface TranslationBackendInput {
	name: string;
	kind: BackendKind;
	enabled?: boolean;
	priority?: number;
	baseUrl?: string | null;
	/** Plaintext key; `[REDACTED]` or undefined keeps the saved one; '' or null clears it. */
	apiKey?: string | null;
	model: string;
	settings?: TranslationBackendSettings | null;
}

/** What the API shows: everything but the key. */
export interface TranslationBackendView extends Omit<TranslationBackendRow, 'apiKey'> {
	apiKey: string | null;
	/** Known price per million tokens, or null when the model is not in the price table. */
	price: ModelPrice | null;
}

function encryptKey(id: string, value: string | null | undefined): string | null {
	if (!value) return null;
	return isEncryptedCredential(value) ? value : encryptCredential(PURPOSE, id, value);
}

function decryptKey(row: TranslationBackendRow): string {
	if (!row.apiKey) return '';
	if (!isEncryptedCredential(row.apiKey)) return row.apiKey;
	return decryptCredential(PURPOSE, row.id, row.apiKey, `subtitle-translator:${row.id}`) ?? '';
}

export function priceFor(
	row: Pick<TranslationBackendRow, 'model' | 'settings'>
): ModelPrice | null {
	const override = row.settings?.prices;
	if (override) return { ...override, checked: 'user' };
	return MODEL_PRICES[row.model] ?? null;
}

export function redactBackend(row: TranslationBackendRow): TranslationBackendView {
	return { ...row, apiKey: row.apiKey ? REDACTED : null, price: priceFor(row) };
}

export function listBackends(): TranslationBackendRow[] {
	return db
		.select()
		.from(subtitleTranslationBackends)
		.orderBy(asc(subtitleTranslationBackends.priority), asc(subtitleTranslationBackends.createdAt))
		.all();
}

export function getBackendRow(id: string): TranslationBackendRow | null {
	return (
		db
			.select()
			.from(subtitleTranslationBackends)
			.where(eq(subtitleTranslationBackends.id, id))
			.get() ?? null
	);
}

export function createBackendRow(input: TranslationBackendInput): TranslationBackendRow {
	const id = randomUUID();
	const timestamp = new Date().toISOString();
	return db
		.insert(subtitleTranslationBackends)
		.values({
			id,
			name: input.name,
			kind: input.kind,
			enabled: input.enabled ?? true,
			priority: input.priority ?? 25,
			baseUrl: input.baseUrl || null,
			apiKey: encryptKey(id, input.apiKey === REDACTED ? null : input.apiKey),
			model: input.model,
			settings: input.settings ?? null,
			createdAt: timestamp,
			updatedAt: timestamp
		})
		.returning()
		.get();
}

/**
 * A saved key is write-only: it is never shown again. Changing where it is sent
 * (base URL or provider kind) without typing it again would hand it to the new
 * host, so such an edit must carry the key (or clear it).
 */
export class BackendKeyRequiredError extends Error {
	constructor() {
		super('Enter the API key again to change the base URL or provider of this backend');
		this.name = 'BackendKeyRequiredError';
	}
}

export function updateBackendRow(
	id: string,
	input: Partial<TranslationBackendInput>
): TranslationBackendRow | null {
	const existing = getBackendRow(id);
	if (!existing) return null;
	const destinationChanged =
		(input.baseUrl !== undefined && (input.baseUrl || null) !== existing.baseUrl) ||
		(input.kind !== undefined && input.kind !== existing.kind);
	const keepsSavedKey = input.apiKey === undefined || input.apiKey === REDACTED;
	if (destinationChanged && keepsSavedKey && existing.apiKey) {
		throw new BackendKeyRequiredError();
	}
	const patch: Partial<TranslationBackendRow> = { updatedAt: new Date().toISOString() };
	if (input.name !== undefined) patch.name = input.name;
	if (input.kind !== undefined) patch.kind = input.kind;
	if (input.enabled !== undefined) patch.enabled = input.enabled;
	if (input.priority !== undefined) patch.priority = input.priority;
	if (input.baseUrl !== undefined) patch.baseUrl = input.baseUrl || null;
	if (input.model !== undefined) patch.model = input.model;
	if (input.settings !== undefined) patch.settings = input.settings;
	if (input.apiKey !== undefined && input.apiKey !== REDACTED) {
		patch.apiKey = encryptKey(id, input.apiKey);
	}
	return (
		db
			.update(subtitleTranslationBackends)
			.set(patch)
			.where(eq(subtitleTranslationBackends.id, id))
			.returning()
			.get() ?? null
	);
}

export function deleteBackendRow(id: string): boolean {
	const result = db
		.delete(subtitleTranslationBackends)
		.where(eq(subtitleTranslationBackends.id, id))
		.run();
	// A deleted reviewer turns the review off.
	db.update(subtitleTranslationSettings)
		.set({ reviewBackendId: null })
		.where(eq(subtitleTranslationSettings.reviewBackendId, id))
		.run();
	return result.changes > 0;
}

/** Live backend for a saved row (decrypts the key). */
export function backendFromRow(
	row: TranslationBackendRow,
	overrides: Partial<Pick<BackendConfig, 'model' | 'effort'>> = {}
): TranslationBackend {
	return createBackend({
		kind: row.kind as BackendKind,
		label: row.name,
		apiKey: decryptKey(row),
		model: overrides.model ?? row.model,
		baseUrl: row.baseUrl ?? undefined,
		effort: overrides.effort ?? row.settings?.effort
	});
}

/**
 * Backend set to review the flagged batches; null when the review is off or
 * the backend is gone. It does not need to be enabled: a disabled backend
 * does not translate but can still review.
 */
export function reviewerRow(settings: {
	reviewBackendId: string | null;
}): TranslationBackendRow | null {
	return settings.reviewBackendId ? getBackendRow(settings.reviewBackendId) : null;
}

/** Estimate input for the reviewer of `reviewerRow`. */
export function reviewerEstimate(
	row: TranslationBackendRow | null
): { model: string; price: ModelPrice | null } | null {
	return row ? { model: row.model, price: priceFor(row) } : null;
}

/** Enabled backends in priority order: the first translates, the second is the fallback. */
export function activeBackends(): TranslationBackendRow[] {
	return listBackends().filter((b) => b.enabled);
}

/**
 * One tiny real request, to check key, model and structured output. Costs a
 * fraction of a cent.
 */
export async function testBackend(
	row: TranslationBackendRow
): Promise<{ ok: boolean; message: string; sample?: string; durationMs: number }> {
	const started = Date.now();
	try {
		const backend = backendFromRow(row);
		const result = await backend.complete({
			system: 'You translate short texts. Answer with JSON only.',
			context: 'Connection test.',
			prompt: 'Translate "Good morning, everyone." into Italian. Return {"text": "..."}.',
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['text'],
				properties: { text: { type: 'string' } }
			},
			signal: AbortSignal.timeout(60_000)
		});
		const text = (result.data as { text?: unknown } | null)?.text;
		if (result.refusal) {
			return { ok: false, message: `Refused: ${result.refusal}`, durationMs: Date.now() - started };
		}
		if (typeof text !== 'string' || !text.trim()) {
			return {
				ok: false,
				message: 'The model answered, but not with the expected JSON.',
				durationMs: Date.now() - started
			};
		}
		return { ok: true, message: 'OK', sample: text, durationMs: Date.now() - started };
	} catch (err) {
		return {
			ok: false,
			message: err instanceof Error ? err.message : String(err),
			durationMs: Date.now() - started
		};
	}
}
