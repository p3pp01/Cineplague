import { describe, expect, it } from 'vitest';
import { isUploadedAvatarPath, uploadedAvatarPath } from './avatar.js';

describe('uploadedAvatarPath', () => {
	it('keeps an uploaded avatar', () => {
		expect(uploadedAvatarPath('/api/user/avatar/AbC123_-x')).toBe('/api/user/avatar/AbC123_-x');
	});

	it('drops external and malformed values', () => {
		for (const image of [
			'https://tracker.example/pixel.png',
			'//tracker.example/pixel.png',
			'http://192.168.1.10/a.png',
			'data:image/png;base64,AAAA',
			'/api/user/avatar/abc/../../x',
			'/api/user/avatar/abc?x=https://tracker.example',
			'/api/user/avatar/',
			'',
			null,
			undefined
		]) {
			expect(uploadedAvatarPath(image)).toBeNull();
		}
		expect(isUploadedAvatarPath(42)).toBe(false);
	});
});
