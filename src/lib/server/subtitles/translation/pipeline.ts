/**
 * Translate one subtitle document end to end.
 *
 * parse → classify → group → batch → (per batch: prompt → model → check →
 * repair) → re-wrap → restore markup → write back into the original lines.
 *
 * Repair ladder for a batch that fails its checks: ask again once with the
 * problems listed, then split it in two at the largest pause, down to single
 * items; a refused single item goes to the fallback backend when there is
 * one. A dialogue item that still has no translation fails the document (no
 * half-translated file is produced); a sign or song keeps its original text.
 */

import { buildCharacterSheet } from './characters.js';
import { classifyDocument, type StyleSummary } from './classify.js';
import { parseSubtitleDocument, recomposeDocument } from './document.js';
import { decodeUnitText, encodeUnitText, stripTokens } from './markup.js';
import { costOf, type ModelPrice } from './pricing.js';
import {
	buildBatchPrompt,
	buildContextPrompt,
	buildSystemPrompt,
	RESPONSE_SCHEMA,
	type ContextMemory,
	type ModelResponse
} from './prompt.js';
import {
	applyShortened,
	buildShortenPrompt,
	findLongLines,
	SHORTEN_BATCH,
	SHORTEN_SCHEMA
} from './shorten.js';
import {
	applyReview,
	buildReviewPrompt,
	findFlaggedBatches,
	glossaryConflicts,
	REVIEW_SCHEMA,
	type GlossaryConflict,
	type ReviewCategory,
	type ReviewCorrection,
	type ReviewReason
} from './review.js';
import { summarizeEpisode } from './summary.js';
import { buildBatches, buildGroups } from './segment.js';
import { checkBatch } from './validate.js';
import { wrapDialogue } from './wrap.js';
import type { BackendResult, TranslationBackend } from './backends/types.js';
import {
	addUsage,
	emptyUsage,
	type CharacterEntry,
	type GlossaryEntry,
	type TitleContext,
	type TokenUsage,
	type TranslatableFormat,
	type TranslationBatch,
	type TranslationGroup,
	type TranslationOptions,
	type UnitRole
} from './types.js';

export interface TranslateDocumentInput {
	text: string;
	format: TranslatableFormat;
	title: TitleContext;
	options: TranslationOptions;
	backend: TranslationBackend;
	/** Used only for items the main backend refuses. */
	fallback?: TranslationBackend;
	/** Reviews the flagged batches once everything is translated; none means no review. */
	reviewer?: TranslationBackend;
	glossary?: GlossaryEntry[];
	/** Style notes and previous episodes from the series memory. */
	memory?: ContextMemory;
	/** Write the episode summary for the next episodes once the episode is translated. */
	summarizeEpisode?: boolean;
	/** Known character sheet (series memory); the character pass extends it. */
	characters?: CharacterEntry[];
	/** Price of a backend's model when it differs from the built-in table (user override). */
	priceOf?: (backend: TranslationBackend) => ModelPrice | null | undefined;
	styleOverrides?: ReadonlyMap<string, UnitRole>;
	signal?: AbortSignal;
	onProgress?: (done: number, total: number) => void;
	onEvent?: (event: PipelineEvent) => void;
}

export type PipelineEvent =
	| {
			type: 'call';
			batchKind: TranslationBatch['kind'];
			items: number;
			attempt: number;
			backend: string;
	  }
	| { type: 'retry'; reason: string; items: number }
	| { type: 'split'; items: number }
	| { type: 'refusal'; reason: string; items: number; backend: string }
	| { type: 'failed'; ids: string[]; reason: string }
	| { type: 'characters'; count: number; error?: string }
	| { type: 'start'; lines: number; batches: number }
	| {
			type: 'phase';
			phase: 'characters' | 'dialogue' | 'shorten' | 'signs' | 'review' | 'summary';
	  }
	| {
			type: 'reviewed';
			batches: number;
			lines: number;
			corrections: number;
			failed: number;
			calls: number;
	  }
	| { type: 'shortened'; lines: number; shortened: number; calls: number }
	| { type: 'scene'; summary: string };

export interface TranslateDocumentStats {
	units: number;
	unitsByRole: Partial<Record<UnitRole, number>>;
	groups: number;
	batches: number;
	calls: number;
	retries: number;
	splits: number;
	refusals: number;
	fallbackCalls: number;
	/** Items accepted despite a soft problem (changed numbers) after all retries. */
	softAccepted: number;
	/** Signs/songs left in the original language. */
	keptOriginal: number;
	/** Dialogue lines longer than two full lines after translation. */
	overLength: number;
	/** Dialogue lines over their reading-speed budget and longer than the source. */
	longLines: number;
	/** Of those, lines the shortening pass made shorter. */
	shortened: number;
	/** Flagged batches sent to the reviewer, and corrections it made. */
	reviewBatches: number;
	reviewCorrections: number;
}

/** Raw text of one file line before and after the review, to undo it. */
export interface ReviewedUnit {
	unitId: string;
	before: string;
	after: string;
}

/** What the review pass did; null when no reviewer is set. */
export interface TranslationReview {
	model: string;
	/** Flagged batches and the lines in them. */
	batches: number;
	lines: number;
	/** Batches flagged for each reason (a batch can have both). */
	reasons: Record<ReviewReason, number>;
	/** Glossary conflicts met by the translator. */
	conflicts: GlossaryConflict[];
	/** Review calls that failed or were refused. */
	failed: number;
	corrections: Array<{
		unitIds: string[];
		/** Plain texts, for display. */
		source: string;
		before: string;
		after: string;
		category: ReviewCategory;
		note: string;
	}>;
	units: ReviewedUnit[];
}

export interface TranslateDocumentResult {
	ok: boolean;
	/** Translated file text; also produced when `ok` is false, for inspection. */
	output: string;
	failure?: string;
	failedDialogue: string[];
	/** Plain translated text per unit id (for reports and evaluation). */
	unitTranslations: Map<string, string>;
	styles: StyleSummary[];
	learnedTerms: GlossaryEntry[];
	/** Character sheet used for this document (known entries plus new ones). */
	characters: CharacterEntry[];
	summaries: string[];
	/** 5–8 sentences for the next episodes; null when not asked for or the call failed. */
	episodeSummary: string | null;
	usage: TokenUsage;
	costUsd: number | null;
	servedBy: string[];
	stats: TranslateDocumentStats;
	review: TranslationReview | null;
	durationMs: number;
}

const MAX_LINE_ROUNDS = 2;

function asModelResponse(data: unknown): ModelResponse | null {
	if (!data || typeof data !== 'object') return null;
	const d = data as Partial<ModelResponse>;
	if (!Array.isArray(d.translations)) return null;
	const translations = d.translations.filter(
		(t): t is { id: string; text: string } =>
			!!t && typeof t === 'object' && typeof t.id === 'string' && typeof t.text === 'string'
	);
	const newTerms = Array.isArray(d.newTerms)
		? d.newTerms.filter((t) => t && typeof t.source === 'string' && typeof t.target === 'string')
		: [];
	return {
		translations,
		newTerms,
		sceneSummary: typeof d.sceneSummary === 'string' ? d.sceneSummary : ''
	};
}

export async function translateDocument(
	input: TranslateDocumentInput
): Promise<TranslateDocumentResult> {
	const started = Date.now();
	const { options, backend } = input;
	const requireItalian = options.targetLanguage.toLowerCase().startsWith('it');

	const doc = parseSubtitleDocument(input.text, input.format);
	const styles = classifyDocument(doc, input.styleOverrides);
	const roles = new Set<UnitRole>(['dialogue']);
	if (options.translateSigns) roles.add('sign');
	if (options.translateSongs) roles.add('song');
	const groups = buildGroups(doc, roles);
	const batches = buildBatches(groups, options);

	const stats: TranslateDocumentStats = {
		units: doc.units.length,
		unitsByRole: {},
		groups: groups.length,
		batches: batches.length,
		calls: 0,
		retries: 0,
		splits: 0,
		refusals: 0,
		fallbackCalls: 0,
		softAccepted: 0,
		keptOriginal: 0,
		overLength: 0,
		longLines: 0,
		shortened: 0,
		reviewBatches: 0,
		reviewCorrections: 0
	};
	for (const u of doc.units) stats.unitsByRole[u.role] = (stats.unitsByRole[u.role] ?? 0) + 1;

	const system = buildSystemPrompt();
	const limits = { readingSpeedCps: options.readingSpeedCps, maxLineChars: options.maxLineChars };
	let context = '';
	let characters: CharacterEntry[] = input.characters ?? [];
	let usage = emptyUsage();
	let cost: number | null = 0;
	const servedBy = new Set<string>();
	const learnedTerms: GlossaryEntry[] = [];
	const learnedKeys = new Set((input.glossary ?? []).map((g) => g.source.toLowerCase()));
	const summaries: string[] = [];
	let storySoFar = '';
	const translated = new Map<string, string>(); // group id -> token text
	const failed = new Map<string, string>(); // group id -> reason
	// For the review: groups that needed the repair ladder, and glossary
	// terms an answer rendered another way.
	const repaired = new Set<string>();
	const conflicts = new Map<string, GlossaryConflict[]>();
	const markRepaired = (items: TranslationGroup[]) => {
		for (const g of items) repaired.add(g.id);
	};

	const dialogueGroups = groups.filter((g) => g.role === 'dialogue');
	const dialogueIndex = new Map(dialogueGroups.map((g, i) => [g.id, i]));

	function account(backend: TranslationBackend, result: BackendResult) {
		usage = addUsage(usage, result.usage);
		const c = costOf(backend.config.model, result.usage, input.priceOf?.(backend) ?? undefined);
		cost = cost === null || c === null ? null : cost + c;
		servedBy.add(result.servedBy);
	}

	function mergeTerms(terms: GlossaryEntry[]) {
		for (const t of terms) {
			const key = t.source.trim().toLowerCase();
			if (!key || learnedKeys.has(key)) continue;
			learnedKeys.add(key);
			learnedTerms.push({
				source: t.source.trim(),
				target: t.target.trim(),
				kind: (['name', 'place', 'term', 'other'] as const).includes(t.kind) ? t.kind : 'other',
				note: (t.note ?? '').trim()
			});
		}
	}

	function neighbours(batchGroups: TranslationGroup[]) {
		const firstIdx = dialogueIndex.get(batchGroups[0].id);
		const lastIdx = dialogueIndex.get(batchGroups[batchGroups.length - 1].id);
		const previous: Array<{ source: string; target: string }> = [];
		const following: string[] = [];
		if (firstIdx !== undefined) {
			for (let i = Math.max(0, firstIdx - 5); i < firstIdx; i++) {
				const g = dialogueGroups[i];
				const t = translated.get(g.id);
				if (t) previous.push({ source: g.encoded.plain, target: stripTokens(t) });
			}
		}
		if (lastIdx !== undefined) {
			for (let i = lastIdx + 1; i < Math.min(dialogueGroups.length, lastIdx + 4); i++) {
				following.push(dialogueGroups[i].encoded.plain);
			}
		}
		return { previous, following };
	}

	function signHints(batchGroups: TranslationGroup[]): Map<string, string> {
		const hints = new Map<string, string>();
		if (!dialogueGroups.length) return hints;
		for (const g of batchGroups) {
			let best = dialogueGroups[0];
			let bestDist = Infinity;
			for (const d of dialogueGroups) {
				const dist =
					d.endMs < g.startMs ? g.startMs - d.endMs : d.startMs > g.endMs ? d.startMs - g.endMs : 0;
				if (dist < bestDist) {
					bestDist = dist;
					best = d;
				}
				if (d.startMs > g.endMs + 60_000) break;
			}
			if (bestDist <= 30_000) hints.set(g.id, best.encoded.plain);
		}
		return hints;
	}

	async function call(
		b: TranslationBackend,
		batch: TranslationBatch,
		attempt: number,
		feedback?: string[]
	): Promise<BackendResult> {
		input.signal?.throwIfAborted();
		const { previous, following } =
			batch.kind === 'dialogue' ? neighbours(batch.groups) : { previous: [], following: [] };
		const prompt = buildBatchPrompt({
			batch,
			targetLanguage: options.targetLanguage,
			storySoFar,
			learnedTerms,
			previous,
			following,
			signHints: batch.kind === 'sign' ? signHints(batch.groups) : undefined,
			feedback,
			limits
		});
		input.onEvent?.({
			type: 'call',
			batchKind: batch.kind,
			items: batch.groups.length,
			attempt,
			backend: b.config.model
		});
		stats.calls++;
		const result = await b.complete({
			system,
			context,
			prompt,
			schema: RESPONSE_SCHEMA as unknown as Record<string, unknown>,
			signal: input.signal
		});
		account(b, result);
		return result;
	}

	/** Translate a set of groups with the repair ladder; fills `translated`/`failed`. */
	async function run(
		kind: TranslationBatch['kind'],
		items: TranslationGroup[],
		round: number,
		feedback?: string[],
		useBackend: TranslationBackend = backend
	): Promise<ModelResponse | null> {
		const batch: TranslationBatch = { kind, groups: items };
		const result = await call(useBackend, batch, round, feedback);

		if (result.refusal) {
			stats.refusals++;
			markRepaired(items);
			input.onEvent?.({
				type: 'refusal',
				reason: result.refusal,
				items: items.length,
				backend: useBackend.config.model
			});
			if (items.length > 1) return splitAndRun(kind, items, round, useBackend);
			if (input.fallback && useBackend !== input.fallback) {
				stats.fallbackCalls++;
				return run(kind, items, 0, undefined, input.fallback);
			}
			markFailed(items, `refused: ${result.refusal}`);
			return null;
		}

		const response = asModelResponse(result.data);
		const check = response ? checkBatch(items, response.translations, requireItalian) : null;
		const batchError = !response
			? `invalid answer (finish: ${result.finishReason})`
			: check?.batchError;
		if (batchError || !check) {
			markRepaired(items);
			if (round === 0) {
				stats.retries++;
				input.onEvent?.({ type: 'retry', reason: batchError ?? 'invalid', items: items.length });
				return run(
					kind,
					items,
					1,
					check?.feedback ?? ['Return valid JSON matching the schema.'],
					useBackend
				);
			}
			if (items.length > 1) return splitAndRun(kind, items, round, useBackend);
			markFailed(items, batchError ?? 'invalid answer');
			return null;
		}

		for (const [id, text] of check.accepted) translated.set(id, text);
		const contradicting = glossaryConflicts(input.glossary ?? [], response!.newTerms);
		if (contradicting.length) {
			for (const g of items)
				conflicts.set(g.id, [...(conflicts.get(g.id) ?? []), ...contradicting]);
		}
		mergeTerms(response!.newTerms);

		if (check.rejected.size) {
			const rejectedItems = items.filter((g) => check.rejected.has(g.id));
			markRepaired(rejectedItems);
			if (round < MAX_LINE_ROUNDS) {
				stats.retries++;
				input.onEvent?.({ type: 'retry', reason: 'line problems', items: rejectedItems.length });
				await run(kind, rejectedItems, round + 1, check.feedback, useBackend);
			} else {
				// Last round: a changed number is tolerated, anything else fails.
				const byId = new Map(response!.translations.map((t) => [t.id, t.text]));
				for (const g of rejectedItems) {
					const text = byId.get(g.id);
					if (check.rejected.get(g.id) === 'numbers' && text) {
						translated.set(g.id, text);
						stats.softAccepted++;
					} else {
						markFailed([g], `line check failed: ${check.rejected.get(g.id)}`);
					}
				}
			}
		}
		return response;
	}

	async function splitAndRun(
		kind: TranslationBatch['kind'],
		items: TranslationGroup[],
		round: number,
		useBackend: TranslationBackend
	): Promise<ModelResponse | null> {
		stats.splits++;
		input.onEvent?.({ type: 'split', items: items.length });
		// Split at the largest pause in the middle half, so both parts stay usable.
		const margin = Math.max(1, Math.floor(items.length / 4));
		let at = Math.floor(items.length / 2);
		let bestGap = -Infinity;
		for (let i = margin; i <= items.length - margin; i++) {
			const gap = items[i].startMs - items[i - 1].endMs;
			if (gap > bestGap) {
				bestGap = gap;
				at = i;
			}
		}
		const first = await run(kind, items.slice(0, at), Math.max(1, round), undefined, useBackend);
		const second = await run(kind, items.slice(at), Math.max(1, round), undefined, useBackend);
		return second ?? first;
	}

	function markFailed(items: TranslationGroup[], reason: string) {
		for (const g of items) if (!translated.has(g.id)) failed.set(g.id, reason);
		input.onEvent?.({ type: 'failed', ids: items.map((g) => g.id), reason });
	}

	input.onEvent?.({ type: 'start', lines: doc.units.length, batches: batches.length });

	// Character sheet first: gender and register for the whole document.
	if (options.characterSheet && dialogueGroups.length) {
		input.onEvent?.({ type: 'phase', phase: 'characters' });
		try {
			stats.calls++;
			const sheet = await buildCharacterSheet(
				backend,
				input.title,
				groups,
				characters,
				input.signal
			);
			account(backend, sheet.result);
			characters = sheet.characters;
			input.onEvent?.({ type: 'characters', count: characters.length });
		} catch (err) {
			if (input.signal?.aborted) throw err;
			// The sheet helps but is not required: translate without it.
			input.onEvent?.({
				type: 'characters',
				count: characters.length,
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}
	context = buildContextPrompt(
		input.title,
		options,
		input.glossary ?? [],
		characters,
		input.memory
	);

	// Dialogue in order (each batch sees the story so far), then signs and songs.
	let done = 0;
	const dialogueBatches = batches.filter((b) => b.kind === 'dialogue');
	if (dialogueBatches.length) input.onEvent?.({ type: 'phase', phase: 'dialogue' });
	for (const batch of dialogueBatches) {
		const response = await run('dialogue', batch.groups, 0);
		if (response?.sceneSummary) {
			storySoFar = response.sceneSummary;
			summaries.push(response.sceneSummary);
			input.onEvent?.({ type: 'scene', summary: response.sceneSummary });
		}
		input.onProgress?.(++done, batches.length);
	}

	// Dialogue lines too long for their time on screen get one request to shorten them.
	if (options.shortenLongLines) {
		const long = findLongLines(dialogueGroups, translated, limits, options.shortenThresholdPercent);
		stats.longLines = long.length;
		if (long.length) {
			input.onEvent?.({ type: 'phase', phase: 'shorten' });
			let calls = 0;
			for (let i = 0; i < long.length; i += SHORTEN_BATCH) {
				const chunk = long.slice(i, i + SHORTEN_BATCH);
				try {
					input.signal?.throwIfAborted();
					stats.calls++;
					calls++;
					const result = await backend.complete({
						system,
						context,
						prompt: buildShortenPrompt(chunk, options.targetLanguage),
						schema: SHORTEN_SCHEMA as unknown as Record<string, unknown>,
						signal: input.signal
					});
					account(backend, result);
					if (!result.refusal) {
						stats.shortened += applyShortened(chunk, result.data, translated, requireItalian);
					}
				} catch (err) {
					if (input.signal?.aborted) throw err;
					// Shortening is a refinement: on failure the first translation stays.
				}
			}
			input.onEvent?.({
				type: 'shortened',
				lines: long.length,
				shortened: stats.shortened,
				calls
			});
		}
	}

	const others = batches.filter((b) => b.kind !== 'dialogue');
	if (others.length) input.onEvent?.({ type: 'phase', phase: 'signs' });
	const queue = [...others];
	await Promise.all(
		Array.from({ length: Math.max(1, Math.min(options.concurrency, queue.length)) }, async () => {
			for (let b = queue.shift(); b; b = queue.shift()) {
				await run(b.kind, b.groups, 0);
				input.onProgress?.(++done, batches.length);
			}
		})
	);

	// Review (§ 7.10): a stronger model reads again the flagged batches.
	let reviewCorrections: ReviewCorrection[] = [];
	let review: TranslationReview | null = null;
	if (input.reviewer) {
		const reviewer = input.reviewer;
		const flagged = findFlaggedBatches(batches, repaired, conflicts);
		let reviewCalls = 0;
		let reviewFailed = 0;
		let reviewLines = 0;
		if (flagged.length) input.onEvent?.({ type: 'phase', phase: 'review' });
		for (const item of flagged) {
			const items = item.batch.groups.filter((g) => translated.has(g.id));
			if (!items.length) continue;
			reviewLines += items.length;
			const { previous, following } =
				item.batch.kind === 'dialogue'
					? neighbours(item.batch.groups)
					: { previous: [], following: [] };
			try {
				input.signal?.throwIfAborted();
				stats.calls++;
				reviewCalls++;
				const result = await reviewer.complete({
					system,
					context,
					prompt: buildReviewPrompt({
						flagged: item,
						translated,
						targetLanguage: options.targetLanguage,
						limits,
						thresholdPercent: options.shortenThresholdPercent,
						previous,
						following
					}),
					schema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
					signal: input.signal
				});
				account(reviewer, result);
				if (result.refusal) {
					reviewFailed++;
					continue;
				}
				reviewCorrections = reviewCorrections.concat(
					applyReview(
						items,
						result.data,
						translated,
						requireItalian,
						limits,
						options.shortenThresholdPercent
					)
				);
			} catch (err) {
				if (input.signal?.aborted) throw err;
				// The review is a refinement: on failure the batch stays as it was.
				reviewFailed++;
			}
		}
		stats.reviewBatches = flagged.length;
		stats.reviewCorrections = reviewCorrections.length;
		if (flagged.length) {
			input.onEvent?.({
				type: 'reviewed',
				batches: flagged.length,
				lines: reviewLines,
				corrections: reviewCorrections.length,
				failed: reviewFailed,
				calls: reviewCalls
			});
		}
		const uniqueConflicts = new Map<string, GlossaryConflict>();
		for (const list of conflicts.values()) {
			for (const c of list) uniqueConflicts.set(c.source.toLowerCase(), c);
		}
		review = {
			model: reviewer.config.model,
			batches: flagged.length,
			lines: reviewLines,
			reasons: {
				repaired: flagged.filter((f) => f.reasons.includes('repaired')).length,
				glossary: flagged.filter((f) => f.reasons.includes('glossary')).length
			},
			conflicts: [...uniqueConflicts.values()],
			failed: reviewFailed,
			corrections: [],
			units: []
		};
	}

	// Assemble: re-wrap dialogue, restore markup per unit, write back.
	const isAss = doc.format === 'ass' || doc.format === 'ssa';
	const unitById = new Map(doc.units.map((u) => [u.id, u]));
	const texts = new Map<string, string>();
	const unitTranslations = new Map<string, string>();
	const failedDialogue: string[] = [];

	/** A group's translation as written in the file: wrapped, markup back per unit. */
	function render(g: TranslationGroup, translation: string) {
		let text = translation;
		if (g.role === 'dialogue') {
			const force = g.encoded.hadBreak && stripTokens(text).length > 30;
			if (!isAss || g.encoded.hadBreak) {
				text = wrapDialogue(text, isAss ? '\\N' : '\n', force, options.maxLineChars);
			}
		}
		const units = new Map<string, string>();
		for (const unitId of g.unitIds) {
			const unit = unitById.get(unitId)!;
			const ownEncoding = encodeUnitText(unit.rawText, unit.role, doc.format);
			units.set(unitId, decodeUnitText(ownEncoding, text));
		}
		return { text, plain: stripTokens(text.replace(/\\N|\n/g, ' ')), units };
	}

	const groupById = new Map(groups.map((g) => [g.id, g]));
	for (const g of groups) {
		const translation = translated.get(g.id);
		if (translation === undefined) {
			if (g.role === 'dialogue') failedDialogue.push(...g.unitIds);
			else stats.keptOriginal += g.unitIds.length;
			continue;
		}
		const rendered = render(g, translation);
		if (g.role === 'dialogue' && stripTokens(rendered.text).length > options.maxLineChars * 2) {
			stats.overLength++;
		}
		for (const [unitId, raw] of rendered.units) {
			texts.set(unitId, raw);
			unitTranslations.set(unitId, rendered.plain);
		}
	}

	if (review) {
		for (const c of reviewCorrections) {
			const g = groupById.get(c.groupId)!;
			const before = render(g, c.before);
			const after = render(g, translated.get(g.id)!);
			review.corrections.push({
				unitIds: g.unitIds,
				source: g.encoded.plain,
				before: before.plain,
				after: after.plain,
				category: c.category,
				note: c.note
			});
			for (const unitId of g.unitIds) {
				review.units.push({
					unitId,
					before: before.units.get(unitId)!,
					after: texts.get(unitId)!
				});
			}
		}
	}

	const ok = failedDialogue.length === 0;
	const firstFailure = [...failed.values()][0];

	// Episode summary for the next episodes, only for a usable translation.
	let episodeSummary: string | null = null;
	if (ok && input.summarizeEpisode && summaries.length) {
		input.onEvent?.({ type: 'phase', phase: 'summary' });
		try {
			stats.calls++;
			const answer = await summarizeEpisode(backend, input.title, summaries, input.signal);
			account(backend, answer.result);
			episodeSummary = answer.summary || null;
		} catch (err) {
			if (input.signal?.aborted) throw err;
			// The summary helps the next episodes but is not required.
		}
	}
	return {
		ok,
		output: recomposeDocument(doc, texts),
		failure: ok
			? undefined
			: `${failedDialogue.length} dialogue line(s) not translated (${firstFailure ?? 'unknown'})`,
		failedDialogue,
		unitTranslations,
		styles,
		learnedTerms,
		characters,
		summaries,
		episodeSummary,
		usage,
		costUsd: cost,
		servedBy: [...servedBy],
		stats,
		review,
		durationMs: Date.now() - started
	};
}
