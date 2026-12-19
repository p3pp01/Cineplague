<script lang="ts">
	import { onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { Loader2, RotateCcw, X } from '@lucide/svelte';
	import type { PageData } from './$types';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import {
		cancelSubtitleTranslationJob,
		retrySubtitleTranslationJob
	} from '#lib/api/subtitle-translation.js';
	import type {
		TranslationJobStatus,
		TranslationJobView
	} from '#lib/types/subtitle-translation.js';

	let { data }: { data: PageData } = $props();

	const ACTIVE: TranslationJobStatus[] = ['queued', 'running', 'needs_attention'];

	/** Live active jobs from the SSE stream; null until the first event. */
	let liveActive = $state<TranslationJobView[] | null>(null);
	let busyId = $state<string | null>(null);

	const allJobs = $derived(data.jobs as unknown as TranslationJobView[]);
	const active = $derived(liveActive ?? allJobs.filter((j) => ACTIVE.includes(j.status)));
	const recent = $derived(allJobs.filter((j) => !ACTIVE.includes(j.status)).slice(0, 100));

	onMount(() => {
		const source = new EventSource(withBase('/api/subtitles/translation/jobs/events'));
		let previousIds = '';
		source.addEventListener('jobs', (event) => {
			const jobs = JSON.parse((event as MessageEvent).data) as TranslationJobView[];
			const ids = jobs.map((j) => j.id).join(',');
			// A job left the active list: refresh the history below.
			if (previousIds && ids !== previousIds) void invalidateAll();
			previousIds = ids;
			liveActive = jobs;
		});
		return () => source.close();
	});

	const statusLabels: Record<TranslationJobStatus, () => string> = {
		queued: m.settings_subtitleTranslation_statusQueued,
		running: m.settings_subtitleTranslation_statusRunning,
		completed: m.settings_subtitleTranslation_statusCompleted,
		superseded: m.settings_subtitleTranslation_statusSuperseded,
		needs_attention: m.settings_subtitleTranslation_statusNeedsAttention,
		failed: m.settings_subtitleTranslation_statusFailed,
		cancelled: m.settings_subtitleTranslation_statusCancelled
	};

	const statusClasses: Record<TranslationJobStatus, string> = {
		queued: 'badge-ghost',
		running: 'badge-info',
		completed: 'badge-success',
		superseded: 'badge-ghost',
		needs_attention: 'badge-warning',
		failed: 'badge-error',
		cancelled: 'badge-ghost'
	};

	async function cancel(job: TranslationJobView) {
		busyId = job.id;
		try {
			await cancelSubtitleTranslationJob(job.id);
			await invalidateAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			busyId = null;
		}
	}

	async function retry(job: TranslationJobView) {
		busyId = job.id;
		try {
			await retrySubtitleTranslationJob(job.id);
			await invalidateAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			busyId = null;
		}
	}

	function money(value: number | null): string {
		if (value === null) return '';
		return value < 0.01 ? value.toFixed(3) : value.toFixed(2);
	}

	function when(iso: string | null): string {
		return iso ? new Date(iso).toLocaleString() : '';
	}
</script>

<svelte:head>
	<title>{m.settings_subtitleTranslation_jobsTitle()}</title>
</svelte:head>

{#snippet jobRow(job: TranslationJobView)}
	<li class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
		<div class="min-w-0">
			<div class="flex flex-wrap items-center gap-2">
				<span class="badge badge-sm {statusClasses[job.status]}">{statusLabels[job.status]()}</span>
				{#if job.href}
					<a class="link font-medium link-hover" href={resolvePath(job.href)}>{job.label}</a>
				{:else}
					<span class="font-medium">{job.label}</span>
				{/if}
				<span class="text-xs text-base-content/60">
					{job.sourceLanguage.toUpperCase()} → {job.targetLanguage.toUpperCase()}
				</span>
			</div>
			<div class="mt-1 flex flex-wrap gap-x-3 text-xs text-base-content/60">
				{#if job.model}<code>{job.model}</code>{/if}
				{#if job.status === 'running' && job.progressTotal > 0}
					<span>
						{m.settings_subtitleTranslation_jobProgress({
							done: job.progressCurrent,
							total: job.progressTotal
						})}
					</span>
				{/if}
				{#if job.costUsd !== null && job.costUsd > 0}
					<span>{m.settings_subtitleTranslation_jobCost({ amount: money(job.costUsd) })}</span>
				{:else if job.estimatedCostUsd !== null && ACTIVE.includes(job.status)}
					<span>
						{m.settings_subtitleTranslation_jobEstimate({ amount: money(job.estimatedCostUsd) })}
					</span>
				{/if}
				{#if job.status === 'queued' && job.nextAttemptAt}
					<span>{m.settings_subtitleTranslation_jobRetryAt({ time: when(job.nextAttemptAt) })}</span
					>
				{/if}
				<span>{when(job.completedAt ?? job.startedAt ?? job.createdAt)}</span>
			</div>
			{#if job.status === 'running' && job.progressTotal > 0}
				<progress
					class="progress mt-1 w-full max-w-sm progress-info"
					value={job.progressCurrent}
					max={job.progressTotal}
				></progress>
			{/if}
			{#if job.lastError && job.status !== 'completed'}
				<div class="mt-1 text-xs text-warning">{job.lastError}</div>
			{/if}
		</div>
		<div class="flex shrink-0 items-center gap-1">
			{#if busyId === job.id}
				<Loader2 size={14} class="animate-spin" />
			{:else}
				{#if ['needs_attention', 'failed', 'cancelled', 'superseded'].includes(job.status)}
					<button class="btn gap-1 btn-ghost btn-xs" onclick={() => retry(job)}>
						<RotateCcw size={14} />
						{m.common_retry()}
					</button>
				{/if}
				{#if ACTIVE.includes(job.status)}
					<button class="btn gap-1 btn-ghost btn-xs" onclick={() => cancel(job)}>
						<X size={14} />
						{m.action_cancel()}
					</button>
				{/if}
			{/if}
		</div>
	</li>
{/snippet}

<SettingsPage
	title={m.settings_subtitleTranslation_jobsTitle()}
	subtitle={m.settings_subtitleTranslation_jobsSubtitle()}
	backHref="/settings/integrations/subtitle-translation"
	backLabel={m.nav_subtitleTranslation()}
>
	<div class="space-y-4">
		<SettingsSection title={m.settings_subtitleTranslation_jobsActive()}>
			{#if active.length === 0}
				<p class="py-2 text-sm text-base-content/60">
					{m.settings_subtitleTranslation_jobsEmpty()}
				</p>
			{:else}
				<ul class="divide-y divide-base-300">
					{#each active as job (job.id)}
						{@render jobRow(job)}
					{/each}
				</ul>
			{/if}
		</SettingsSection>

		{#if recent.length > 0}
			<SettingsSection title={m.settings_subtitleTranslation_jobsRecent()}>
				<ul class="divide-y divide-base-300">
					{#each recent as job (job.id)}
						{@render jobRow(job)}
					{/each}
				</ul>
			</SettingsSection>
		{/if}
	</div>
</SettingsPage>
