import { describe, expect, it } from 'vitest';
import type { BackendRequest, BackendResult, TranslationBackend } from './backends/types.js';
import { encodeUnitText } from './markup.js';
import { translateDocument } from './pipeline.js';
import { buildBatchPrompt, maxCharsFor } from './prompt.js';
import { applyShortened, buildShortenPrompt, findLongLines } from './shorten.js';
import { DEFAULT_TRANSLATION_OPTIONS, emptyUsage, type TranslationGroup } from './types.js';
import { chooseBreak } from './wrap.js';

const LIMITS = { readingSpeedCps: 17, maxLineChars: 42 };

function group(id: string, text: string, durationMs: number): TranslationGroup {
	return {
		id,
		role: 'dialogue',
		encoded: encodeUnitText(text, 'dialogue', 'srt'),
		unitIds: [id],
		startMs: 0,
		endMs: durationMs
	};
}

describe('line limits', () => {
	it('derives the budget from the reading speed and the line length', () => {
		expect(maxCharsFor(2000)).toBe(34);
		expect(maxCharsFor(10_000)).toBe(84);
		expect(maxCharsFor(2000, { readingSpeedCps: 12, maxLineChars: 42 })).toBe(24);
		expect(maxCharsFor(10_000, { readingSpeedCps: 17, maxLineChars: 37 })).toBe(74);
		expect(maxCharsFor(200)).toBe(16);
	});

	it('sends the configured budget to the model', () => {
		const prompt = buildBatchPrompt({
			batch: { kind: 'dialogue', groups: [group('g1', 'Hello there.', 2000)] },
			targetLanguage: 'it',
			storySoFar: '',
			learnedTerms: [],
			previous: [],
			following: [],
			limits: { readingSpeedCps: 12, maxLineChars: 42 }
		});
		expect(prompt).toContain('"maxChars":24');
	});

	it('wraps at the configured line length', () => {
		const text = 'Andiamo a casa adesso, che è tardi.';
		expect(chooseBreak(text)).toBe(-1);
		expect(chooseBreak(text, false, 30)).toBeGreaterThan(0);
	});
});

describe('findLongLines', () => {
	// 1 s on screen: budget 17 characters, 19.55 with the 15% tolerance.
	const short = group('g1', 'Wait for me!', 1000);
	const longSource = group('g2', 'I really cannot wait for you any longer.', 1000);

	it('picks lines over budget plus tolerance that are longer than their source', () => {
		const translated = new Map([
			['g1', 'Aspettami, ti prego, per favore!'],
			['g2', 'Non posso più aspettarti, davvero.']
		]);
		const lines = findLongLines([short, longSource], translated, LIMITS, 15);
		// g2 is over budget but shorter than its own source: left alone.
		expect(lines.map((l) => l.group.id)).toEqual(['g1']);
		expect(lines[0]).toMatchObject({ length: 32, budget: 17, target: 17 });
	});

	it('never targets less than the source when the source is over budget too', () => {
		const translated = new Map([['g2', 'Davvero non riesco più ad aspettarti oltre, scusa.']]);
		const [line] = findLongLines([longSource], translated, LIMITS, 15);
		expect(line.target).toBe('I really cannot wait for you any longer.'.length);
	});

	it('follows the tolerance', () => {
		const translated = new Map([['g1', 'Aspettami un attimo!']]); // 20 characters
		expect(findLongLines([short], translated, LIMITS, 15)).toHaveLength(1);
		expect(findLongLines([short], translated, LIMITS, 30)).toHaveLength(0);
	});
});

describe('applyShortened', () => {
	const g1 = group('g1', 'Wait for me!', 1000);
	const g2 = group('g2', '<i>Wait</i> for me!', 1000);
	const lines = findLongLines(
		[g1, g2],
		new Map([
			['g1', 'Aspettami, ti prego, per favore!'],
			['g2', '⟦1⟧Aspettami⟦2⟧, ti prego, per favore!']
		]),
		LIMITS,
		15
	);

	it('keeps a shorter answer and rejects one that loses a placeholder', () => {
		const translated = new Map<string, string>();
		const changed = applyShortened(
			lines,
			{
				translations: [
					{ id: 'g1', text: 'Aspettami!' },
					{ id: 'g2', text: 'Aspettami!' }
				]
			},
			translated,
			true
		);
		expect(changed).toBe(1);
		expect(translated.get('g1')).toBe('Aspettami!');
		expect(translated.has('g2')).toBe(false);
	});

	it('ignores answers that are not shorter or are malformed', () => {
		const translated = new Map<string, string>();
		expect(
			applyShortened(
				lines,
				{
					translations: [
						{ id: 'g1', text: 'Aspettami, ti prego, per favore, davvero!' },
						{ id: 'g2', text: '⟦1⟧Aspettami⟦2⟧!' }
					]
				},
				translated,
				true
			)
		).toBe(1);
		expect(translated.get('g2')).toBe('⟦1⟧Aspettami⟦2⟧!');
		expect(applyShortened(lines, null, translated, true)).toBe(0);
		expect(applyShortened(lines, { translations: 'x' }, translated, true)).toBe(0);
	});

	it('asks for the target length and shows source and current text', () => {
		const prompt = buildShortenPrompt(lines, 'it');
		expect(prompt).toContain('"maxChars":17');
		expect(prompt).toContain('"source":"Wait for me!"');
		expect(prompt).toContain('"current":"Aspettami, ti prego, per favore!"');
		expect(prompt).toContain('Italian');
	});
});

const SRT = [
	'1',
	'00:00:01,000 --> 00:00:02,000',
	'Wait for me!',
	'',
	'2',
	'00:00:03,000 --> 00:00:06,000',
	'Where are you going?',
	''
].join('\n');

function fakeBackend(): TranslationBackend & { prompts: string[] } {
	const prompts: string[] = [];
	return {
		prompts,
		config: { kind: 'openai_compatible', apiKey: 'x', model: 'fake' },
		async complete(request: BackendRequest): Promise<BackendResult> {
			prompts.push(request.prompt);
			const base = { text: '', finishReason: 'stop', servedBy: 'fake', usage: emptyUsage() };
			if (request.prompt.startsWith('New task: these subtitle lines')) {
				const items = JSON.parse(request.prompt.split('Lines:\n')[1]) as Array<{ id: string }>;
				return {
					...base,
					data: { translations: items.map((i) => ({ id: i.id, text: 'Aspettami!' })) }
				};
			}
			const json = /Items to translate[^\n]*\n(.*)/.exec(request.prompt)![1];
			const items = JSON.parse(json) as Array<{ id: string; text: string }>;
			const table: Record<string, string> = {
				'Wait for me!': 'Aspettami, ti prego, per favore!',
				'Where are you going?': 'Dove stai andando?'
			};
			return {
				...base,
				data: {
					translations: items.map((i) => ({ id: i.id, text: table[i.text] ?? i.text })),
					newTerms: [],
					sceneSummary: 'Scene.'
				}
			};
		}
	};
}

describe('pipeline shortening pass', () => {
	const input = {
		text: SRT,
		format: 'srt' as const,
		title: { title: 'Test' },
		options: {
			...DEFAULT_TRANSLATION_OPTIONS,
			characterSheet: false,
			sourceLanguage: 'en',
			targetLanguage: 'it'
		}
	};

	it('shortens the long line with one extra request', async () => {
		const backend = fakeBackend();
		const events: string[] = [];
		const r = await translateDocument({
			...input,
			backend,
			onEvent: (e) => events.push(e.type === 'phase' ? `phase:${e.phase}` : e.type)
		});
		expect(r.ok).toBe(true);
		expect(r.stats).toMatchObject({ longLines: 1, shortened: 1, calls: 2 });
		expect(r.output).toContain('Aspettami!');
		expect(r.output).not.toContain('per favore');
		expect(r.output).toContain('Dove stai andando?');
		expect(events).toContain('phase:shorten');
		expect(events).toContain('shortened');
	});

	it('does nothing when the pass is off', async () => {
		const backend = fakeBackend();
		const r = await translateDocument({
			...input,
			options: { ...input.options, shortenLongLines: false },
			backend
		});
		expect(r.stats).toMatchObject({ longLines: 0, shortened: 0, calls: 1 });
		expect(r.output).toContain('Aspettami, ti prego, per favore!');
	});

	it('keeps the first translation when the shortening request fails', async () => {
		const backend = fakeBackend();
		const complete = backend.complete.bind(backend);
		backend.complete = async (request) => {
			if (request.prompt.startsWith('New task')) throw new Error('network down');
			return complete(request);
		};
		const r = await translateDocument({ ...input, backend });
		expect(r.ok).toBe(true);
		expect(r.stats).toMatchObject({ longLines: 1, shortened: 0 });
		expect(r.output).toContain('Aspettami, ti prego, per favore!');
	});
});
