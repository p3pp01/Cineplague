import { describe, expect, it } from 'vitest';
import type { BackendRequest, BackendResult, TranslationBackend } from './backends/types.js';
import { encodeUnitText } from './markup.js';
import { translateDocument } from './pipeline.js';
import { applyReview, buildReviewPrompt, findFlaggedBatches, glossaryConflicts } from './review.js';
import { revertReview, revertReviewText } from './service/review-revert.js';
import {
	DEFAULT_TRANSLATION_OPTIONS,
	emptyUsage,
	type GlossaryEntry,
	type TranslationGroup
} from './types.js';

const LIMITS = { readingSpeedCps: 17, maxLineChars: 42 };

function group(id: string, text: string, durationMs = 3000): TranslationGroup {
	return {
		id,
		role: 'dialogue',
		encoded: encodeUnitText(text, 'dialogue', 'srt'),
		unitIds: [id],
		startMs: 0,
		endMs: durationMs
	};
}

describe('flagging', () => {
	const a = group('g1', 'One.');
	const b = group('g2', 'Two.');
	const c = group('g3', 'Three.');
	const batches = [
		{ kind: 'dialogue' as const, groups: [a, b] },
		{ kind: 'dialogue' as const, groups: [c] }
	];

	it('flags only batches with a repaired group or a glossary conflict', () => {
		expect(findFlaggedBatches(batches, new Set(), new Map())).toEqual([]);
		const repaired = findFlaggedBatches(batches, new Set(['g2']), new Map());
		expect(repaired).toHaveLength(1);
		expect(repaired[0]).toMatchObject({ reasons: ['repaired'], conflicts: [] });
		expect(repaired[0].batch.groups.map((g) => g.id)).toEqual(['g1', 'g2']);

		const conflict = { source: 'Osaka', expected: 'Osaka', proposed: 'Ōsaka' };
		const both = findFlaggedBatches(
			batches,
			new Set(['g3']),
			new Map([['g3', [conflict, conflict]]])
		);
		expect(both).toEqual([
			{ batch: batches[1], reasons: ['repaired', 'glossary'], conflicts: [conflict] }
		]);
	});

	it('finds terms rendered differently from the glossary', () => {
		const glossary: GlossaryEntry[] = [
			{ source: 'Osaka', target: 'Osaka', kind: 'name', note: '' },
			{ source: 'Chiyo-chan', target: 'Chiyo-chan', kind: 'name', note: '' }
		];
		const proposed: GlossaryEntry[] = [
			{ source: 'osaka ', target: 'Ōsaka', kind: 'name', note: '' },
			{ source: 'Chiyo-chan', target: 'chiyo-chan', kind: 'name', note: '' },
			{ source: 'Yomi', target: 'Yomi', kind: 'name', note: '' }
		];
		expect(glossaryConflicts(glossary, proposed)).toEqual([
			{ source: 'Osaka', expected: 'Osaka', proposed: 'Ōsaka' }
		]);
	});
});

describe('applyReview', () => {
	const plain = group('g1', 'Where are you going?', 1000); // budget 17
	const tagged = group('g2', '<i>Wait</i> for me!');
	const groups = [plain, tagged];

	function current() {
		return new Map([
			['g1', 'Dove vai?'],
			['g2', '⟦1⟧Aspettami⟦2⟧!']
		]);
	}

	it('applies a valid correction and keeps the text before it', () => {
		const translated = current();
		const applied = applyReview(
			groups,
			{
				corrections: [
					{ id: 'g2', text: '⟦1⟧Aspetta⟦2⟧ me!', category: 'fluency', note: 'Più naturale.' }
				]
			},
			translated,
			true,
			LIMITS,
			15
		);
		expect(applied).toEqual([
			{
				groupId: 'g2',
				before: '⟦1⟧Aspettami⟦2⟧!',
				after: '⟦1⟧Aspetta⟦2⟧ me!',
				category: 'fluency',
				note: 'Più naturale.'
			}
		]);
		expect(translated.get('g2')).toBe('⟦1⟧Aspetta⟦2⟧ me!');
	});

	it('rejects lost placeholders, unknown ids, no-op and too-long corrections', () => {
		const translated = current();
		const applied = applyReview(
			groups,
			{
				corrections: [
					{ id: 'g2', text: 'Aspettami!', category: 'accuracy', note: '' },
					{ id: 'g9', text: 'Ciao.', category: 'accuracy', note: '' },
					{ id: 'g1', text: 'Dove vai?', category: 'fluency', note: '' }
				]
			},
			translated,
			true,
			LIMITS,
			15
		);
		expect(applied).toEqual([]);
		expect(translated).toEqual(current());

		const longer = applyReview(
			groups,
			{
				corrections: [
					{ id: 'g1', text: 'Ma dove stai andando adesso?', category: 'accuracy', note: '' }
				]
			},
			translated,
			true,
			LIMITS,
			15
		);
		expect(longer).toEqual([]);
		expect(applyReview(groups, null, translated, true, LIMITS, 15)).toEqual([]);
		expect(applyReview(groups, { corrections: 'x' }, translated, true, LIMITS, 15)).toEqual([]);
	});

	it('drops a length correction of a line that was not too long', () => {
		// Source 22 chars, budget 17 +15% = 19: the limit is the source's 22.
		const credits = group('g3', 'Produced by the committee', 1000);
		const translated = new Map([
			['g3', 'Prodotto dal comitato'],
			['g4', 'Era davvero lunghissima questa riga qui']
		]);
		const long = group('g4', 'Short line', 1000);
		const applied = applyReview(
			[credits, long],
			{
				corrections: [
					{ id: 'g3', text: 'Dal comitato', category: 'length', note: 'Troppo lunga.' },
					{ id: 'g4', text: 'Riga lunghissima', category: 'length', note: 'Troppo lunga.' }
				]
			},
			translated,
			true,
			LIMITS,
			15
		);
		expect(applied.map((a) => a.groupId)).toEqual(['g4']);
		expect(translated.get('g3')).toBe('Prodotto dal comitato');
		expect(translated.get('g4')).toBe('Riga lunghissima');
	});

	it('takes the first of repeated ids and defaults an unknown category', () => {
		const translated = current();
		const applied = applyReview(
			groups,
			{
				corrections: [
					{ id: 'g1', text: 'Dove te ne vai?', category: 'style', note: 'x' },
					{ id: 'g1', text: 'Che fai?', category: 'fluency', note: 'y' }
				]
			},
			translated,
			true,
			LIMITS,
			15
		);
		expect(applied).toHaveLength(1);
		expect(applied[0]).toMatchObject({ after: 'Dove te ne vai?', category: 'accuracy' });
	});
});

// Two scenes 50 s apart: two batches.
const SRT = [
	'1',
	'00:00:01,000 --> 00:00:04,000',
	'Where are you going?',
	'',
	'2',
	'00:00:05,000 --> 00:00:08,000',
	'Wait for me!',
	'',
	'3',
	'00:01:00,000 --> 00:01:03,000',
	'Osaka is late again.',
	'',
	'4',
	'00:01:04,000 --> 00:01:07,000',
	'See you tomorrow.',
	''
].join('\n');

const TABLE: Record<string, string> = {
	'Where are you going?': 'Dove stai andando?',
	'Wait for me!': 'Aspettami!',
	'Osaka is late again.': 'Osaka è di nuovo in ritardo.',
	'See you tomorrow.': 'A domani.'
};

const BASE = { text: '', finishReason: 'stop', servedBy: 'fake', usage: emptyUsage() };

/** Translator: answers from TABLE; can break the first answer with a shifted id. */
function translator(
	options: { breakFirstCall?: boolean; newTerms?: (items: string) => GlossaryEntry[] } = {}
): TranslationBackend & { prompts: string[] } {
	const prompts: string[] = [];
	return {
		prompts,
		config: { kind: 'openai_compatible', apiKey: 'x', model: 'fast' },
		async complete(request: BackendRequest): Promise<BackendResult> {
			prompts.push(request.prompt);
			const json = /Items to translate[^\n]*\n(.*)/.exec(request.prompt)![1];
			const items = JSON.parse(json) as Array<{ id: string; text: string }>;
			if (options.breakFirstCall && prompts.length === 1) {
				return {
					...BASE,
					data: { translations: [{ id: 'g999', text: 'x' }], newTerms: [], sceneSummary: '' }
				};
			}
			return {
				...BASE,
				data: {
					translations: items.map((i) => ({ id: i.id, text: TABLE[i.text] ?? i.text })),
					newTerms: options.newTerms?.(json) ?? [],
					sceneSummary: 'Scene.'
				}
			};
		}
	};
}

/** Reviewer: corrects "Dove stai andando?" and tries an id it was not sent. */
function reviewer(): TranslationBackend & { prompts: string[] } {
	const prompts: string[] = [];
	return {
		prompts,
		config: { kind: 'openai_compatible', apiKey: 'x', model: 'strong' },
		async complete(request: BackendRequest): Promise<BackendResult> {
			prompts.push(request.prompt);
			const json = /Lines to review:\n(.*)/.exec(request.prompt)![1];
			const items = JSON.parse(json) as Array<{ id: string; translation: string }>;
			const corrections = items
				.filter((i) => i.translation === 'Dove stai andando?')
				.map((i) => ({ id: i.id, text: 'Dove vai?', category: 'fluency', note: 'Più breve.' }));
			corrections.push({ id: 'g999', text: 'x', category: 'accuracy', note: '' });
			return { ...BASE, data: { corrections } };
		}
	};
}

describe('pipeline review pass', () => {
	const input = {
		text: SRT,
		format: 'srt' as const,
		title: { title: 'Test' },
		options: {
			...DEFAULT_TRANSLATION_OPTIONS,
			characterSheet: false,
			shortenLongLines: false,
			batchMin: 1,
			batchMax: 2,
			sourceLanguage: 'en',
			targetLanguage: 'it'
		}
	};

	it('reviews only the repaired batch, applies the correction and can undo it', async () => {
		const review = reviewer();
		const events: string[] = [];
		const result = await translateDocument({
			...input,
			backend: translator({ breakFirstCall: true }),
			reviewer: review,
			onEvent: (e) => events.push(e.type === 'phase' ? `phase:${e.phase}` : e.type)
		});
		expect(result.ok).toBe(true);
		expect(result.stats.batches).toBe(2);
		expect(review.prompts).toHaveLength(1);
		expect(review.prompts[0]).toContain('Where are you going?');
		const reviewed = /Lines to review:\n(.*)/.exec(review.prompts[0])![1];
		expect(reviewed).toContain('Wait for me!');
		expect(reviewed).not.toContain('See you tomorrow.');
		// The next scene is there only as read-only context.
		expect(review.prompts[0]).toContain(
			'Following lines (context, read-only):\nOsaka is late again.'
		);
		expect(result.output).toContain('Dove vai?');
		expect(result.output).not.toContain('Dove stai andando?');
		expect(result.stats).toMatchObject({ reviewBatches: 1, reviewCorrections: 1 });
		expect(result.review).toMatchObject({
			model: 'strong',
			batches: 1,
			lines: 2,
			reasons: { repaired: 1, glossary: 0 },
			failed: 0,
			corrections: [
				{
					source: 'Where are you going?',
					before: 'Dove stai andando?',
					after: 'Dove vai?',
					category: 'fluency',
					note: 'Più breve.'
				}
			]
		});
		expect(events).toContain('phase:review');
		expect(events).toContain('reviewed');

		// Undoing the review gives back the file the translator alone wrote.
		const plain = await translateDocument({
			...input,
			backend: translator({ breakFirstCall: true })
		});
		expect(plain.review).toBeNull();
		const undone = revertReviewText(result.output, 'srt', result.review!.units);
		expect(undone).toMatchObject({ reverted: 1, skipped: 0 });
		expect(undone.text).toBe(plain.output);
	});

	it('calls no reviewer when nothing is flagged', async () => {
		const review = reviewer();
		const result = await translateDocument({
			...input,
			backend: translator(),
			reviewer: review
		});
		expect(review.prompts).toHaveLength(0);
		expect(result.review).toMatchObject({ batches: 0, corrections: [], units: [] });
		expect(result.output).toContain('Dove stai andando?');
	});

	it('sends a batch whose answer contradicts the glossary, with the conflict', async () => {
		const review = reviewer();
		const result = await translateDocument({
			...input,
			glossary: [{ source: 'Osaka', target: 'Osaka', kind: 'name', note: '' }],
			backend: translator({
				newTerms: (items) =>
					items.includes('Osaka')
						? [{ source: 'Osaka', target: 'Ōsaka', kind: 'name', note: '' }]
						: []
			}),
			reviewer: review
		});
		expect(review.prompts).toHaveLength(1);
		expect(review.prompts[0]).toContain('Osaka: glossary "Osaka", proposed "Ōsaka"');
		expect(review.prompts[0]).toContain('Osaka is late again.');
		expect(result.review).toMatchObject({
			batches: 1,
			reasons: { repaired: 0, glossary: 1 },
			conflicts: [{ source: 'Osaka', expected: 'Osaka', proposed: 'Ōsaka' }]
		});
	});

	it('keeps the translation when the review request fails', async () => {
		const failing: TranslationBackend = {
			config: { kind: 'openai_compatible', apiKey: 'x', model: 'strong' },
			async complete() {
				throw new Error('HTTP 500');
			}
		};
		const result = await translateDocument({
			...input,
			backend: translator({ breakFirstCall: true }),
			reviewer: failing
		});
		expect(result.ok).toBe(true);
		expect(result.output).toContain('Dove stai andando?');
		expect(result.review).toMatchObject({ batches: 1, failed: 1, corrections: [] });
	});
});

describe('undoing a review', () => {
	const units = [{ unitId: 'u1', before: 'Dove stai andando?', after: 'Dove vai?' }];
	const file = '\uFEFF1\n00:00:01,000 --> 00:00:04,000\nDove vai?\n';

	it('reverts only lines still as the reviewer left them', () => {
		expect(revertReviewText(file, 'srt', units)).toEqual({
			text: '\uFEFF1\n00:00:01,000 --> 00:00:04,000\nDove stai andando?\n',
			reverted: 1,
			skipped: 0
		});
		const edited = file.replace('Dove vai?', 'Dove corri?');
		expect(revertReviewText(edited, 'srt', units)).toEqual({
			text: edited,
			reverted: 0,
			skipped: 1
		});
	});

	function job(overrides: Record<string, unknown> = {}) {
		return {
			id: 'job-1',
			status: 'completed',
			resultSubtitleId: 'sub-1',
			result: { stats: {}, review: { model: 'strong', corrections: [{}], units } },
			...overrides
		};
	}

	function deps(found: ReturnType<typeof job> | null, subtitle: Record<string, unknown> | null) {
		const written: string[] = [];
		const results: Array<Record<string, unknown>> = [];
		return {
			written,
			results,
			deps: {
				jobs: {
					getJob: () => found as never,
					setResult: (_id: string, result: Record<string, unknown>) => results.push(result)
				},
				loadSubtitle: async () => subtitle as never,
				write: async (_id: string, content: Buffer) => written.push(content.toString('utf8')),
				now: () => new Date('2026-12-19T22:00:00Z')
			}
		};
	}

	const aiSubtitle = {
		origin: 'ai_translation',
		providerSubtitleId: 'job:job-1',
		format: 'srt',
		text: file
	};

	it('rewrites the file and records the undo', async () => {
		const { written, results, deps: d } = deps(job(), aiSubtitle);
		expect(await revertReview('job-1', d)).toEqual({ status: 'reverted', reverted: 1, skipped: 0 });
		expect(written[0]).toContain('Dove stai andando?');
		expect(results[0].review).toMatchObject({
			revertedAt: '2026-12-19T22:00:00.000Z',
			revertedLines: 1,
			units
		});
	});

	it('refuses when there is nothing to undo or the file is not this job’s', async () => {
		expect(await revertReview('x', deps(null, aiSubtitle).deps)).toEqual({ status: 'not_found' });
		const undone = job({
			result: { review: { units, revertedAt: '2026-12-19T21:00:00Z' } }
		});
		expect(await revertReview('job-1', deps(undone, aiSubtitle).deps)).toEqual({
			status: 'nothing_to_revert'
		});
		expect(
			await revertReview('job-1', deps(job({ status: 'superseded' }), aiSubtitle).deps)
		).toEqual({ status: 'nothing_to_revert' });
		const replaced = { ...aiSubtitle, providerSubtitleId: 'job:job-2' };
		expect(await revertReview('job-1', deps(job(), replaced).deps)).toEqual({
			status: 'subtitle_gone'
		});
		expect(await revertReview('job-1', deps(job(), null).deps)).toEqual({
			status: 'subtitle_gone'
		});
		const edited = { ...aiSubtitle, text: file.replace('Dove vai?', 'Dove corri?') };
		const { written, deps: d } = deps(job(), edited);
		expect(await revertReview('job-1', d)).toEqual({ status: 'unchanged', skipped: 1 });
		expect(written).toEqual([]);
	});
});

describe('buildReviewPrompt', () => {
	it('gives each dialogue line the same length limit as the shortening pass', () => {
		const short = group('g1', 'Where are you going now, friend?', 1000); // source 32 > 19
		const plain = group('g2', 'Hi', 1000); // budget 17 + 15% = 19
		const prompt = buildReviewPrompt({
			flagged: {
				batch: { kind: 'dialogue', groups: [short, plain] },
				reasons: ['repaired'],
				conflicts: []
			},
			translated: new Map([
				['g1', 'Dove vai adesso, amico?'],
				['g2', 'Ciao']
			]),
			targetLanguage: 'it',
			limits: LIMITS,
			thresholdPercent: 15,
			previous: [],
			following: []
		});
		expect(prompt).toContain('"id":"g1"');
		expect(prompt).toMatch(/"id":"g1"[^}]*"maxChars":32/);
		expect(prompt).toMatch(/"id":"g2"[^}]*"maxChars":19/);
		expect(prompt).toContain('never drop information to save characters');
	});
});
