/**
 * Common interface for LLM backends.
 *
 * Every backend receives the same three-part request (frozen system prompt,
 * per-job context, per-batch prompt) and a JSON schema, and returns the parsed
 * JSON, whether the model refused, and normalised token usage:
 * - `inputTokens`: input billed at the full rate (cached and cache-write tokens excluded);
 * - `outputTokens`: all billed output, reasoning included.
 */

import type { TokenUsage } from '../types.js';

export type BackendKind = 'anthropic' | 'openai' | 'google' | 'openai_compatible';

export type EffortLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface BackendConfig {
	kind: BackendKind;
	/** Human label, e.g. "Anthropic · claude-sonnet-5-5". */
	label?: string;
	apiKey: string;
	model: string;
	/** For openai_compatible (and optional overrides). */
	baseUrl?: string;
	/** Reasoning/thinking effort, mapped to each API's own setting. Omit for the API default. */
	effort?: EffortLevel;
	maxOutputTokens?: number;
}

export interface BackendRequest {
	system: string;
	context: string;
	prompt: string;
	schema: Record<string, unknown>;
	signal?: AbortSignal;
}

export interface BackendResult {
	/** Parsed JSON, or null when the answer was not valid JSON. */
	data: unknown;
	/** Raw text of the answer (for logs and debugging, never for users). */
	text: string;
	/** Set when the model or a safety system declined. */
	refusal?: string;
	/** Provider finish/stop reason, as reported. */
	finishReason: string;
	/** Model that actually served the request (fallbacks may change it). */
	servedBy: string;
	usage: TokenUsage;
}

export interface TranslationBackend {
	readonly config: BackendConfig;
	complete(request: BackendRequest): Promise<BackendResult>;
}

export function parseJsonLoose(text: string): unknown {
	const trimmed = text.trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		// Tolerate a fenced block or leading/trailing prose around one JSON object.
		const start = trimmed.indexOf('{');
		const end = trimmed.lastIndexOf('}');
		if (start >= 0 && end > start) {
			try {
				return JSON.parse(trimmed.slice(start, end + 1));
			} catch {
				return null;
			}
		}
		return null;
	}
}
