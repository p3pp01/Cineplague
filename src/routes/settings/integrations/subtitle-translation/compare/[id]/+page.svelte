<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { page } from '$app/state';
	import { CheckCircle2, Download, Loader2, Square, Star } from '@lucide/svelte';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';
	import { getLanguageName } from '#lib/shared/languages.js';
	import {
		cancelComparison,
		comparisonOutputUrl,
		getComparison,
		useComparisonModelAsDefault
	} from '#lib/api/subtitle-translation.js';
	import {
		comparisonModelLabel,
		type ComparisonContestantSummary,
		type ComparisonModel,
		type ComparisonRun,
		type ComparisonScore,
		type ComparisonView
	} from '#lib/shared/subtitle-translation-compare.js';
	import {
		COMPARISON_STATUS_CLASS,
		comparisonPhaseLabel,
		comparisonStatusLabel,
		formatUsd
	} from '#lib/components/subtitleTranslation/comparison-labels.js';

	const POLL_MS = 2000;

	let comparison = $state<ComparisonView | null>(null);
	let notFound = $state(false);
	let cancelling = $state(false);
	let settingDefault = $state<string | null>(null);
	let defaultKey = $state<string | null>(null);
	let onlyMajor = $state(false);
	let titleFilter = $state('');
	let timer: ReturnType<typeof setTimeout> | null = null;

	const id = $derived(page.params.id ?? '');
	const active = $derived(comparison?.status === 'queued' || comparison?.status === 'running');

	async function load() {
		try {
			comparison = (await getComparison(id)).comparison;
		} catch (e) {
			if (!comparison) notFound = true;
			else toasts.error(e instanceof Error ? e.message : String(e));
		}
		if (comparison && (comparison.status === 'queued' || comparison.status === 'running')) {
			timer = setTimeout(() => void load(), POLL_MS);
		}
	}

	$effect(() => {
		void id;
		untrack(() => {
			if (timer) clearTimeout(timer);
			comparison = null;
			notFound = false;
			void load();
		});
	});

	onDestroy(() => {
		if (timer) clearTimeout(timer);
	});

	async function cancel() {
		if (!comparison) return;
		cancelling = true;
		try {
			await cancelComparison(comparison.id);
			if (timer) clearTimeout(timer);
			await load();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			cancelling = false;
		}
	}

	async function useAsDefault(model: ComparisonModel) {
		if (!comparison) return;
		settingDefault = model.key;
		try {
			await useComparisonModelAsDefault(comparison.id, model.key);
			defaultKey = model.key;
			toasts.success(
				m.settings_subtitleTranslation_compare_useDefaultDone({
					model: comparisonModelLabel(model)
				})
			);
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			settingDefault = null;
		}
	}

	// --- Derived views ------------------------------------------------------

	const contestantsByKey = $derived(
		new Map((comparison?.settings.contestants ?? []).map((c) => [c.key, c]))
	);
	const judgesByKey = $derived(new Map((comparison?.settings.judges ?? []).map((j) => [j.key, j])));
	const titlesByKey = $derived(new Map((comparison?.settings.titles ?? []).map((t) => [t.key, t])));

	/** Fewest major errors first, then the best accuracy. */
	const ranking = $derived(
		[...(comparison?.results?.summary ?? [])].sort(
			(a, b) =>
				(a.majorPct ?? Infinity) - (b.majorPct ?? Infinity) ||
				(b.accuracy ?? 0) - (a.accuracy ?? 0) ||
				(a.costPerTitleUsd ?? Infinity) - (b.costPerTitleUsd ?? Infinity)
		)
	);

	const visibleLines = $derived(
		(comparison?.results?.lines ?? []).filter(
			(line) =>
				(!titleFilter || line.title === titleFilter) &&
				(!onlyMajor ||
					line.candidates.some((c) => Object.values(c.scores).some((s) => s.error === 'major')))
		)
	);

	function contestantOrder(key: string): number {
		return comparison?.settings.contestants.findIndex((c) => c.key === key) ?? 0;
	}

	function label(key: string): string {
		const model = contestantsByKey.get(key) ?? judgesByKey.get(key);
		return model ? comparisonModelLabel(model) : key;
	}

	function fixed(value: number | null, digits = 2): string {
		return value === null ? '—' : value.toFixed(digits);
	}

	function pct(value: number | null): string {
		return value === null ? '—' : `${value.toFixed(1)}%`;
	}

	function runStatus(run: ComparisonRun): { text: string; cls: string } {
		if (run.error) {
			return {
				text: m.settings_subtitleTranslation_compare_runFailed({ message: run.error }),
				cls: 'text-error'
			};
		}
		if (!run.ok) {
			return {
				text: m.settings_subtitleTranslation_compare_runIncomplete({
					message: run.failure ?? ''
				}),
				cls: 'text-warning'
			};
		}
		return { text: '✓', cls: 'text-success' };
	}

	function errorClass(score: ComparisonScore): string {
		if (score.error === 'major') return 'badge-error';
		if (score.error === 'minor') return 'badge-warning';
		return 'badge-ghost';
	}

	function structureCell(row: ComparisonContestantSummary): string {
		const finished = (comparison?.results?.runs ?? []).filter(
			(r) => r.contestant === row.contestant && !r.error
		).length;
		return `${row.structureOk}/${finished}`;
	}
</script>

<svelte:head>
	<title>{m.settings_subtitleTranslation_compare_detailTitle()}</title>
</svelte:head>

<SettingsPage
	title={m.settings_subtitleTranslation_compare_detailTitle()}
	subtitle={comparison ? new Date(comparison.createdAt).toLocaleString() : undefined}
	backHref="/settings/integrations/subtitle-translation/compare"
	backLabel={m.settings_subtitleTranslation_compare_title()}
>
	{#if notFound}
		<p class="text-sm text-base-content/60">{m.settings_subtitleTranslation_compare_notFound()}</p>
	{:else if !comparison}
		<div class="flex justify-center py-8">
			<Loader2 class="h-6 w-6 animate-spin text-base-content/50" />
		</div>
	{:else}
		{@const c = comparison}
		{@const results = c.results}
		<div class="space-y-4">
			<!-- Status and progress -->
			<SettingsSection title={comparisonPhaseLabel(c.progress.phase)}>
				{#snippet actions()}
					{#if active}
						<button
							class="btn gap-2 btn-outline btn-error btn-sm"
							disabled={cancelling}
							onclick={cancel}
						>
							{#if cancelling}
								<Loader2 size={14} class="animate-spin" />
							{:else}
								<Square size={14} />
							{/if}
							{m.action_cancel()}
						</button>
					{/if}
				{/snippet}
				<div class="space-y-2 text-sm">
					<div class="flex flex-wrap items-center gap-2">
						<span class="badge {COMPARISON_STATUS_CLASS[c.status]}">
							{comparisonStatusLabel(c.status)}
						</span>
						<span>
							{#if c.estimatedCostUsd !== null}
								{m.settings_subtitleTranslation_compare_spentOfEstimate({
									spent: c.costUsd.toFixed(3),
									estimate: c.estimatedCostUsd.toFixed(3)
								})}
							{:else}
								{m.settings_subtitleTranslation_compare_spent({ spent: c.costUsd.toFixed(3) })}
							{/if}
							{#if c.settings.capUsd !== null}
								· {m.settings_subtitleTranslation_compare_cap({
									cap: c.settings.capUsd.toFixed(2)
								})}
							{/if}
						</span>
					</div>
					{#if c.error}
						<p class="text-error">{c.error}</p>
					{/if}
					<div class="grid gap-2 sm:grid-cols-2">
						<div>
							<div class="text-xs text-base-content/60">
								{m.settings_subtitleTranslation_compare_progressRuns({
									done: String(c.progress.runsDone),
									total: String(c.progress.runsTotal)
								})}
							</div>
							<progress
								class="progress w-full progress-primary"
								value={c.progress.runsDone}
								max={Math.max(1, c.progress.runsTotal)}
							></progress>
						</div>
						<div>
							<div class="text-xs text-base-content/60">
								{m.settings_subtitleTranslation_compare_progressJudge({
									done: String(c.progress.judgeBatchesDone),
									total: String(c.progress.judgeBatchesTotal)
								})}
							</div>
							<progress
								class="progress w-full progress-secondary"
								value={c.progress.judgeBatchesDone}
								max={Math.max(1, c.progress.judgeBatchesTotal)}
							></progress>
						</div>
					</div>
					{#if active && c.progress.current.length}
						<p class="flex items-center gap-2 text-xs text-base-content/70">
							<Loader2 size={12} class="animate-spin" />
							{m.settings_subtitleTranslation_compare_now({
								items: c.progress.current.join(' · ')
							})}
						</p>
					{/if}
					<div class="text-xs text-base-content/60">
						{getLanguageName(c.settings.targetLanguage)} ·
						{c.settings.titles.map((t) => t.label).join(', ')} ·
						{m.settings_subtitleTranslation_compare_judges()}: {c.settings.judges
							.map((j) => comparisonModelLabel(j))
							.join(', ')}
						{#if c.settings.pricesChecked.length}
							· {m.settings_subtitleTranslation_compare_pricesChecked({
								dates: c.settings.pricesChecked.join(', ')
							})}
						{/if}
					</div>
				</div>
			</SettingsSection>

			{#if results}
				<!-- Results table -->
				<SettingsSection
					title={m.settings_subtitleTranslation_compare_resultsTitle()}
					description={m.settings_subtitleTranslation_compare_resultsHint()}
				>
					<div class="overflow-x-auto">
						<table class="table table-sm">
							<thead>
								<tr>
									<th>{m.settings_subtitleTranslation_compare_colModel()}</th>
									<th class="text-right"
										>{m.settings_subtitleTranslation_compare_colCostPerTitle()}</th
									>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colTime()}</th>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colAccuracy()}</th>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colFluency()}</th>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colMajor()}</th>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colMinor()}</th>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colStructure()}</th
									>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colChrf()}</th>
									<th class="text-right">{m.settings_subtitleTranslation_compare_colCompleted()}</th
									>
									<th></th>
								</tr>
							</thead>
							<tbody>
								{#each ranking as row, index (row.contestant)}
									{@const model = contestantsByKey.get(row.contestant)}
									<tr class={index === 0 && row.judged ? 'bg-success/5' : ''}>
										<td>
											<div class="flex items-center gap-1 font-medium">
												{#if index === 0 && row.judged}
													<Star size={14} class="text-warning" />
												{/if}
												{label(row.contestant)}
											</div>
											<div class="text-xs text-base-content/60">
												{#each Object.entries(row.byJudge) as [judge, s] (judge)}
													<div>
														{label(judge)}: {fixed(s.accuracy)} / {fixed(s.fluency)} / {pct(
															s.majorPct
														)}
													</div>
												{/each}
											</div>
										</td>
										<td class="text-right font-mono">{formatUsd(row.costPerTitleUsd)}</td>
										<td class="text-right">
											{row.secondsPerTitle === null
												? '—'
												: m.settings_subtitleTranslation_compare_seconds({
														seconds: String(row.secondsPerTitle)
													})}
										</td>
										<td class="text-right">{fixed(row.accuracy)}</td>
										<td class="text-right">{fixed(row.fluency)}</td>
										<td class="text-right font-semibold">{pct(row.majorPct)}</td>
										<td class="text-right">{pct(row.minorPct)}</td>
										<td class="text-right">{structureCell(row)}</td>
										<td class="text-right">{fixed(row.chrF, 1)}</td>
										<td class="text-right">{row.ok}/{row.titles}</td>
										<td class="text-right">
											{#if model}
												{#if defaultKey === model.key}
													<span class="badge gap-1 badge-sm badge-success">
														<CheckCircle2 size={12} />
														{m.settings_subtitleTranslation_compare_isDefault()}
													</span>
												{:else}
													<button
														class="btn btn-ghost btn-xs"
														disabled={settingDefault !== null}
														onclick={() => useAsDefault(model)}
													>
														{#if settingDefault === model.key}
															<Loader2 size={12} class="animate-spin" />
														{/if}
														{m.settings_subtitleTranslation_compare_useDefault()}
													</button>
												{/if}
											{/if}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
					{#if results.judgeErrors.length}
						<p class="mt-2 text-xs text-warning">
							{m.settings_subtitleTranslation_compare_judgeErrors({
								count: String(results.judgeErrors.length)
							})}
						</p>
					{/if}
				</SettingsSection>

				<!-- Runs -->
				<SettingsSection title={m.settings_subtitleTranslation_compare_runsTitle()}>
					<div class="overflow-x-auto">
						<table class="table table-xs">
							<tbody>
								{#each c.settings.titles as title (title.key)}
									<tr>
										<th colspan="6" class="bg-base-200">{title.label}</th>
									</tr>
									{#each results.runs
										.filter((r) => r.title === title.key)
										.sort((a, b) => contestantOrder(a.contestant) - contestantOrder(b.contestant)) as run (run.contestant)}
										{@const status = runStatus(run)}
										<tr>
											<td>{label(run.contestant)}</td>
											<td class={status.cls}>{status.text}</td>
											<td class="text-xs">
												{run.structure.length
													? run.structure.join('; ')
													: m.settings_subtitleTranslation_compare_structureOk()}
											</td>
											<td class="text-right font-mono">{formatUsd(run.costUsd)}</td>
											<td class="text-right">
												{m.settings_subtitleTranslation_compare_seconds({
													seconds: String(Math.round(run.durationMs / 1000))
												})}
											</td>
											<td class="text-right">
												{#if run.outputId}
													<a
														class="btn gap-1 btn-ghost btn-xs"
														href={comparisonOutputUrl(c.id, run.outputId)}
														download
													>
														<Download size={12} />
														{m.action_download()}
													</a>
												{/if}
											</td>
										</tr>
									{/each}
								{/each}
							</tbody>
						</table>
					</div>
				</SettingsSection>

				<!-- Judged lines -->
				<SettingsSection
					title={m.settings_subtitleTranslation_compare_linesTitle()}
					description={m.settings_subtitleTranslation_compare_linesDescription()}
				>
					<div class="mb-3 flex flex-wrap items-center gap-3">
						{#if c.settings.titles.length > 1}
							<select class="select-bordered select select-sm" bind:value={titleFilter}>
								<option value="">{m.settings_subtitleTranslation_compare_titles()}</option>
								{#each c.settings.titles as title (title.key)}
									<option value={title.key}>{title.label}</option>
								{/each}
							</select>
						{/if}
						<label class="flex cursor-pointer items-center gap-2 text-sm">
							<input type="checkbox" class="toggle toggle-sm" bind:checked={onlyMajor} />
							{m.settings_subtitleTranslation_compare_onlyMajor()}
						</label>
					</div>
					{#if visibleLines.length === 0}
						<p class="text-sm text-base-content/60">
							{m.settings_subtitleTranslation_compare_noLines()}
						</p>
					{:else}
						<div class="space-y-3">
							{#each visibleLines as line (line.id)}
								<div class="rounded-box border border-base-300 p-3 text-sm">
									<div class="mb-1 flex flex-wrap items-center gap-2 text-xs text-base-content/60">
										<span class="badge badge-ghost badge-xs">{line.role}</span>
										<span>{titlesByKey.get(line.title)?.label}</span>
									</div>
									{#if line.context.length}
										<details class="mb-1 text-xs text-base-content/60">
											<summary class="cursor-pointer">
												{m.settings_subtitleTranslation_compare_context()}
											</summary>
											{#each line.context as ctx, i (i)}
												<div>{ctx}</div>
											{/each}
										</details>
									{/if}
									<div>
										<span class="text-xs text-base-content/60">
											{m.settings_subtitleTranslation_compare_source()}:
										</span>
										{line.source}
									</div>
									<div class="mb-2">
										<span class="text-xs text-base-content/60">
											{m.settings_subtitleTranslation_compare_reference()}:
										</span>
										{#if line.reference}
											{line.reference}
										{:else}
											<span class="text-base-content/50">
												{m.settings_subtitleTranslation_compare_noReference()}
											</span>
										{/if}
									</div>
									<ul class="space-y-1">
										{#each [...line.candidates].sort((a, b) => contestantOrder(a.contestant) - contestantOrder(b.contestant)) as candidate (candidate.contestant)}
											<li class="rounded bg-base-200 px-2 py-1">
												<div class="flex flex-wrap items-center justify-between gap-2">
													<span class="text-xs font-medium text-base-content/70">
														{label(candidate.contestant)}
													</span>
													<span class="flex flex-wrap gap-1">
														{#each Object.entries(candidate.scores) as [judge, score] (judge)}
															<span class="badge badge-xs {errorClass(score)}" title={label(judge)}>
																{score.accuracy}/{score.fluency}
																{#if score.error === 'major'}
																	· {m.settings_subtitleTranslation_compare_errorMajor()}
																{:else if score.error === 'minor'}
																	· {m.settings_subtitleTranslation_compare_errorMinor()}
																{/if}
															</span>
														{/each}
													</span>
												</div>
												<div>
													{#if candidate.text !== null}
														{candidate.text}
													{:else}
														<span class="text-base-content/50">
															{m.settings_subtitleTranslation_compare_noTranslation()}
														</span>
													{/if}
												</div>
												{#each Object.entries(candidate.scores).filter(([, s]) => s.error !== 'none' && s.note) as [judge, score] (judge)}
													<div class="text-xs text-base-content/60">
														{label(judge)}: {score.note}
													</div>
												{/each}
											</li>
										{/each}
									</ul>
								</div>
							{/each}
						</div>
					{/if}
				</SettingsSection>
			{/if}
		</div>
	{/if}
</SettingsPage>
