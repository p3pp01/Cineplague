import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import {
	MAX_SUBTITLE_ARCHIVE_ENTRIES,
	MAX_SUBTITLE_UNCOMPRESSED_BYTES,
	readSubtitleResponse
} from './download-limits.js';
import { extractAllFromZip, extractFromZip } from './providers/mixins.js';

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nCiao\n';

function streamOf(chunks: Uint8Array[]) {
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const next = chunks.shift();
			if (next) controller.enqueue(next);
			else controller.close();
		},
		cancel() {
			cancelled = true;
		}
	});
	return { body, wasCancelled: () => cancelled };
}

describe('readSubtitleResponse', () => {
	it('returns the body of a normal download', async () => {
		const buffer = await readSubtitleResponse(new Response(SRT));
		expect(buffer.toString('utf8')).toBe(SRT);
	});

	it('refuses a declared Content-Length above the cap without reading', async () => {
		const { body, wasCancelled } = streamOf([new Uint8Array(10)]);
		const response = new Response(body, { headers: { 'Content-Length': '2048' } });
		await expect(readSubtitleResponse(response, 1024)).rejects.toThrow(/limit/);
		expect(wasCancelled()).toBe(true);
	});

	it('stops reading a body that grows past the cap', async () => {
		const { body, wasCancelled } = streamOf([new Uint8Array(600), new Uint8Array(600)]);
		await expect(readSubtitleResponse(new Response(body), 1024)).rejects.toThrow(/limit/);
		expect(wasCancelled()).toBe(true);
	});

	it('also caps responses that only offer arrayBuffer()', async () => {
		const double = { arrayBuffer: async () => new ArrayBuffer(2048) };
		await expect(readSubtitleResponse(double, 1024)).rejects.toThrow(/limit/);
	});
});

describe('ZIP extraction limits', () => {
	it('still extracts an ordinary subtitle archive', () => {
		const zip = Buffer.from(
			zipSync({
				'Show.S01E01.it.srt': new TextEncoder().encode(SRT),
				'readme.txt': new Uint8Array(3)
			})
		);
		expect(extractFromZip(zip)?.filename).toBe('Show.S01E01.it.srt');
		expect(extractAllFromZip(zip).map((file) => file.filename)).toEqual(['Show.S01E01.it.srt']);
	});

	it('rejects an archive with too many subtitle entries', () => {
		const entries: Record<string, Uint8Array> = {};
		for (let i = 0; i <= MAX_SUBTITLE_ARCHIVE_ENTRIES; i++) {
			entries[`e${i}.srt`] = new TextEncoder().encode(SRT);
		}
		const zip = Buffer.from(zipSync(entries));
		expect(extractAllFromZip(zip)).toEqual([]);
		expect(extractFromZip(zip)).toBeUndefined();
	});

	it('rejects a subtitle entry that unpacks beyond the size cap', () => {
		const bomb = new Uint8Array(MAX_SUBTITLE_UNCOMPRESSED_BYTES + 1);
		const zip = Buffer.from(zipSync({ 'bomb.srt': bomb }, { level: 9 }));
		expect(zip.length).toBeLessThan(1024 * 1024);
		expect(extractAllFromZip(zip)).toEqual([]);
		expect(extractFromZip(zip)).toBeUndefined();
	});

	it('skips a huge non-subtitle entry instead of inflating it', () => {
		const zip = Buffer.from(
			zipSync(
				{
					'padding.bin': new Uint8Array(MAX_SUBTITLE_UNCOMPRESSED_BYTES + 1),
					'movie.it.srt': new TextEncoder().encode(SRT)
				},
				{ level: 9 }
			)
		);
		expect(extractFromZip(zip)?.filename).toBe('movie.it.srt');
	});
});
