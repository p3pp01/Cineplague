import { withBase } from '#lib/paths.js';
import type { TranslationJobView } from '#lib/types/subtitle-translation.js';

/**
 * The AI translation jobs still to finish (queued, running, needing
 * attention), kept live from the jobs event stream (admins only). Pages use
 * it to show which movie or episode is being translated.
 */
export class ActiveTranslations {
	jobs = $state<TranslationJobView[]>([]);

	/** Active jobs per episode id. */
	readonly byEpisode = $derived.by(() => {
		const map = new Map<string, TranslationJobView[]>();
		for (const job of this.jobs) {
			if (!job.episodeId) continue;
			const list = map.get(job.episodeId);
			if (list) list.push(job);
			else map.set(job.episodeId, [job]);
		}
		return map;
	});

	forMovie(movieId: string): TranslationJobView[] {
		return this.jobs.filter((job) => job.movieId === movieId);
	}

	/** Open the stream; returns the function that closes it. */
	connect(): () => void {
		const source = new EventSource(withBase('/api/subtitles/translation/jobs/events'));
		source.addEventListener('jobs', (event) => {
			try {
				this.jobs = JSON.parse((event as MessageEvent).data) as TranslationJobView[];
			} catch {
				// A malformed message changes nothing; the next one comes within 5 s.
			}
		});
		return () => source.close();
	}
}
