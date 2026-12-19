#!/usr/bin/env npx tsx
/**
 * Subtitle AI translation: quality/cost measurement (phase 0).
 *
 * Translates English subtitles that already have a human Italian version,
 * then compares models: structure checks, chrF against the human file, a
 * blind LLM judge on sampled lines, cost and time.
 *
 * Usage:
 *   npx tsx scripts/subtitle-translation-eval.ts translate --sample s.json --out dir \
 *       --configs haiku,luna --items 0,1 [--budget 12] [--parallel 6] [--env path/to/.env]
 *   npx tsx scripts/subtitle-translation-eval.ts judge --sample s.json --out dir \
 *       [--judges opus,sol] [--lines 20] [--signs 6] [--budget 12]
 *   npx tsx scripts/subtitle-translation-eval.ts report --sample s.json --out dir
 *
 * API keys are read from the env file (ANTHROPIC, OPENAI, GEMINI, or the
 * usual *_API_KEY names) and never printed.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { decodeSubtitleText } from '../src/lib/server/subtitles/encoding.js';
import { createBackend } from '../src/lib/server/subtitles/translation/backends/index.js';
import type {
	BackendConfig,
	BackendRequest,
	BackendResult,
	TranslationBackend
} from '../src/lib/server/subtitles/translation/backends/types.js';
import { classifyDocument } from '../src/lib/server/subtitles/translation/classify.js';
import {
	assTextOffset,
	parseSubtitleDocument
} from '../src/lib/server/subtitles/translation/document.js';
import { encodeUnitText } from '../src/lib/server/subtitles/translation/markup.js';
import { translateDocument } from '../src/lib/server/subtitles/translation/pipeline.js';
import { costOf } from '../src/lib/server/subtitles/translation/pricing.js';
import {
	DEFAULT_TRANSLATION_OPTIONS,
	type SubtitleDocument,
	type TitleContext,
	type TranslatableFormat
} from '../src/lib/server/subtitles/translation/types.js';

// ---------------------------------------------------------------------------
// Arguments, keys, configs

const [command, ...rest] = process.argv.slice(2);
const args = new Map<string, string>();
for (let i = 0; i < rest.length; i++) {
	if (rest[i].startsWith('--')) {
		const next = rest[i + 1];
		if (next === undefined || next.startsWith('--')) args.set(rest[i].slice(2), 'true');
		else args.set(rest[i].slice(2), rest[++i]);
	}
}
const arg = (name: string, fallback?: string) => args.get(name) ?? fallback;

function loadKeys(path: string): Record<'anthropic' | 'openai' | 'google', string | undefined> {
	const env: Record<string, string> = {};
	if (existsSync(path)) {
		for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
			const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
			if (!m) continue;
			env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
		}
	}
	const pick = (...names: string[]) => names.map((n) => env[n] ?? process.env[n]).find(Boolean);
	return {
		anthropic: pick('ANTHROPIC', 'ANTHROPIC_API_KEY'),
		openai: pick('OPENAI', 'OPENAI_API_KEY'),
		google: pick('GEMINI', 'GEMINI_API_KEY', 'GOOGLE_API_KEY')
	};
}

type Provider = 'anthropic' | 'openai' | 'google';
interface EvalConfig {
	name: string;
	provider: Provider;
	model: string;
	effort?: BackendConfig['effort'];
}

const CONFIGS: EvalConfig[] = [
	{ name: 'haiku', provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'low' },
	{ name: 'sonnet', provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'low' },
	{ name: 'opus', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'low' },
	{ name: 'luna', provider: 'openai', model: 'gpt-6-luna', effort: 'low' },
	{ name: 'terra', provider: 'openai', model: 'gpt-6.1-terra', effort: 'low' },
	{ name: 'sol', provider: 'openai', model: 'gpt-6.2-sol', effort: 'low' },
	{ name: 'astra', provider: 'openai', model: 'gpt-6.3-astra', effort: 'low' },
	{ name: 'flashlite', provider: 'google', model: 'gemini-3.1-flash-lite', effort: 'low' },
	{ name: 'hydrogen', provider: 'google', model: 'gemini-4-hydrogen', effort: 'low' },
	{ name: 'carbon', provider: 'google', model: 'gemini-4-carbon', effort: 'low' }
];

const keys = loadKeys(arg('env', '.env')!);

function backendFor(config: EvalConfig): TranslationBackend {
	const apiKey = keys[config.provider];
	if (!apiKey) throw new Error(`no API key for ${config.provider}`);
	return createBackend({
		kind: config.provider,
		apiKey,
		model: config.model,
		effort: config.effort,
		label: config.name
	});
}

// ---------------------------------------------------------------------------
// Spending ledger: every call adds its cost; past the cap, calls throw.

const outDir = arg('out', '/tmp/subtitle-eval')!;
mkdirSync(outDir, { recursive: true });
const ledgerPath = join(outDir, 'ledger.json');
const budget = Number(arg('budget', '12'));
const ledger: { totalUsd: number; byConfig: Record<string, number>; calls: number } = existsSync(
	ledgerPath
)
	? JSON.parse(readFileSync(ledgerPath, 'utf8'))
	: { totalUsd: 0, byConfig: {}, calls: 0 };

class BudgetExceeded extends Error {
	override name = 'BudgetExceeded';
}

function metered(inner: TranslationBackend, bucket: string): TranslationBackend {
	return {
		config: inner.config,
		async complete(request: BackendRequest): Promise<BackendResult> {
			if (ledger.totalUsd >= budget) {
				throw new BudgetExceeded(`budget of $${budget} reached ($${ledger.totalUsd.toFixed(2)})`);
			}
			const result = await inner.complete(request);
			const cost = costOf(inner.config.model, result.usage) ?? 0;
			ledger.totalUsd += cost;
			ledger.byConfig[bucket] = (ledger.byConfig[bucket] ?? 0) + cost;
			ledger.calls++;
			writeFileSync(ledgerPath, JSON.stringify(ledger, null, 1));
			return result;
		}
	};
}

// ---------------------------------------------------------------------------
// Sample

interface SampleItem {
	title: string;
	season: number | null;
	episode: number | null;
	isMovie: boolean;
	en: string;
	it: string;
	seriesTitle?: string;
	originalTitle?: string | null;
	year?: number | null;
	overview?: string | null;
	genres?: string | string[] | null;
	episodeTitle?: string | null;
	episodeOverview?: string | null;
}

const sample: SampleItem[] = JSON.parse(readFileSync(arg('sample', 'sample.json')!, 'utf8'));

function formatOf(path: string): TranslatableFormat {
	const ext = extname(path).slice(1).toLowerCase();
	if (ext === 'ass' || ext === 'ssa' || ext === 'srt' || ext === 'vtt') return ext;
	throw new Error(`unsupported subtitle file: ${path}`);
}

function readSubtitle(path: string): string {
	return decodeSubtitleText(readFileSync(path)).text;
}

function titleContext(item: SampleItem): TitleContext {
	let genres: string[] = [];
	if (Array.isArray(item.genres)) genres = item.genres;
	else if (typeof item.genres === 'string') {
		try {
			genres = JSON.parse(item.genres);
		} catch {
			genres = [item.genres];
		}
	}
	return {
		title: item.seriesTitle ?? item.title,
		originalTitle: item.originalTitle,
		year: item.year,
		genres,
		overview: item.overview,
		season: item.isMovie ? null : item.season,
		episode: item.isMovie ? null : item.episode,
		episodeTitle: item.episodeTitle,
		episodeOverview: item.episodeOverview
	};
}

function itemLabel(i: number): string {
	const it = sample[i];
	return it.isMovie ? `${i}:${it.title}` : `${i}:${it.title} S${it.season}E${it.episode}`;
}

function parsed(path: string): SubtitleDocument {
	const doc = parseSubtitleDocument(readSubtitle(path), formatOf(path));
	classifyDocument(doc);
	return doc;
}

function plainOf(
	doc: SubtitleDocument,
	rawText: string,
	role: Parameters<typeof encodeUnitText>[1]
) {
	return encodeUnitText(rawText, role, doc.format).plain;
}

// ---------------------------------------------------------------------------
// Structure check: only the text of translated lines may change.

function structureProblems(source: SubtitleDocument, outputText: string): string[] {
	const problems: string[] = [];
	const out = parseSubtitleDocument(outputText, source.format);
	if (out.units.length !== source.units.length) {
		problems.push(`unit count ${out.units.length} != ${source.units.length}`);
		return problems;
	}
	for (let i = 0; i < source.units.length; i++) {
		const a = source.units[i];
		const b = out.units[i];
		if (a.startMs !== b.startMs || a.endMs !== b.endMs || a.style !== b.style) {
			problems.push(`unit ${a.id}: timing/style changed`);
			if (problems.length > 5) break;
		}
	}
	if (source.format === 'ass' || source.format === 'ssa') {
		if (out.lines.length !== source.lines.length) {
			problems.push(`line count ${out.lines.length} != ${source.lines.length}`);
		} else {
			const unitLines = new Set(source.units.map((u) => u.lineIndex));
			const fields = source.assFieldsBeforeText ?? 9;
			for (let i = 0; i < source.lines.length; i++) {
				const a = source.lines[i];
				const b = out.lines[i];
				const same = unitLines.has(i)
					? a.slice(0, assTextOffset(a, fields)) === b.slice(0, assTextOffset(b, fields))
					: a === b;
				if (!same) {
					problems.push(`line ${i + 1} changed outside the text field`);
					if (problems.length > 5) break;
				}
			}
		}
	}
	return problems;
}

// ---------------------------------------------------------------------------
// translate

interface RunRecord {
	config: string;
	model: string;
	item: number;
	label: string;
	ok: boolean;
	failure?: string;
	error?: string;
	structure: string[];
	stats: unknown;
	usage: unknown;
	costUsd: number | null;
	durationMs: number;
	servedBy: string[];
	styles: unknown;
	learnedTerms: unknown;
	characters?: unknown;
	summaries: string[];
	units: Array<{
		id: string;
		role: string;
		style: string;
		startMs: number;
		endMs: number;
		source: string;
		translation: string | null;
	}>;
	outputFile?: string;
}

async function runOne(config: EvalConfig, index: number): Promise<RunRecord> {
	const item = sample[index];
	const format = formatOf(item.en);
	const text = readSubtitle(item.en);
	const source = parseSubtitleDocument(text, format);
	classifyDocument(source);
	const record: RunRecord = {
		config: config.name,
		model: config.model,
		item: index,
		label: itemLabel(index),
		ok: false,
		structure: [],
		stats: null,
		usage: null,
		costUsd: null,
		durationMs: 0,
		servedBy: [],
		styles: null,
		learnedTerms: [],
		summaries: [],
		units: []
	};
	const started = Date.now();
	try {
		const result = await translateDocument({
			text,
			format,
			title: titleContext(item),
			options: {
				...DEFAULT_TRANSLATION_OPTIONS,
				sourceLanguage: 'en',
				targetLanguage: 'it',
				characterSheet: arg('no-characters') !== 'true'
			},
			backend: metered(backendFor(config), config.name),
			onEvent: (e) => {
				if (e.type === 'refusal' || e.type === 'failed' || e.type === 'split') {
					console.error(`  [${config.name} ${index}] ${JSON.stringify(e)}`);
				}
			},
			onProgress: (done, total) => {
				if (done === total || done % 5 === 0)
					console.error(`  [${config.name} ${index}] ${done}/${total} batches`);
			}
		});
		const dir = join(outDir, config.name);
		mkdirSync(dir, { recursive: true });
		const outputFile = join(dir, `${index}.it.${format}`);
		writeFileSync(outputFile, result.output);
		Object.assign(record, {
			ok: result.ok,
			failure: result.failure,
			structure: structureProblems(source, result.output),
			stats: result.stats,
			usage: result.usage,
			costUsd: result.costUsd,
			durationMs: result.durationMs,
			servedBy: result.servedBy,
			styles: result.styles,
			learnedTerms: result.learnedTerms,
			characters: result.characters,
			summaries: result.summaries,
			outputFile,
			units: source.units.map((u) => ({
				id: u.id,
				role: u.role,
				style: u.style,
				startMs: u.startMs,
				endMs: u.endMs,
				source: plainOf(source, u.rawText, u.role),
				translation: result.unitTranslations.get(u.id) ?? null
			}))
		});
	} catch (err) {
		record.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
		record.durationMs = Date.now() - started;
	}
	writeFileSync(join(outDir, `run-${config.name}-${index}.json`), JSON.stringify(record, null, 1));
	return record;
}

async function translateCommand() {
	const names = arg('configs', 'haiku')!.split(',');
	const configs = names.map((n) => {
		const c = CONFIGS.find((x) => x.name === n);
		if (!c) throw new Error(`unknown config ${n}`);
		return c;
	});
	const items = (arg('items') ?? sample.map((_, i) => i).join(',')).split(',').map(Number);
	const force = arg('force') === 'true';
	const jobs: Array<{ config: EvalConfig; item: number }> = [];
	for (const config of configs) {
		for (const item of items) {
			const done = join(outDir, `run-${config.name}-${item}.json`);
			if (!force && existsSync(done) && !JSON.parse(readFileSync(done, 'utf8')).error) continue;
			jobs.push({ config, item });
		}
	}
	// Interleave providers so parallel workers do not all hit one API.
	jobs.sort((a, b) => a.item - b.item);
	const parallel = Number(arg('parallel', '6'));
	console.error(
		`${jobs.length} runs, ${parallel} in parallel, budget $${budget}, spent $${ledger.totalUsd.toFixed(2)}`
	);
	let stop = false;
	await Promise.all(
		Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
			for (let job = jobs.shift(); job && !stop; job = jobs.shift()) {
				console.error(`start ${job.config.name} ${itemLabel(job.item)}`);
				const r = await runOne(job.config, job.item);
				if (r.error?.startsWith('BudgetExceeded')) stop = true;
				console.error(
					`done  ${job.config.name} ${r.label}: ${r.error ? `ERROR ${r.error}` : r.ok ? 'ok' : `FAILED ${r.failure}`}` +
						` $${(r.costUsd ?? 0).toFixed(3)} ${(r.durationMs / 1000).toFixed(0)}s` +
						(r.structure.length ? ` structure: ${r.structure.join('; ')}` : '') +
						` | total $${ledger.totalUsd.toFixed(2)}`
				);
			}
		})
	);
}

// ---------------------------------------------------------------------------
// Reference alignment and chrF

function loadRuns(): RunRecord[] {
	return readdirSync(outDir)
		.filter((f) => f.startsWith('run-') && f.endsWith('.json'))
		.map((f) => JSON.parse(readFileSync(join(outDir, f), 'utf8')) as RunRecord)
		.filter((r) => !r.error);
}

interface RefLine {
	startMs: number;
	endMs: number;
	text: string;
	role: string;
}

const refCache = new Map<number, RefLine[]>();
function referenceLines(index: number): RefLine[] {
	let lines = refCache.get(index);
	if (!lines) {
		const doc = parsed(sample[index].it);
		lines = doc.units
			.filter((u) => u.role !== 'drawing' && u.role !== 'karaoke' && u.role !== 'skip')
			.map((u) => ({
				startMs: u.startMs,
				endMs: u.endMs,
				role: u.role,
				text: plainOf(doc, u.rawText, u.role === 'original' ? 'dialogue' : u.role)
			}))
			.filter((l) => l.text)
			.sort((a, b) => a.startMs - b.startMs);
		refCache.set(index, lines);
	}
	return lines;
}

function referenceFor(index: number, startMs: number, endMs: number, dialogue: boolean): string {
	const found = referenceLines(index).filter((r) => {
		const overlap = Math.min(r.endMs, endMs) - Math.max(r.startMs, startMs);
		if (overlap <= 0) return false;
		const shorter = Math.min(r.endMs - r.startMs, endMs - startMs) || 1;
		return overlap / shorter >= 0.5 && (dialogue ? r.role === 'dialogue' : true);
	});
	const texts = [...new Set(found.map((f) => f.text))];
	return texts.slice(0, 4).join(' / ');
}

function chrF(hypothesis: string, reference: string, maxN = 6, beta = 2): number {
	const prep = (s: string) => s.toLowerCase().replace(/\s+/g, '');
	const h = prep(hypothesis);
	const r = prep(reference);
	let precisionSum = 0;
	let recallSum = 0;
	let orders = 0;
	for (let n = 1; n <= maxN; n++) {
		const grams = (s: string) => {
			const m = new Map<string, number>();
			for (let i = 0; i + n <= s.length; i++)
				m.set(s.slice(i, i + n), (m.get(s.slice(i, i + n)) ?? 0) + 1);
			return m;
		};
		const hg = grams(h);
		const rg = grams(r);
		let match = 0;
		let hTotal = 0;
		let rTotal = 0;
		for (const c of hg.values()) hTotal += c;
		for (const c of rg.values()) rTotal += c;
		for (const [g, c] of hg) match += Math.min(c, rg.get(g) ?? 0);
		if (!hTotal || !rTotal) continue;
		precisionSum += match / hTotal;
		recallSum += match / rTotal;
		orders++;
	}
	if (!orders) return 0;
	const p = precisionSum / orders;
	const rc = recallSum / orders;
	if (!p && !rc) return 0;
	return (100 * (1 + beta * beta) * p * rc) / (beta * beta * p + rc);
}

/** Document-level chrF on dialogue, against the human file. */
function dialogueChrF(run: RunRecord): number {
	const hyp = run.units
		.filter((u) => u.role === 'dialogue' && u.translation)
		.sort((a, b) => a.startMs - b.startMs)
		.map((u) => u.translation)
		.join(' ');
	const ref = referenceLines(run.item)
		.filter((r) => r.role === 'dialogue')
		.map((r) => r.text)
		.join(' ');
	return chrF(hyp, ref);
}

// ---------------------------------------------------------------------------
// judge

function seededRandom(seed: number) {
	let s = seed >>> 0 || 1;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return (s >>> 0) / 4294967296;
	};
}

const JUDGE_CONFIGS: Record<string, EvalConfig> = {
	opus: { name: 'judge-opus', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'low' },
	sol: { name: 'judge-sol', provider: 'openai', model: 'gpt-6.2-sol', effort: 'low' },
	astra: { name: 'judge-astra', provider: 'openai', model: 'gpt-6.3-astra', effort: 'low' },
	carbon: { name: 'judge-carbon', provider: 'google', model: 'gemini-4-carbon', effort: 'low' }
};

const JUDGE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['lines'],
	properties: {
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['lineId', 'scores'],
				properties: {
					lineId: { type: 'string' },
					scores: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['label', 'accuracy', 'fluency', 'error', 'note'],
							properties: {
								label: { type: 'string' },
								accuracy: { type: 'integer', enum: [1, 2, 3, 4, 5] },
								fluency: { type: 'integer', enum: [1, 2, 3, 4, 5] },
								error: { type: 'string', enum: ['none', 'minor', 'major'] },
								note: { type: 'string' }
							}
						}
					}
				}
			}
		}
	}
} as const;

const JUDGE_SYSTEM = `You review Italian subtitle translations of English subtitles (mostly anime).

For each line you get the English source, a few preceding English lines for context, a human Italian translation for reference, and several candidate translations labelled with letters. The human reference may come from a different release and can legitimately differ in wording or even timing; use it as a hint about meaning, not as the only right answer.

Score every candidate independently:
- accuracy 1-5: meaning, tone, who speaks to whom, gender and number agreement, names. 5 = fully faithful.
- fluency 1-5: natural, idiomatic Italian a professional subtitler would write; correct grammar and spelling. 5 = native quality.
- error: "major" for a wrong meaning, wrong gender/person, English left untranslated, omitted content, or text that is not Italian; "minor" for awkward but understandable wording or small slips; otherwise "none".
- note: empty unless error is not "none"; then at most 12 words saying what is wrong.

Short on-screen signs and song lyrics are judged the same way; for songs, sense and singability matter more than literal wording.
Return one entry per line id with one score per candidate label.`;

interface JudgeLine {
	lineId: string;
	item: number;
	unitId: string;
	role: string;
	source: string;
	context: string[];
	reference: string;
	candidates: Array<{ label: string; config: string; text: string }>;
}

async function judgeCommand() {
	const runs = loadRuns();
	const judges = arg('judges', 'opus,sol')!
		.split(',')
		.map((j) => {
			const c = JUDGE_CONFIGS[j];
			if (!c) throw new Error(`unknown judge ${j}`);
			return c;
		});
	const perItemDialogue = Number(arg('lines', '20'));
	const perItemSigns = Number(arg('signs', '6'));
	const batchSize = Number(arg('batch', '8'));
	const resultsPath = join(outDir, 'judgements.json');
	const results: Record<string, unknown[]> = existsSync(resultsPath)
		? JSON.parse(readFileSync(resultsPath, 'utf8'))
		: {};

	const items = [...new Set(runs.map((r) => r.item))].sort((a, b) => a - b);
	const allLines: JudgeLine[] = [];
	for (const item of items) {
		const itemRuns = runs
			.filter((r) => r.item === item)
			.sort((a, b) => a.config.localeCompare(b.config));
		const base = itemRuns[0].units;
		const rand = seededRandom(1000 + item);
		const pick = (pool: typeof base, n: number) => {
			const copy = [...pool];
			for (let i = copy.length - 1; i > 0; i--) {
				const j = Math.floor(rand() * (i + 1));
				[copy[i], copy[j]] = [copy[j], copy[i]];
			}
			return copy.slice(0, n).sort((a, b) => a.startMs - b.startMs);
		};
		const dialogue = base.filter((u) => u.role === 'dialogue' && u.source.length >= 12);
		const signs = base.filter(
			(u) => (u.role === 'sign' || u.role === 'song') && u.source.length >= 4
		);
		const chosen = [...pick(dialogue, perItemDialogue), ...pick(signs, perItemSigns)];
		const ordered = base.filter((u) => u.role === 'dialogue').sort((a, b) => a.startMs - b.startMs);
		for (const unit of chosen) {
			const pos = ordered.findIndex((u) => u.id === unit.id);
			const context = pos > 0 ? ordered.slice(Math.max(0, pos - 3), pos).map((u) => u.source) : [];
			const texts = itemRuns.map((r) => ({
				config: r.config,
				text: r.units.find((u) => u.id === unit.id)?.translation ?? '(no translation)'
			}));
			// Fresh random letter order per line, so position says nothing.
			for (let i = texts.length - 1; i > 0; i--) {
				const j = Math.floor(rand() * (i + 1));
				[texts[i], texts[j]] = [texts[j], texts[i]];
			}
			allLines.push({
				lineId: `${item}-${unit.id}`,
				item,
				unitId: unit.id,
				role: unit.role,
				source: unit.source,
				context,
				reference:
					referenceFor(item, unit.startMs, unit.endMs, unit.role === 'dialogue') ||
					'(none aligned)',
				candidates: texts.map((t, i) => ({ label: String.fromCharCode(65 + i), ...t }))
			});
		}
	}
	writeFileSync(join(outDir, 'judge-lines.json'), JSON.stringify(allLines, null, 1));
	console.error(`${allLines.length} lines to judge, ${judges.length} judge(s)`);

	for (const judge of judges) {
		const backend = metered(backendFor(judge), judge.name);
		const done = new Set(
			((results[judge.name] ?? []) as Array<{ lineId: string }>).map((l) => l.lineId)
		);
		const todo = allLines.filter((l) => !done.has(l.lineId));
		for (let i = 0; i < todo.length; i += batchSize) {
			const chunk = todo.slice(i, i + batchSize);
			const item = sample[chunk[0].item];
			const context = `Title: ${item.seriesTitle ?? item.title}${item.originalTitle ? ` (${item.originalTitle})` : ''}.\n${item.overview ?? ''}`;
			const prompt = chunk
				.map(
					(l) =>
						`Line ${l.lineId} (${l.role})\n` +
						(l.context.length ? `Context: ${l.context.join(' | ')}\n` : '') +
						`English: ${l.source}\nHuman Italian: ${l.reference}\n` +
						l.candidates.map((c) => `${c.label}: ${c.text}`).join('\n')
				)
				.join('\n\n');
			try {
				const res = await backend.complete({
					system: JUDGE_SYSTEM,
					context,
					prompt: `${prompt}\n\nScore all ${chunk.length} lines: ${chunk.map((l) => l.lineId).join(', ')}.`,
					schema: JUDGE_SCHEMA as unknown as Record<string, unknown>
				});
				const data = res.data as { lines?: Array<{ lineId: string; scores: unknown[] }> } | null;
				const list = (results[judge.name] ??= []);
				for (const l of data?.lines ?? []) list.push({ ...l, judge: judge.name });
				writeFileSync(resultsPath, JSON.stringify(results, null, 1));
				console.error(
					`  ${judge.name}: ${Math.min(i + batchSize, todo.length)}/${todo.length} | total $${ledger.totalUsd.toFixed(2)}`
				);
			} catch (err) {
				console.error(`  ${judge.name}: batch failed: ${err instanceof Error ? err.message : err}`);
				if (err instanceof BudgetExceeded) return;
			}
		}
	}
}

// ---------------------------------------------------------------------------
// report

function reportCommand() {
	const runs = loadRuns();
	const lines = existsSync(join(outDir, 'judge-lines.json'))
		? (JSON.parse(readFileSync(join(outDir, 'judge-lines.json'), 'utf8')) as JudgeLine[])
		: [];
	const judgements = existsSync(join(outDir, 'judgements.json'))
		? (JSON.parse(readFileSync(join(outDir, 'judgements.json'), 'utf8')) as Record<
				string,
				Array<{
					lineId: string;
					scores: Array<{
						label: string;
						accuracy: number;
						fluency: number;
						error: string;
						note: string;
					}>;
				}>
			>)
		: {};
	const lineById = new Map(lines.map((l) => [l.lineId, l]));

	type Agg = {
		acc: number[];
		flu: number[];
		major: number;
		minor: number;
		n: number;
		notes: string[];
	};
	const byConfigJudge = new Map<string, Agg>();
	const byConfig = new Map<string, Agg>();
	const newAgg = (): Agg => ({ acc: [], flu: [], major: 0, minor: 0, n: 0, notes: [] });
	for (const [judge, list] of Object.entries(judgements)) {
		for (const entry of list) {
			const line = lineById.get(entry.lineId);
			if (!line) continue;
			for (const s of entry.scores) {
				const cand = line.candidates.find((c) => c.label === s.label);
				if (!cand) continue;
				for (const key of [`${cand.config}|${judge}`, cand.config]) {
					const map = key.includes('|') ? byConfigJudge : byConfig;
					const agg = map.get(key) ?? newAgg();
					agg.acc.push(s.accuracy);
					agg.flu.push(s.fluency);
					agg.n++;
					if (s.error === 'major') {
						agg.major++;
						if (!key.includes('|') && agg.notes.length < 6)
							agg.notes.push(`[${line.lineId}] "${line.source}" → "${cand.text}" — ${s.note}`);
					} else if (s.error === 'minor') agg.minor++;
					map.set(key, agg);
				}
			}
		}
	}
	const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

	const out: string[] = ['# Subtitle translation eval', ''];
	out.push(`Spent: $${ledger.totalUsd.toFixed(2)} over ${ledger.calls} calls.`, '');
	out.push('## Runs', '');
	out.push(
		'| config | item | ok | structure | dialogue chrF | cost $ | time s | calls | retries | splits | refusals | soft | kept orig | overlong |'
	);
	out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
	for (const r of runs.sort((a, b) => a.item - b.item || a.config.localeCompare(b.config))) {
		const s = r.stats as Record<string, number>;
		out.push(
			`| ${r.config} | ${r.label} | ${r.ok ? 'yes' : 'NO'} | ${r.structure.length ? r.structure.join('; ') : 'ok'} | ${dialogueChrF(r).toFixed(1)} | ${(r.costUsd ?? 0).toFixed(3)} | ${(r.durationMs / 1000).toFixed(0)} | ${s.calls} | ${s.retries} | ${s.splits} | ${s.refusals} | ${s.softAccepted} | ${s.keptOriginal} | ${s.overLength} |`
		);
	}

	out.push('', '## By config', '');
	out.push(
		'| config | runs | ok | avg chrF | $/run | s/run | judged | accuracy | fluency | major % | minor % |'
	);
	out.push('|---|---|---|---|---|---|---|---|---|---|---|');
	const configs = [...new Set(runs.map((r) => r.config))].sort();
	for (const c of configs) {
		const rs = runs.filter((r) => r.config === c);
		const agg = byConfig.get(c) ?? newAgg();
		out.push(
			`| ${c} | ${rs.length} | ${rs.filter((r) => r.ok).length} | ${mean(rs.map(dialogueChrF)).toFixed(1)} | ${mean(rs.map((r) => r.costUsd ?? 0)).toFixed(3)} | ${mean(rs.map((r) => r.durationMs / 1000)).toFixed(0)} | ${agg.n} | ${mean(agg.acc).toFixed(2)} | ${mean(agg.flu).toFixed(2)} | ${agg.n ? ((100 * agg.major) / agg.n).toFixed(1) : '-'} | ${agg.n ? ((100 * agg.minor) / agg.n).toFixed(1) : '-'} |`
		);
	}

	if (byConfigJudge.size) {
		out.push('', '## By judge (accuracy / fluency / major %)', '');
		const judgeNames = Object.keys(judgements);
		out.push(
			`| config | ${judgeNames.join(' | ')} |`,
			`|---|${judgeNames.map(() => '---').join('|')}|`
		);
		for (const c of configs) {
			out.push(
				`| ${c} | ${judgeNames
					.map((j) => {
						const a = byConfigJudge.get(`${c}|${j}`);
						return a
							? `${mean(a.acc).toFixed(2)} / ${mean(a.flu).toFixed(2)} / ${((100 * a.major) / a.n).toFixed(0)}%`
							: '-';
					})
					.join(' | ')} |`
			);
		}
		out.push('', '## Major errors (examples)', '');
		for (const c of configs) {
			const agg = byConfig.get(c);
			if (!agg?.notes.length) continue;
			out.push(`### ${c}`, ...agg.notes.map((n) => `- ${n}`), '');
		}
	}

	out.push('', '## Examples', '');
	for (const line of lines
		.filter((_, i) => i % Math.max(1, Math.floor(lines.length / 20)) === 0)
		.slice(0, 20)) {
		out.push(`**${line.lineId}** (${line.role}) EN: ${line.source}`, `- human: ${line.reference}`);
		for (const c of [...line.candidates].sort((a, b) => a.config.localeCompare(b.config)))
			out.push(`- ${c.config}: ${c.text}`);
		out.push('');
	}
	const report = out.join('\n');
	writeFileSync(join(outDir, 'report.md'), report);
	console.log(report);
}

// ---------------------------------------------------------------------------

const commands: Record<string, () => unknown> = {
	translate: translateCommand,
	judge: judgeCommand,
	report: reportCommand
};
const run = commands[command ?? ''];
if (!run) {
	console.error('usage: subtitle-translation-eval.ts translate|judge|report [options]');
	process.exit(2);
}
await run();
