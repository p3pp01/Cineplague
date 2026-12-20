import { describe, expect, it } from 'vitest';
import { inputProtocolArgs } from './ffmpeg-input.js';

describe('inputProtocolArgs', () => {
	it('limits a local file to the file and pipe protocols', () => {
		expect(inputProtocolArgs('/data/media/movies/Film (2020)/Film.mkv')).toEqual([
			'-protocol_whitelist',
			'file,pipe'
		]);
	});

	it('lets a .strm stream use HTTP and TLS only', () => {
		expect(inputProtocolArgs('https://cinephage:3000/api/streaming/x')).toEqual([
			'-protocol_whitelist',
			'http,https,tcp,tls,crypto,data'
		]);
	});
});
