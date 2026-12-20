/**
 * Which Host may claim a fresh instance.
 *
 * Until setup completes, the first account to sign up becomes the admin.
 * A DNS-rebinding page can reach a LAN-only instance from the victim's
 * browser: the attacker's domain is made to resolve to the instance's
 * private address, so the browser sends the requests with
 * `Host: attacker.example` and treats them as same-origin. The first-admin
 * sign-up therefore accepts only a Host that no outside party can point at
 * this machine:
 *  - an IP literal, `localhost` or `*.localhost`;
 *  - a single-label name (`cinephage`, a Docker service name);
 *  - a private-use suffix (`.local`, `.lan`, `.home`, `.home.arpa`,
 *    `.internal`, `.localdomain`, `.intranet`, `.corp`, `.private`);
 *  - the host of ORIGIN, BETTER_AUTH_URL or BETTER_AUTH_TRUSTED_ORIGINS,
 *    which an operator sets to the public name they set up through.
 */
import { isIP } from 'node:net';
import { getConfiguredTrustedOrigins } from '#lib/server/utils/origin.js';

const PRIVATE_USE_SUFFIXES = [
	'.localhost',
	'.local',
	'.lan',
	'.home',
	'.home.arpa',
	'.internal',
	'.localdomain',
	'.intranet',
	'.corp',
	'.private'
];

/** Hostname of a Host header value, lowercased, without port or brackets. */
export function hostnameOf(hostHeader: string): string | null {
	const trimmed = hostHeader.trim().toLowerCase();
	if (!trimmed) return null;
	try {
		const hostname = new URL(`http://${trimmed}`).hostname;
		return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
	} catch {
		return null;
	}
}

export function isSetupHostAllowed(hostHeader: string | null | undefined): boolean {
	if (!hostHeader) return false;
	const hostname = hostnameOf(hostHeader);
	if (!hostname) return false;
	const bare = hostname.replace(/\.$/, '');

	if (isIP(bare) !== 0) return true;
	if (bare === 'localhost') return true;
	if (!bare.includes('.')) return true;
	if (PRIVATE_USE_SUFFIXES.some((suffix) => bare.endsWith(suffix))) return true;

	for (const origin of getConfiguredTrustedOrigins()) {
		if (new URL(origin).hostname === bare) return true;
	}
	return false;
}

export const SETUP_HOST_REFUSED_MESSAGE =
	'First-time setup must be opened through a local address (an IP address, localhost or a LAN name), ' +
	'or through the address set in ORIGIN or BETTER_AUTH_URL.';
