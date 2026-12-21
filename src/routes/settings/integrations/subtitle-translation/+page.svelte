<script lang="ts">
	import { untrack } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import {
		ArrowDown,
		ArrowUp,
		ListChecks,
		Loader2,
		Pencil,
		Plus,
		Plug,
		Scale,
		Trash2
	} from '@lucide/svelte';
	import type { PageData } from './$types';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ConfirmationModal, ToggleSetting } from '#lib/components/ui/modal/index.js';
	import TranslationBackendModal from '#lib/components/subtitleTranslation/TranslationBackendModal.svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import {
		createTranslationBackend,
		deleteTranslationBackend,
		testTranslationBackend,
		updateSubtitleTranslationSettings,
		updateTranslationBackend
	} from '#lib/api/subtitle-translation.js';
	import type {
		SubtitleTranslationSettings,
		TranslationBackendInput,
		TranslationBackendView,
		TranslationHonorifics
	} from '#lib/types/subtitle-translation.js';

	let { data }: { data: PageData } = $props();

	const backends = $derived(data.backends as unknown as TranslationBackendView[]);
	const enabledIds = $derived(backends.filter((b) => b.enabled).map((b) => b.id));

	// --- Backends ---------------------------------------------------------

	let modalOpen = $state(false);
	let editing = $state<TranslationBackendView | null>(null);
	let saving = $state(false);
	let testingId = $state<string | null>(null);
	let testResults = $state<Record<string, { ok: boolean; text: string }>>({});
	let deleteTarget = $state<TranslationBackendView | null>(null);

	function openAdd() {
		editing = null;
		modalOpen = true;
	}

	function openEdit(backend: TranslationBackendView) {
		editing = backend;
		modalOpen = true;
	}

	async function saveBackend(input: TranslationBackendInput) {
		saving = true;
		try {
			if (editing) {
				await updateTranslationBackend(editing.id, input);
			} else {
				const priority = backends.reduce((max, b) => Math.max(max, b.priority), 0) + 1;
				await createTranslationBackend({ ...input, priority });
			}
			modalOpen = false;
			await invalidateAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			saving = false;
		}
	}

	async function toggleBackend(backend: TranslationBackendView) {
		try {
			await updateTranslationBackend(backend.id, { enabled: !backend.enabled });
			await invalidateAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		}
	}

	/** Swap priorities with the neighbour: the order decides translator and fallback. */
	async function move(index: number, direction: -1 | 1) {
		const other = backends[index + direction];
		const current = backends[index];
		if (!other || !current) return;
		try {
			const low = Math.min(current.priority, other.priority);
			const high = Math.max(current.priority, other.priority);
			const same = low === high;
			await updateTranslationBackend(current.id, {
				priority: direction === -1 ? low : same ? high + 1 : high
			});
			await updateTranslationBackend(other.id, {
				priority: direction === -1 ? (same ? low + 1 : high) : low
			});
			await invalidateAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		}
	}

	async function testBackend(backend: TranslationBackendView) {
		testingId = backend.id;
		try {
			const { result } = await testTranslationBackend(backend.id);
			testResults = {
				...testResults,
				[backend.id]: {
					ok: result.ok,
					text: result.ok
						? m.settings_subtitleTranslation_testOk({
								sample: result.sample ?? '',
								seconds: (result.durationMs / 1000).toFixed(1)
							})
						: m.settings_subtitleTranslation_testFailed({ message: result.message })
				}
			};
		} catch (e) {
			testResults = {
				...testResults,
				[backend.id]: {
					ok: false,
					text: m.settings_subtitleTranslation_testFailed({
						message: e instanceof Error ? e.message : String(e)
					})
				}
			};
		} finally {
			testingId = null;
		}
	}

	async function confirmDelete() {
		if (!deleteTarget) return;
		try {
			await deleteTranslationBackend(deleteTarget.id);
			deleteTarget = null;
			await invalidateAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		}
	}

	function roleOf(backend: TranslationBackendView): string | null {
		const index = enabledIds.indexOf(backend.id);
		if (index === 0) return m.settings_subtitleTranslation_roleMain();
		if (index === 1) return m.settings_subtitleTranslation_roleFallback();
		return null;
	}

	// --- Settings ---------------------------------------------------------

	// The form starts from the loaded settings once; saving replaces it.
	const initial = untrack(() => data.settings) as SubtitleTranslationSettings;
	let form = $state<SubtitleTranslationSettings>(structuredClone(initial));
	let sourceLanguagesText = $state(initial.sourceLanguages.join(', '));
	let maxCostText = $state(initial.maxCostPerJobUsd?.toString() ?? '');
	let monthlyText = $state(initial.monthlyBudgetUsd?.toString() ?? '');
	let savingSettings = $state(false);

	// --- Spending meter ---------------------------------------------------

	// Measured against the saved budget, the one the job queue enforces.
	const monthSpend = $derived(data.monthSpendUsd);
	const savedBudget = $derived(form.monthlyBudgetUsd);
	// A budget of 0 lets no job start, so it counts as reached.
	const budgetRatio = $derived(
		savedBudget === null ? null : savedBudget > 0 ? monthSpend / savedBudget : 1
	);
	const budgetTone = $derived(
		budgetRatio === null || budgetRatio < 0.8
			? { bar: 'progress-primary', text: 'text-base-content/70' }
			: budgetRatio < 1
				? { bar: 'progress-warning', text: 'text-warning' }
				: { bar: 'progress-error', text: 'text-error' }
	);
	const budgetPercent = $derived.by(() => {
		if (budgetRatio === null) return '';
		const percent = Math.round(budgetRatio * 100);
		return percent === 0 && monthSpend > 0 ? '<1%' : `${percent}%`;
	});
	// monthSpendUsd() counts from the 1st of the month in UTC.
	const budgetResetDate = $derived.by(() => {
		const now = new Date();
		const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
		return new Intl.DateTimeFormat(getLocale(), {
			day: 'numeric',
			month: 'long',
			timeZone: 'UTC'
		}).format(reset);
	});

	function usd(value: number): string {
		return `$${value.toFixed(2)}`;
	}

	function parseMoney(text: string): number | null {
		const value = Number.parseFloat(text.replace(',', '.'));
		return text.trim() === '' || !Number.isFinite(value) || value < 0 ? null : value;
	}

	async function saveSettings() {
		savingSettings = true;
		try {
			const sourceLanguages = sourceLanguagesText
				.split(',')
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean);
			const { settings } = await updateSubtitleTranslationSettings({
				autoEnabled: form.autoEnabled,
				autoAfterFailedSearches: form.autoAfterFailedSearches,
				sourceLanguages: sourceLanguages.length ? sourceLanguages : ['en', 'original'],
				translateSigns: form.translateSigns,
				translateSongs: form.translateSongs,
				honorifics: form.honorifics,
				characterSheet: form.characterSheet,
				maxCostPerJobUsd: parseMoney(maxCostText),
				monthlyBudgetUsd: parseMoney(monthlyText),
				sceneGapMs: form.sceneGapMs,
				batchMin: form.batchMin,
				batchMax: form.batchMax,
				readingSpeedCps: form.readingSpeedCps,
				maxLineChars: form.maxLineChars,
				shortenLongLines: form.shortenLongLines,
				shortenThresholdPercent: form.shortenThresholdPercent,
				reviewBackendId: form.reviewBackendId ?? null
			});
			form = { ...settings };
			sourceLanguagesText = settings.sourceLanguages.join(', ');
			toasts.success(m.settings_subtitleTranslation_saved());
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			savingSettings = false;
		}
	}

	function formatPrice(backend: TranslationBackendView): string {
		if (!backend.price) return m.settings_subtitleTranslation_priceUnknown();
		return m.settings_subtitleTranslation_pricePerMillion({
			input: String(backend.price.input),
			output: String(backend.price.output)
		});
	}
</script>

<svelte:head>
	<title>{m.nav_subtitleTranslation()}</title>
</svelte:head>

<SettingsPage
	title={m.nav_subtitleTranslation()}
	subtitle={m.settings_subtitleTranslation_subtitle()}
>
	{#snippet actions()}
		<a
			class="btn w-full gap-2 btn-ghost btn-sm sm:w-auto"
			href={resolvePath('/settings/integrations/subtitle-translation/jobs')}
		>
			<ListChecks class="h-4 w-4" />
			{m.settings_subtitleTranslation_jobsLink()}
		</a>
		<a
			class="btn w-full gap-2 btn-ghost btn-sm sm:w-auto"
			href={resolvePath('/settings/integrations/subtitle-translation/compare')}
		>
			<Scale class="h-4 w-4" />
			{m.settings_subtitleTranslation_compare_link()}
		</a>
	{/snippet}

	<div class="space-y-4">
		<SettingsSection
			title={m.settings_subtitleTranslation_backendsTitle()}
			description={m.settings_subtitleTranslation_backendsDescription()}
		>
			{#snippet actions()}
				<button class="btn gap-2 btn-primary btn-sm" onclick={openAdd}>
					<Plus class="h-4 w-4" />
					{m.settings_subtitleTranslation_addBackend()}
				</button>
			{/snippet}

			{#if backends.length === 0}
				<p class="py-4 text-sm text-base-content/60">
					{m.settings_subtitleTranslation_noBackends()}
				</p>
			{:else}
				<ul class="divide-y divide-base-300">
					{#each backends as backend, index (backend.id)}
						<li class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
							<div class="min-w-0">
								<div class="flex flex-wrap items-center gap-2">
									<input
										type="checkbox"
										class="toggle toggle-primary toggle-sm"
										checked={backend.enabled}
										onchange={() => toggleBackend(backend)}
										aria-label={backend.name}
									/>
									<span class="font-medium">{backend.name}</span>
									{#if roleOf(backend)}
										<span class="badge badge-sm badge-primary">{roleOf(backend)}</span>
									{/if}
								</div>
								<div class="mt-1 text-xs text-base-content/60">
									<code>{backend.model}</code>
									{#if backend.settings?.effort}· {backend.settings.effort}{/if}
									· {formatPrice(backend)}
								</div>
								{#if testResults[backend.id]}
									<div
										class="mt-1 text-xs {testResults[backend.id].ok
											? 'text-success'
											: 'text-error'}"
									>
										{testResults[backend.id].text}
									</div>
								{/if}
							</div>
							<div class="flex shrink-0 items-center gap-1">
								<button
									class="btn btn-ghost btn-xs"
									onclick={() => move(index, -1)}
									disabled={index === 0}
									title={m.settings_subtitleTranslation_moveUp()}
								>
									<ArrowUp size={14} />
								</button>
								<button
									class="btn btn-ghost btn-xs"
									onclick={() => move(index, 1)}
									disabled={index === backends.length - 1}
									title={m.settings_subtitleTranslation_moveDown()}
								>
									<ArrowDown size={14} />
								</button>
								<button
									class="btn gap-1 btn-ghost btn-xs"
									onclick={() => testBackend(backend)}
									disabled={testingId === backend.id}
								>
									{#if testingId === backend.id}
										<Loader2 size={14} class="animate-spin" />
									{:else}
										<Plug size={14} />
									{/if}
									{m.settings_subtitleTranslation_test()}
								</button>
								<button
									class="btn btn-ghost btn-xs"
									onclick={() => openEdit(backend)}
									title={m.action_edit()}
								>
									<Pencil size={14} />
								</button>
								<button
									class="btn btn-ghost text-error/70 btn-xs hover:text-error"
									onclick={() => (deleteTarget = backend)}
									title={m.action_delete()}
								>
									<Trash2 size={14} />
								</button>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		</SettingsSection>

		<SettingsSection title={m.settings_subtitleTranslation_optionsTitle()}>
			<div class="grid gap-3 md:grid-cols-2">
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm"
						>{m.settings_subtitleTranslation_sourceLanguages()}</span
					>
					<input class="input-bordered input w-full input-sm" bind:value={sourceLanguagesText} />
					<span class="mt-1 text-xs text-base-content/50"
						>{m.settings_subtitleTranslation_sourceLanguagesHint()}</span
					>
				</label>
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_honorifics()}</span>
					<select
						class="select-bordered select w-full select-sm"
						value={form.honorifics}
						onchange={(e) => (form.honorifics = e.currentTarget.value as TranslationHonorifics)}
					>
						<option value="as-source">{m.settings_subtitleTranslation_honorificsAsSource()}</option>
						<option value="keep">{m.settings_subtitleTranslation_honorificsKeep()}</option>
						<option value="adapt">{m.settings_subtitleTranslation_honorificsAdapt()}</option>
					</select>
				</label>
			</div>
			<div class="mt-2">
				<ToggleSetting
					bind:checked={form.characterSheet}
					label={m.settings_subtitleTranslation_characterSheet()}
					description={m.settings_subtitleTranslation_characterSheetHint()}
				/>
				<ToggleSetting
					bind:checked={form.translateSigns}
					label={m.settings_subtitleTranslation_translateSigns()}
				/>
				<ToggleSetting
					bind:checked={form.translateSongs}
					label={m.settings_subtitleTranslation_translateSongs()}
				/>
			</div>
		</SettingsSection>

		<SettingsSection title={m.settings_subtitleTranslation_lineLengthTitle()}>
			<p class="mb-3 text-sm text-base-content/70">
				{m.settings_subtitleTranslation_lineLengthHint()}
			</p>
			<div class="grid gap-3 md:grid-cols-3">
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm"
						>{m.settings_subtitleTranslation_readingSpeed()}</span
					>
					<input
						type="number"
						min="8"
						max="40"
						class="input-bordered input w-full input-sm"
						bind:value={form.readingSpeedCps}
					/>
				</label>
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm"
						>{m.settings_subtitleTranslation_maxLineChars()}</span
					>
					<input
						type="number"
						min="20"
						max="80"
						class="input-bordered input w-full input-sm"
						bind:value={form.maxLineChars}
					/>
				</label>
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm"
						>{m.settings_subtitleTranslation_shortenThreshold()}</span
					>
					<input
						type="number"
						min="0"
						max="200"
						class="input-bordered input w-full input-sm"
						disabled={!form.shortenLongLines}
						bind:value={form.shortenThresholdPercent}
					/>
				</label>
			</div>
			<div class="mt-2">
				<ToggleSetting
					bind:checked={form.shortenLongLines}
					label={m.settings_subtitleTranslation_shortenLongLines()}
					description={m.settings_subtitleTranslation_shortenLongLinesHint()}
				/>
			</div>
		</SettingsSection>

		<SettingsSection title={m.settings_subtitleTranslation_reviewTitle()}>
			<p class="mb-3 text-sm text-base-content/70">
				{m.settings_subtitleTranslation_reviewHint()}
			</p>
			<label class="form-control w-full md:w-1/2">
				<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_reviewer()}</span>
				<select
					class="select-bordered select w-full select-sm"
					value={form.reviewBackendId ?? ''}
					onchange={(e) => (form.reviewBackendId = e.currentTarget.value || null)}
				>
					<option value="">{m.settings_subtitleTranslation_reviewerNone()}</option>
					{#each backends as backend (backend.id)}
						<option value={backend.id}>
							{backend.enabled
								? m.settings_subtitleTranslation_reviewerOption({
										name: backend.name,
										model: backend.model
									})
								: m.settings_subtitleTranslation_reviewerOptionDisabled({
										name: backend.name,
										model: backend.model
									})}
						</option>
					{/each}
				</select>
			</label>
			{#if form.reviewBackendId && form.reviewBackendId === enabledIds[0]}
				<p class="mt-2 text-xs text-warning">
					{m.settings_subtitleTranslation_reviewerSameAsMain()}
				</p>
			{:else if form.reviewBackendId && form.reviewBackendId === enabledIds[1]}
				<p class="mt-2 text-xs text-base-content/60">
					{m.settings_subtitleTranslation_reviewerAlsoFallback()}
				</p>
			{/if}
		</SettingsSection>

		<SettingsSection title={m.settings_subtitleTranslation_spendingTitle()}>
			<div class="mb-4 rounded-box bg-base-300 p-4">
				<div class="flex flex-wrap items-baseline justify-between gap-2">
					<div class="flex flex-wrap items-baseline gap-x-2">
						<span class="text-2xl font-semibold tabular-nums">{usd(monthSpend)}</span>
						<span class="text-sm text-base-content/70">
							{savedBudget === null
								? m.settings_subtitleTranslation_budgetNone()
								: m.settings_subtitleTranslation_budgetOf({ budget: usd(savedBudget) })}
						</span>
					</div>
					{#if budgetRatio !== null}
						<span class="text-sm font-medium tabular-nums {budgetTone.text}">{budgetPercent}</span>
					{/if}
				</div>
				{#if budgetRatio !== null && savedBudget !== null}
					<progress
						class="progress mt-3 h-2 w-full {budgetTone.bar}"
						value={Math.min(budgetRatio, 1) * 100}
						max="100"
						aria-label={m.settings_subtitleTranslation_budgetMeterLabel()}
					></progress>
				{/if}
				<p class="mt-2 text-xs text-base-content/60">
					{#if budgetRatio !== null && savedBudget !== null}
						<span class={budgetRatio >= 1 ? 'font-medium text-error' : ''}>
							{budgetRatio >= 1
								? m.settings_subtitleTranslation_budgetReached()
								: m.settings_subtitleTranslation_budgetLeft({
										amount: usd(savedBudget - monthSpend)
									})}
						</span>
						·
					{/if}
					{m.settings_subtitleTranslation_budgetResets({ date: budgetResetDate })}
				</p>
			</div>
			<div class="grid gap-3 md:grid-cols-2">
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm"
						>{m.settings_subtitleTranslation_maxCostPerJob()}</span
					>
					<input
						class="input-bordered input w-full input-sm"
						inputmode="decimal"
						bind:value={maxCostText}
					/>
					<span class="mt-1 text-xs text-base-content/50"
						>{m.settings_subtitleTranslation_maxCostPerJobHint()}</span
					>
				</label>
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm"
						>{m.settings_subtitleTranslation_monthlyBudget()}</span
					>
					<input
						class="input-bordered input w-full input-sm"
						inputmode="decimal"
						bind:value={monthlyText}
					/>
					<span class="mt-1 text-xs text-base-content/50"
						>{m.settings_subtitleTranslation_monthlyBudgetHint()}</span
					>
				</label>
			</div>
		</SettingsSection>

		<SettingsSection title={m.settings_subtitleTranslation_automaticTitle()}>
			<ToggleSetting
				bind:checked={form.autoEnabled}
				label={m.settings_subtitleTranslation_autoEnabled()}
				description={m.settings_subtitleTranslation_autoEnabledHint()}
			/>
			{#if form.autoEnabled && parseMoney(monthlyText) === null}
				<div class="mt-2 alert text-sm alert-warning" role="alert">
					<span>{m.settings_subtitleTranslation_autoNeedsBudget()}</span>
				</div>
			{/if}
			{#if form.autoEnabled}
				<label class="form-control mt-2 w-full max-w-xs">
					<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_autoAfter()}</span>
					<input
						type="number"
						min="0"
						max="100"
						class="input-bordered input w-full input-sm"
						bind:value={form.autoAfterFailedSearches}
					/>
				</label>
			{/if}
		</SettingsSection>

		<details class="rounded-box bg-base-100 p-4 shadow-xl">
			<summary class="cursor-pointer font-semibold">
				{m.settings_subtitleTranslation_advancedTitle()}
			</summary>
			<div class="mt-3 grid gap-3 md:grid-cols-3">
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_sceneGap()}</span>
					<input
						type="number"
						min="1"
						max="600"
						class="input-bordered input w-full input-sm"
						value={Math.round(form.sceneGapMs / 1000)}
						onchange={(e) => (form.sceneGapMs = Number(e.currentTarget.value) * 1000)}
					/>
				</label>
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_batchMin()}</span>
					<input
						type="number"
						min="1"
						max="200"
						class="input-bordered input w-full input-sm"
						bind:value={form.batchMin}
					/>
				</label>
				<label class="form-control w-full">
					<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_batchMax()}</span>
					<input
						type="number"
						min="1"
						max="400"
						class="input-bordered input w-full input-sm"
						bind:value={form.batchMax}
					/>
				</label>
			</div>
		</details>

		<div class="flex justify-end">
			<button class="btn gap-2 btn-primary btn-sm" onclick={saveSettings} disabled={savingSettings}>
				{#if savingSettings}<Loader2 size={14} class="animate-spin" />{/if}
				{m.action_save()}
			</button>
		</div>
	</div>
</SettingsPage>

<TranslationBackendModal
	open={modalOpen}
	backend={editing}
	knownModels={data.knownModels}
	{saving}
	onClose={() => (modalOpen = false)}
	onSave={saveBackend}
/>

<ConfirmationModal
	open={deleteTarget !== null}
	title={m.ui_modal_confirmTitle()}
	messagePrefix={m.settings_integrations_deleteConfirmPrefix()}
	messageEmphasis={deleteTarget?.name ?? ''}
	messageSuffix={m.settings_integrations_deleteConfirmSuffix()}
	confirmLabel={m.action_delete()}
	confirmVariant="error"
	onConfirm={confirmDelete}
	onCancel={() => (deleteTarget = null)}
/>
