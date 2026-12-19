/**
 * OpenAI backend (Responses API, official SDK), also used for any
 * OpenAI-compatible server (Ollama, LM Studio, vLLM, OpenRouter…) through
 * `baseUrl`. Compatible servers often lack the Responses API, so they go
 * through Chat Completions with `response_format: json_schema`.
 *
 * Caching: an explicit breakpoint after the system prompt and the job context
 * makes that prefix reusable across the job's batches. The default implicit
 * breakpoint sits at the end of the request, so every call would pay to write
 * a prefix no later call shares. The cache key keeps one job's calls together.
 */

import { createHash } from 'node:crypto';
import OpenAI from 'openai';
import { emptyUsage } from '../types.js';
import {
	parseJsonLoose,
	type BackendConfig,
	type BackendRequest,
	type BackendResult,
	type TranslationBackend
} from './types.js';

export class OpenAIBackend implements TranslationBackend {
	private readonly client: OpenAI;

	constructor(readonly config: BackendConfig) {
		this.client = new OpenAI({
			apiKey: config.apiKey || 'not-needed',
			baseURL: config.baseUrl,
			maxRetries: 4,
			timeout: 10 * 60_000
		});
	}

	complete(request: BackendRequest): Promise<BackendResult> {
		return this.config.kind === 'openai_compatible'
			? this.completeChat(request)
			: this.completeResponses(request);
	}

	private async completeResponses(request: BackendRequest): Promise<BackendResult> {
		const response = await this.client.responses.create(
			{
				model: this.config.model,
				store: false,
				input: [
					{ role: 'developer', content: request.system },
					{
						role: 'developer',
						content: [
							{
								type: 'input_text',
								text: request.context,
								prompt_cache_breakpoint: { mode: 'explicit' }
							}
						]
					},
					{ role: 'user', content: request.prompt }
				],
				prompt_cache_options: { mode: 'explicit' },
				prompt_cache_key: createHash('sha256')
					.update(request.system)
					.update(request.context)
					.digest('hex')
					.slice(0, 32),
				text: {
					format: {
						type: 'json_schema',
						name: 'subtitle_translation',
						strict: true,
						schema: request.schema
					}
				},
				...(this.config.effort ? { reasoning: { effort: this.config.effort } } : {}),
				max_output_tokens: this.config.maxOutputTokens ?? 32_000
			},
			{ signal: request.signal }
		);

		// Some models emit an extra message item next to the JSON: take the
		// first text part that parses.
		let text = '';
		let data: unknown = null;
		let refusal: string | undefined;
		for (const item of response.output) {
			if (item.type !== 'message') continue;
			for (const part of item.content) {
				if (part.type === 'refusal') refusal = part.refusal;
				if (part.type === 'output_text' && data === null) {
					const parsed = parseJsonLoose(part.text);
					if (parsed !== null) {
						data = parsed;
						text = part.text;
					} else if (!text) {
						text = part.text;
					}
				}
			}
		}

		const u = response.usage;
		const usage = emptyUsage();
		if (u) {
			const cached = u.input_tokens_details?.cached_tokens ?? 0;
			const details = u.input_tokens_details as { cache_write_tokens?: number } | undefined;
			const written = details?.cache_write_tokens ?? 0;
			usage.inputTokens = Math.max(0, u.input_tokens - cached - written);
			usage.cachedInputTokens = cached;
			usage.cacheWriteTokens = written;
			usage.outputTokens = u.output_tokens;
			usage.reasoningTokens = u.output_tokens_details?.reasoning_tokens ?? 0;
		}

		const incomplete = response.incomplete_details?.reason;
		if (incomplete === 'content_filter') refusal = refusal ?? 'content_filter';
		return {
			data: refusal ? null : data,
			text,
			refusal,
			finishReason: incomplete ?? response.status ?? 'unknown',
			servedBy: response.model,
			usage
		};
	}

	private async completeChat(request: BackendRequest): Promise<BackendResult> {
		const response = await this.client.chat.completions.create(
			{
				model: this.config.model,
				messages: [
					{ role: 'system', content: `${request.system}\n\n${request.context}` },
					{ role: 'user', content: request.prompt }
				],
				response_format: {
					type: 'json_schema',
					json_schema: { name: 'subtitle_translation', strict: true, schema: request.schema }
				},
				max_tokens: this.config.maxOutputTokens ?? 16_000
			},
			{ signal: request.signal }
		);
		const choice = response.choices[0];
		const text = choice?.message?.content ?? '';
		const usage = emptyUsage();
		if (response.usage) {
			const cached = response.usage.prompt_tokens_details?.cached_tokens ?? 0;
			usage.inputTokens = Math.max(0, response.usage.prompt_tokens - cached);
			usage.cachedInputTokens = cached;
			usage.outputTokens = response.usage.completion_tokens;
			usage.reasoningTokens = response.usage.completion_tokens_details?.reasoning_tokens ?? 0;
		}
		const refusal =
			choice?.message?.refusal ??
			(choice?.finish_reason === 'content_filter' ? 'content_filter' : undefined);
		return {
			data: refusal ? null : parseJsonLoose(text),
			text,
			refusal: refusal ?? undefined,
			finishReason: choice?.finish_reason ?? 'unknown',
			servedBy: response.model ?? this.config.model,
			usage
		};
	}
}
