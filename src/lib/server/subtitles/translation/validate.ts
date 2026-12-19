/**
 * Checks on a model answer for one batch.
 *
 * Batch-level problems (wrong ids, wrong language, shifted lines) reject the
 * whole batch; line-level problems (empty text, lost placeholders, changed
 * numbers) reject only those items, which are asked again on their own.
 */

import { checkTokens, repairTokens, stripTokens } from './markup.js';
import type { TranslationGroup } from './types.js';

/** Common Italian function words, for a cheap "is this Italian" check. */
const ITALIAN_WORDS = new Set(
	(
		'il lo la i gli le un una uno di a da in con su per tra fra e ed o ma che non si mi ti ci vi ' +
		'è sono sei siamo siete era ho hai ha abbiamo avete hanno questo questa quello quella cosa come ' +
		'perché quando dove chi cosa più già anche solo sempre mai ancora qui qua lì là io tu lui lei noi ' +
		'voi loro mio mia tuo tua suo sua del della dei delle al alla ai alle dal dalla nel nella sul sulla ' +
		'ne se no sì così bene molto poi ora adesso fare fatto essere stato stata va vado vai sta sto ' +
		'ti me te ce ve lo glielo sei del allora davvero niente nessuno tutto tutti tutte'
	).split(/\s+/)
);
/** Common English function words, to detect untranslated output. */
const ENGLISH_WORDS = new Set(
	(
		'the a an of to and or but is are was were be been have has had do does did not no yes you your ' +
		'i me my we our they them their he him his she her it its this that these those what why how when ' +
		'where who with for from on in at by just so if then there here can will would should could ' +
		"don't i'm it's you're that's okay"
	).split(/\s+/)
);

function words(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}']+/gu) ?? [];
}

export interface LanguageCheck {
	ok: boolean;
	italianShare: number;
	englishShare: number;
	wordCount: number;
}

/**
 * Batch-level language check for an Italian target. Short batches (few words)
 * always pass: names and interjections dominate them.
 */
export function checkItalian(texts: string[]): LanguageCheck {
	const all = texts.flatMap((t) => words(stripTokens(t)));
	const it = all.filter((w) => ITALIAN_WORDS.has(w)).length;
	const en = all.filter((w) => ENGLISH_WORDS.has(w)).length;
	const n = all.length;
	const italianShare = n ? it / n : 0;
	const englishShare = n ? en / n : 0;
	const ok = n < 25 || (italianShare >= 0.12 && englishShare < italianShare);
	return { ok, italianShare, englishShare, wordCount: n };
}

const NUMBER_RE = /\d+(?:[.,:]\d+)*/g;

function numbers(text: string): string[] {
	return (stripTokens(text).match(NUMBER_RE) ?? []).map((n) => n.replace(/[.,:]/g, '')).sort();
}

/** Remove chat residue the model sometimes adds around a line. */
export function sanitizeTranslation(source: string, text: string): string {
	let t = text
		.replace(/<\|[^|>]*\|>/g, '')
		.replace(/^\s*(?:translation|traduzione)\s*[:>]\s*/i, '')
		.replace(/\r?\n/g, ' ')
		.trim();
	// Quotes wrapped around the whole line that the source did not have.
	const quoted = /^(["“«])([\s\S]*)(["”»])$/.exec(t);
	if (quoted && !/^["“«]/.test(source.trim())) t = quoted[2].trim();
	return t.replace(/ {2,}/g, ' ');
}

export type LineProblem = 'empty' | 'tokens' | 'numbers' | 'untranslated';

export interface BatchCheck {
	/** Accepted texts by group id (placeholders still in). */
	accepted: Map<string, string>;
	/** Rejected items and why. */
	rejected: Map<string, LineProblem>;
	/** Batch-level failure; when set nothing is accepted. */
	batchError?: string;
	/** Human-readable problems, sent back to the model on retry. */
	feedback: string[];
}

function lengthRatio(source: string, target: string): number {
	const s = stripTokens(source).length;
	const t = stripTokens(target).length;
	return s === 0 ? 1 : t / s;
}

/**
 * Validate one answer. `requireItalian` enables the language check (the
 * target is Italian); other targets skip it.
 */
export function checkBatch(
	groups: TranslationGroup[],
	translations: Array<{ id: string; text: string }>,
	requireItalian: boolean
): BatchCheck {
	const accepted = new Map<string, string>();
	const rejected = new Map<string, LineProblem>();
	const feedback: string[] = [];
	const byId = new Map(groups.map((g) => [g.id, g]));

	// 1. Ids: exactly the ones sent, once each.
	const seen = new Map<string, number>();
	for (const t of translations) seen.set(t.id, (seen.get(t.id) ?? 0) + 1);
	const missing = groups.filter((g) => !seen.has(g.id)).map((g) => g.id);
	const extra = [...seen.keys()].filter((id) => !byId.has(id));
	const duplicated = [...seen.entries()].filter(([, c]) => c > 1).map(([id]) => id);
	if (missing.length || extra.length || duplicated.length) {
		const parts: string[] = [];
		if (missing.length) parts.push(`missing ids: ${missing.join(', ')}`);
		if (extra.length) parts.push(`unknown ids: ${extra.join(', ')}`);
		if (duplicated.length) parts.push(`ids returned more than once: ${duplicated.join(', ')}`);
		// A handful of missing items with nothing extra is not a shift: keep the rest.
		const isShift =
			extra.length > 0 ||
			duplicated.length > 0 ||
			missing.length > Math.max(2, groups.length * 0.1);
		if (isShift) {
			return {
				accepted,
				rejected,
				batchError: parts.join('; '),
				feedback: [
					`${parts.join('; ')}. Return exactly one translation per id; never merge or split items.`
				]
			};
		}
		for (const id of missing) rejected.set(id, 'empty');
		feedback.push(`${parts.join('; ')}.`);
	}

	const texts = new Map<string, string>();
	for (const t of translations) {
		const group = byId.get(t.id);
		if (!group || texts.has(t.id)) continue;
		texts.set(t.id, sanitizeTranslation(group.encoded.text, t.text));
	}

	// 2. Language of the whole batch.
	if (requireItalian) {
		const lang = checkItalian([...texts.values()]);
		if (!lang.ok) {
			return {
				accepted: new Map(),
				rejected,
				batchError: `not Italian (italian words ${(lang.italianShare * 100).toFixed(0)}%, english ${(lang.englishShare * 100).toFixed(0)}%)`,
				feedback: ['The answer was not in Italian. Translate every item into Italian.']
			};
		}
	}

	// 3. Shift detection: three or more consecutive dialogue lines whose length
	// is far from their source usually means the lines slid by one.
	const ordered = groups.filter((g) => texts.has(g.id));
	let run = 0;
	for (const g of ordered) {
		const source = g.encoded.text;
		const ratio = lengthRatio(source, texts.get(g.id)!);
		const long = stripTokens(source).length >= 12;
		if (g.role === 'dialogue' && long && (ratio < 0.3 || ratio > 3.2)) run++;
		else run = 0;
		if (run >= 3) {
			return {
				accepted: new Map(),
				rejected,
				batchError: 'consecutive lines out of proportion with their source (shifted lines?)',
				feedback: [
					'Several consecutive translations do not correspond to their own source line (lines seem shifted or merged). Each id must contain the translation of its own text only.'
				]
			};
		}
	}

	// 4. Per-line checks.
	for (const g of ordered) {
		let text = texts.get(g.id)!;
		const source = g.encoded.text;
		if (!stripTokens(text)) {
			rejected.set(g.id, 'empty');
			feedback.push(`${g.id}: empty translation.`);
			continue;
		}
		if (!checkTokens(g.encoded, text).ok) {
			const repaired = repairTokens(g.encoded, text);
			if (repaired === null) {
				rejected.set(g.id, 'tokens');
				feedback.push(`${g.id}: keep each placeholder of the source exactly once.`);
				continue;
			}
			text = repaired;
		}
		const srcNums = numbers(source).join(' ');
		if (srcNums && srcNums !== numbers(text).join(' ')) {
			rejected.set(g.id, 'numbers');
			feedback.push(`${g.id}: keep the same numbers as the source.`);
			continue;
		}
		accepted.set(g.id, text);
	}

	return { accepted, rejected, feedback };
}
