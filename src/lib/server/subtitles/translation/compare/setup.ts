/**
 * Preparing a "Compare models" test (plan § 9.4): which library titles can be
 * test titles, which judges to suggest, checking a request against the
 * database, and the cost estimate shown before the user confirms.
 */

import { stat } from 'node:fs/promises';
import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, languageProfiles, movies, series, subtitles } from '#lib/server/db/schema.js';
import {
	COMPARISON_LIMITS,
	comparisonModelLabel,
	suggestJudges,
	type ComparisonEstimate,
	type ComparisonInput,
	type ComparisonModel,
	type ComparisonModelInput,
	type ComparisonSettings,
	type ComparisonSetup,
	type ComparisonTitle,
	type ComparisonTitleCandidate
} from '#lib/shared/subtitle-translation-compare.js';
import type { TranslationBackendKind } from '#lib/types/subtitle-translation.js';
import { resolveStoredSubtitlePaths } from '../../subtitle-paths.js';
import type { BackendKind, EffortLevel } from '../backends/types.js';
import { estimateTranslation } from '../estimate.js';
import { costOf, MODEL_PRICES, type ModelPrice } from '../pricing.js';
import {
	getBackendRow,
	listBackends,
	priceFor,
	redactBackend,
	updateBackendRow,
	type TranslationBackendRow
} from '../service/backends-store.js';
import { subtitleTranslationJobService } from '../service/jobs.js';
import { getTranslationSettings, translationOptionsFor } from '../service/settings.js';
import { baseLanguage, loadSourceById, sourceLanguageOrder } from '../service/source.js';

const TRANSLATABLE = new Set(['srt', 'ass', 'ssa', 'vtt']);

export class ComparisonInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ComparisonInputError';
	}
}

/** Price of a model on a backend: the backend's own override only applies to its saved model. */
export function priceForModel(row: TranslationBackendRow, model: string): ModelPrice | null {
	return model === row.model ? priceFor(row) : (MODEL_PRICES[model] ?? null);
}

// ---------------------------------------------------------------------------
// Title candidates

type SubtitleRow = typeof subtitles.$inferSelect;

interface OwnerInfo {
	label: string;
	originalLanguage: string | null;
	/** Groups episodes of a series, so suggestions come from different shows. */
	group: string;
}

function ownerKey(row: { movieId: string | null; episodeId: string | null }): string {
	return row.movieId ? `m:${row.movieId}` : `e:${row.episodeId}`;
}

function episodeLabel(title: string, season: number, episode: number): string {
	return `${title} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

function loadOwners(rows: SubtitleRow[]): Map<string, OwnerInfo> {
	const owners = new Map<string, OwnerInfo>();
	const movieIds = [...new Set(rows.map((r) => r.movieId).filter((v): v is string => !!v))];
	const episodeIds = [...new Set(rows.map((r) => r.episodeId).filter((v): v is string => !!v))];
	for (let i = 0; i < movieIds.length; i += 500) {
		for (const m of db
			.select({
				id: movies.id,
				title: movies.title,
				year: movies.year,
				originalLanguage: movies.originalLanguage
			})
			.from(movies)
			.where(inArray(movies.id, movieIds.slice(i, i + 500)))
			.all()) {
			owners.set(`m:${m.id}`, {
				label: m.year ? `${m.title} (${m.year})` : m.title,
				originalLanguage: m.originalLanguage ?? null,
				group: `m:${m.id}`
			});
		}
	}
	for (let i = 0; i < episodeIds.length; i += 500) {
		for (const e of db
			.select({
				id: episodes.id,
				season: episodes.seasonNumber,
				episode: episodes.episodeNumber,
				seriesId: series.id,
				title: series.title,
				originalLanguage: series.originalLanguage
			})
			.from(episodes)
			.innerJoin(series, eq(series.id, episodes.seriesId))
			.where(inArray(episodes.id, episodeIds.slice(i, i + 500)))
			.all()) {
			owners.set(`e:${e.id}`, {
				label: episodeLabel(e.title, e.season, e.episode),
				originalLanguage: e.originalLanguage ?? null,
				group: `s:${e.seriesId}`
			});
		}
	}
	return owners;
}

function formatRank(format: string): number {
	return format === 'ass' || format === 'ssa' ? 0 : 1;
}

type RawCandidate = ComparisonTitleCandidate & { group: string };

/**
 * Library titles with a usable source subtitle for the target language, best
 * source first; the human target subtitle, when there is one, is the
 * reference. Only files that exist count.
 */
export async function listTitleCandidates(options: {
	targetLanguage: string;
	query?: string;
	limit?: number;
}): Promise<RawCandidate[]> {
	const target = baseLanguage(options.targetLanguage);
	const settings = getTranslationSettings();
	const rows: SubtitleRow[] = db
		.select()
		.from(subtitles)
		.all()
		.filter(
			(r) =>
				TRANSLATABLE.has(r.format) &&
				!r.isForced &&
				r.origin !== 'ai_translation' &&
				(r.movieId || r.episodeId)
		);

	const byOwner = new Map<string, SubtitleRow[]>();
	for (const r of rows) {
		const key = ownerKey(r);
		const list = byOwner.get(key);
		if (list) list.push(r);
		else byOwner.set(key, [r]);
	}
	const owners = loadOwners(rows);
	const query = options.query?.trim().toLowerCase();

	const raw: RawCandidate[] = [];
	for (const [key, list] of byOwner) {
		const owner = owners.get(key);
		if (!owner) continue;
		if (query && !owner.label.toLowerCase().includes(query)) continue;
		const order = sourceLanguageOrder(settings.sourceLanguages, owner.originalLanguage, target);
		const sources = list
			.filter((r) => {
				const lang = baseLanguage(r.language);
				return lang !== target && order.includes(lang);
			})
			.sort(
				(a, b) =>
					order.indexOf(baseLanguage(a.language)) - order.indexOf(baseLanguage(b.language)) ||
					formatRank(a.format) - formatRank(b.format) ||
					Number(a.isHearingImpaired) - Number(b.isHearingImpaired)
			);
		if (!sources.length) continue;
		const reference = list
			.filter((r) => baseLanguage(r.language) === target)
			.sort(
				(a, b) =>
					Number(a.isHearingImpaired) - Number(b.isHearingImpaired) ||
					formatRank(a.format) - formatRank(b.format)
			)[0];
		const source = sources[0];
		raw.push({
			movieId: source.movieId ?? null,
			episodeId: source.episodeId ?? null,
			label: owner.label,
			sourceSubtitleId: source.id,
			sourceLanguage: source.language,
			sourceFormat: source.format,
			referenceSubtitleId: reference?.id ?? null,
			referenceFormat: reference?.format ?? null,
			group: owner.group
		});
	}

	// Titles with a reference first, then by name.
	raw.sort(
		(a, b) =>
			Number(!a.referenceSubtitleId) - Number(!b.referenceSubtitleId) ||
			a.label.localeCompare(b.label)
	);
	const limit = options.limit ?? 50;
	const rowsById = new Map(rows.map((r) => [r.id, r]));
	const checked: RawCandidate[] = [];
	for (let i = 0; i < raw.length && checked.length < limit; i += limit) {
		const slice = raw.slice(i, i + limit);
		const paths = await resolveStoredSubtitlePaths(
			slice
				.flatMap((c) => [c.sourceSubtitleId, c.referenceSubtitleId])
				.map((id) => (id ? rowsById.get(id) : undefined))
				.filter((r): r is SubtitleRow => !!r)
		);
		for (const c of slice) {
			if (!(await fileExists(paths.get(c.sourceSubtitleId)))) continue;
			if (c.referenceSubtitleId && !(await fileExists(paths.get(c.referenceSubtitleId)))) {
				c.referenceSubtitleId = null;
				c.referenceFormat = null;
			}
			checked.push(c);
			if (checked.length >= limit) break;
		}
	}
	return checked;
}

async function fileExists(path: string | null | undefined): Promise<boolean> {
	if (!path) return false;
	try {
		const info = await stat(path);
		return info.isFile() && info.size > 0;
	} catch {
		return false;
	}
}

/**
 * Up to three test titles like the phase 0 test bench: with a human
 * reference, from different shows, mixing ASS and SRT.
 */
export function suggestTitles(
	candidates: RawCandidate[],
	count: number = COMPARISON_LIMITS.maxTitles
): ComparisonTitleCandidate[] {
	const withRef = candidates.filter((c) => c.referenceSubtitleId);
	const pool = withRef.length ? withRef : candidates;
	const picked: RawCandidate[] = [];
	const groups = new Set<string>();
	const take = (wantAss: boolean | null) => {
		const next = pool.find(
			(c) =>
				!picked.includes(c) &&
				!groups.has(c.group) &&
				(wantAss === null || (formatRank(c.sourceFormat) === 0) === wantAss)
		);
		if (next) {
			picked.push(next);
			groups.add(next.group);
		}
	};
	take(true);
	take(false);
	while (picked.length < count) {
		const before = picked.length;
		take(null);
		if (picked.length === before) break;
	}
	return picked.slice(0, count).map(({ group: _group, ...c }) => c);
}

// ---------------------------------------------------------------------------
// Target languages and setup

/** Target languages of the language profiles, the most used first. */
export function targetLanguages(): string[] {
	const counts = new Map<string, number>();
	for (const profile of db
		.select({ subtitles: languageProfiles.subtitles, allow: languageProfiles.allowAiTranslation })
		.from(languageProfiles)
		.all()) {
		for (const req of profile.subtitles ?? []) {
			const lang = baseLanguage(req.tag);
			if (!lang) continue;
			counts.set(lang, (counts.get(lang) ?? 0) + (profile.allow ? 2 : 1));
		}
	}
	return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([lang]) => lang);
}

const MODEL_PREFIXES: Array<[TranslationBackendKind, string]> = [
	['anthropic', 'claude-'],
	['openai', 'gpt-'],
	['google', 'gemini-']
];

/** Priced models by service. */
export function knownModels(): Partial<Record<TranslationBackendKind, string[]>> {
	const out: Partial<Record<TranslationBackendKind, string[]>> = {};
	for (const model of Object.keys(MODEL_PRICES)) {
		const kind = MODEL_PREFIXES.find(([, prefix]) => model.startsWith(prefix))?.[0];
		if (kind) (out[kind] ??= []).push(model);
	}
	return out;
}

export async function comparisonSetup(targetLanguage?: string): Promise<ComparisonSetup> {
	const languages = targetLanguages();
	const target = baseLanguage(targetLanguage) || languages[0] || 'en';
	const backends = listBackends();
	// The client mirror types `kind` as the union; the row stores a plain string.
	const views = backends.map(redactBackend) as unknown as ComparisonSetup['backends'];
	const candidates = await listTitleCandidates({ targetLanguage: target, limit: 60 });
	const contestants = views.filter((b) => b.enabled && b.apiKey);
	return {
		backends: views,
		targetLanguage: target,
		targetLanguages: languages.includes(target) ? languages : [target, ...languages],
		suggestedTitles: suggestTitles(candidates),
		knownModels: knownModels(),
		suggestedJudges: suggestJudges(
			views,
			contestants.map((b) => b.kind)
		)
	};
}

// ---------------------------------------------------------------------------
// Request → settings

function resolveModel(input: ComparisonModelInput, key: string, role: string): ComparisonModel {
	const row = getBackendRow(input.backendId);
	if (!row) throw new ComparisonInputError(`The ${role} backend no longer exists`);
	if (!row.apiKey) throw new ComparisonInputError(`"${row.name}" has no API key`);
	const model = input.model?.trim() || row.model;
	const effort =
		input.effort === undefined ? (row.settings?.effort ?? null) : (input.effort ?? null);
	return {
		key,
		backendId: row.id,
		backendName: row.name,
		kind: row.kind as TranslationBackendKind,
		model,
		effort
	};
}

function clampInt(value: number | undefined, fallback: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.max(0, Math.min(max, Math.round(value)));
}

/** Check a request against the database and turn it into the stored settings. */
export async function resolveComparison(input: ComparisonInput): Promise<ComparisonSettings> {
	const target = baseLanguage(input.targetLanguage);
	if (!target) throw new ComparisonInputError('Choose a target language');
	const { minContestants, maxContestants, minTitles, maxTitles, maxJudges } = COMPARISON_LIMITS;
	if (input.contestants.length < minContestants || input.contestants.length > maxContestants) {
		throw new ComparisonInputError(`Choose between ${minContestants} and ${maxContestants} models`);
	}
	if (input.titles.length < minTitles || input.titles.length > maxTitles) {
		throw new ComparisonInputError(`Choose between ${minTitles} and ${maxTitles} titles`);
	}
	if (input.judges.length < 1 || input.judges.length > maxJudges) {
		throw new ComparisonInputError(`Choose one or ${maxJudges} judges`);
	}

	const contestants = input.contestants.map((c, i) => resolveModel(c, `c${i + 1}`, 'model'));
	const seen = new Set<string>();
	for (const c of contestants) {
		const id = `${c.backendId}|${c.model}|${c.effort ?? ''}`;
		if (seen.has(id)) {
			throw new ComparisonInputError(`${comparisonModelLabel(c)} is in the list twice`);
		}
		seen.add(id);
	}
	const judges = input.judges.map((j, i) => resolveModel(j, `j${i + 1}`, 'judge'));

	const titles: ComparisonTitle[] = [];
	const owners = new Set<string>();
	for (const [i, t] of input.titles.entries()) {
		const row = db.select().from(subtitles).where(eq(subtitles.id, t.sourceSubtitleId)).get();
		if (!row || !TRANSLATABLE.has(row.format)) {
			throw new ComparisonInputError('A test title has no usable source subtitle');
		}
		if (baseLanguage(row.language) === target) {
			throw new ComparisonInputError('A source subtitle is already in the target language');
		}
		const owner = ownerKey({ movieId: row.movieId ?? null, episodeId: row.episodeId ?? null });
		if (owners.has(owner)) throw new ComparisonInputError('The same title is chosen twice');
		owners.add(owner);
		let referenceSubtitleId: string | null = null;
		if (t.referenceSubtitleId) {
			const ref = db.select().from(subtitles).where(eq(subtitles.id, t.referenceSubtitleId)).get();
			if (
				ref &&
				TRANSLATABLE.has(ref.format) &&
				baseLanguage(ref.language) === target &&
				ownerKey({ movieId: ref.movieId ?? null, episodeId: ref.episodeId ?? null }) === owner
			) {
				referenceSubtitleId = ref.id;
			}
		}
		const info = loadOwners([row]).get(owner);
		titles.push({
			key: `t${i + 1}`,
			movieId: row.movieId ?? null,
			episodeId: row.episodeId ?? null,
			label: info?.label ?? row.id,
			sourceSubtitleId: row.id,
			sourceLanguage: row.language,
			sourceFormat: row.format,
			referenceSubtitleId
		});
	}

	const pricesChecked = new Set<string>();
	for (const m of [...contestants, ...judges]) {
		const row = getBackendRow(m.backendId)!;
		const price = priceForModel(row, m.model);
		if (price) pricesChecked.add(price.checked);
	}

	return {
		targetLanguage: target,
		titles,
		contestants,
		judges,
		dialogueLines: clampInt(
			input.dialogueLines,
			COMPARISON_LIMITS.defaultDialogueLines,
			COMPARISON_LIMITS.maxDialogueLines
		),
		signLines: clampInt(
			input.signLines,
			COMPARISON_LIMITS.defaultSignLines,
			COMPARISON_LIMITS.maxSignLines
		),
		pricesChecked: [...pricesChecked].sort(),
		capUsd: null
	};
}

// ---------------------------------------------------------------------------
// Estimate

/** Rough token counts of judging, per judged line (prompt and JSON answer). */
const JUDGE_INPUT_TOKENS_PER_LINE = 140;
const JUDGE_INPUT_TOKENS_PER_CANDIDATE = 35;
const JUDGE_BATCH_OVERHEAD_TOKENS = 700;
const JUDGE_OUTPUT_TOKENS_PER_CANDIDATE = 45;

export async function estimateComparison(
	settings: ComparisonSettings
): Promise<ComparisonEstimate> {
	const translationSettings = getTranslationSettings();
	const sources = await Promise.all(
		settings.titles.map(async (t) => ({
			title: t,
			source: await loadSourceById(t.sourceSubtitleId)
		}))
	);
	const missing = sources.filter((s) => !s.source);
	if (missing.length) {
		throw new ComparisonInputError(
			`The source subtitle file of ${missing.map((m) => m.title.label).join(', ')} cannot be read`
		);
	}

	const unknownPrices = new Set<string>();
	const contestants = settings.contestants.map((c) => {
		const row = getBackendRow(c.backendId)!;
		const price = priceForModel(row, c.model);
		let total: number | null = 0;
		for (const { title, source } of sources) {
			const estimate = estimateTranslation({
				text: source!.text,
				format: source!.candidate.format,
				options: translationOptionsFor(
					translationSettings,
					title.sourceLanguage,
					settings.targetLanguage
				),
				model: c.model,
				kind: c.kind as BackendKind,
				price
			});
			if (estimate.costUsd === null) total = null;
			else if (total !== null) total += estimate.costUsd;
		}
		if (total === null) unknownPrices.add(c.model);
		return { key: c.key, label: comparisonModelLabel(c), costUsd: total };
	});

	const lines = settings.titles.length * (settings.dialogueLines + settings.signLines);
	const batches = Math.ceil(lines / 8);
	const candidates = settings.contestants.length;
	const judges = settings.judges.map((j) => {
		const row = getBackendRow(j.backendId)!;
		const price = priceForModel(row, j.model);
		const cost = costOf(
			j.model,
			{
				inputTokens:
					lines * (JUDGE_INPUT_TOKENS_PER_LINE + candidates * JUDGE_INPUT_TOKENS_PER_CANDIDATE) +
					batches * JUDGE_BATCH_OVERHEAD_TOKENS,
				outputTokens: lines * candidates * JUDGE_OUTPUT_TOKENS_PER_CANDIDATE,
				cachedInputTokens: 0,
				cacheWriteTokens: 0,
				reasoningTokens: 0
			},
			price ?? undefined
		);
		if (cost === null) unknownPrices.add(j.model);
		return { key: j.key, label: comparisonModelLabel(j), costUsd: cost };
	});

	const known = [...contestants, ...judges].map((e) => e.costUsd);
	const totalUsd = known.every((c) => c === null)
		? null
		: known.reduce<number>((sum, c) => sum + (c ?? 0), 0);
	const monthSpendUsd = subtitleTranslationJobService.monthSpendUsd();
	const budget = translationSettings.monthlyBudgetUsd;
	return {
		contestants,
		judges,
		totalUsd,
		unknownPrices: [...unknownPrices],
		pricesChecked: settings.pricesChecked,
		monthSpendUsd,
		monthlyBudgetUsd: budget,
		overBudget: budget !== null && totalUsd !== null && monthSpendUsd + totalUsd > budget,
		titlesWithoutReference: settings.titles
			.filter((t) => !t.referenceSubtitleId)
			.map((t) => t.label)
	};
}

/**
 * Where spending stops: twice the estimate (at least $0.25 more), and never
 * past the monthly budget. Null when neither is known.
 */
export function spendingCap(estimate: ComparisonEstimate): number | null {
	const fromEstimate =
		estimate.totalUsd === null ? null : Math.max(estimate.totalUsd * 2, estimate.totalUsd + 0.25);
	const fromBudget =
		estimate.monthlyBudgetUsd === null
			? null
			: Math.max(0, estimate.monthlyBudgetUsd - estimate.monthSpendUsd);
	if (fromEstimate === null) return fromBudget;
	if (fromBudget === null) return fromEstimate;
	return Math.min(fromEstimate, fromBudget);
}

// ---------------------------------------------------------------------------
// "Use as default"

/**
 * Make a contestant's backend the one that translates: first in the order,
 * enabled, with the test's model and effort. The others keep their order
 * behind it, so the old first becomes the fallback.
 */
export function useContestantAsDefault(model: ComparisonModel): TranslationBackendRow {
	const row = getBackendRow(model.backendId);
	if (!row) throw new ComparisonInputError('That backend no longer exists');
	const others = listBackends().filter((b) => b.id !== row.id);
	const settings = { ...(row.settings ?? {}) };
	if (model.effort) settings.effort = model.effort as EffortLevel;
	else delete settings.effort;
	// A price override belongs to the old model.
	if (model.model !== row.model) delete settings.prices;
	const updated = updateBackendRow(row.id, {
		enabled: true,
		priority: 10,
		model: model.model,
		settings: Object.keys(settings).length ? settings : null
	});
	others.forEach((b, i) => updateBackendRow(b.id, { priority: 20 + i * 10 }));
	return updated!;
}
