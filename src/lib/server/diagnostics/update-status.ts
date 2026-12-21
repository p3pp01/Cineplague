/**
 * Is the running build the fork's latest code?
 *
 * Two channels, chosen by the running version:
 * - release: a release image (APP_VERSION vYYYY.MM.N) is compared with the
 *   fork's latest published GitHub release;
 * - main: any other build (version "dev", built from source) is compared
 *   with the head of `main`, so it is "behind" only when `main` has commits
 *   it lacks.
 * Upstream Cinephage releases are never consulted: updating to them would
 * drop the fork's changes.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { GITHUB_REPO } from '#lib/shared/bug-report.js';
import { resolveAppCommit, resolveAppVersion } from '#lib/server/version.js';

const logger = createChildLogger({ logDomain: 'system' as const });

const GITHUB_API_BASE = 'https://api.github.com';
const BRANCH = 'main';
const CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;
const SHORT_SHA_LENGTH = 8;
const RELEASE_PATTERN = /^v?(\d{4})\.(\d{2})\.(\d+)$/;

/**
 * - current: the running build is the latest release, or the head of `main`.
 * - behind: a newer release exists, or `main` has commits the build lacks.
 * - ahead: the running build is newer than what GitHub has (a local build).
 * - unknown: the running commit is unknown, GitHub does not know it, or the
 *   fork has published no release yet.
 */
export type UpdateState = 'current' | 'behind' | 'ahead' | 'unknown';

export type UpdateChannel = 'release' | 'main';

export interface UpdateStatus {
	channel: UpdateChannel;
	/** The running release tag (release channel) or short commit (main). */
	installed: string;
	/** The latest release tag, or the short SHA of the head of `main`; null when there is none. */
	latest: string | null;
	state: UpdateState;
	/** Commits on `main` the running build lacks, when state is behind (main channel). */
	behindBy: number | null;
}

type Fetch = typeof fetch;

let cached: { key: string; status: UpdateStatus; fetchedAt: number } | null = null;

const HEADERS = { 'User-Agent': 'Cineplague' };

async function fetchMainHead(fetchImpl: Fetch): Promise<string> {
	const res = await fetchImpl(`${GITHUB_API_BASE}/repos/${GITHUB_REPO}/commits/${BRANCH}`, {
		headers: { ...HEADERS, Accept: 'application/vnd.github.sha' },
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!res.ok) throw new Error(`GitHub commits/${BRANCH} returned ${res.status}`);
	const sha = (await res.text()).trim();
	if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`GitHub commits/${BRANCH} returned no SHA`);
	return sha.toLowerCase();
}

/** Where the running commit stands relative to `main`; unknown when GitHub lacks the commit. */
async function compareWithMain(
	installed: string,
	fetchImpl: Fetch
): Promise<{ state: UpdateState; behindBy: number | null }> {
	const res = await fetchImpl(
		`${GITHUB_API_BASE}/repos/${GITHUB_REPO}/compare/${installed}...${BRANCH}?per_page=1`,
		{
			headers: { ...HEADERS, Accept: 'application/vnd.github+json' },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		}
	);
	// A commit that never reached GitHub (a local build) compares as 404.
	if (res.status === 404 || res.status === 422) return { state: 'unknown', behindBy: null };
	if (!res.ok) throw new Error(`GitHub compare returned ${res.status}`);
	const body = (await res.json()) as { status?: string; ahead_by?: number };
	switch (body.status) {
		case 'identical':
			return { state: 'current', behindBy: null };
		// "ahead" is main's view: main is ahead of the running commit.
		case 'ahead':
			return { state: 'behind', behindBy: body.ahead_by ?? null };
		case 'behind':
			return { state: 'ahead', behindBy: null };
		default:
			// diverged: built from a branch that main never merged.
			return { state: 'unknown', behindBy: null };
	}
}

/** [year, month, n] of a release tag, or null when the version is not one. */
export function parseReleaseVersion(version: string): [number, number, number] | null {
	const match = RELEASE_PATTERN.exec(version.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareReleases(a: [number, number, number], b: [number, number, number]): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return 0;
}

/** Tag of the fork's latest published release; null when there is none. */
async function fetchLatestRelease(fetchImpl: Fetch): Promise<string | null> {
	const res = await fetchImpl(`${GITHUB_API_BASE}/repos/${GITHUB_REPO}/releases/latest`, {
		headers: { ...HEADERS, Accept: 'application/vnd.github+json' },
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`GitHub releases/latest returned ${res.status}`);
	const body = (await res.json()) as { tag_name?: string };
	return body.tag_name ?? null;
}

async function releaseStatus(installed: string, fetchImpl: Fetch): Promise<UpdateStatus> {
	const latest = await fetchLatestRelease(fetchImpl);
	const installedParts = parseReleaseVersion(installed);
	const latestParts = latest ? parseReleaseVersion(latest) : null;
	let state: UpdateState = 'unknown';
	if (installedParts && latestParts) {
		const diff = compareReleases(installedParts, latestParts);
		state = diff === 0 ? 'current' : diff < 0 ? 'behind' : 'ahead';
	}
	return { channel: 'release', installed, latest, state, behindBy: null };
}

async function mainStatus(installed: string, fetchImpl: Fetch): Promise<UpdateStatus> {
	const head = await fetchMainHead(fetchImpl);
	const latest = head.slice(0, SHORT_SHA_LENGTH);
	let comparison: { state: UpdateState; behindBy: number | null };
	if (!COMMIT_PATTERN.test(installed)) {
		comparison = { state: 'unknown', behindBy: null };
	} else if (head.startsWith(installed)) {
		comparison = { state: 'current', behindBy: null };
	} else {
		comparison = await compareWithMain(installed, fetchImpl);
	}
	return { channel: 'main', installed, latest, ...comparison };
}

/**
 * Compare the running build with the fork's latest release (release images)
 * or with the head of `main` (everything else). Cached for five minutes; on
 * a GitHub failure the last answer is reused, if any.
 */
export async function getUpdateStatus(
	options: { version?: string; installed?: string; fetchImpl?: Fetch; now?: number } = {}
): Promise<UpdateStatus> {
	const version = (options.version ?? resolveAppVersion()).trim();
	const release = parseReleaseVersion(version) !== null;
	const installed = release
		? version.startsWith('v')
			? version
			: `v${version}`
		: (options.installed ?? resolveAppCommit()).toLowerCase();
	const key = `${release ? 'release' : 'main'}:${installed}`;
	const fetchImpl = options.fetchImpl ?? fetch;
	const now = options.now ?? Date.now();

	if (cached && cached.key === key && now - cached.fetchedAt < CACHE_TTL_MS) {
		return cached.status;
	}

	try {
		const status = release
			? await releaseStatus(installed, fetchImpl)
			: await mainStatus(installed, fetchImpl);
		cached = { key, status, fetchedAt: now };
		return status;
	} catch (err) {
		if (cached && cached.key === key) {
			logger.warn({ err }, 'Update check failed, returning the last answer');
			return cached.status;
		}
		throw err;
	}
}

/** Test hook: forget the cached answer. */
export function resetUpdateStatusCache(): void {
	cached = null;
}
