import * as m from '#lib/paraglide/messages.js';

export interface NamingConfigShape {
	movieFolderFormat: string;
	movieFileFormat: string;
	seriesFolderFormat: string;
	seasonFolderFormat: string;
	episodeFileFormat: string;
	dailyEpisodeFormat: string;
	animeEpisodeFormat: string;
	multiEpisodeStyle: 'extend' | 'duplicate' | 'repeat' | 'scene' | 'range';
	replaceSpacesWith?: string;
	colonReplacement: 'delete' | 'dash' | 'spaceDash' | 'spaceDashSpace' | 'smart';
	mediaServerIdFormat: 'plex' | 'jellyfin';
	includeQuality: boolean;
	includeMediaInfo: boolean;
	includeReleaseGroup: boolean;
	useSpecialsFolder: boolean;
}

export interface NamingPreset {
	id: string;
	name: string;
	description: string;
	isBuiltIn: boolean;
	config: Partial<NamingConfigShape>;
}

export interface NamingServerPreset {
	id: string;
	name: string;
	description: string;
	config: Partial<NamingConfigShape>;
}

export interface NamingStylePreset {
	id: string;
	name: string;
	description: string;
	config: Partial<NamingConfigShape>;
}

export interface NamingDetailPreset {
	id: string;
	name: string;
	description: string;
	config: Partial<NamingConfigShape>;
}

export const DEFAULT_SETUP_NAMING_CONFIG: NamingConfigShape = {
	movieFolderFormat: '{CleanTitle} ({Year}) {MediaId}',
	movieFileFormat:
		'{CleanTitle} ({Year}) {edition-{Edition}} [{QualityFull}]{[{HDR}]}{[{AudioCodec} {AudioChannels}]}{[{VideoCodec}]}{-{ReleaseGroup}}',
	seriesFolderFormat: '{CleanTitle} ({Year}) {SeriesId}',
	seasonFolderFormat: 'Season {Season:00}',
	episodeFileFormat:
		'{SeriesCleanTitle} ({Year}) - S{Season:00}E{Episode:00} - {EpisodeCleanTitle} [{QualityFull}]{[{HDR}]}{[{AudioCodec} {AudioChannels}]}{[{VideoCodec}]}{-{ReleaseGroup}}',
	dailyEpisodeFormat:
		'{SeriesCleanTitle} ({Year}) - {AirDate} - {EpisodeCleanTitle} [{QualityFull}]{[{VideoCodec}]}{-{ReleaseGroup}}',
	animeEpisodeFormat:
		'{SeriesCleanTitle} ({Year}) - S{Season:00}E{Episode:00} - {Absolute:000} - {EpisodeCleanTitle} [{QualityFull}]{[{HDR}]}{[{BitDepth}bit]}{[{VideoCodec}]}{[{AudioCodec} {AudioChannels}]}{-{ReleaseGroup}}',
	multiEpisodeStyle: 'range',
	colonReplacement: 'smart',
	mediaServerIdFormat: 'plex',
	includeQuality: true,
	includeMediaInfo: true,
	includeReleaseGroup: true,
	useSpecialsFolder: false
};

const RECOMMENDED_MOVIE_FILE =
	'{CleanTitle} ({Year}) {edition-{Edition}} [{QualityFull}]{[{HDR}]}{[{AudioCodec} {AudioChannels}]}{[{VideoCodec}]}{-{ReleaseGroup}}';
const RECOMMENDED_EPISODE_FILE =
	'{SeriesCleanTitle} ({Year}) - S{Season:00}E{Episode:00} - {EpisodeCleanTitle} [{QualityFull}]{[{HDR}]}{[{AudioCodec} {AudioChannels}]}{[{VideoCodec}]}{-{ReleaseGroup}}';
const RECOMMENDED_DAILY_FILE =
	'{SeriesCleanTitle} ({Year}) - {AirDate} - {EpisodeCleanTitle} [{QualityFull}]{[{HDR}]}{[{AudioCodec} {AudioChannels}]}{[{VideoCodec}]}{-{ReleaseGroup}}';
const RECOMMENDED_ANIME_FILE =
	'{SeriesCleanTitle} ({Year}) - S{Season:00}E{Episode:00} - {Absolute:000} - {EpisodeCleanTitle} [{QualityFull}]{[{HDR}]}{[{BitDepth}bit]}{[{VideoCodec}]}{[{AudioCodec} {AudioChannels}]}{-{ReleaseGroup}}';

const COMPACT_MOVIE_FILE = '{CleanTitle} ({Year}) [{QualityFull}]{-{ReleaseGroup}}';
const COMPACT_EPISODE_FILE =
	'{SeriesCleanTitle} ({Year}) - S{Season:00}E{Episode:00} - {EpisodeCleanTitle} [{QualityFull}]{-{ReleaseGroup}}';
const COMPACT_DAILY_FILE =
	'{SeriesCleanTitle} ({Year}) - {AirDate} - {EpisodeCleanTitle} [{QualityFull}]{-{ReleaseGroup}}';
const COMPACT_ANIME_FILE =
	'{SeriesCleanTitle} ({Year}) - S{Season:00}E{Episode:00} - {Absolute:000} - {EpisodeCleanTitle} [{QualityFull}]{-{ReleaseGroup}}';

const SCENE_MOVIE_FILE =
	'{CleanTitle}.{Year}.{QualityFull}{.{HDR}}{.{AudioCodec}}{.{AudioChannels}}{.{VideoCodec}}{-{ReleaseGroup}}';
const SCENE_EPISODE_FILE =
	'{SeriesCleanTitle}.{Year}.S{Season:00}E{Episode:00}.{EpisodeCleanTitle}{.{QualityFull}}{.{HDR}}{.{AudioCodec}}{.{AudioChannels}}{.{VideoCodec}}{-{ReleaseGroup}}';
const SCENE_DAILY_FILE =
	'{SeriesCleanTitle}.{Year}.{AirDate}.{EpisodeCleanTitle}{.{QualityFull}}{.{HDR}}{.{AudioCodec}}{.{AudioChannels}}{.{VideoCodec}}{-{ReleaseGroup}}';
const SCENE_ANIME_FILE =
	'{SeriesCleanTitle}.{Year}.S{Season:00}E{Episode:00}.{Absolute:000}.{EpisodeCleanTitle}{.{QualityFull}}{.{HDR}}{.{BitDepth}bit}{.{VideoCodec}}{.{AudioCodec}}{.{AudioChannels}}{-{ReleaseGroup}}';

const ORIGINAL_MOVIE_FILE = '{Title} ({Year}){-{ReleaseGroup}}';
const ORIGINAL_EPISODE_FILE =
	'{SeriesTitle} ({Year}) - S{Season:00}E{Episode:00} - {EpisodeTitle}{-{ReleaseGroup}}';
const ORIGINAL_DAILY_FILE = '{SeriesTitle} ({Year}) - {AirDate} - {EpisodeTitle}{-{ReleaseGroup}}';
const ORIGINAL_ANIME_FILE =
	'{SeriesTitle} ({Year}) - S{Season:00}E{Episode:00} - {Absolute:000} - {EpisodeTitle}{-{ReleaseGroup}}';

export const NAMING_SERVER_PRESETS: NamingServerPreset[] = [
	{
		id: 'plex',
		name: 'Plex',
		get description() {
			return m.naming_preset_serverPlexDesc();
		},
		config: {
			mediaServerIdFormat: 'plex',
			movieFolderFormat: '{CleanTitle} ({Year}) {MediaId}',
			seriesFolderFormat: '{CleanTitle} ({Year}) {SeriesId}'
		}
	},
	{
		id: 'jellyfin',
		name: 'Jellyfin',
		get description() {
			return m.naming_preset_serverJellyfinDesc();
		},
		config: {
			mediaServerIdFormat: 'jellyfin',
			movieFolderFormat: '{CleanTitle} ({Year}) {MediaId}',
			seriesFolderFormat: '{CleanTitle} ({Year}) {SeriesId}'
		}
	},
	{
		id: 'emby',
		name: 'Emby',
		get description() {
			return m.naming_preset_serverEmbyDesc();
		},
		config: {
			mediaServerIdFormat: 'jellyfin',
			movieFolderFormat: '{CleanTitle} ({Year}) {MediaId}',
			seriesFolderFormat: '{CleanTitle} ({Year}) {SeriesId}'
		}
	},
	{
		id: 'kodi',
		name: 'Kodi',
		get description() {
			return m.naming_preset_serverKodiDesc();
		},
		config: {
			mediaServerIdFormat: 'plex',
			movieFolderFormat: '{CleanTitle} ({Year})',
			seriesFolderFormat: '{CleanTitle} ({Year})'
		}
	},
	{
		id: 'generic',
		get name() {
			return m.naming_preset_serverGenericName();
		},
		get description() {
			return m.naming_preset_serverGenericDesc();
		},
		config: {
			mediaServerIdFormat: 'plex',
			movieFolderFormat: '{CleanTitle} ({Year})',
			seriesFolderFormat: '{CleanTitle} ({Year})'
		}
	}
];

export const NAMING_STYLE_PRESETS: NamingStylePreset[] = [
	{
		id: 'recommended',
		get name() {
			return m.naming_preset_styleRecommendedName();
		},
		get description() {
			return m.naming_preset_styleRecommendedDesc();
		},
		config: {
			movieFileFormat: RECOMMENDED_MOVIE_FILE,
			episodeFileFormat: RECOMMENDED_EPISODE_FILE,
			dailyEpisodeFormat: RECOMMENDED_DAILY_FILE,
			animeEpisodeFormat: RECOMMENDED_ANIME_FILE,
			multiEpisodeStyle: 'range',
			colonReplacement: 'smart',
			replaceSpacesWith: undefined
		}
	},
	{
		id: 'compact',
		get name() {
			return m.naming_preset_styleCompactName();
		},
		get description() {
			return m.naming_preset_styleCompactDesc();
		},
		config: {
			movieFileFormat: COMPACT_MOVIE_FILE,
			episodeFileFormat: COMPACT_EPISODE_FILE,
			dailyEpisodeFormat: COMPACT_DAILY_FILE,
			animeEpisodeFormat: COMPACT_ANIME_FILE,
			multiEpisodeStyle: 'range',
			colonReplacement: 'smart',
			replaceSpacesWith: undefined
		}
	},
	{
		id: 'scene',
		get name() {
			return m.naming_preset_styleSceneName();
		},
		get description() {
			return m.naming_preset_styleSceneDesc();
		},
		config: {
			movieFileFormat: SCENE_MOVIE_FILE,
			episodeFileFormat: SCENE_EPISODE_FILE,
			dailyEpisodeFormat: SCENE_DAILY_FILE,
			animeEpisodeFormat: SCENE_ANIME_FILE,
			multiEpisodeStyle: 'range',
			colonReplacement: 'delete',
			replaceSpacesWith: '.'
		}
	},
	{
		id: 'original-release',
		get name() {
			return m.naming_preset_styleOriginalName();
		},
		get description() {
			return m.naming_preset_styleOriginalDesc();
		},
		config: {
			movieFileFormat: ORIGINAL_MOVIE_FILE,
			episodeFileFormat: ORIGINAL_EPISODE_FILE,
			dailyEpisodeFormat: ORIGINAL_DAILY_FILE,
			animeEpisodeFormat: ORIGINAL_ANIME_FILE,
			multiEpisodeStyle: 'range',
			colonReplacement: 'smart',
			replaceSpacesWith: undefined
		}
	},
	{
		id: 'anime-focused',
		get name() {
			return m.naming_preset_styleAnimeName();
		},
		get description() {
			return m.naming_preset_styleAnimeDesc();
		},
		config: {
			movieFileFormat: RECOMMENDED_MOVIE_FILE,
			episodeFileFormat: RECOMMENDED_EPISODE_FILE,
			dailyEpisodeFormat: RECOMMENDED_DAILY_FILE,
			animeEpisodeFormat: RECOMMENDED_ANIME_FILE,
			multiEpisodeStyle: 'range',
			colonReplacement: 'smart',
			replaceSpacesWith: undefined,
			includeMediaInfo: true,
			includeQuality: true,
			includeReleaseGroup: true
		}
	}
];

export const NAMING_DETAIL_PRESETS: NamingDetailPreset[] = [
	{
		id: 'minimal',
		get name() {
			return m.naming_preset_detailMinimalName();
		},
		get description() {
			return m.naming_preset_detailMinimalDesc();
		},
		config: {
			includeQuality: false,
			includeMediaInfo: false,
			includeReleaseGroup: true
		}
	},
	{
		id: 'balanced',
		get name() {
			return m.naming_preset_detailBalancedName();
		},
		get description() {
			return m.naming_preset_detailBalancedDesc();
		},
		config: {
			includeQuality: true,
			includeMediaInfo: true,
			includeReleaseGroup: true
		}
	}
];

function buildBuiltInPreset(
	serverId: string,
	styleId: string,
	detailId: string,
	name: string,
	describe: () => string
): NamingPreset {
	return {
		id: `${serverId}-${styleId}-${detailId}`,
		// The name stays fixed: the presets API compares it against custom preset names.
		name,
		// The description is UI-only, so it follows the request/UI locale.
		get description() {
			return describe();
		},
		isBuiltIn: true,
		config: buildConfigFromSetup({ serverId, styleId, detailId })
	};
}

export const BUILT_IN_PRESETS: NamingPreset[] = [
	buildBuiltInPreset('plex', 'recommended', 'balanced', 'Plex Recommended', () =>
		m.naming_preset_builtinServerReadyDesc({ server: 'Plex' })
	),
	buildBuiltInPreset('jellyfin', 'recommended', 'balanced', 'Jellyfin Recommended', () =>
		m.naming_preset_builtinServerReadyDesc({ server: 'Jellyfin' })
	),
	buildBuiltInPreset('emby', 'recommended', 'balanced', 'Emby Recommended', () =>
		m.naming_preset_builtinServerReadyDesc({ server: 'Emby' })
	),
	buildBuiltInPreset('generic', 'compact', 'balanced', 'Compact', () =>
		m.naming_preset_builtinCompactDesc()
	),
	buildBuiltInPreset('generic', 'scene', 'balanced', 'Scene-Style', () =>
		m.naming_preset_builtinSceneDesc()
	),
	buildBuiltInPreset('generic', 'anime-focused', 'balanced', 'Anime-Focused', () =>
		m.naming_preset_styleAnimeDesc()
	),
	buildBuiltInPreset('generic', 'original-release', 'minimal', 'Original Release Title', () =>
		m.naming_preset_builtinOriginalDesc()
	),
	buildBuiltInPreset('generic', 'anime-focused', 'detailed', 'Anime-Focused', () =>
		m.naming_preset_builtinAnimeDetailedDesc()
	)
];

export function buildConfigFromSetup(options: {
	serverId: string;
	styleId: string;
	detailId: string;
}): Partial<NamingConfigShape> {
	const server = NAMING_SERVER_PRESETS.find((preset) => preset.id === options.serverId);
	const style = NAMING_STYLE_PRESETS.find((preset) => preset.id === options.styleId);
	const detail = NAMING_DETAIL_PRESETS.find((preset) => preset.id === options.detailId);

	return {
		...DEFAULT_SETUP_NAMING_CONFIG,
		...server?.config,
		...style?.config,
		...detail?.config
	};
}

export function getBuiltInPreset(id: string): NamingPreset | undefined {
	return BUILT_IN_PRESETS.find((preset) => preset.id === id);
}

export function getBuiltInPresetIds(): string[] {
	return BUILT_IN_PRESETS.map((preset) => preset.id);
}
