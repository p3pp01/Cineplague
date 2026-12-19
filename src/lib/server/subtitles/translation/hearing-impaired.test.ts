import { describe, expect, it } from 'vitest';
import {
	hearingImpairedShare,
	stripHearingImpaired,
	stripHearingImpairedCue,
	withoutHearingImpairedNotes
} from './hearing-impaired.js';
import { parseSubtitleDocument } from './document.js';

describe('stripHearingImpairedCue', () => {
	it.each([
		['(wind whooshing)', null],
		['(Ko gasps)', null],
		['(opening theme)', null],
		['[door slams]', null],
		['(MUSIC PLAYING)', null],
		['Wait. [laughs]', 'Wait.'],
		["[woman] You don't believe me, do you?", "You don't believe me, do you?"],
		['NAZUNA: Hey, wait up!', 'Hey, wait up!'],
		['(laughs) That was close.', 'That was close.'],
		['That was close. (chuckles)', 'That was close.'],
		['(Ko exhales sharply)', null],
		['<i>(upbeat music)</i>', null],
		['<i>[radio] Stay tuned.</i>', '<i>Stay tuned.</i>'],
		['♪ That day we were accomplices ♪', null],
		['♪ upbeat music ♪', null]
	])('%s', (input, expected) => {
		expect(stripHearingImpairedCue(input, 'srt')).toBe(expected);
	});

	it('keeps on-screen text written in title case, and numbers', () => {
		expect(stripHearingImpairedCue('(Student Council Room)', 'srt')).toBe('(Student Council Room)');
		expect(stripHearingImpairedCue('(Even the Student Council Has Its Holes!)', 'srt')).toBe(
			'(Even the Student Council Has Its Holes!)'
		);
		expect(stripHearingImpairedCue('- Part-timer (20)', 'srt')).toBe('- Part-timer (20)');
	});

	it('keeps thoughts, glosses, sound effects on screen and notes in mid-sentence', () => {
		for (const line of [
			'(How rude)',
			'(What was that?)',
			'(We met up and hung out)',
			'(Phew)',
			'(Sparkle, sparkle)',
			'"Nihongo (Japanese)" is Japanese. Then,',
			'(blue spring) supposed to be?',
			'I told you (chuckles) so.',
			'You want my [CENSORED]?',
			'[Sign: Courtyard]',
			'Amazing! [Well-endowed]',
			'NEXT TIME: ALLY OF JUSTICE',
			'(STOP)'
		]) {
			expect(stripHearingImpairedCue(line, 'srt')).toBe(line);
		}
	});

	it('never touches parentheses inside tags', () => {
		const line = '{\\fs30\\b1\\t(\\fscx92\\fscy92)\\frz1.704}Draw smaller!';
		expect(stripHearingImpairedCue(line, 'srt')).toBe(line);
		const fade = '{\\fad(250,250)}(wind whooshing)';
		expect(stripHearingImpairedCue(fade, 'ass')).toBeNull();
	});

	it('drops the dash when only one speaker is left', () => {
		expect(stripHearingImpairedCue('- (gasps)\n- What was that?', 'srt')).toBe('What was that?');
		expect(stripHearingImpairedCue('- [man] Run!\n- Where?', 'srt')).toBe('- Run!\n- Where?');
	});

	it('works line by line in ASS and leaves signs and karaoke alone', () => {
		expect(stripHearingImpairedCue('{\\i1}(sighs){\\i0}\\NFine.', 'ass')).toBe('Fine.');
		expect(stripHearingImpairedCue('{\\pos(320,50)}(Student Council)', 'ass')).toBe(
			'{\\pos(320,50)}(Student Council)'
		);
		expect(stripHearingImpairedCue('{\\k20}(la){\\k30}(la)', 'ass')).toBe('{\\k20}(la){\\k30}(la)');
	});
});

describe('stripHearingImpaired', () => {
	const srt = [
		'1',
		'00:00:01,000 --> 00:00:02,000',
		'(wind whooshing)',
		'',
		'2',
		'00:00:03,000 --> 00:00:04,000',
		'[woman] Is that you?',
		'',
		'3',
		'00:00:05,000 --> 00:00:06,000',
		'♪ That day we were accomplices ♪',
		'',
		'4',
		'00:00:07,000 --> 00:00:08,000',
		'- (gasps)',
		'- Yes, it is.',
		''
	].join('\r\n');

	it('drops empty cues, renumbers, and keeps the line endings and BOM', () => {
		const result = stripHearingImpaired('\ufeff' + srt, 'srt')!;
		expect(result.removedCues).toBe(2);
		expect(result.changedCues).toBe(2);
		expect(result.text).toBe(
			'\ufeff' +
				[
					'1',
					'00:00:03,000 --> 00:00:04,000',
					'Is that you?',
					'',
					'2',
					'00:00:07,000 --> 00:00:08,000',
					'Yes, it is.',
					''
				].join('\r\n')
		);
		const doc = parseSubtitleDocument(result.text, 'srt');
		expect(doc.units.map((u) => u.rawText)).toEqual(['Is that you?', 'Yes, it is.']);
	});

	it('removes ASS events left empty and rewrites the others', () => {
		const ass = [
			'[Script Info]',
			'ScriptType: v4.00+',
			'',
			'[Events]',
			'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
			'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,(door slams)',
			'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,[Ko] Hey, Nazuna.',
			'Dialogue: 0,0:00:05.00,0:00:06.00,Sign,,0,0,0,,{\\pos(10,10)}(Komori Housing Complex)',
			''
		].join('\n');
		const result = stripHearingImpaired(ass, 'ass')!;
		expect(result.removedCues).toBe(1);
		expect(result.text).not.toContain('door slams');
		expect(result.text).toContain('Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Hey, Nazuna.');
		expect(result.text).toContain('{\\pos(10,10)}(Komori Housing Complex)');
	});

	it('returns null when there is nothing to remove', () => {
		expect(stripHearingImpaired('1\n00:00:01,000 --> 00:00:02,000\nHello.\n', 'srt')).toBeNull();
	});
});

describe('withoutHearingImpairedNotes', () => {
	const plain = (n: number, note: string | null) =>
		Array.from({ length: n }, (_, i) => {
			const text = i === 0 && note ? note : `Line ${i}.`;
			return `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},500\n${text}\n`;
		}).join('\n');

	it('strips a flagged HI source', () => {
		expect(withoutHearingImpairedNotes(plain(50, '(laughs)'), 'srt', true)?.removedCues).toBe(1);
	});

	it('leaves an unflagged source with a stray parenthesis alone', () => {
		const text = plain(50, '(sighs)');
		expect(hearingImpairedShare(parseSubtitleDocument(text, 'srt'))).toBeCloseTo(0.02);
		expect(withoutHearingImpairedNotes(text, 'srt', false)).toBeNull();
	});

	it('does not take a bracket in mid-sentence for a note in an unflagged file', () => {
		const lines = Array.from({ length: 10 }, (_, i) =>
			i < 3 ? `You want my [CENSORED] ${i}?` : `Line ${i}.`
		);
		const text = lines
			.map((l, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i},500\n${l}\n`)
			.join('\n');
		expect(hearingImpairedShare(parseSubtitleDocument(text, 'srt'))).toBe(0);
		expect(withoutHearingImpairedNotes(text, 'srt', false)).toBeNull();
	});

	it('leaves lines without notes byte for byte', () => {
		const text =
			"1\n00:00:01,000 --> 00:00:02,000\nNakamura's \n\n2\n00:00:03,000 --> 00:00:04,000\n(laughs)\n";
		expect(stripHearingImpaired(text, 'srt')?.text).toBe(
			"1\n00:00:01,000 --> 00:00:02,000\nNakamura's \n"
		);
	});

	it('strips an unflagged source full of notes', () => {
		const text = plain(20, '(sighs)');
		expect(withoutHearingImpairedNotes(text, 'srt', false)?.removedCues).toBe(1);
	});
});
