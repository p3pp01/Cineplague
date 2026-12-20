<script lang="ts">
	import { Clock, Loader2, TriangleAlert } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import type { TranslationJobView } from '#lib/types/subtitle-translation.js';
	import { translationPhaseLabel } from './translation-labels.js';

	interface Props {
		/** Active AI translation jobs of one movie or episode, or of a whole season. */
		jobs: TranslationJobView[];
		/** Season header: count the episodes instead of showing one job. */
		summary?: boolean;
		size?: 'xs' | 'sm';
		/** Link to Activity > Translations; off inside another button. */
		link?: boolean;
	}

	let { jobs, summary = false, size = 'xs', link = true }: Props = $props();

	const running = $derived(jobs.filter((j) => j.status === 'running'));
	const queued = $derived(jobs.filter((j) => j.status === 'queued'));
	const attention = $derived(jobs.filter((j) => j.status === 'needs_attention'));

	/** The job the badge describes for one title: running first, then waiting. */
	const main = $derived(running[0] ?? attention[0] ?? queued[0] ?? null);

	const tone = $derived(
		running.length ? 'badge-primary' : attention.length ? 'badge-warning' : 'badge-ghost'
	);

	function percent(job: TranslationJobView): number | null {
		if (!job.progressTotal) return null;
		return Math.min(100, Math.round((job.progressCurrent / job.progressTotal) * 100));
	}

	function describe(job: TranslationJobView): string {
		const language = job.targetLanguage.toUpperCase();
		if (job.status === 'queued') return m.library_aiTranslation_tooltipQueued({ language });
		if (job.status === 'needs_attention') {
			return m.library_aiTranslation_tooltipAttention({
				language,
				error: job.lastError ?? ''
			});
		}
		const phase = job.progressDetail?.phase ?? 'preparing';
		return m.library_aiTranslation_tooltipRunning({
			language,
			phase: translationPhaseLabel(phase),
			done: job.progressCurrent,
			total: job.progressTotal
		});
	}

	const label = $derived.by(() => {
		if (summary) {
			const parts: string[] = [];
			if (running.length)
				parts.push(m.library_aiTranslation_countRunning({ count: running.length }));
			if (queued.length) parts.push(m.library_aiTranslation_countQueued({ count: queued.length }));
			if (attention.length) {
				parts.push(m.library_aiTranslation_countAttention({ count: attention.length }));
			}
			return m.library_aiTranslation_summary({ details: parts.join(' · ') });
		}
		if (!main) return '';
		if (main.status === 'queued') return m.library_aiTranslation_queued();
		if (main.status === 'needs_attention') return m.library_aiTranslation_attention();
		const value = percent(main);
		return value === null
			? m.library_aiTranslation_running()
			: m.library_aiTranslation_runningPercent({ percent: value });
	});

	const title = $derived(
		summary ? m.library_aiTranslation_summaryTooltip() : jobs.map(describe).join('\n')
	);
</script>

{#if jobs.length && main}
	<svelte:element
		this={link ? 'a' : 'span'}
		href={link ? resolvePath('/activity?tab=translations') : undefined}
		class="badge gap-1 whitespace-nowrap {tone} {size === 'xs' ? 'badge-xs' : 'badge-sm'}"
		{title}
		aria-label={title}
	>
		{#if running.length}
			<Loader2 size={size === 'xs' ? 10 : 12} class="animate-spin" aria-hidden="true" />
		{:else if attention.length}
			<TriangleAlert size={size === 'xs' ? 10 : 12} aria-hidden="true" />
		{:else}
			<Clock size={size === 'xs' ? 10 : 12} aria-hidden="true" />
		{/if}
		{label}
	</svelte:element>
{/if}
