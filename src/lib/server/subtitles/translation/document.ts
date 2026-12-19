/**
 * Parse a subtitle file into translation units and write translations back.
 *
 * Only the text of each cue is ever replaced. Headers, styles, embedded fonts,
 * comments, `Comment:` lines, cue numbers, timings and unknown sections are
 * kept exactly as they were, so recomposing with no translations returns the
 * original text.
 */

import type { SubtitleDocument, SubtitleUnit, TranslatableFormat } from './types.js';

const SRT_TIMING_RE =
	/^\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
const VTT_TIMING_RE =
	/^\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{3})/;
const ASS_TIME_RE = /^\s*(\d+):(\d{2}):(\d{2})[.:](\d{1,3})\s*$/;

/** ASS events have these fields before Text when the file has no Format line. */
const DEFAULT_ASS_FIELDS_BEFORE_TEXT = 9;

function splitLines(text: string): { lines: string[]; eol: '\n' | '\r\n'; trailingEol: boolean } {
	const eol: '\n' | '\r\n' = text.includes('\r\n') ? '\r\n' : '\n';
	const trailingEol = text.endsWith('\n');
	const body = trailingEol ? text.slice(0, text.endsWith('\r\n') ? -2 : -1) : text;
	const lines = body.split(/\r?\n/);
	return { lines, eol, trailingEol };
}

function fractionToMs(fraction: string): number {
	// "5" -> 500, "45" -> 450 (ASS centiseconds), "123" -> 123
	return Math.round(Number(`0.${fraction}`) * 1000);
}

function hmsToMs(h: string | undefined, m: string, s: string, fraction: string): number {
	return (Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s)) * 1000 + fractionToMs(fraction);
}

function parseAssTime(value: string): number {
	const m = ASS_TIME_RE.exec(value);
	if (!m) return 0;
	return hmsToMs(m[1], m[2], m[3], m[4]);
}

/**
 * Position just after the `fieldsBeforeText`-th comma of an ASS event line,
 * i.e. where its Text field starts. Returns -1 when the line has too few fields.
 */
export function assTextOffset(line: string, fieldsBeforeText: number): number {
	const colon = line.indexOf(':');
	if (colon < 0) return -1;
	let pos = colon + 1;
	for (let i = 0; i < fieldsBeforeText; i++) {
		const comma = line.indexOf(',', pos);
		if (comma < 0) return -1;
		pos = comma + 1;
	}
	return pos;
}

function parseAss(text: string, format: 'ass' | 'ssa'): SubtitleDocument {
	const { lines, eol, trailingEol } = splitLines(text);
	const units: SubtitleUnit[] = [];
	let section = '';
	let fieldNames: string[] | null = null;
	let fieldsBeforeText = DEFAULT_ASS_FIELDS_BEFORE_TEXT;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
		if (header) {
			section = header[1].trim().toLowerCase();
			continue;
		}
		if (section !== 'events') continue;

		if (/^Format\s*:/i.test(line)) {
			fieldNames = line
				.slice(line.indexOf(':') + 1)
				.split(',')
				.map((f) => f.trim().toLowerCase());
			const textIndex = fieldNames.indexOf('text');
			fieldsBeforeText = textIndex >= 0 ? textIndex : fieldNames.length - 1;
			continue;
		}
		if (!/^Dialogue\s*:/i.test(line)) continue;

		const offset = assTextOffset(line, fieldsBeforeText);
		if (offset < 0) continue;
		const fields = line
			.slice(line.indexOf(':') + 1, offset - 1)
			.split(',')
			.map((f) => f.trim());
		const names = fieldNames ?? [
			'layer',
			'start',
			'end',
			'style',
			'name',
			'marginl',
			'marginr',
			'marginv',
			'effect'
		];
		const field = (name: string) => {
			const idx = names.indexOf(name);
			return idx >= 0 ? (fields[idx] ?? '') : '';
		};
		units.push({
			id: `u${units.length + 1}`,
			lineIndex: i,
			lineCount: 1,
			startMs: parseAssTime(field('start')),
			endMs: parseAssTime(field('end')),
			style: field('style'),
			rawText: line.slice(offset),
			role: 'skip',
			speaker: field('name') || undefined
		});
	}

	return { format, lines, eol, trailingEol, units, assFieldsBeforeText: fieldsBeforeText };
}

function parseCueBased(text: string, format: 'srt' | 'vtt'): SubtitleDocument {
	const { lines, eol, trailingEol } = splitLines(text);
	const units: SubtitleUnit[] = [];
	const timingRe = format === 'srt' ? SRT_TIMING_RE : VTT_TIMING_RE;

	for (let i = 0; i < lines.length; i++) {
		const m = timingRe.exec(lines[i]);
		if (!m) continue;
		const startMs = hmsToMs(m[1], m[2], m[3], m[4]);
		const endMs = hmsToMs(m[5], m[6], m[7], m[8]);
		let j = i + 1;
		while (j < lines.length && lines[j].trim() !== '' && !timingRe.test(lines[j])) j++;
		// A numeric line right before the next timing line is that cue's number.
		let end = j;
		if (
			j < lines.length &&
			timingRe.test(lines[j]) &&
			end - 1 > i &&
			/^\s*\d+\s*$/.test(lines[end - 1])
		) {
			end--;
		}
		units.push({
			id: `u${units.length + 1}`,
			lineIndex: i + 1,
			lineCount: end - (i + 1),
			startMs,
			endMs,
			style: '',
			rawText: lines.slice(i + 1, end).join('\n'),
			role: 'skip'
		});
		i = end - 1;
	}

	return { format, lines, eol, trailingEol, units };
}

/** Parse decoded subtitle text. The format must already be known (sniffed from content). */
export function parseSubtitleDocument(text: string, format: TranslatableFormat): SubtitleDocument {
	const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
	if (format === 'ass' || format === 'ssa') return parseAss(clean, format);
	return parseCueBased(clean, format);
}

/**
 * Write new texts (unit id -> raw text in the file's own markup) back into the
 * document. Units without an entry keep their original text.
 */
export function recomposeDocument(doc: SubtitleDocument, texts: Map<string, string>): string {
	const replaceAt = new Map<number, { unit: SubtitleUnit; text: string }>();
	for (const unit of doc.units) {
		const text = texts.get(unit.id);
		// An empty cue has no text line to replace.
		if (text !== undefined && unit.lineCount > 0) replaceAt.set(unit.lineIndex, { unit, text });
	}

	const out: string[] = [];
	for (let i = 0; i < doc.lines.length; i++) {
		const replacement = replaceAt.get(i);
		if (!replacement) {
			out.push(doc.lines[i]);
			continue;
		}
		const { unit, text } = replacement;
		if (doc.format === 'ass' || doc.format === 'ssa') {
			const line = doc.lines[i];
			const offset = assTextOffset(line, doc.assFieldsBeforeText ?? DEFAULT_ASS_FIELDS_BEFORE_TEXT);
			// ASS text cannot contain a real newline: the format uses \N.
			out.push(line.slice(0, offset) + text.replace(/\r?\n/g, '\\N'));
		} else {
			// Cue text must not contain a blank line, which would end the cue.
			const textLines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
			out.push(...textLines);
			i += unit.lineCount - 1;
		}
	}

	const body = out.join(doc.eol);
	return doc.trailingEol ? body + doc.eol : body;
}
