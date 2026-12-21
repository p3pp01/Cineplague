import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getUpdateStatus, parseReleaseVersion, resetUpdateStatusCache } from './update-status.js';

const HEAD = '04e270c6' + 'a'.repeat(32);

function shaResponse(sha = HEAD) {
	return new Response(sha, { status: 200 });
}

function compareResponse(body: object, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

function fetchSequence(...responses: Response[]) {
	const fn = vi.fn<typeof fetch>();
	for (const res of responses) fn.mockResolvedValueOnce(res);
	return fn;
}

describe('getUpdateStatus', () => {
	beforeEach(() => resetUpdateStatusCache());

	it('is current when the running commit is the head of main, without a compare call', async () => {
		const fetchImpl = fetchSequence(shaResponse());
		const status = await getUpdateStatus({ version: 'dev', installed: '04e270c6', fetchImpl });

		expect(status).toEqual({
			channel: 'main',
			installed: '04e270c6',
			latest: '04e270c6',
			state: 'current',
			behindBy: null
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(String(fetchImpl.mock.calls[0][0])).toBe(
			'https://api.github.com/repos/p3pp01/Cineplague/commits/main'
		);
	});

	it('is behind when main is ahead of the running commit', async () => {
		const fetchImpl = fetchSequence(
			shaResponse(),
			compareResponse({ status: 'ahead', ahead_by: 3 })
		);
		const status = await getUpdateStatus({ version: 'dev', installed: 'dc7cea96', fetchImpl });

		expect(status).toMatchObject({ latest: '04e270c6', state: 'behind', behindBy: 3 });
		expect(String(fetchImpl.mock.calls[1][0])).toBe(
			'https://api.github.com/repos/p3pp01/Cineplague/compare/dc7cea96...main?per_page=1'
		);
	});

	it('is ahead for a local build main has not caught up with', async () => {
		const fetchImpl = fetchSequence(shaResponse(), compareResponse({ status: 'behind' }));
		const status = await getUpdateStatus({ version: 'dev', installed: 'dc7cea96', fetchImpl });

		expect(status.state).toBe('ahead');
	});

	it('is unknown for a commit GitHub does not have', async () => {
		const fetchImpl = fetchSequence(shaResponse(), compareResponse({ message: 'Not Found' }, 404));
		const status = await getUpdateStatus({ version: 'dev', installed: 'dc7cea96', fetchImpl });

		expect(status).toMatchObject({ latest: '04e270c6', state: 'unknown' });
	});

	it('is unknown without comparing when the running commit is not a SHA', async () => {
		const fetchImpl = fetchSequence(shaResponse());
		const status = await getUpdateStatus({ version: 'dev', installed: 'unknown', fetchImpl });

		expect(status).toMatchObject({ latest: '04e270c6', state: 'unknown' });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it('caches the answer and reuses it when GitHub fails', async () => {
		const fetchImpl = fetchSequence(shaResponse());
		await getUpdateStatus({ version: 'dev', installed: '04e270c6', fetchImpl, now: 0 });
		await getUpdateStatus({ version: 'dev', installed: '04e270c6', fetchImpl, now: 60_000 });
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		fetchImpl.mockResolvedValueOnce(new Response('rate limited', { status: 403 }));
		const stale = await getUpdateStatus({
			version: 'dev',
			installed: '04e270c6',
			fetchImpl,
			now: 10 * 60_000
		});
		expect(stale.state).toBe('current');
	});

	it('throws when GitHub fails and nothing is cached', async () => {
		const fetchImpl = fetchSequence(new Response('rate limited', { status: 403 }));
		await expect(
			getUpdateStatus({ version: 'dev', installed: '04e270c6', fetchImpl })
		).rejects.toThrow('returned 403');
	});

	describe('release images', () => {
		function releaseResponse(tag: string) {
			return compareResponse({ tag_name: tag });
		}

		it('is current on the latest release', async () => {
			const fetchImpl = fetchSequence(releaseResponse('v2026.12.0'));
			const status = await getUpdateStatus({ version: 'v2026.12.0', fetchImpl });

			expect(status).toEqual({
				channel: 'release',
				installed: 'v2026.12.0',
				latest: 'v2026.12.0',
				state: 'current',
				behindBy: null
			});
			expect(String(fetchImpl.mock.calls[0][0])).toBe(
				'https://api.github.com/repos/p3pp01/Cineplague/releases/latest'
			);
		});

		it('is behind when a newer release is out, comparing numbers not strings', async () => {
			const fetchImpl = fetchSequence(releaseResponse('v2026.12.10'));
			const status = await getUpdateStatus({ version: '2026.12.9', fetchImpl });

			expect(status).toMatchObject({ installed: 'v2026.12.9', state: 'behind' });
		});

		it('is ahead of an older latest release', async () => {
			const fetchImpl = fetchSequence(releaseResponse('v2026.12.1'));
			const status = await getUpdateStatus({ version: 'v2027.01.0', fetchImpl });

			expect(status.state).toBe('ahead');
		});

		it('is unknown while the fork has no published release', async () => {
			const fetchImpl = fetchSequence(compareResponse({ message: 'Not Found' }, 404));
			const status = await getUpdateStatus({ version: 'v2026.12.0', fetchImpl });

			expect(status).toMatchObject({ latest: null, state: 'unknown' });
		});
	});

	it('parses only CalVer release versions', () => {
		expect(parseReleaseVersion('v2026.12.3')).toEqual([2026, 12, 3]);
		expect(parseReleaseVersion('2026.12.3')).toEqual([2026, 12, 3]);
		expect(parseReleaseVersion('v0.18.4')).toBeNull();
		expect(parseReleaseVersion('dev')).toBeNull();
	});
});
