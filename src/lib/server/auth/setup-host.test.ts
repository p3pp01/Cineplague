import { afterEach, describe, expect, it } from 'vitest';
import { isSetupHostAllowed } from './setup-host.js';

const ENV_KEYS = ['ORIGIN', 'BETTER_AUTH_URL', 'BETTER_AUTH_TRUSTED_ORIGINS'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

describe('isSetupHostAllowed', () => {
	it('accepts addresses nobody outside can point at this machine', () => {
		for (const host of [
			'192.168.1.20:3000',
			'10.0.0.5',
			'100.64.0.6:3000',
			'[::1]:3000',
			'localhost:3000',
			'app.localhost',
			'cinephage:3000',
			'nas.local',
			'cinephage.lan:3000',
			'media.home.arpa',
			'svc.internal'
		]) {
			expect(isSetupHostAllowed(host), host).toBe(true);
		}
	});

	it('refuses a public hostname, the shape of a DNS-rebinding attack', () => {
		for (const host of [
			'rebind.attacker.example',
			'evil.com:3000',
			'localhost.evil.com',
			'',
			null
		]) {
			expect(isSetupHostAllowed(host), String(host)).toBe(false);
		}
	});

	it('accepts the public name the operator configured', () => {
		delete process.env.BETTER_AUTH_TRUSTED_ORIGINS;
		delete process.env.BETTER_AUTH_URL;
		process.env.ORIGIN = 'https://cine.example.com';
		expect(isSetupHostAllowed('cine.example.com')).toBe(true);
		expect(isSetupHostAllowed('other.example.com')).toBe(false);
	});
});
