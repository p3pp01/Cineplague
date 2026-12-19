<script lang="ts">
	import { untrack } from 'svelte';
	import { Calculator, Loader2, Play, Plus, Search, Sparkles, X } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { getLanguageName } from '#lib/shared/languages.js';
	import {
		COMPARISON_LIMITS,
		suggestJudges,
		type ComparisonEstimate,
		type ComparisonInput,
		type ComparisonModelInput,
		type ComparisonSetup,
		type ComparisonTitleCandidate,
		type ComparisonView
	} from '#lib/shared/subtitle-translation-compare.js';
	import type {
		TranslationBackendView,
		TranslationEffort
	} from '#lib/types/subtitle-translation.js';
	import {
		estimateComparison,
		getComparisonSetup,
		searchComparisonTitles,
		startComparison
	} from '#lib/api/subtitle-translation.js';

	let { onStarted }: { onStarted: (comparison: ComparisonView) => void } = $props();

	interface ModelRow {
		uid: number;
		backendId: string;
		model: string;
		/** '' = the model's own default. */
		effort: TranslationEffort | '';
	}

	const EFFORTS: TranslationEffort[] = ['minimal', 'low', 'medium', 'high'];

	let setup = $state<ComparisonSetup | null>(null);
	let loading = $state(true);
	let targetLanguage = $state('');
	let contestants = $state<ModelRow[]>([]);
	let judges = $state<ModelRow[]>([]);
	let titles = $state<ComparisonTitleCandidate[]>([]);
	let dialogueLines = $state<number>(COMPARISON_LIMITS.defaultDialogueLines);
	let signLines = $state<number>(COMPARISON_LIMITS.defaultSignLines);

	let query = $state('');
	let results = $state<ComparisonTitleCandidate[]>([]);
	let searching = $state(false);

	let estimate = $state<ComparisonEstimate | null>(null);
	let estimateKey = $state('');
	let estimating = $state(false);
	let starting = $state(false);

	let nextUid = 1;

	const usable = $derived((setup?.backends ?? []).filter((b) => b.apiKey));
	const byId = $derived(new Map(usable.map((b) => [b.id, b])));

	function rowFor(
		backend: TranslationBackendView,
		model?: string,
		effort?: string | null
	): ModelRow {
		return {
			uid: nextUid++,
			backendId: backend.id,
			model: model ?? backend.model,
			effort: ((effort === undefined ? backend.settings?.effort : effort) ??
				'') as ModelRow['effort']
		};
	}

	function judgeRows(inputs: ComparisonModelInput[]): ModelRow[] {
		return inputs
			.map((j) => {
				const backend = usable.find((b) => b.id === j.backendId);
				return backend ? rowFor(backend, j.model, j.effort ?? null) : null;
			})
			.filter((r): r is ModelRow => r !== null);
	}

	function defaultContestants(backends: TranslationBackendView[]): ModelRow[] {
		const withKey = backends.filter((b) => b.apiKey);
		const ordered = [...withKey.filter((b) => b.enabled), ...withKey.filter((b) => !b.enabled)];
		const rows = ordered.slice(0, COMPARISON_LIMITS.maxContestants).map((b) => rowFor(b));
		if (rows.length === 1) {
			// One backend: race its model against another of the same service.
			const backend = ordered[0];
			const other = (setup?.knownModels[backend.kind] ?? []).find((x) => x !== backend.model);
			if (other) rows.push(rowFor(backend, other));
		}
		return rows;
	}

	async function load(target?: string, keepModels = false) {
		loading = true;
		try {
			const res = await getComparisonSetup(target);
			setup = res.setup;
			targetLanguage = res.setup.targetLanguage;
			titles = res.setup.suggestedTitles;
			if (!keepModels) {
				contestants = defaultContestants(res.setup.backends);
				judges = judgeRows(res.setup.suggestedJudges);
			}
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		untrack(() => load());
	});

	function changeTarget(value: string) {
		targetLanguage = value;
		results = [];
		query = '';
		void load(value, true);
	}

	function suggest() {
		if (!setup) return;
		const kinds = contestants
			.map((c) => byId.get(c.backendId)?.kind)
			.filter((k): k is TranslationBackendView['kind'] => !!k);
		judges = judgeRows(suggestJudges(usable, kinds));
	}

	function changeBackend(row: ModelRow, backendId: string) {
		const backend = byId.get(backendId);
		if (!backend) return;
		row.backendId = backendId;
		row.model = backend.model;
		row.effort = (backend.settings?.effort ?? '') as ModelRow['effort'];
	}

	function addRow(list: ModelRow[]): ModelRow[] {
		const backend = usable[0];
		return backend ? [...list, rowFor(backend)] : list;
	}

	// --- Titles -------------------------------------------------------------

	let searchTimer: ReturnType<typeof setTimeout> | null = null;
	let searchSeq = 0;

	function onSearch(value: string) {
		query = value;
		if (searchTimer) clearTimeout(searchTimer);
		searchTimer = setTimeout(() => void search(), 300);
	}

	async function search() {
		if (!targetLanguage) return;
		const seq = ++searchSeq;
		searching = true;
		try {
			const res = await searchComparisonTitles(targetLanguage, query);
			if (seq === searchSeq) results = res.candidates;
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			if (seq === searchSeq) searching = false;
		}
	}

	const ownerOf = (t: ComparisonTitleCandidate) => t.movieId ?? t.episodeId;

	function addTitle(title: ComparisonTitleCandidate) {
		if (titles.length >= COMPARISON_LIMITS.maxTitles) return;
		if (titles.some((t) => ownerOf(t) === ownerOf(title))) return;
		titles = [...titles, title];
	}

	// --- Estimate and start -------------------------------------------------

	function modelInput(row: ModelRow): ComparisonModelInput {
		return { backendId: row.backendId, model: row.model.trim(), effort: row.effort || null };
	}

	const input = $derived<ComparisonInput>({
		targetLanguage,
		titles: titles.map((t) => ({
			movieId: t.movieId,
			episodeId: t.episodeId,
			sourceSubtitleId: t.sourceSubtitleId,
			referenceSubtitleId: t.referenceSubtitleId
		})),
		contestants: contestants.map(modelInput),
		judges: judges.map(modelInput),
		dialogueLines: Number(dialogueLines) || 0,
		signLines: Number(signLines) || 0
	});
	const inputKey = $derived(JSON.stringify(input));
	const currentEstimate = $derived(estimate && estimateKey === inputKey ? estimate : null);

	const ready = $derived(
		contestants.length >= COMPARISON_LIMITS.minContestants &&
			contestants.length <= COMPARISON_LIMITS.maxContestants &&
			titles.length >= COMPARISON_LIMITS.minTitles &&
			judges.length >= 1 &&
			[...contestants, ...judges].every((r) => r.model.trim())
	);

	async function runEstimate() {
		estimating = true;
		const key = inputKey;
		try {
			const res = await estimateComparison(input);
			estimate = res.estimate;
			estimateKey = key;
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			estimating = false;
		}
	}

	async function start() {
		starting = true;
		try {
			const res = await startComparison(input);
			toasts.success(m.settings_subtitleTranslation_compare_started());
			estimate = null;
			onStarted(res.comparison);
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			starting = false;
		}
	}

	function usd(value: number | null): string {
		if (value === null) return m.settings_subtitleTranslation_compare_unknownPrice();
		return `$${value.toFixed(value < 1 ? 3 : 2)}`;
	}
</script>

{#snippet modelRows(
	rows: ModelRow[],
	min: number,
	onRemove: (uid: number) => void,
	idPrefix: string
)}
	<div class="space-y-2">
		{#each rows as row (row.uid)}
			{@const backend = byId.get(row.backendId)}
			<div class="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end">
				<label class="form-control">
					<span class="label-text text-xs">{m.settings_subtitleTranslation_compare_backend()}</span>
					<select
						class="select-bordered select select-sm"
						value={row.backendId}
						onchange={(e) => changeBackend(row, e.currentTarget.value)}
					>
						{#each usable as b (b.id)}
							<option value={b.id}>{b.name}</option>
						{/each}
					</select>
				</label>
				<label class="form-control">
					<span class="label-text text-xs">{m.settings_subtitleTranslation_fieldModel()}</span>
					<input
						class="input-bordered input font-mono input-sm"
						bind:value={row.model}
						list={backend ? `${idPrefix}-models-${backend.kind}` : undefined}
					/>
				</label>
				<label class="form-control">
					<span class="label-text text-xs">{m.settings_subtitleTranslation_fieldEffort()}</span>
					<select class="select-bordered select select-sm" bind:value={row.effort}>
						<option value="">{m.settings_subtitleTranslation_effortDefault()}</option>
						{#each EFFORTS as effort (effort)}
							<option value={effort}>{effort}</option>
						{/each}
					</select>
				</label>
				<button
					class="btn btn-square btn-ghost btn-sm"
					title={m.action_remove()}
					aria-label={m.action_remove()}
					disabled={rows.length <= min}
					onclick={() => onRemove(row.uid)}
				>
					<X size={16} />
				</button>
			</div>
		{/each}
	</div>
	{#each Object.entries(setup?.knownModels ?? {}) as [kind, models] (kind)}
		<datalist id={`${idPrefix}-models-${kind}`}>
			{#each models ?? [] as model (model)}
				<option value={model}></option>
			{/each}
		</datalist>
	{/each}
{/snippet}

{#if loading && !setup}
	<div class="flex justify-center py-8">
		<Loader2 class="h-6 w-6 animate-spin text-base-content/50" />
	</div>
{:else if setup}
	<div class="space-y-5">
		<p class="text-sm text-base-content/70">
			{m.settings_subtitleTranslation_compare_newTestDescription()}
		</p>

		<label class="form-control w-full max-w-xs">
			<span class="label-text text-sm"
				>{m.settings_subtitleTranslation_compare_targetLanguage()}</span
			>
			<select
				class="select-bordered select select-sm"
				value={targetLanguage}
				onchange={(e) => changeTarget(e.currentTarget.value)}
			>
				{#each setup.targetLanguages as lang (lang)}
					<option value={lang}>{getLanguageName(lang)} ({lang})</option>
				{/each}
			</select>
		</label>

		<!-- Models -->
		<div>
			<div class="mb-1 flex items-center justify-between gap-2">
				<h3 class="font-medium">{m.settings_subtitleTranslation_compare_contestants()}</h3>
				<button
					class="btn gap-1 btn-ghost btn-xs"
					disabled={contestants.length >= COMPARISON_LIMITS.maxContestants || !usable.length}
					onclick={() => (contestants = addRow(contestants))}
				>
					<Plus size={14} />
					{m.settings_subtitleTranslation_compare_addContestant()}
				</button>
			</div>
			<p class="mb-2 text-xs text-base-content/60">
				{m.settings_subtitleTranslation_compare_contestantsDescription({
					min: String(COMPARISON_LIMITS.minContestants),
					max: String(COMPARISON_LIMITS.maxContestants)
				})}
			</p>
			{@render modelRows(
				contestants,
				COMPARISON_LIMITS.minContestants,
				(uid) => (contestants = contestants.filter((r) => r.uid !== uid)),
				'contestant'
			)}
		</div>

		<!-- Titles -->
		<div>
			<h3 class="mb-1 font-medium">{m.settings_subtitleTranslation_compare_titles()}</h3>
			<p class="mb-2 text-xs text-base-content/60">
				{m.settings_subtitleTranslation_compare_titlesDescription({
					min: String(COMPARISON_LIMITS.minTitles),
					max: String(COMPARISON_LIMITS.maxTitles)
				})}
			</p>
			{#if titles.length}
				<ul class="mb-2 space-y-1">
					{#each titles as title (title.sourceSubtitleId)}
						<li class="flex items-center justify-between gap-2 rounded-box bg-base-200 px-3 py-1.5">
							<div class="flex min-w-0 flex-wrap items-center gap-2 text-sm">
								<span class="truncate font-medium">{title.label}</span>
								<span class="badge badge-ghost badge-sm uppercase">{title.sourceFormat}</span>
								<span class="badge badge-ghost badge-sm">{title.sourceLanguage}</span>
								{#if title.referenceSubtitleId}
									<span class="badge badge-sm badge-success">
										{m.settings_subtitleTranslation_compare_withReference()}
									</span>
								{:else}
									<span class="badge badge-sm badge-warning">
										{m.settings_subtitleTranslation_compare_withoutReference()}
									</span>
								{/if}
							</div>
							<button
								class="btn btn-square btn-ghost btn-xs"
								title={m.action_remove()}
								aria-label={m.action_remove()}
								onclick={() =>
									(titles = titles.filter((t) => t.sourceSubtitleId !== title.sourceSubtitleId))}
							>
								<X size={14} />
							</button>
						</li>
					{/each}
				</ul>
			{/if}
			{#if titles.length < COMPARISON_LIMITS.maxTitles}
				<label class="input-bordered input flex w-full max-w-md items-center gap-2 input-sm">
					<Search size={14} class="opacity-60" />
					<input
						class="grow"
						placeholder={m.settings_subtitleTranslation_compare_searchTitles()}
						value={query}
						oninput={(e) => onSearch(e.currentTarget.value)}
						onfocus={() => {
							if (!results.length) void search();
						}}
					/>
					{#if searching}<Loader2 size={14} class="animate-spin" />{/if}
				</label>
				{#if results.length}
					<ul
						class="mt-1 max-h-64 max-w-md overflow-y-auto rounded-box border border-base-300 bg-base-100"
					>
						{#each results as result (result.sourceSubtitleId)}
							{@const taken = titles.some((t) => ownerOf(t) === ownerOf(result))}
							<li>
								<button
									class="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm hover:bg-base-200 disabled:opacity-40"
									disabled={taken}
									onclick={() => addTitle(result)}
								>
									<span class="truncate">{result.label}</span>
									<span class="flex shrink-0 gap-1">
										<span class="badge badge-ghost badge-xs uppercase">{result.sourceFormat}</span>
										{#if result.referenceSubtitleId}
											<span class="badge badge-xs badge-success">
												{m.settings_subtitleTranslation_compare_withReference()}
											</span>
										{/if}
									</span>
								</button>
							</li>
						{/each}
					</ul>
				{:else if !searching && query.trim()}
					<p class="mt-1 text-xs text-base-content/60">
						{m.settings_subtitleTranslation_compare_noCandidates()}
					</p>
				{/if}
			{/if}
		</div>

		<!-- Judges -->
		<div>
			<div class="mb-1 flex items-center justify-between gap-2">
				<h3 class="font-medium">{m.settings_subtitleTranslation_compare_judges()}</h3>
				<div class="flex gap-1">
					<button class="btn gap-1 btn-ghost btn-xs" onclick={suggest}>
						<Sparkles size={14} />
						{m.settings_subtitleTranslation_compare_suggestJudges()}
					</button>
					<button
						class="btn gap-1 btn-ghost btn-xs"
						disabled={judges.length >= COMPARISON_LIMITS.maxJudges || !usable.length}
						onclick={() => (judges = addRow(judges))}
					>
						<Plus size={14} />
						{m.settings_subtitleTranslation_compare_addJudge()}
					</button>
				</div>
			</div>
			<p class="mb-2 text-xs text-base-content/60">
				{m.settings_subtitleTranslation_compare_judgesDescription()}
			</p>
			{@render modelRows(
				judges,
				1,
				(uid) => (judges = judges.filter((r) => r.uid !== uid)),
				'judge'
			)}
		</div>

		<div class="grid max-w-md grid-cols-2 gap-3">
			<label class="form-control">
				<span class="label-text text-xs"
					>{m.settings_subtitleTranslation_compare_dialogueLines()}</span
				>
				<input
					type="number"
					min="0"
					max={COMPARISON_LIMITS.maxDialogueLines}
					class="input-bordered input input-sm"
					bind:value={dialogueLines}
				/>
			</label>
			<label class="form-control">
				<span class="label-text text-xs">{m.settings_subtitleTranslation_compare_signLines()}</span>
				<input
					type="number"
					min="0"
					max={COMPARISON_LIMITS.maxSignLines}
					class="input-bordered input input-sm"
					bind:value={signLines}
				/>
			</label>
		</div>

		<div class="flex flex-wrap gap-2">
			<button class="btn gap-2 btn-sm" disabled={!ready || estimating} onclick={runEstimate}>
				{#if estimating}
					<Loader2 size={16} class="animate-spin" />
				{:else}
					<Calculator size={16} />
				{/if}
				{m.settings_subtitleTranslation_compare_estimate()}
			</button>
			<button
				class="btn gap-2 btn-primary btn-sm"
				disabled={!ready || !currentEstimate || currentEstimate.overBudget || starting}
				onclick={start}
			>
				{#if starting}
					<Loader2 size={16} class="animate-spin" />
				{:else}
					<Play size={16} />
				{/if}
				{m.settings_subtitleTranslation_compare_start()}
			</button>
		</div>

		{#if currentEstimate}
			<div class="max-w-2xl rounded-box border border-base-300 p-3 text-sm">
				<h4 class="mb-2 font-medium">{m.settings_subtitleTranslation_compare_estimateTitle()}</h4>
				<table class="table table-xs">
					<tbody>
						{#each currentEstimate.contestants as item (item.key)}
							<tr>
								<td>{m.settings_subtitleTranslation_compare_estimateTranslation()}</td>
								<td>{item.label}</td>
								<td class="text-right font-mono">{usd(item.costUsd)}</td>
							</tr>
						{/each}
						{#each currentEstimate.judges as item (item.key)}
							<tr>
								<td>{m.settings_subtitleTranslation_compare_estimateJudging()}</td>
								<td>{item.label}</td>
								<td class="text-right font-mono">{usd(item.costUsd)}</td>
							</tr>
						{/each}
						<tr class="font-semibold">
							<td colspan="2">{m.settings_subtitleTranslation_compare_estimateTotal()}</td>
							<td class="text-right font-mono">{usd(currentEstimate.totalUsd)}</td>
						</tr>
					</tbody>
				</table>
				<div class="mt-2 space-y-1 text-xs text-base-content/70">
					{#if currentEstimate.unknownPrices.length}
						<p class="text-warning">
							{m.settings_subtitleTranslation_compare_unknownPricesNote({
								models: currentEstimate.unknownPrices.join(', ')
							})}
						</p>
					{/if}
					{#if currentEstimate.titlesWithoutReference.length}
						<p>
							{m.settings_subtitleTranslation_compare_withoutReferenceNote({
								titles: currentEstimate.titlesWithoutReference.join(', ')
							})}
						</p>
					{/if}
					{#if currentEstimate.pricesChecked.length}
						<p>
							{m.settings_subtitleTranslation_compare_pricesChecked({
								dates: currentEstimate.pricesChecked.join(', ')
							})}
						</p>
					{/if}
					{#if currentEstimate.monthlyBudgetUsd !== null}
						<p>
							{m.settings_subtitleTranslation_compare_monthBudget({
								spent: currentEstimate.monthSpendUsd.toFixed(2),
								budget: currentEstimate.monthlyBudgetUsd.toFixed(2)
							})}
						</p>
					{:else}
						<p>
							{m.settings_subtitleTranslation_monthSpend({
								amount: currentEstimate.monthSpendUsd.toFixed(2)
							})}
						</p>
					{/if}
					{#if currentEstimate.overBudget}
						<p class="font-medium text-error">
							{m.settings_subtitleTranslation_compare_overBudget()}
						</p>
					{/if}
				</div>
			</div>
		{/if}
	</div>
{/if}
