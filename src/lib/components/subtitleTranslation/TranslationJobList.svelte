<script lang="ts">
	import { onMount } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import {
		ChevronDown,
		ChevronRight,
		CircleCheck,
		Circle,
		Loader2,
		RotateCcw,
		Settings,
		Undo2,
		X
	} from '@lucide/svelte';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import {
		cancelSubtitleTranslationJob,
		listSubtitleTranslationJobs,
		retrySubtitleTranslationJob,
		revertSubtitleTranslationReview
	} from '#lib/api/subtitle-translation.js';
	import { translationPhaseLabel } from './translation-labels.js';
	import type {
		TranslationJobStatus,
		TranslationJobView,
		TranslationLogEntry,
		TranslationPhase,
		TranslationReviewCategory
	} from '#lib/types/subtitle-translation.js';

	interface Props {
		/** Show the link to the AI translation settings. */
		showSettingsLink?: boolean;
	}

	let { showSettingsLink = false }: Props = $props();

	const ACTIVE: TranslationJobStatus[] = ['queued', 'running', 'needs_attention'];
	const FINISHED: TranslationJobStatus[] = ['completed', 'superseded', 'failed', 'cancelled'];
	const PHASES: TranslationPhase[] = [
		'preparing',
		'sync',
		'characters',
		'dialogue',
		'shorten',
		'signs',
		'review',
		'summary',
		'saving'
	];

	let active = $state<TranslationJobView[]>([]);
	let recent = $state<TranslationJobView[]>([]);
	let loaded = $state(false);
	let busyId = $state<string | null>(null);
	let now = $state(Date.now());
	/** Jobs the user opened or closed; running jobs start open. */
	const toggled = new SvelteSet<string>();

	async function loadRecent() {
		try {
			const { jobs } = await listSubtitleTranslationJobs(FINISHED, 100);
			recent = jobs;
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		}
	}

	onMount(() => {
		void loadRecent();
		const source = new EventSource(withBase('/api/subtitles/translation/jobs/events'));
		let previousIds = '';
		source.addEventListener('jobs', (event) => {
			const jobs = JSON.parse((event as MessageEvent).data) as TranslationJobView[];
			const ids = jobs.map((j) => j.id).join(',');
			// A job left the active list: it is now in the history.
			if (loaded && ids !== previousIds) void loadRecent();
			previousIds = ids;
			active = jobs;
			loaded = true;
		});
		const clock = setInterval(() => (now = Date.now()), 1000);
		return () => {
			source.close();
			clearInterval(clock);
		};
	});

	function isOpen(job: TranslationJobView): boolean {
		const openByDefault = job.status === 'running';
		return toggled.has(job.id) ? !openByDefault : openByDefault;
	}

	function toggle(job: TranslationJobView) {
		if (toggled.has(job.id)) toggled.delete(job.id);
		else toggled.add(job.id);
	}

	async function cancel(job: TranslationJobView) {
		busyId = job.id;
		try {
			await cancelSubtitleTranslationJob(job.id);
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
			await loadRecent();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			busyId = null;
		}
	}

	/** Job whose review the user is about to undo. */
	let revertTarget = $state<TranslationJobView | null>(null);

	async function revertReview() {
		const job = revertTarget;
		if (!job) return;
		busyId = job.id;
		try {
			const { reverted, skipped } = await revertSubtitleTranslationReview(job.id);
			toasts.success(m.activity_translations_reviewRevertDone({ count: reverted }));
			if (skipped) toasts.warning(m.activity_translations_reviewRevertSkipped({ count: skipped }));
			await loadRecent();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			busyId = null;
			revertTarget = null;
		}
	}

	const reviewCategoryLabels: Record<TranslationReviewCategory, () => string> = {
		accuracy: m.activity_translations_reviewCategoryAccuracy,
		fluency: m.activity_translations_reviewCategoryFluency,
		terminology: m.activity_translations_reviewCategoryTerminology,
		register: m.activity_translations_reviewCategoryRegister,
		length: m.activity_translations_reviewCategoryLength
	};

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

	function money(value: number | null | undefined): string {
		if (value === null || value === undefined) return '?';
		return value < 0.01 ? value.toFixed(3) : value.toFixed(2);
	}

	function duration(ms: number): string {
		const total = Math.max(0, Math.round(ms / 1000));
		const h = Math.floor(total / 3600);
		const min = Math.floor((total % 3600) / 60);
		const s = total % 60;
		if (h > 0) return `${h} h ${min} min`;
		if (min > 0) return `${min} min ${s} s`;
		return `${s} s`;
	}

	function when(iso: string | null): string {
		return iso ? new Date(iso).toLocaleString() : '';
	}

	function clock(iso: string): string {
		return new Date(iso).toLocaleTimeString();
	}

	function elapsedMs(job: TranslationJobView): number | null {
		if (!job.startedAt) return null;
		const end = job.completedAt ? Date.parse(job.completedAt) : now;
		return end - Date.parse(job.startedAt);
	}

	/** Remaining time from the batch rate so far; null until a batch is done. */
	function remainingMs(job: TranslationJobView): number | null {
		const elapsed = elapsedMs(job);
		if (elapsed === null || job.progressCurrent <= 0 || job.progressTotal <= 0) return null;
		const left = job.progressTotal - job.progressCurrent;
		return (elapsed / job.progressCurrent) * left;
	}

	function phaseState(
		job: TranslationJobView,
		phase: TranslationPhase
	): 'done' | 'current' | 'todo' {
		const current = job.progressDetail?.phase ?? 'preparing';
		if (current === 'finished') return 'done';
		const index = PHASES.indexOf(phase);
		const currentIndex = PHASES.indexOf(current);
		if (index < currentIndex) return 'done';
		return index === currentIndex ? 'current' : 'todo';
	}

	function seconds(ms: number): string {
		const s = (ms / 1000).toFixed(1);
		return ms > 0 ? `+${s}` : s;
	}

	function syncReference(reference: 'audio' | 'embedded' | 'subtitle' | undefined): string {
		if (reference === 'embedded') return m.activity_translations_syncReferenceEmbedded();
		if (reference === 'subtitle') return m.activity_translations_syncReferenceSubtitle();
		return m.activity_translations_syncReferenceAudio();
	}

	function logText(entry: TranslationLogEntry): string {
		switch (entry.type) {
			case 'phase':
				return m.activity_translations_logPhase({ phase: translationPhaseLabel(entry.phase) });
			case 'characters':
				return entry.error
					? m.activity_translations_logCharactersError({ error: entry.error })
					: m.activity_translations_logCharacters({ count: entry.count });
			case 'retry':
				return m.activity_translations_logRetry({ items: entry.items, reason: entry.reason });
			case 'split':
				return m.activity_translations_logSplit({ items: entry.items });
			case 'refusal':
				return m.activity_translations_logRefusal({
					backend: entry.backend,
					items: entry.items,
					reason: entry.reason
				});
			case 'failed':
				return m.activity_translations_logFailed({ lines: entry.lines, reason: entry.reason });
			case 'sync':
				if (entry.outcome === 'synced') {
					return m.activity_translations_logSyncSynced({
						offset: seconds(entry.offsetMs),
						reference: syncReference(entry.reference)
					});
				}
				return entry.outcome === 'unchanged'
					? m.activity_translations_logSyncUnchanged()
					: m.activity_translations_logSyncFailed({ error: entry.error ?? '?' });
			case 'resumed':
				return m.activity_translations_logResumed();
			case 'hearingImpaired':
				return m.activity_translations_logHearingImpaired({
					changed: entry.changed,
					removed: entry.removed
				});
			case 'shortened':
				return m.activity_translations_logShortened({
					shortened: entry.shortened,
					lines: entry.lines
				});
			case 'reviewed':
				return entry.failed
					? m.activity_translations_logReviewedWithFailures({
							batches: entry.batches,
							corrections: entry.corrections,
							failed: entry.failed
						})
					: m.activity_translations_logReviewed({
							batches: entry.batches,
							corrections: entry.corrections
						});
		}
	}

	function logClass(entry: TranslationLogEntry): string {
		if (entry.type === 'failed') return 'text-error';
		if (
			entry.type === 'refusal' ||
			(entry.type === 'characters' && entry.error) ||
			(entry.type === 'sync' && entry.outcome !== 'synced') ||
			(entry.type === 'reviewed' && entry.failed > 0)
		) {
			return 'text-warning';
		}
		if (entry.type === 'phase') return 'text-base-content/80';
		return 'text-base-content/60';
	}
</script>

{#snippet counter(label: string, value: number, tone = '')}
	<div class="rounded-box bg-base-200 px-3 py-2">
		<div class="text-xs text-base-content/60">{label}</div>
		<div class="font-mono text-sm {tone}">{value}</div>
	</div>
{/snippet}

{#snippet jobDetail(job: TranslationJobView)}
	{@const detail = job.progressDetail}
	{@const result = job.result}
	<div class="mt-3 space-y-3 rounded-box border border-base-300 p-3 text-sm">
		{#if job.status === 'running' || job.status === 'queued'}
			<ol class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
				{#each PHASES as phase (phase)}
					{@const state = phaseState(job, phase)}
					<li
						class="flex items-center gap-1 {state === 'current'
							? 'font-semibold text-info'
							: state === 'done'
								? 'text-success'
								: 'text-base-content/50'}"
					>
						{#if state === 'done'}
							<CircleCheck size={14} />
						{:else if state === 'current' && job.status === 'running'}
							<Loader2 size={14} class="animate-spin" />
						{:else}
							<Circle size={14} />
						{/if}
						{translationPhaseLabel(phase)}
					</li>
				{/each}
			</ol>
		{/if}

		<div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/70">
			{#if detail?.lines}
				<span>{m.activity_translations_lines({ count: detail.lines })}</span>
			{/if}
			{#if elapsedMs(job) !== null}
				<span>
					{job.status === 'running'
						? m.activity_translations_elapsed({ time: duration(elapsedMs(job)!) })
						: m.activity_translations_took({ time: duration(elapsedMs(job)!) })}
				</span>
			{/if}
			{#if job.status === 'running' && remainingMs(job) !== null}
				<span>{m.activity_translations_remaining({ time: duration(remainingMs(job)!) })}</span>
			{/if}
			<span>
				{m.activity_translations_spent({
					spent: money(job.costUsd ?? 0),
					estimate: money(job.estimatedCostUsd)
				})}
			</span>
			{#if job.model}<span><code>{job.model}</code></span>{/if}
			<span>
				{job.trigger === 'manual'
					? m.activity_translations_triggerManual()
					: m.activity_translations_triggerScheduled()}
			</span>
			{#if job.attempt > 1}
				<span>
					{m.activity_translations_attempt({ attempt: job.attempt, max: job.maxAttempts })}
				</span>
			{/if}
		</div>

		{#if detail}
			<div class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
				{@render counter(m.activity_translations_calls(), detail.calls)}
				{@render counter(m.activity_translations_retries(), detail.retries)}
				{@render counter(m.activity_translations_splits(), detail.splits)}
				{@render counter(
					m.activity_translations_refusals(),
					detail.refusals,
					detail.refusals > 0 ? 'text-warning' : ''
				)}
				{@render counter(
					m.activity_translations_failedLines(),
					detail.failedLines,
					detail.failedLines > 0 ? 'text-error' : ''
				)}
				{#if detail.characters !== null}
					{@render counter(m.activity_translations_characters(), detail.characters)}
				{/if}
			</div>

			{#if detail.sceneSummary && job.status === 'running'}
				<div>
					<div class="text-xs font-medium text-base-content/60">
						{m.activity_translations_scene()}
					</div>
					<p class="mt-1 text-sm text-base-content/80 italic">{detail.sceneSummary}</p>
				</div>
			{/if}
		{/if}

		{#if result?.stats && !ACTIVE.includes(job.status)}
			<div>
				<div class="text-xs font-medium text-base-content/60">
					{m.activity_translations_result()}
				</div>
				<ul class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/70">
					<li>{m.activity_translations_resultLines({ count: result.stats.units })}</li>
					{#if result.sourceSync?.outcome === 'synced'}
						<li>
							{m.activity_translations_sourceSynced({
								offset: seconds(result.sourceSync.offsetMs)
							})}
						</li>
					{:else if result.sourceSync}
						<li class="text-warning">{m.activity_translations_sourceSyncNotConfirmed()}</li>
					{/if}
					{#if result.hearingImpaired}
						<li>
							{m.activity_translations_hearingImpairedRemoved({
								changed: result.hearingImpaired.changed,
								removed: result.hearingImpaired.removed
							})}
						</li>
					{/if}
					{#if result.stats.keptOriginal > 0}
						<li>{m.activity_translations_keptOriginal({ count: result.stats.keptOriginal })}</li>
					{/if}
					{#if result.stats.longLines}
						<li>
							{m.activity_translations_shortened({
								shortened: result.stats.shortened ?? 0,
								lines: result.stats.longLines
							})}
						</li>
					{/if}
					{#if result.stats.overLength > 0}
						<li>{m.activity_translations_overLength({ count: result.stats.overLength })}</li>
					{/if}
					{#if result.stats.softAccepted > 0}
						<li>{m.activity_translations_softAccepted({ count: result.stats.softAccepted })}</li>
					{/if}
					{#if result.stats.fallbackCalls > 0}
						<li>
							{m.activity_translations_fallbackCalls({ count: result.stats.fallbackCalls })}
						</li>
					{/if}
					{#if result.servedBy?.length}
						<li>{m.activity_translations_servedBy({ models: result.servedBy.join(', ') })}</li>
					{/if}
				</ul>
			</div>
		{/if}

		{#if result?.review && !ACTIVE.includes(job.status)}
			{@const review = result.review}
			<div>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="text-xs font-medium text-base-content/60">
						{m.activity_translations_reviewTitle({ model: review.model })}
					</div>
					{#if review.corrections.length && !review.revertedAt && job.status === 'completed'}
						<button
							class="btn gap-1 btn-ghost btn-xs"
							disabled={busyId === job.id}
							onclick={() => (revertTarget = job)}
						>
							<Undo2 size={12} />
							{m.activity_translations_reviewRevert()}
						</button>
					{/if}
				</div>
				<ul class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/70">
					{#if review.batches === 0}
						<li>{m.activity_translations_reviewNothingFlagged()}</li>
					{:else}
						<li>
							{m.activity_translations_reviewSummary({
								batches: review.batches,
								lines: review.lines,
								corrections: review.corrections.length
							})}
						</li>
						{#if review.reasons.repaired}
							<li>
								{m.activity_translations_reviewReasonRepaired({ count: review.reasons.repaired })}
							</li>
						{/if}
						{#if review.reasons.glossary}
							<li>
								{m.activity_translations_reviewReasonGlossary({ count: review.reasons.glossary })}
							</li>
						{/if}
						{#if review.failed}
							<li class="text-warning">
								{m.activity_translations_reviewFailed({ count: review.failed })}
							</li>
						{/if}
					{/if}
				</ul>
				{#if review.revertedAt}
					<p class="mt-1 text-xs text-warning">
						{m.activity_translations_reviewReverted({ count: review.revertedLines ?? 0 })}
					</p>
				{/if}
				{#if review.conflicts.length}
					<p class="mt-1 text-xs text-base-content/70">
						{m.activity_translations_reviewConflicts({
							terms: review.conflicts
								.map((c) => `${c.source}: ${c.expected} (≠ ${c.proposed})`)
								.join('; ')
						})}
					</p>
				{/if}
				{#if review.corrections.length}
					<details class="mt-1">
						<summary class="cursor-pointer text-xs text-base-content/70">
							{m.activity_translations_reviewCorrections({ count: review.corrections.length })}
						</summary>
						<ul class="mt-2 max-h-80 space-y-2 overflow-y-auto text-xs">
							{#each review.corrections as correction, i (i)}
								<li class="rounded-box bg-base-200 px-3 py-2">
									<div class="flex flex-wrap items-center gap-2">
										<span class="badge badge-ghost badge-xs">
											{reviewCategoryLabels[correction.category]?.() ?? correction.category}
										</span>
										<span class="text-base-content/50">{correction.source}</span>
									</div>
									<div class="mt-1 text-base-content/50 line-through">{correction.before}</div>
									<div class="text-success">{correction.after}</div>
									{#if correction.note}
										<div class="mt-0.5 text-base-content/50 italic">{correction.note}</div>
									{/if}
								</li>
							{/each}
						</ul>
					</details>
				{/if}
			</div>
		{/if}

		{#if result?.failedDialogue?.length}
			<div class="text-xs text-error">
				{m.activity_translations_untranslated({ lines: result.failedDialogue.join(', ') })}
			</div>
		{/if}

		{#if detail?.log.length}
			<details>
				<summary class="cursor-pointer text-xs font-medium text-base-content/60">
					{m.activity_translations_log({ count: detail.log.length })}
				</summary>
				<ul class="mt-2 max-h-64 space-y-0.5 overflow-y-auto font-mono text-xs">
					{#each [...detail.log].reverse() as entry, i (i)}
						<li class={logClass(entry)}>
							<span class="text-base-content/40">{clock(entry.at)}</span>
							{logText(entry)}
						</li>
					{/each}
				</ul>
			</details>
		{/if}
	</div>
{/snippet}

{#snippet jobRow(job: TranslationJobView)}
	<li class="py-3">
		<div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
			<div class="min-w-0">
				<div class="flex flex-wrap items-center gap-2">
					<button
						class="btn btn-square btn-ghost btn-xs"
						onclick={() => toggle(job)}
						aria-expanded={isOpen(job)}
						title={isOpen(job)
							? m.activity_translations_hideDetails()
							: m.activity_translations_showDetails()}
					>
						{#if isOpen(job)}<ChevronDown size={14} />{:else}<ChevronRight size={14} />{/if}
					</button>
					<span class="badge badge-sm {statusClasses[job.status]}"
						>{statusLabels[job.status]()}</span
					>
					{#if job.href}
						<a class="link font-medium link-hover" href={resolvePath(job.href)}>{job.label}</a>
					{:else}
						<span class="font-medium">{job.label}</span>
					{/if}
					<span class="text-xs text-base-content/60">
						{job.sourceLanguage.toUpperCase()} → {job.targetLanguage.toUpperCase()}
					</span>
					{#if job.replaceSubtitleId}
						<span class="badge badge-ghost badge-sm"
							>{m.settings_subtitleTranslation_jobRetranslation()}</span
						>
					{/if}
					{#if job.status === 'running' && job.progressDetail}
						<span class="text-xs text-info">{translationPhaseLabel(job.progressDetail.phase)}</span>
					{/if}
				</div>
				<div class="mt-1 flex flex-wrap gap-x-3 pl-8 text-xs text-base-content/60">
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
						<span>
							{m.settings_subtitleTranslation_jobRetryAt({ time: when(job.nextAttemptAt) })}
						</span>
					{/if}
					<span>{when(job.completedAt ?? job.startedAt ?? job.createdAt)}</span>
				</div>
				{#if job.status === 'running' && job.progressTotal > 0}
					<progress
						class="progress mt-1 ml-8 w-full max-w-sm progress-info"
						value={job.progressCurrent}
						max={job.progressTotal}
					></progress>
				{/if}
				{#if job.lastError && job.status !== 'completed'}
					<div class="mt-1 pl-8 text-xs text-warning">{job.lastError}</div>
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
		</div>
		{#if isOpen(job)}
			{@render jobDetail(job)}
		{/if}
	</li>
{/snippet}

<div class="space-y-4">
	<section class="card bg-base-100 shadow-sm">
		<div class="card-body p-4">
			<div class="flex items-center justify-between gap-2">
				<h2 class="card-title text-base">{m.settings_subtitleTranslation_jobsActive()}</h2>
				{#if showSettingsLink}
					<a
						class="btn gap-1 btn-ghost btn-xs"
						href={resolvePath('/settings/integrations/subtitle-translation')}
					>
						<Settings size={14} />
						{m.activity_translations_settingsLink()}
					</a>
				{/if}
			</div>
			{#if !loaded}
				<div class="flex justify-center py-4"><Loader2 size={18} class="animate-spin" /></div>
			{:else if active.length === 0}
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
		</div>
	</section>

	{#if recent.length > 0}
		<section class="card bg-base-100 shadow-sm">
			<div class="card-body p-4">
				<h2 class="card-title text-base">{m.settings_subtitleTranslation_jobsRecent()}</h2>
				<ul class="divide-y divide-base-300">
					{#each recent as job (job.id)}
						{@render jobRow(job)}
					{/each}
				</ul>
			</div>
		</section>
	{/if}
</div>

<ConfirmationModal
	open={revertTarget !== null}
	title={m.activity_translations_reviewRevertTitle()}
	message={m.activity_translations_reviewRevertMessage({
		count: revertTarget?.result?.review?.corrections.length ?? 0
	})}
	confirmLabel={m.activity_translations_reviewRevert()}
	confirmVariant="warning"
	loading={busyId !== null && busyId === revertTarget?.id}
	onConfirm={revertReview}
	onCancel={() => (revertTarget = null)}
/>
