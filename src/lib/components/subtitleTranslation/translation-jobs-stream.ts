import { withBase } from '#lib/paths.js';
import type { TranslationJobView } from '#lib/types/subtitle-translation.js';

export const TRANSLATION_JOBS_STREAM_URL = '/api/subtitles/translation/jobs/events';

/** The server sends the active jobs at least every 5 s. */
const SILENCE_LIMIT_MS = 20_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/**
 * Follow the active AI translation jobs and reconnect when the stream drops.
 *
 * A native EventSource gives up for good when a reconnect gets an error
 * response (a 502 while the server restarts, say), and a connection a proxy
 * dropped without closing can stay silent. Without a reconnect, the page then
 * stops showing progress until it is reloaded. This reopens the stream with
 * a growing delay after an error, and also after 20 s without any message.
 * Returns the function that closes it for good.
 */
export function openTranslationJobsStream(
	onJobs: (jobs: TranslationJobView[]) => void
): () => void {
	let source: EventSource | null = null;
	let retryDelay = FIRST_RETRY_MS;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let silenceTimer: ReturnType<typeof setTimeout> | null = null;
	let closed = false;

	function clearTimers() {
		if (retryTimer) clearTimeout(retryTimer);
		if (silenceTimer) clearTimeout(silenceTimer);
		retryTimer = null;
		silenceTimer = null;
	}

	function watchSilence() {
		if (silenceTimer) clearTimeout(silenceTimer);
		silenceTimer = setTimeout(reconnectLater, SILENCE_LIMIT_MS);
	}

	function reconnectLater() {
		if (closed || retryTimer) return;
		source?.close();
		source = null;
		if (silenceTimer) clearTimeout(silenceTimer);
		silenceTimer = null;
		retryTimer = setTimeout(() => {
			retryTimer = null;
			connect();
		}, retryDelay);
		retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
	}

	function connect() {
		if (closed) return;
		const next = new EventSource(withBase(TRANSLATION_JOBS_STREAM_URL));
		source = next;
		watchSilence();
		const alive = () => {
			if (source !== next) return;
			retryDelay = FIRST_RETRY_MS;
			watchSilence();
		};
		next.addEventListener('open', alive);
		next.addEventListener('heartbeat', alive);
		next.addEventListener('jobs', (event) => {
			if (source !== next) return;
			alive();
			try {
				onJobs(JSON.parse((event as MessageEvent).data) as TranslationJobView[]);
			} catch {
				// A malformed message changes nothing; the next one comes within 5 s.
			}
		});
		next.addEventListener('error', () => {
			if (source !== next) return;
			// The browser retries a dropped connection by itself (CONNECTING);
			// it stops only after an error response (CLOSED).
			if (next.readyState === EventSource.CLOSED) reconnectLater();
		});
	}

	connect();

	return () => {
		closed = true;
		clearTimers();
		source?.close();
		source = null;
	};
}
