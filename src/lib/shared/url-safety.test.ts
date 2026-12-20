import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, safeExternalUrl, safeInternalPath } from './url-safety.js';

describe('safeExternalUrl', () => {
	it('keeps same-origin relative paths and fragments', () => {
		expect(safeExternalUrl('/library/movies')).toBe('/library/movies');
		expect(safeExternalUrl('#section')).toBe('#section');
	});

	it('rejects protocol-relative redirects', () => {
		expect(safeExternalUrl('//evil.example/phish')).toBeNull();
		expect(isSafeExternalUrl('//evil.example/phish')).toBe(false);
	});

	it('rejects executable schemes', () => {
		expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
		expect(safeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
	});

	it('accepts http, https, magnet and mailto', () => {
		expect(safeExternalUrl('https://example.com/a')).toBe('https://example.com/a');
		expect(safeExternalUrl('magnet:?xt=urn:btih:abc')).toBe('magnet:?xt=urn:btih:abc');
		expect(safeExternalUrl('mailto:a@b.example')).toBe('mailto:a@b.example');
	});
});

describe('safeInternalPath', () => {
	it('keeps paths on this origin', () => {
		expect(safeInternalPath('/settings/library/naming')).toBe('/settings/library/naming');
		expect(safeInternalPath('/library/tv?q=a#x')).toBe('/library/tv?q=a#x');
	});

	it('refuses absolute URLs and every protocol-relative spelling', () => {
		for (const value of [
			'https://evil.example/',
			'javascript:alert(1)',
			'//evil.example',
			'/\\evil.example',
			'\\\\evil.example',
			'/\t/evil.example',
			'/\n/evil.example',
			'settings/library',
			''
		]) {
			expect(safeInternalPath(value), JSON.stringify(value)).toBeNull();
		}
	});

	it('closes the same hole in safeExternalUrl', () => {
		expect(safeExternalUrl('/\\evil.example')).toBeNull();
		expect(safeExternalUrl('/library/movies')).toBe('/library/movies');
	});
});
