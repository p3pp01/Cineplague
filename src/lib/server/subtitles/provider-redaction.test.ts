import { describe, expect, it } from 'vitest';

import { redactProviderSubtitleId } from './provider-redaction';

describe('redactProviderSubtitleId', () => {
	it('redacts an api key stored in a SubDL id', () => {
		expect(redactProviderSubtitleId('/subtitle/3735348-8657085.zip?api_key=secret-value')).toBe(
			'/subtitle/3735348-8657085.zip?api_key=[REDACTED]'
		);
	});

	it('redacts every credential parameter and keeps the others', () => {
		const redacted = redactProviderSubtitleId(
			'https://example.test/dl?id=7&token=abc&apikey=def&lang=en#frag'
		);

		expect(redacted).toBe(
			'https://example.test/dl?id=7&token=[REDACTED]&apikey=[REDACTED]&lang=en#frag'
		);
		expect(redacted).not.toMatch(/abc|def/);
	});

	it('leaves ids without a query string, and missing ids, unchanged', () => {
		expect(redactProviderSubtitleId('/subtitle/1-2.zip')).toBe('/subtitle/1-2.zip');
		expect(redactProviderSubtitleId('8524931')).toBe('8524931');
		expect(redactProviderSubtitleId(null)).toBeNull();
		expect(redactProviderSubtitleId(undefined)).toBeUndefined();
	});
});
