/**
 * A backend that remembers the answers of one job. A job that restarts (crash,
 * restart, retry after an outage) replays the calls it already paid for from
 * subtitle_translation_batches instead of sending them again.
 *
 * Only usable answers are replayed: a refusal or an answer that is not JSON is
 * recorded (so the month's spending stays right) under a key that never
 * matches again, and the next run asks the model anew.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { BackendRequest, BackendResult, TranslationBackend } from '../backends/types.js';
import { costOf, type ModelPrice } from '../pricing.js';
import { emptyUsage, type TokenUsage } from '../types.js';
import type { CachedCall } from './jobs.js';

export interface CallCacheStore {
	getCachedCall(jobId: string, inputHash: string): CachedCall | null;
	saveCachedCall(
		jobId: string,
		inputHash: string,
		kind: string,
		output: unknown,
		usage: TokenUsage,
		costUsd: number | null
	): void;
}

interface StoredAnswer {
	data: unknown;
	finishReason: string;
	servedBy: string;
}

export function callHash(model: string, request: BackendRequest): string {
	return createHash('sha256')
		.update(
			JSON.stringify([model, request.system, request.context, request.prompt, request.schema])
		)
		.digest('hex');
}

export function withCallCache(
	inner: TranslationBackend,
	jobId: string,
	store: CallCacheStore,
	price?: ModelPrice | null
): TranslationBackend {
	return {
		config: inner.config,
		async complete(request: BackendRequest): Promise<BackendResult> {
			const hash = callHash(inner.config.model, request);
			const cached = store.getCachedCall(jobId, hash);
			const stored = cached?.output as StoredAnswer | undefined;
			if (stored && stored.data !== null && stored.data !== undefined) {
				return {
					data: stored.data,
					text: '',
					finishReason: stored.finishReason,
					servedBy: stored.servedBy,
					usage: emptyUsage()
				};
			}
			const result = await inner.complete(request);
			const usable = !result.refusal && result.data !== null;
			const answer: StoredAnswer = {
				data: usable ? result.data : null,
				finishReason: result.finishReason,
				servedBy: result.servedBy
			};
			store.saveCachedCall(
				jobId,
				usable ? hash : `${hash}:unused:${randomUUID()}`,
				usable ? 'call' : 'call-unusable',
				answer,
				result.usage,
				costOf(inner.config.model, result.usage, price ?? undefined)
			);
			return result;
		}
	};
}
