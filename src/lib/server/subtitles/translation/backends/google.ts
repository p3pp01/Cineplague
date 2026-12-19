/**
 * Google Gemini backend, through the official `@google/genai` SDK
 * (`generateContent` with `responseJsonSchema`).
 *
 * Both classic (`AIza…`) and authorization (`AQ.…`) API keys go in the
 * `x-goog-api-key` header, which the SDK sets from `apiKey`. Safety filters are
 * set to OFF for the adjustable categories (subtitles of fiction); blocks that
 * cannot be lowered still surface as a refusal. Gemini caches long prefixes
 * implicitly, so the job context is the first part of the user content.
 */

import { GoogleGenAI, HarmBlockThreshold, HarmCategory, ThinkingLevel } from '@google/genai';
import { emptyUsage } from '../types.js';
import {
	parseJsonLoose,
	type BackendConfig,
	type BackendRequest,
	type BackendResult,
	type TranslationBackend
} from './types.js';

const SAFETY_CATEGORIES = [
	HarmCategory.HARM_CATEGORY_HARASSMENT,
	HarmCategory.HARM_CATEGORY_HATE_SPEECH,
	HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
	HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT
];

const THINKING: Record<string, ThinkingLevel> = {
	minimal: ThinkingLevel.MINIMAL,
	low: ThinkingLevel.LOW,
	medium: ThinkingLevel.MEDIUM,
	high: ThinkingLevel.HIGH
};

export class GoogleBackend implements TranslationBackend {
	private readonly client: GoogleGenAI;

	constructor(readonly config: BackendConfig) {
		this.client = new GoogleGenAI({ apiKey: config.apiKey });
	}

	async complete(request: BackendRequest): Promise<BackendResult> {
		const response = await this.client.models.generateContent({
			model: this.config.model,
			contents: [{ role: 'user', parts: [{ text: request.context }, { text: request.prompt }] }],
			config: {
				systemInstruction: request.system,
				responseMimeType: 'application/json',
				responseJsonSchema: request.schema,
				maxOutputTokens: this.config.maxOutputTokens ?? 32_000,
				safetySettings: SAFETY_CATEGORIES.map((category) => ({
					category,
					threshold: HarmBlockThreshold.OFF
				})),
				...(this.config.effort
					? { thinkingConfig: { thinkingLevel: THINKING[this.config.effort] } }
					: {}),
				abortSignal: request.signal
			}
		});

		const candidate = response.candidates?.[0];
		const text = response.text ?? '';
		const finishReason = candidate?.finishReason ?? 'NO_CANDIDATE';
		const blocked = response.promptFeedback?.blockReason;
		const refusal = blocked
			? `prompt blocked: ${blocked}`
			: finishReason !== 'STOP' && finishReason !== 'MAX_TOKENS'
				? `finish reason ${finishReason}`
				: undefined;

		const meta = response.usageMetadata;
		const usage = emptyUsage();
		if (meta) {
			const cached = meta.cachedContentTokenCount ?? 0;
			usage.inputTokens = Math.max(0, (meta.promptTokenCount ?? 0) - cached);
			usage.cachedInputTokens = cached;
			usage.reasoningTokens = meta.thoughtsTokenCount ?? 0;
			usage.outputTokens = (meta.candidatesTokenCount ?? 0) + usage.reasoningTokens;
		}

		return {
			data: refusal ? null : parseJsonLoose(text),
			text,
			refusal,
			finishReason: String(finishReason),
			servedBy: response.modelVersion ?? this.config.model,
			usage
		};
	}
}
