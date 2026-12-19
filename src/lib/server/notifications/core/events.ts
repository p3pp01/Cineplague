/**
 * Notification event vocabulary.
 *
 * This is the *contract between the app's domain and every external agent*.
 * Adding an event means adding a member here plus a rendering case in
 * `render.ts` and a publisher call site - never a new branch in a provider.
 */

export const NOTIFICATION_EVENTS = [
	'grab',
	'import',
	'upgrade',
	'request_pending',
	'request_approved',
	'request_declined',
	'request_available',
	'request_failed',
	'request_expired',
	'task_failed',
	'download_failed',
	'health_issue',
	'low_disk_space',
	'search_attention',
	'subtitle_translation_completed',
	'subtitle_translation_attention',
	'test'
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** Wildcard stored in a connection's event list: receive everything. */
export const ALL_EVENTS = '*';

/** Events an admin can subscribe a connection to (test is never selectable). */
export const SUBSCRIBABLE_EVENTS = NOTIFICATION_EVENTS.filter(
	(event): event is Exclude<NotificationEvent, 'test'> => event !== 'test'
);

export type NotificationEventKey = (typeof NOTIFICATION_EVENTS)[number];

export interface NotificationMediaRef {
	type: 'movie' | 'series' | 'album';
	title: string;
	year?: number | null;
	tmdbId?: number | null;
	tvdbId?: number | null;
	/** Absolute poster URL, when the provider gave us a path. */
	posterUrl?: string | null;
	/** MusicBrainz id for an album; video refs leave it null. */
	mbid?: string | null;
}

export interface NotificationEpisodeRef {
	seasonNumber: number;
	episodeNumber: number;
	title?: string | null;
}

export interface NotificationRequestRef {
	id: string;
	/** Display name of the user who submitted the request, when known. */
	requestedBy?: string | null;
	status?: string | null;
	reason?: string | null;
}

/** Context for a scheduled task that failed. */
export interface NotificationTaskRef {
	/** Human label, e.g. "Missing Content Search". */
	name: string;
	error?: string | null;
}

/** Context for a download that failed in the queue. */
export interface NotificationDownloadRef {
	/** Download client display name, when known. */
	client?: string | null;
	error?: string | null;
}

/** Context for an indexer or download client that became unhealthy. */
export interface NotificationHealthRef {
	source: 'indexer' | 'download_client';
	/** Display name of the indexer / download client. */
	name: string;
	message?: string | null;
}

/** Context for a root folder that ran low on free space. */
export interface NotificationDiskRef {
	path: string;
	label?: string | null;
	freeBytes: number;
	totalBytes?: number | null;
	thresholdBytes: number;
}

/**
 * Context for automatic search that stopped working without failing loudly:
 * a scheduled search that couldn't reach any indexer, or a title whose
 * auto-search stopped after too many failed downloads.
 */
export interface NotificationAttentionRef {
	reason: 'indexer_outage' | 'failure_cap' | 'retries_exhausted';
	/** Scheduled task the outage happened in, for `indexer_outage`. */
	task?: string | null;
	/** How many searches, failed downloads or search attempts it is about. */
	count?: number | null;
	/** Example or last error, for `indexer_outage` and `retries_exhausted`. */
	error?: string | null;
}

/**
 * AI subtitle translations of one movie or series, once nothing is left in
 * the queue for it; or the monthly budget reached (`reason: 'budget'`).
 */
export interface NotificationTranslationRef {
	reason?: 'budget' | null;
	/** Subtitles written. */
	translated: number;
	/** Jobs that stopped and need the user. */
	attention: number;
	/** Jobs that ended without writing because a subtitle arrived meanwhile. */
	skipped: number;
	/** Target languages, e.g. ['it']. */
	languages: string[];
	costUsd?: number | null;
	/** Monthly budget and spending, for `reason: 'budget'`. */
	budgetUsd?: number | null;
	spentUsd?: number | null;
	/** Distinct reasons the jobs needing attention stopped (first few). */
	errors?: string[];
}

/**
 * Everything an agent can be told about an event. Providers receive only the
 * rendered message; the payload is kept for the delivery log and for agents
 * that need structured data (the generic webhook).
 */
export interface NotificationPayload {
	event: NotificationEvent;
	media?: NotificationMediaRef;
	episodes?: NotificationEpisodeRef[];
	releaseName?: string | null;
	quality?: string | null;
	indexer?: string | null;
	request?: NotificationRequestRef;
	/** Present for `task_failed`. */
	task?: NotificationTaskRef;
	/** Present for `download_failed`. */
	download?: NotificationDownloadRef;
	/** Present for `health_issue`. */
	health?: NotificationHealthRef;
	/** Present for `low_disk_space`. */
	disk?: NotificationDiskRef;
	/** Present for `search_attention`. */
	attention?: NotificationAttentionRef;
	/** Present for `subtitle_translation_completed` and `subtitle_translation_attention`. */
	translation?: NotificationTranslationRef;
	/** Deep link into the app (absolute URL when a base URL is configured). */
	link?: string | null;
	/** Caller-supplied one-line summary, appended to the rendered body. */
	summary?: string | null;
	occurredAt?: string;
}
