/**
 * Operator-declared proxies, from TRUSTED_PROXY_ADDRESSES.
 *
 * server.js uses the same variable to decide which TCP peers may forward
 * X-Forwarded-For at all. Inside the app it also says which hops of that
 * chain are proxies rather than the client: a CDN in front of the reverse
 * proxy (Cloudflare, for instance) appears in X-Forwarded-For as its edge
 * address, and the client is the first address to the left of the last
 * trusted hop. Listing the CDN's ranges here makes rate limits and session
 * addresses use the real client instead of one shared edge address.
 *
 * Accepts comma-separated IPv4/IPv6 addresses or CIDRs; invalid entries are
 * ignored, as server.js does.
 */
import { BlockList, isIP } from 'node:net';

interface ParsedProxies {
	raw: string;
	cidrs: string[];
	list: BlockList;
}

let cache: ParsedProxies | null = null;

function stripMapped(address: string): string {
	return address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : address;
}

function parse(raw: string): ParsedProxies {
	const cidrs: string[] = [];
	const list = new BlockList();
	for (const entry of raw.split(',')) {
		const trimmed = entry.trim();
		if (!trimmed) continue;
		const [rawAddress, rawPrefix] = trimmed.split('/');
		const address = stripMapped(rawAddress);
		const version = isIP(address);
		if (version === 0) continue;
		const family = version === 6 ? 'ipv6' : 'ipv4';
		const maxPrefix = version === 6 ? 128 : 32;
		const prefix = rawPrefix === undefined ? maxPrefix : Number(rawPrefix);
		if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) continue;
		list.addSubnet(address, prefix, family);
		cidrs.push(`${address}/${prefix}`);
	}
	return { raw, cidrs, list };
}

function current(): ParsedProxies {
	const raw = process.env.TRUSTED_PROXY_ADDRESSES ?? '';
	if (cache?.raw !== raw) cache = parse(raw);
	return cache;
}

/** The configured proxy ranges as CIDR strings (for Better Auth's `trustedProxies`). */
export function configuredProxyCidrs(): string[] {
	return [...current().cidrs];
}

/** Whether `address` falls in a configured proxy range. */
export function isConfiguredProxy(address: string | undefined | null): boolean {
	if (!address) return false;
	const ip = stripMapped(address.trim());
	const version = isIP(ip);
	if (version === 0) return false;
	return current().list.check(ip, version === 6 ? 'ipv6' : 'ipv4');
}
