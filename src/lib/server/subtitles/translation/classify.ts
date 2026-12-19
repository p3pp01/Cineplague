/**
 * Decide the role of each unit: what is dialogue, what is an on-screen sign,
 * what is a song translation, and what must be copied untouched (romaji/kanji
 * lyrics, karaoke effects, vector drawings).
 *
 * Style names in fansub/official ASS files are conventional (`Default`,
 * `Signs`, `OP-R`, `ED-E`, `op kara`…), so names decide first; tags and the
 * text itself decide for unknown styles. A per-series override map (learned
 * or edited by the user) wins over everything.
 */

import { stripTokens } from './markup.js';
import type { SubtitleDocument, SubtitleUnit, UnitRole } from './types.js';

const DRAWING_RE = /\{[^}]*\\p[1-9][^}]*\}/;
const KARAOKE_RE = /\{[^}]*\\[kK][fo]?\d/;
const POSITION_RE = /\{[^}]*\\(?:pos|move|org|clip|iclip)\s*\(/;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff66-\uff9f]/g;

const KARAOKE_STYLE_RE = /kara/i;
const SONG_STYLE_RE =
	/(?:^|[^a-z])(?:op|ed|ins\d*|insert|song|opening|ending|lyrics?|music)(?:[^a-z]|$)/i;
const SONG_ORIGINAL_SUFFIX_RE =
	/(?:[-_ .](?:r|ro|rom|romaji|k|kan|kanji|jp|jpn|ja|jap)$)|romaji|kanji/i;
const SONG_TRANSLATION_SUFFIX_RE = /(?:[-_ .](?:e|en|eng|tl|trans|translation)$)|trans|english/i;
const DIALOGUE_STYLE_RE =
	/default|main|dialog|italic|flashback|thought|^top$|narrat|^alt|overlap|internal|speech|^sub(?:title)?s?$|whisper|phone/i;
const SIGN_STYLE_RE =
	/sign|^ts(?:$|[-_ \d])|typeset|sfx|screen|note|mail|title|fade|card|caption|letter|logo|board|book|chat|message|preview|eye ?catch|text|credit|staff/i;

const ROMAJI_WORD_RE =
	/^(?:(?:[kgsztdnhbpmyrwfjv]|ch|sh|ts|ky|gy|ny|hy|by|py|my|ry|ch)?[aeiouāēīōūâêîôû]+|n|([kstpgdbcm])(?=\1))+$/;

/** Share of letters that are CJK/kana/hangul. */
function cjkShare(text: string): number {
	const letters = text.replace(/[\s\p{P}\p{S}\d]/gu, '');
	if (!letters) return 0;
	return (text.match(CJK_RE)?.length ?? 0) / letters.length;
}

/** True when the text reads as romanised Japanese rather than English/Italian. */
export function looksLikeRomaji(text: string): boolean {
	const words = text.toLowerCase().match(/[a-zāēīōūâêîôû]+/g) ?? [];
	if (words.length < 3) return false;
	const romaji = words.filter((w) => ROMAJI_WORD_RE.test(w)).length;
	return romaji / words.length >= 0.85;
}

/** Role from the style name alone, or null when the name says nothing. */
export function roleFromStyleName(style: string): UnitRole | null {
	const name = style.trim();
	if (!name) return null;
	if (KARAOKE_STYLE_RE.test(name)) return 'karaoke';
	if (SONG_STYLE_RE.test(name)) {
		if (SONG_ORIGINAL_SUFFIX_RE.test(name)) return 'original';
		if (SONG_TRANSLATION_SUFFIX_RE.test(name)) return 'song';
		return null; // e.g. bare "OP": decided from the text
	}
	if (DIALOGUE_STYLE_RE.test(name)) return 'dialogue';
	if (SIGN_STYLE_RE.test(name)) return 'sign';
	return null;
}

export function classifyUnit(
	unit: SubtitleUnit,
	isAss: boolean,
	styleOverrides?: ReadonlyMap<string, UnitRole>
): UnitRole {
	const raw = unit.rawText;
	const plain = stripTokens(
		raw
			.replace(/\{[^}]*\}/g, ' ')
			.replace(/<[^>]*>/g, ' ')
			.replace(/\\[Nnh]/g, ' ')
	);
	if (!plain) return 'skip';
	if (!isAss) return cjkShare(plain) > 0.3 ? 'original' : 'dialogue';

	if (DRAWING_RE.test(raw)) return 'drawing';
	if (KARAOKE_RE.test(raw)) return 'karaoke';
	if (cjkShare(plain) > 0.3) return 'original';

	const override = styleOverrides?.get(unit.style);
	if (override) return override;

	const byName = roleFromStyleName(unit.style);
	if (byName === 'song' || byName === 'dialogue' || byName === 'sign') {
		// A romaji line in a translation/dialogue style is still original lyrics.
		if (byName !== 'dialogue' && looksLikeRomaji(plain)) return 'original';
		return byName;
	}
	if (byName) return byName;

	// Unknown style: song-ish names decided from the text, others from tags.
	if (SONG_STYLE_RE.test(unit.style)) return looksLikeRomaji(plain) ? 'original' : 'song';
	if (looksLikeRomaji(plain)) return 'original';
	return POSITION_RE.test(raw) ? 'sign' : 'dialogue';
}

export interface StyleSummary {
	style: string;
	units: number;
	roles: Partial<Record<UnitRole, number>>;
}

/** Assign roles in place and return per-style counts (for reports and the UI). */
export function classifyDocument(
	doc: SubtitleDocument,
	styleOverrides?: ReadonlyMap<string, UnitRole>
): StyleSummary[] {
	const isAss = doc.format === 'ass' || doc.format === 'ssa';
	const byStyle = new Map<string, StyleSummary>();
	for (const unit of doc.units) {
		unit.role = classifyUnit(unit, isAss, styleOverrides);
		const summary = byStyle.get(unit.style) ?? { style: unit.style, units: 0, roles: {} };
		summary.units++;
		summary.roles[unit.role] = (summary.roles[unit.role] ?? 0) + 1;
		byStyle.set(unit.style, summary);
	}
	return [...byStyle.values()].sort((a, b) => b.units - a.units);
}
