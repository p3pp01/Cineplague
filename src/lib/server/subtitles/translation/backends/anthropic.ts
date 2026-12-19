/**
 * Anthropic backend (Claude), through the official SDK.
 *
 * Structured output via `output_config.format`; the system prompt and the job
 * context are cached (`cache_control`), so every batch after the first reads
 * them at a fraction of the price. Server-side refusal fallback is enabled
 * (`fallbacks: "default"`); the model that served the answer is reported.
 */

import Anthropic from '@anthropic-ai/sdk';
import { emptyUsage } from '../types.js';
import {
	parseJsonLoose,
	type BackendConfig,
	type BackendRequest,
	type BackendResult,
	type TranslationBackend
} from './types.js';

/** Models that accept the server-side fallback parameter. */
const FALLBACK_MODELS = /^claude-(?:opus-5|opus-5-5|sonnet-5-5|fable-5)/;

export class AnthropicBackend implements TranslationBackend {
	private readonly client: Anthropic;

	constructor(readonly config: BackendConfig) {
		this.client = new Anthropic({ apiKey: config.apiKey, maxRetries: 4, timeout: 10 * 60_000 });
	}

	async complete(request: BackendRequest): Promise<BackendResult> {
		const useFallback = FALLBACK_MODELS.test(this.config.model);
		const effort = this.config.effort === 'minimal' ? 'low' : this.config.effort;
		const response = await this.client.beta.messages.create(
			{
				model: this.config.model,
				max_tokens: this.config.maxOutputTokens ?? 16_000,
				...(useFallback
					? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
					: {}),
				system: [
					{ type: 'text', text: request.system },
					{ type: 'text', text: request.context, cache_control: { type: 'ephemeral' } }
				],
				messages: [{ role: 'user', content: request.prompt }],
				output_config: {
					format: { type: 'json_schema', schema: request.schema },
					...(effort ? { effort } : {})
				}
			},
			{ signal: request.signal }
		);

		const text = response.content
			.map((block) => (block.type === 'text' ? block.text : ''))
			.join('');
		const usage = emptyUsage();
		usage.inputTokens = response.usage.input_tokens ?? 0;
		usage.cachedInputTokens = response.usage.cache_read_input_tokens ?? 0;
		usage.cacheWriteTokens = response.usage.cache_creation_input_tokens ?? 0;
		usage.outputTokens = response.usage.output_tokens ?? 0;
		usage.reasoningTokens = response.usage.output_tokens_details?.thinking_tokens ?? 0;

		const refused = response.stop_reason === 'refusal';
		return {
			data: refused ? null : parseJsonLoose(text),
			text,
			refusal: refused
				? (response.stop_details?.category ?? 'refusal') +
					(response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : '')
				: undefined,
			finishReason: response.stop_reason ?? 'unknown',
			servedBy: response.model,
			usage
		};
	}
}
