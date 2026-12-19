import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeSubtitleText } from '../encoding.js';
import type { BackendRequest, BackendResult, TranslationBackend } from './backends/types.js';
import { CHARACTER_SYSTEM_PROMPT, mergeCharacters, parseCharacters } from './characters.js';
import { classifyDocument, looksLikeRomaji, roleFromStyleName } from './classify.js';
import { parseSubtitleDocument, recomposeDocument } from './document.js';
import { decodeUnitText, encodeUnitText, repairTokens } from './markup.js';
import { translateDocument } from './pipeline.js';
import { buildBatches, buildGroups } from './segment.js';
import { DEFAULT_TRANSLATION_OPTIONS, emptyUsage, type TranslationGroup } from './types.js';
import { checkBatch, checkItalian } from './validate.js';
import { chooseBreak, wrapDialogue } from './wrap.js';

const ASS = [
	'[Script Info]',
	'Title: test',
	'ScriptType: v4.00+',
	'',
	'[V4+ Styles]',
	'Format: Name, Fontname, Fontsize',
	'Style: Default,Arial,20',
	'Style: Signs,Arial,20',
	'Style: OP-R,Arial,20',
	'',
	'[Events]',
	'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
	'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,note, with comma',
	'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\an8}Where are you going,\\Nmy friend?',
	'Dialogue: 0,0:00:03.50,0:00:05.00,Default,Koshi,0,0,0,,I said {\\i1}no{\\i0}, okay?',
	'Dialogue: 0,0:00:06.00,0:00:08.00,Signs,,0,0,0,,{\\pos(320,50)}Deer Club',
	'Dialogue: 0,0:00:30.00,0:00:32.00,Signs,,0,0,0,,{\\pos(100,50)\\c&H00FF00&}Deer Club',
	'Dialogue: 0,0:00:10.00,0:00:12.00,OP-R,,0,0,0,,{\\k20}shi{\\k30}ka',
	'Dialogue: 0,0:00:12.00,0:00:13.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}',
	''
].join('\r\n');

const SRT = [
	'1',
	'00:00:01,000 --> 00:00:03,000',
	'Where are you going,',
	'my friend?',
	'',
	'2',
	'00:00:03,500 --> 00:00:05,000',
	'- Wait!',
	'- No.',
	'',
	'3',
	'00:00:05,500 --> 00:00:07,000',
	'<i>It is 10:30.</i>',
	''
].join('\n');

describe('document', () => {
	it('recomposes ASS and SRT unchanged when nothing is translated', () => {
		const ass = parseSubtitleDocument(ASS, 'ass');
		expect(recomposeDocument(ass, new Map())).toBe(ASS);
		const srt = parseSubtitleDocument(SRT, 'srt');
		expect(recomposeDocument(srt, new Map())).toBe(SRT);
	});

	it('parses ASS events after the Format line, skipping comments', () => {
		const doc = parseSubtitleDocument('\uFEFF' + ASS, 'ass');
		expect(doc.units).toHaveLength(6);
		expect(doc.units[0]).toMatchObject({
			startMs: 1000,
			endMs: 3000,
			style: 'Default',
			rawText: '{\\an8}Where are you going,\\Nmy friend?'
		});
		expect(doc.units[1].rawText).toBe('I said {\\i1}no{\\i0}, okay?');
	});

	it('replaces only the text field of ASS lines', () => {
		const doc = parseSubtitleDocument(ASS, 'ass');
		const out = recomposeDocument(doc, new Map([['u2', 'Ho detto\nno']]));
		expect(out).toContain(
			'Dialogue: 0,0:00:03.50,0:00:05.00,Default,Koshi,0,0,0,,Ho detto\\Nno\r\n'
		);
		expect(out.split('\r\n')).toHaveLength(ASS.split('\r\n').length);
	});

	it('replaces multi-line SRT cues with a different number of lines', () => {
		const doc = parseSubtitleDocument(SRT, 'srt');
		expect(doc.units.map((u) => u.lineCount)).toEqual([2, 2, 1]);
		const out = recomposeDocument(doc, new Map([['u1', 'Dove vai, amico?']]));
		expect(out.startsWith('1\n00:00:01,000 --> 00:00:03,000\nDove vai, amico?\n\n2\n')).toBe(true);
	});
});

describe('markup', () => {
	it('keeps leading blocks aside and flattens dialogue breaks', () => {
		const e = encodeUnitText('{\\an8}Where are you going,\\Nmy friend?', 'dialogue', 'ass');
		expect(e.prefix).toBe('{\\an8}');
		expect(e.text).toBe('Where are you going, my friend?');
		expect(e.hadBreak).toBe(true);
	});

	it('turns inline tags into tokens and restores them', () => {
		const e = encodeUnitText('I said {\\i1}no{\\i0}, okay?', 'dialogue', 'ass');
		expect(e.text).toBe('I said ⟦1⟧no⟦2⟧, okay?');
		expect(decodeUnitText(e, 'Ho detto ⟦1⟧no⟦2⟧, ok?')).toBe('Ho detto {\\i1}no{\\i0}, ok?');
	});

	it('keeps line breaks of dash dialogue as tokens', () => {
		const e = encodeUnitText('- Wait!\n- No.', 'dialogue', 'srt');
		expect(e.text).toBe('- Wait!⟦1⟧- No.');
		expect(e.hadBreak).toBe(false);
		expect(decodeUnitText(e, '- Aspetta!⟦1⟧- No.')).toBe('- Aspetta!\n- No.');
	});

	it('repairs tokens lost at the edges, in source order', () => {
		const e = encodeUnitText('<i><b>It is late.</b></i>', 'dialogue', 'srt');
		expect(e.text).toBe('⟦1⟧⟦2⟧It is late.⟦3⟧⟦4⟧');
		expect(repairTokens(e, 'È tardi.')).toBe('⟦1⟧⟦2⟧È tardi.⟦3⟧⟦4⟧');
		const mid = encodeUnitText('I said {\\i1}no{\\i0}, okay?', 'dialogue', 'ass');
		expect(repairTokens(mid, 'Ho detto no, ok?')).toBeNull();
	});
});

describe('classify', () => {
	it('reads conventional style names', () => {
		expect(roleFromStyleName('Default')).toBe('dialogue');
		expect(roleFromStyleName('Signs')).toBe('sign');
		expect(roleFromStyleName('OP-R')).toBe('original');
		expect(roleFromStyleName('ED-E')).toBe('song');
		expect(roleFromStyleName('op kara')).toBe('karaoke');
		expect(roleFromStyleName('Fancy42')).toBeNull();
	});

	it('detects romaji', () => {
		expect(looksLikeRomaji('kimi no namae wo yonde mitai')).toBe(true);
		expect(looksLikeRomaji('I want to call your name')).toBe(false);
	});

	it('assigns roles to a document', () => {
		const doc = parseSubtitleDocument(ASS, 'ass');
		classifyDocument(doc);
		expect(doc.units.map((u) => u.role)).toEqual([
			'dialogue',
			'dialogue',
			'sign',
			'sign',
			'karaoke',
			'drawing'
		]);
	});
});

describe('segment', () => {
	it('dedupes signs by text but dialogue only at the same time', () => {
		const lines = [
			'[Events]',
			'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
			'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Thank you.',
			'Dialogue: 1,0:00:01.00,0:00:02.00,Default,,0,0,0,,Thank you.',
			'Dialogue: 0,0:00:09.00,0:00:10.00,Default,,0,0,0,,Thank you.',
			'Dialogue: 0,0:00:06.00,0:00:08.00,Signs,,0,0,0,,{\\pos(1,1)}Deer Club',
			'Dialogue: 0,0:00:30.00,0:00:32.00,Signs,,0,0,0,,{\\pos(2,2)}Deer Club'
		].join('\n');
		const doc = parseSubtitleDocument(lines, 'ass');
		classifyDocument(doc);
		const groups = buildGroups(doc, new Set(['dialogue', 'sign']));
		expect(groups.map((g) => [g.role, g.unitIds.length])).toEqual([
			['dialogue', 2],
			['sign', 2],
			['dialogue', 1]
		]);
	});

	it('packs dialogue into batches within the limits', () => {
		const groups: TranslationGroup[] = Array.from({ length: 130 }, (_, i) => ({
			id: `g${i + 1}`,
			role: 'dialogue',
			encoded: encodeUnitText(`Line ${i}`, 'dialogue', 'srt'),
			unitIds: [`u${i + 1}`],
			// A long pause after every 25 lines.
			startMs: i * 2000 + Math.floor(i / 25) * 60_000,
			endMs: i * 2000 + Math.floor(i / 25) * 60_000 + 1500
		}));
		const batches = buildBatches(groups, { sceneGapMs: 20_000, batchMin: 10, batchMax: 60 });
		expect(batches.flatMap((b) => b.groups)).toHaveLength(130);
		for (const b of batches) {
			expect(b.groups.length).toBeLessThanOrEqual(60);
			expect(b.groups.length).toBeGreaterThanOrEqual(10);
		}
	});
});

describe('validate', () => {
	const group = (id: string, text: string): TranslationGroup => ({
		id,
		role: 'dialogue',
		encoded: encodeUnitText(text, 'dialogue', 'srt'),
		unitIds: [id],
		startMs: 0,
		endMs: 1000
	});

	it('rejects unknown ids as a batch error', () => {
		const c = checkBatch([group('g1', 'Hello there.')], [{ id: 'g9', text: 'Ciao.' }], true);
		expect(c.batchError).toMatch(/unknown ids/);
	});

	it('rejects lost placeholders and changed numbers per line', () => {
		const groups = [
			group('g1', 'I said <i>no</i>, okay?'),
			group('g2', 'It is 10:30.'),
			group('g3', 'Fine.')
		];
		const c = checkBatch(
			groups,
			[
				{ id: 'g1', text: 'Ho detto no, ok?' },
				{ id: 'g2', text: 'Sono le 11:30.' },
				{ id: 'g3', text: 'Va bene.' }
			],
			true
		);
		expect(c.batchError).toBeUndefined();
		expect(c.rejected.get('g1')).toBe('tokens');
		expect(c.rejected.get('g2')).toBe('numbers');
		expect(c.accepted.get('g3')).toBe('Va bene.');
	});

	it('flags an English answer', () => {
		const english =
			'I do not know what you are talking about, but it is not my problem and I will not do it for you.';
		expect(checkItalian([english, english]).ok).toBe(false);
		expect(
			checkItalian([
				'Non so di cosa parli, ma non è un mio problema e non lo farò per te, mai e poi mai.',
				'Adesso vado a casa con lei e ci vediamo domani, va bene? Così è più facile.'
			]).ok
		).toBe(true);
	});
});

describe('characters', () => {
	it('keeps known entries, fills unknown genders and adds aliases and new characters', () => {
		const known = [
			{ name: 'Torako', gender: 'unknown' as const, aliases: [], note: '' },
			{ name: 'Noko', gender: 'female' as const, aliases: [], note: 'deer girl', locked: true }
		];
		const found = parseCharacters({
			characters: [
				{ name: 'Koshitan', gender: 'female', aliases: ['Torako'], note: 'class president' },
				{ name: 'Noko', gender: 'male', aliases: ['Nokotan'], note: '' },
				{ name: 'Anko', gender: 'nonsense', aliases: [], note: '' },
				{ name: '', gender: 'male', aliases: [], note: '' }
			]
		});
		const merged = mergeCharacters(known, found);
		expect(merged).toEqual([
			{ name: 'Torako', gender: 'female', aliases: ['Koshitan'], note: 'class president' },
			{ name: 'Noko', gender: 'female', aliases: [], note: 'deer girl', locked: true },
			{ name: 'Anko', gender: 'unknown', aliases: [], note: '' }
		]);
	});

	it('reads speaker names from ASS events', () => {
		const doc = parseSubtitleDocument(ASS, 'ass');
		expect(doc.units[1].speaker).toBe('Koshi');
		expect(doc.units[0].speaker).toBeUndefined();
	});
});

describe('wrap', () => {
	it('breaks long lines bottom-heavy at punctuation', () => {
		const text = 'Se non ti sbrighi, perderemo il treno delle otto per Milano.';
		const at = chooseBreak(text);
		expect(text.slice(0, at)).toBe('Se non ti sbrighi,');
		expect(wrapDialogue('Va bene.', '\n')).toBe('Va bene.');
	});
});

/** Fake backend: "translates" by a lookup table; can refuse or drop ids. */
function fakeBackend(
	table: Record<string, string>,
	behaviour: { refuseIf?: (prompt: string) => boolean; dropFirstCall?: boolean } = {}
): TranslationBackend & { prompts: string[]; contexts: string[] } {
	const prompts: string[] = [];
	const contexts: string[] = [];
	let calls = 0;
	return {
		prompts,
		contexts,
		config: { kind: 'openai_compatible', apiKey: 'x', model: 'fake' },
		async complete(request: BackendRequest): Promise<BackendResult> {
			const base = { text: '', finishReason: 'stop', servedBy: 'fake', usage: emptyUsage() };
			if (request.system === CHARACTER_SYSTEM_PROMPT) {
				return {
					...base,
					data: {
						characters: [
							{ name: 'Koshi', gender: 'female', aliases: ['Koshitan'], note: 'student' }
						]
					}
				};
			}
			calls++;
			prompts.push(request.prompt);
			contexts.push(request.context);
			if (behaviour.refuseIf?.(request.prompt)) return { ...base, data: null, refusal: 'policy' };
			const itemsJson = /Items to translate[^\n]*\n(.*)/.exec(request.prompt)![1];
			const items = JSON.parse(itemsJson) as Array<{ id: string; text: string }>;
			let translations = items.map((i) => ({ id: i.id, text: table[i.text] ?? `[${i.text}]` }));
			if (behaviour.dropFirstCall && calls === 1) translations = [{ id: 'g999', text: 'x' }];
			return { ...base, data: { translations, newTerms: [], sceneSummary: 'Scene.' } };
		}
	};
}

const TABLE: Record<string, string> = {
	'Where are you going, my friend?': 'Dove stai andando, amica mia?',
	'I said ⟦1⟧no⟦2⟧, okay?': 'Ho detto ⟦1⟧no⟦2⟧, ok?',
	'Deer Club': 'Club dei Cervi'
};

/** Refuse batches whose items (not the context lines) contain the first line. */
const refusesFirstLine = (prompt: string) =>
	/Items to translate[^\n]*\n.*Where are you going/.test(prompt);

describe('pipeline', () => {
	const input = {
		text: ASS,
		format: 'ass' as const,
		title: { title: 'Test' },
		options: { ...DEFAULT_TRANSLATION_OPTIONS, sourceLanguage: 'en', targetLanguage: 'it' }
	};

	it('translates dialogue and signs and leaves everything else untouched', async () => {
		const backend = fakeBackend(TABLE);
		const r = await translateDocument({ ...input, backend });
		expect(r.ok).toBe(true);
		const lines = r.output.split('\r\n');
		expect(lines).toHaveLength(ASS.split('\r\n').length);
		expect(r.output).toContain(',,{\\an8}Dove stai andando, amica mia?\r\n');
		expect(r.output).toContain(',Koshi,0,0,0,,Ho detto {\\i1}no{\\i0}, ok?\r\n');
		expect(r.output).toContain(',,{\\pos(320,50)}Club dei Cervi\r\n');
		expect(r.output).toContain(',,{\\pos(100,50)\\c&H00FF00&}Club dei Cervi\r\n');
		expect(r.output).toContain(',,{\\k20}shi{\\k30}ka\r\n');
		expect(r.output).toContain('Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,note, with comma');
		// The two identical signs were translated once.
		expect(backend.prompts.filter((p) => p.includes('Deer Club'))).toHaveLength(1);
	});

	it('builds a character sheet first and sends it with every batch, with speakers', async () => {
		const backend = fakeBackend(TABLE);
		const r = await translateDocument({
			...input,
			backend,
			characters: [{ name: 'Nokotan', gender: 'female', aliases: [], note: '', locked: true }]
		});
		expect(r.characters.map((c) => c.name)).toEqual(['Nokotan', 'Koshi']);
		expect(r.stats.calls).toBe(backend.prompts.length + 1);
		for (const c of backend.contexts) expect(c).toContain('- Koshi (also: Koshitan): female');
		expect(backend.prompts[0]).toContain('"speaker":"Koshi"');
	});

	it('translates without a sheet when the character pass is off', async () => {
		const backend = fakeBackend(TABLE);
		const r = await translateDocument({
			...input,
			options: { ...input.options, characterSheet: false },
			backend
		});
		expect(r.characters).toEqual([]);
		expect(backend.contexts[0]).not.toContain('Character sheet');
	});

	it('retries a batch with wrong ids and tells the model why', async () => {
		const backend = fakeBackend(TABLE, { dropFirstCall: true });
		const r = await translateDocument({ ...input, backend });
		expect(r.ok).toBe(true);
		expect(r.stats.retries).toBeGreaterThan(0);
		expect(backend.prompts[1]).toMatch(/previous answer.*problems/);
	});

	it('splits refused batches and sends refused single lines to the fallback', async () => {
		const backend = fakeBackend(TABLE, { refuseIf: refusesFirstLine });
		const fallback = fakeBackend(TABLE);
		const r = await translateDocument({ ...input, backend, fallback });
		expect(r.ok).toBe(true);
		expect(r.stats.refusals).toBeGreaterThan(0);
		expect(r.stats.fallbackCalls).toBe(1);
		expect(r.output).toContain('Dove stai andando, amica mia?');
	});

	it('fails the document when dialogue cannot be translated', async () => {
		const backend = fakeBackend(TABLE, { refuseIf: refusesFirstLine });
		const r = await translateDocument({ ...input, backend });
		expect(r.ok).toBe(false);
		expect(r.failedDialogue).toEqual(['u1']);
	});
});

// Byte-identical round trip on real files: SUBTITLE_CORPUS=<file with one path per line>.
const corpus = process.env.SUBTITLE_CORPUS;
describe.skipIf(!corpus)('real corpus round trip', () => {
	it('recomposes every file byte-identically and encodes/decodes every unit', () => {
		const paths = readFileSync(corpus!, 'utf8').split('\n').filter(Boolean);
		let units = 0;
		for (const path of paths) {
			const text = decodeSubtitleText(readFileSync(path)).text.replace(/^\uFEFF/, '');
			const format = path.toLowerCase().endsWith('.srt') ? 'srt' : 'ass';
			const doc = parseSubtitleDocument(text, format);
			classifyDocument(doc);
			expect(recomposeDocument(doc, new Map()), path).toBe(text);
			// Identity "translation" through the token layer must keep every unit,
			// apart from whitespace (dialogue is trimmed and runs of spaces collapsed).
			const norm = (t: string) => t.replace(/\s+/g, ' ').replace(/\} /g, '}').trim();
			for (const u of doc.units) {
				const e = encodeUnitText(u.rawText, u.role, format);
				if (e.hadBreak) continue; // flattened breaks are re-wrapped, not restored
				expect(norm(decodeUnitText(e, e.text)), `${path} ${u.id}`).toBe(norm(u.rawText));
			}
			units += doc.units.length;
		}
		expect(units).toBeGreaterThan(0);
	});
});
