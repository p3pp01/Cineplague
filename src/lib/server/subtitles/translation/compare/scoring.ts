/**
 * Measurements of "Compare models" (plan § 9.4), shared with the phase 0
 * script (scripts/subtitle-translation-eval.ts): structure checks, chrF
 * against a human subtitle, the lines the judges see, and the totals.
 *
 * Everything here is pure: documents and texts in, numbers out.
 */

import type {
	ComparisonContestantSummary,
	ComparisonJudgedLine,
	ComparisonRun
} from '#lib/shared/subtitle-translation-compare.js';
import { classifyDocument } from '../classify.js';
import { assTextOffset, parseSubtitleDocument } from '../document.js';
import { encodeUnitText } from '../markup.js';
import type { SubtitleDocument, TranslatableFormat } from '../types.js';

/** A unit as the comparison keeps it: plain source text and the translation. */
export interface ComparedUnit {
	id: string;
	role: string;
	startMs: number;
	endMs: number;
	source: string;
	translation: string | null;
}

export interface ReferenceLine {
	startMs: number;
	endMs: number;
	text: string;
	role: string;
}

export function parseClassified(text: string, format: TranslatableFormat): SubtitleDocument {
	const doc = parseSubtitleDocument(text, format);
	classifyDocument(doc);
	return doc;
}

function plainOf(
	doc: SubtitleDocument,
	rawText: string,
	role: Parameters<typeof encodeUnitText>[1]
): string {
	return encodeUnitText(rawText, role, doc.format).plain;
}

/** The source document's units in plain text, with the translation of each when given. */
export function comparedUnits(
	source: SubtitleDocument,
	translations?: ReadonlyMap<string, string>
): ComparedUnit[] {
	return source.units.map((u) => ({
		id: u.id,
		role: u.role,
		startMs: u.startMs,
		endMs: u.endMs,
		source: plainOf(source, u.rawText, u.role),
		translation: translations?.get(u.id) ?? null
	}));
}

/** Structure check: only the text of translated lines may change. */
export function structureProblems(source: SubtitleDocument, outputText: string): string[] {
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

/** Text lines of a human subtitle, in time order (drawings and karaoke left out). */
export function referenceLines(reference: SubtitleDocument): ReferenceLine[] {
	return reference.units
		.filter((u) => u.role !== 'drawing' && u.role !== 'karaoke' && u.role !== 'skip')
		.map((u) => ({
			startMs: u.startMs,
			endMs: u.endMs,
			role: u.role,
			text: plainOf(reference, u.rawText, u.role === 'original' ? 'dialogue' : u.role)
		}))
		.filter((l) => l.text)
		.sort((a, b) => a.startMs - b.startMs);
}

/**
 * The human lines that overlap a source line by at least half of the shorter
 * one. A reference may come from another release, so this is a hint.
 */
export function referenceFor(
	lines: ReferenceLine[],
	startMs: number,
	endMs: number,
	dialogue: boolean
): string {
	const found = lines.filter((r) => {
		const overlap = Math.min(r.endMs, endMs) - Math.max(r.startMs, startMs);
		if (overlap <= 0) return false;
		const shorter = Math.min(r.endMs - r.startMs, endMs - startMs) || 1;
		return overlap / shorter >= 0.5 && (dialogue ? r.role === 'dialogue' : true);
	});
	const texts = [...new Set(found.map((f) => f.text))];
	return texts.slice(0, 4).join(' / ');
}

/** Character n-gram F-score (chrF, β = 2), 0–100. Spaces and case are ignored. */
export function chrF(hypothesis: string, reference: string, maxN = 6, beta = 2): number {
	const prep = (s: string) => s.toLowerCase().replace(/\s+/g, '');
	const h = prep(hypothesis);
	const r = prep(reference);
	let precisionSum = 0;
	let recallSum = 0;
	let orders = 0;
	for (let n = 1; n <= maxN; n++) {
		const grams = (s: string) => {
			const m = new Map<string, number>();
			for (let i = 0; i + n <= s.length; i++) {
				const g = s.slice(i, i + n);
				m.set(g, (m.get(g) ?? 0) + 1);
			}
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
export function dialogueChrF(units: ComparedUnit[], reference: ReferenceLine[]): number {
	const hyp = units
		.filter((u) => u.role === 'dialogue' && u.translation)
		.sort((a, b) => a.startMs - b.startMs)
		.map((u) => u.translation)
		.join(' ');
	const ref = reference
		.filter((r) => r.role === 'dialogue')
		.map((r) => r.text)
		.join(' ');
	return chrF(hyp, ref);
}

/** Small deterministic generator (xorshift), so a test picks the same lines when repeated. */
export function seededRandom(seed: number): () => number {
	let s = seed >>> 0 || 1;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return (s >>> 0) / 4294967296;
	};
}

/** A stable numeric seed from a string (FNV-1a). */
export function seedOf(text: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

export function shuffled<T>(items: readonly T[], rand: () => number): T[] {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(rand() * (i + 1));
		[copy[i], copy[j]] = [copy[j], copy[i]];
	}
	return copy;
}

export interface JudgeLinePick {
	unit: ComparedUnit;
	/** Up to three preceding dialogue lines, for context. */
	context: string[];
}

/**
 * The lines the judges score for one title: random dialogue lines of at
 * least 12 characters and signs or songs of at least 4, in time order.
 */
export function pickJudgeLines(
	units: ComparedUnit[],
	counts: { dialogue: number; signs: number },
	rand: () => number
): JudgeLinePick[] {
	const pick = (pool: ComparedUnit[], n: number) =>
		shuffled(pool, rand)
			.slice(0, n)
			.sort((a, b) => a.startMs - b.startMs);
	const dialogue = units.filter((u) => u.role === 'dialogue' && u.source.length >= 12);
	const signs = units.filter(
		(u) => (u.role === 'sign' || u.role === 'song') && u.source.length >= 4
	);
	const chosen = [...pick(dialogue, counts.dialogue), ...pick(signs, counts.signs)];
	const ordered = units.filter((u) => u.role === 'dialogue').sort((a, b) => a.startMs - b.startMs);
	return chosen.map((unit) => {
		const pos = ordered.findIndex((u) => u.id === unit.id);
		const context = pos > 0 ? ordered.slice(Math.max(0, pos - 3), pos).map((u) => u.source) : [];
		return { unit, context };
	});
}

const mean = (values: number[]): number | null =>
	values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

function round(value: number | null, digits = 2): number | null {
	if (value === null || !Number.isFinite(value)) return null;
	const f = 10 ** digits;
	return Math.round(value * f) / f;
}

/** Per-contestant totals: runs, checks, cost, time and the judges' scores. */
export function summarizeComparison(
	contestants: string[],
	judges: string[],
	runs: ComparisonRun[],
	lines: ComparisonJudgedLine[]
): ComparisonContestantSummary[] {
	return contestants.map((contestant) => {
		const own = runs.filter((r) => r.contestant === contestant);
		const finished = own.filter((r) => !r.error);
		const chrFs = finished.map((r) => r.chrF).filter((v): v is number => v !== null);
		const costs = finished.map((r) => r.costUsd).filter((v): v is number => v !== null);
		const scores = lines.flatMap((l) =>
			l.candidates
				.filter((c) => c.contestant === contestant)
				.flatMap((c) => Object.entries(c.scores).map(([judge, s]) => ({ judge, ...s })))
		);
		const pct = (n: number) => (scores.length ? (100 * n) / scores.length : null);
		const byJudge: ComparisonContestantSummary['byJudge'] = {};
		for (const judge of judges) {
			const js = scores.filter((s) => s.judge === judge);
			byJudge[judge] = {
				judged: js.length,
				accuracy: round(mean(js.map((s) => s.accuracy))),
				fluency: round(mean(js.map((s) => s.fluency))),
				majorPct: js.length
					? round((100 * js.filter((s) => s.error === 'major').length) / js.length, 1)
					: null
			};
		}
		const totalCost = costs.length ? costs.reduce((a, b) => a + b, 0) : null;
		return {
			contestant,
			titles: own.length,
			ok: own.filter((r) => r.ok).length,
			structureOk: finished.filter((r) => r.structure.length === 0).length,
			chrF: round(mean(chrFs), 1),
			costUsd: round(totalCost, 4),
			costPerTitleUsd: round(mean(costs), 4),
			secondsPerTitle: round(mean(finished.map((r) => r.durationMs / 1000)), 0),
			judged: scores.length,
			accuracy: round(mean(scores.map((s) => s.accuracy))),
			fluency: round(mean(scores.map((s) => s.fluency))),
			majorPct: round(pct(scores.filter((s) => s.error === 'major').length), 1),
			minorPct: round(pct(scores.filter((s) => s.error === 'minor').length), 1),
			byJudge
		};
	});
}
