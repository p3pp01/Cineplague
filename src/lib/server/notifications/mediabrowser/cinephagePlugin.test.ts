import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaBrowserClient } from './MediaBrowserClient.js';
import type {
	CinephagePluginBuild,
	CinephagePluginVersion
} from '#lib/server/jellyfinPlugin/manifest.js';

const readPluginBuildMock = vi.fn<() => Promise<CinephagePluginBuild | null>>();

vi.mock('#lib/server/jellyfinPlugin/manifest.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/jellyfinPlugin/manifest.js')>();
	return { ...actual, readPluginBuild: readPluginBuildMock };
});

const { getCinephagePluginStatus, installCinephagePlugin, selectCurrentPlugin } =
	await import('./cinephagePlugin.js');

function version(overrides: Partial<CinephagePluginVersion> = {}): CinephagePluginVersion {
	return {
		version: '0.2.1.0',
		targetAbi: '12.4.0.0',
		file: 'cinephage-jellyfin-0.2.1.0.zip',
		checksum: 'a'.repeat(32),
		timestamp: '2026-01-01T00:00:00Z',
		changelog: 'test',
		...overrides
	};
}

function build(versions: CinephagePluginVersion[]): CinephagePluginBuild {
	return {
		pkg: {
			guid: 'd912b3f3-fc4c-4c74-90e1-678616b8fe9f',
			name: 'Cinephage',
			description: 'd',
			overview: 'o',
			owner: 'Cinephage',
			category: 'General',
			versions
		},
		files: new Map(versions.map((v) => [v.file, `/fake/${v.file}`]))
	};
}

function fakeClient(serverVersion: string): MediaBrowserClient {
	return {
		getSystemInfo: vi.fn(async () => ({ version: serverVersion, productName: null })),
		getPlugins: vi.fn(async () => []),
		getRepositories: vi.fn(async () => []),
		setRepositories: vi.fn(async () => undefined),
		installPlugin: vi.fn(async () => undefined)
	} as unknown as MediaBrowserClient;
}

describe('plugin build resolution', () => {
	beforeEach(() => {
		readPluginBuildMock.mockReset();
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('reports the bundled build that covers the server version', async () => {
		readPluginBuildMock.mockResolvedValue(build([version()]));

		const status = await getCinephagePluginStatus(fakeClient('12.4.0'));

		expect(status.bundled).toBe(true);
		expect(readPluginBuildMock).toHaveBeenCalledTimes(1);
	});

	it('reports "not bundled" without fetching anything when no build is present', async () => {
		readPluginBuildMock.mockResolvedValue(null);
		const fetchSpy = vi.spyOn(globalThis, 'fetch');

		await expect(
			installCinephagePlugin(fakeClient('12.4.0'), 'http://x/manifest.json')
		).rejects.toThrow('This Cineplague build does not include the Jellyfin plugin package.');
		expect(readPluginBuildMock).toHaveBeenCalledTimes(1);
		expect(fetchSpy).not.toHaveBeenCalled();
		fetchSpy.mockRestore();
	});
});

const GUID = 'd912b3f3fc4c4c7490e1678616b8fe9f';

function plugin(overrides: Partial<{ Id: string; Version: string; Status: string }> = {}) {
	return {
		Name: 'Cinephage',
		Version: '0.1.0.0',
		Description: 'test',
		Id: GUID,
		Status: 'Active',
		...overrides
	};
}

describe('selectCurrentPlugin', () => {
	it('picks the new version during an update, not the superseded one', () => {
		const plugins = [
			plugin({ Version: '0.1.0.0', Status: 'Superseded' }),
			plugin({ Version: '0.1.1.0', Status: 'Restart' })
		];

		expect(selectCurrentPlugin(plugins)?.Version).toBe('0.1.1.0');
		expect(selectCurrentPlugin(plugins)?.Status).toBe('Restart');
	});

	it('returns null when the plugin is not installed', () => {
		expect(selectCurrentPlugin([plugin({ Id: 'a'.repeat(32) })])).toBeNull();
		expect(selectCurrentPlugin([])).toBeNull();
	});
});
