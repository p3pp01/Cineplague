/**
 * Is the running build the fork's latest code?
 *
 * Cineplague publishes no releases: the latest version is the head of `main`
 * on GitHub. The running commit is compared with it, so a build is "behind"
 * only when `main` has commits it lacks. Upstream Cinephage releases are not
 * consulted: updating to them would drop the fork's changes.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { GITHUB_REPO } from '#lib/shared/bug-report.js';
import { resolveAppCommit } from '#lib/server/version.js';

const logger = createChildLogger({ logDomain: 'system' as const });

const GITHUB_API_BASE = 'https://api.github.com';
const BRANCH = 'main';
const CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;
const SHORT_SHA_LENGTH = 8;

/**
 * - current: the running commit is the head of `main`.
 * - behind: `main` has commits the running build lacks.
 * - ahead: the running build has commits not yet on `main` (a local build).
 * - unknown: the running commit is unknown, or GitHub does not know it.
 */
export type UpdateState = 'current' | 'behind' | 'ahead' | 'unknown';

export interface UpdateStatus {
	installed: string;
	/** Short SHA of the head of `main`. */
	latest: string;
	state: UpdateState;
	/** Commits on `main` the running build lacks, when state is behind. */
	behindBy: number | null;
}

type Fetch = typeof fetch;

let cached: { installed: string; status: UpdateStatus; fetchedAt: number } | null = null;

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

/**
 * Compare the running commit with the head of the fork's `main`. Cached for
 * five minutes; on a GitHub failure the last answer is reused, if any.
 */
export async function getUpdateStatus(
	options: { installed?: string; fetchImpl?: Fetch; now?: number } = {}
): Promise<UpdateStatus> {
	const installed = (options.installed ?? resolveAppCommit()).toLowerCase();
	const fetchImpl = options.fetchImpl ?? fetch;
	const now = options.now ?? Date.now();

	if (cached && cached.installed === installed && now - cached.fetchedAt < CACHE_TTL_MS) {
		return cached.status;
	}

	try {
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
		const status: UpdateStatus = { installed, latest, ...comparison };
		cached = { installed, status, fetchedAt: now };
		return status;
	} catch (err) {
		if (cached && cached.installed === installed) {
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
