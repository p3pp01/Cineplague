<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { ChevronRight, Loader2, Trash2, Trophy } from '@lucide/svelte';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import ComparisonForm from '#lib/components/subtitleTranslation/ComparisonForm.svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import { deleteComparison, listComparisons } from '#lib/api/subtitle-translation.js';
	import {
		comparisonModelLabel,
		type ComparisonListItem,
		type ComparisonView
	} from '#lib/shared/subtitle-translation-compare.js';
	import {
		COMPARISON_STATUS_CLASS,
		comparisonStatusLabel,
		formatUsd
	} from '#lib/components/subtitleTranslation/comparison-labels.js';

	const BASE = '/settings/integrations/subtitle-translation/compare';

	let history = $state<ComparisonListItem[]>([]);
	let loading = $state(true);
	let deleteTarget = $state<ComparisonListItem | null>(null);
	let deleting = $state(false);

	async function loadHistory() {
		try {
			history = (await listComparisons()).comparisons;
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		untrack(() => loadHistory());
	});

	function onStarted(comparison: ComparisonView) {
		void goto(resolvePath(`${BASE}/${comparison.id}`));
	}

	async function confirmDelete() {
		if (!deleteTarget) return;
		deleting = true;
		try {
			await deleteComparison(deleteTarget.id);
			history = history.filter((h) => h.id !== deleteTarget?.id);
			deleteTarget = null;
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			deleting = false;
		}
	}

	/** The contestant with the fewest major errors, for the history line. */
	function leader(item: ComparisonListItem): string | null {
		const ranked = item.summary
			.filter((s) => s.majorPct !== null)
			.sort(
				(a, b) => (a.majorPct ?? 0) - (b.majorPct ?? 0) || (b.accuracy ?? 0) - (a.accuracy ?? 0)
			);
		const best = ranked[0];
		const model = best && item.settings.contestants.find((c) => c.key === best.contestant);
		return model ? comparisonModelLabel(model) : null;
	}
</script>

<svelte:head>
	<title>{m.settings_subtitleTranslation_compare_title()}</title>
</svelte:head>

<SettingsPage
	title={m.settings_subtitleTranslation_compare_title()}
	subtitle={m.settings_subtitleTranslation_compare_subtitle()}
	backHref="/settings/integrations/subtitle-translation"
	backLabel={m.nav_subtitleTranslation()}
>
	<div class="space-y-4">
		<SettingsSection title={m.settings_subtitleTranslation_compare_newTest()}>
			<ComparisonForm {onStarted} />
		</SettingsSection>

		<SettingsSection title={m.settings_subtitleTranslation_compare_history()}>
			{#if loading}
				<div class="flex justify-center py-4">
					<Loader2 class="h-5 w-5 animate-spin text-base-content/50" />
				</div>
			{:else if history.length === 0}
				<p class="py-2 text-sm text-base-content/60">
					{m.settings_subtitleTranslation_compare_noHistory()}
				</p>
			{:else}
				<ul class="divide-y divide-base-300">
					{#each history as item (item.id)}
						{@const best = leader(item)}
						<li class="flex items-center gap-2 py-2">
							<a
								class="flex min-w-0 flex-1 items-center gap-3 rounded-box px-1 py-1 hover:bg-base-200"
								href={resolvePath(`${BASE}/${item.id}`)}
							>
								<div class="min-w-0 flex-1">
									<div class="flex flex-wrap items-center gap-2 text-sm">
										<span class="font-medium">
											{new Date(item.createdAt).toLocaleString()}
										</span>
										<span class="badge badge-sm {COMPARISON_STATUS_CLASS[item.status]}">
											{comparisonStatusLabel(item.status)}
										</span>
										<span class="text-base-content/60">
											{m.settings_subtitleTranslation_compare_modelsCount({
												count: String(item.settings.contestants.length)
											})} · {m.settings_subtitleTranslation_compare_titlesCount({
												count: String(item.settings.titles.length)
											})} · {formatUsd(item.costUsd)}
										</span>
									</div>
									<div class="flex items-center gap-1 truncate text-xs text-base-content/60">
										{#if best}
											<Trophy size={12} class="shrink-0 text-warning" />
											<span class="font-medium">{best}</span> ·
										{/if}
										<span class="truncate"
											>{item.settings.titles.map((t) => t.label).join(', ')}</span
										>
									</div>
								</div>
								<ChevronRight size={16} class="shrink-0 opacity-50" />
							</a>
							{#if item.status !== 'queued' && item.status !== 'running'}
								<button
									class="btn btn-square btn-ghost text-error/70 btn-xs hover:text-error"
									title={m.action_delete()}
									aria-label={m.action_delete()}
									onclick={() => (deleteTarget = item)}
								>
									<Trash2 size={14} />
								</button>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</SettingsSection>
	</div>
</SettingsPage>

<ConfirmationModal
	open={deleteTarget !== null}
	title={m.settings_subtitleTranslation_compare_deleteTitle()}
	message={m.settings_subtitleTranslation_compare_deleteMessage()}
	confirmLabel={m.action_delete()}
	confirmVariant="error"
	loading={deleting}
	onConfirm={confirmDelete}
	onCancel={() => (deleteTarget = null)}
/>
