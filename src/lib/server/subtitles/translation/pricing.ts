/**
 * List prices in USD per 1M tokens, used for estimates and to turn reported
 * usage into cost. Prices change: each entry carries the date it was checked,
 * and a backend can override them in its settings.
 *
 * Sources: Anthropic model table (checked 2026-11-03); OpenAI
 * developers.openai.com/api/docs/models and Google aistudio.google.com/docs/pricing
 * (checked 2026-12-18). Gemini cache writes are free until 2027-01-12.
 */

import type { TokenUsage } from './types.js';

export interface ModelPrice {
	input: number;
	cachedInput: number;
	cacheWrite: number;
	output: number;
	checked: string;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
	'claude-haiku-5-5': {
		input: 0.1,
		cachedInput: 0.01,
		cacheWrite: 0.125,
		output: 0.5,
		checked: '2026-11-03'
	},
	'claude-sonnet-5-5': {
		input: 2,
		cachedInput: 0.1,
		cacheWrite: 2.5,
		output: 10,
		checked: '2026-11-03'
	},
	'claude-opus-5-5': {
		input: 4,
		cachedInput: 0.2,
		cacheWrite: 5,
		output: 20,
		checked: '2026-11-03'
	},
	'gpt-6-luna': {
		input: 0.1,
		cachedInput: 0.01,
		cacheWrite: 0.125,
		output: 0.5,
		checked: '2026-12-18'
	},
	'gpt-6.1-terra': {
		input: 1,
		cachedInput: 0.05,
		cacheWrite: 1.25,
		output: 5,
		checked: '2026-12-18'
	},
	'gpt-6.2-sol': { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10, checked: '2026-12-18' },
	'gpt-6.3-astra': {
		input: 8,
		cachedInput: 0.4,
		cacheWrite: 10,
		output: 40,
		checked: '2026-12-18'
	},
	'gemini-3.1-flash-lite': {
		input: 0.25,
		cachedInput: 0.025,
		cacheWrite: 0.25,
		output: 1.5,
		checked: '2026-12-18'
	},
	'gemini-3.5-flash-lite': {
		input: 0.3,
		cachedInput: 0.03,
		cacheWrite: 0.3,
		output: 2.5,
		checked: '2026-12-18'
	},
	// Introductory $0.75 / $3.75 until 2026-12-31; this is the standard price
	// from 2027-01-01 (Vertex AI pricing page, checked 2026-12-20), so until
	// then the estimate and the recorded spend are about twice the bill.
	'gemini-3.8-flash': {
		input: 1.5,
		cachedInput: 0.15,
		cacheWrite: 1.5,
		output: 7.5,
		checked: '2026-12-20'
	},
	'gemini-helium': {
		input: 1.5,
		cachedInput: 0.075,
		cacheWrite: 1.5,
		output: 7.5,
		checked: '2026-12-18'
	},
	'gemini-4-hydrogen': {
		input: 1.5,
		cachedInput: 0.075,
		cacheWrite: 1.5,
		output: 7.5,
		checked: '2026-12-18'
	},
	'gemini-4-neon': {
		input: 3,
		cachedInput: 0.15,
		cacheWrite: 3,
		output: 15,
		checked: '2026-12-18'
	},
	'gemini-4-carbon': {
		input: 4,
		cachedInput: 0.2,
		cacheWrite: 4,
		output: 20,
		checked: '2026-12-18'
	}
};

/** Cost in USD of a usage record, or null when the model has no known price. */
export function costOf(model: string, usage: TokenUsage, override?: ModelPrice): number | null {
	const price = override ?? MODEL_PRICES[model];
	if (!price) return null;
	return (
		(usage.inputTokens * price.input +
			usage.cachedInputTokens * price.cachedInput +
			usage.cacheWriteTokens * price.cacheWrite +
			usage.outputTokens * price.output) /
		1_000_000
	);
}
