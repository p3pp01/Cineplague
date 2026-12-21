<script lang="ts">
	import { untrack } from 'svelte';
	import { BookOpen, Languages, Loader2 } from '@lucide/svelte';
	import { ModalWrapper, ModalHeader } from '#lib/components/ui/modal/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import {
		estimateSubtitleTranslation,
		queueSubtitleTranslation
	} from '#lib/api/subtitle-translation.js';
	import type {
		TranslationEstimateResponse,
		TranslationScope,
		TranslationSkipReason,
		TranslationSourceView
	} from '#lib/types/subtitle-translation.js';

	interface Props {
		open: boolean;
		/** What to translate; the modal estimates it when it opens. */
		scope: TranslationScope | null;
		/** Shown in the title, e.g. "Nokotan S01E07" or "Season 1". */
		title: string;
		onClose: () => void;
		onQueued?: (count: number) => void;
		/** The title's translation memory page, linked from the dialog. */
		memoryHref?: string;
	}

	let { open, scope, title, onClose, onQueued, memoryHref }: Props = $props();

	let loading = $state(false);
	let queueing = $state(false);
	let error = $state<string | null>(null);
	let plan = $state<TranslationEstimateResponse | null>(null);
	let sourceSubtitleId = $state<string | null>(null);
	let retranslate = $state(false);
	let requestId = 0;

	const single = $derived(scope !== null && !('seriesId' in scope));
	const ready = $derived(plan?.items.filter((i) => !i.skip) ?? []);
	// What only an AI translation covers is offered by the retranslate switch, not listed as skipped.
	const skipped = $derived(plan?.items.filter((i) => i.skip && i.skip !== 'ai_translated') ?? []);
	const aiTranslated = $derived(plan?.items.filter((i) => i.skip === 'ai_translated').length ?? 0);
	const replacing = $derived(ready.filter((i) => i.replaceSubtitleId).length);
	const alternatives = $derived(
		single && ready.length === 1 ? ready[0].alternatives : ([] as TranslationSourceView[])
	);
	const breakdown = $derived(plan?.costBreakdown ?? null);
	// With a model that has no price, the part with one is still a floor worth showing.
	const knownCost = $derived.by(() => {
		if (!breakdown) return null;
		const { translationUsd, reviewUsd } = breakdown;
		if (translationUsd === null && reviewUsd === null) return null;
		return (translationUsd ?? 0) + (reviewUsd ?? 0);
	});
	const skipCounts = $derived.by(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local tally, only its entries leave the $derived
		const counts = new Map<TranslationSkipReason, number>();
		for (const item of skipped) counts.set(item.skip!, (counts.get(item.skip!) ?? 0) + 1);
		return [...counts.entries()];
	});

	const skipLabels: Record<TranslationSkipReason, () => string> = {
		no_backend: m.library_subtitleTranslation_skipNoBackend,
		not_allowed: m.library_subtitleTranslation_skipNotAllowed,
		forced: m.library_subtitleTranslation_skipForced,
		no_source: m.library_subtitleTranslation_skipNoSource,
		image_only: m.library_subtitleTranslation_skipImageOnly,
		source_unreadable: m.library_subtitleTranslation_skipSourceUnreadable,
		already_active: m.library_subtitleTranslation_skipAlreadyActive,
		ai_translated: m.library_subtitleTranslation_skipAiTranslated
	};

	function effectiveScope(): TranslationScope | null {
		if (!scope) return null;
		const withRetranslate: TranslationScope = retranslate ? { ...scope, retranslate } : scope;
		if ('seriesId' in scope || !sourceSubtitleId) return withRetranslate;
		return { ...withRetranslate, sourceSubtitleId } as TranslationScope;
	}

	async function estimate() {
		const current = effectiveScope();
		if (!current) return;
		const id = ++requestId;
		loading = true;
		error = null;
		try {
			const result = await estimateSubtitleTranslation(current);
			if (id !== requestId) return;
			plan = result;
		} catch (e) {
			if (id !== requestId) return;
			error = e instanceof Error ? e.message : String(e);
			plan = null;
		} finally {
			if (id === requestId) loading = false;
		}
	}

	$effect(() => {
		if (open && scope) {
			// Only opening the dialog (or a new scope) resets it: the choices read
			// by estimate() must not re-run this, or every choice would be undone.
			untrack(() => {
				sourceSubtitleId = null;
				retranslate = false;
				plan = null;
				void estimate();
			});
		}
	});

	function chooseSource(id: string) {
		sourceSubtitleId = id;
		void estimate();
	}

	function setRetranslate(value: boolean) {
		retranslate = value;
		sourceSubtitleId = null;
		void estimate();
	}

	async function confirm() {
		const current = effectiveScope();
		if (!current) return;
		queueing = true;
		try {
			const result = await queueSubtitleTranslation(current);
			const count = result.queued.length;
			toasts.success(m.library_subtitleTranslation_queued({ count }));
			onQueued?.(count);
			onClose();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			queueing = false;
		}
	}

	function formatUsd(value: number): string {
		return value < 0.01 ? value.toFixed(3) : value.toFixed(2);
	}

	function describeSource(source: TranslationSourceView): string {
		const parts = [source.language.toUpperCase(), source.format.toUpperCase()];
		if (source.isHearingImpaired) parts.push('HI');
		if (source.kind === 'embedded') {
			parts.push(m.library_subtitleTranslation_sourceEmbedded());
			if (source.trackTitle) parts.push(`"${source.trackTitle}"`);
			if (source.isDefault) parts.push(m.library_subtitleTranslation_sourceDefaultTrack());
		} else {
			parts.push(
				source.wasSynced
					? m.library_subtitleTranslation_sourceSynced()
					: m.library_subtitleTranslation_sourceNotChecked()
			);
			if (source.matchScore !== null) parts.push(`${source.matchScore}%`);
		}
		return parts.join(' · ');
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="lg" labelledBy="translate-ai-title">
	<div id="translate-ai-title">
		<ModalHeader title={m.library_subtitleTranslation_modalTitle({ title })} {onClose} />
	</div>

	{#if loading && !plan}
		<div class="flex items-center gap-2 py-6 text-sm text-base-content/70">
			<Loader2 size={16} class="animate-spin" />
			{m.library_subtitleTranslation_estimating()}
		</div>
	{:else if error}
		<div class="alert text-sm alert-error">{error}</div>
	{:else if plan}
		<div class="space-y-3 text-sm">
			{#if ready.length > 0}
				<p class="font-medium">
					{m.library_subtitleTranslation_willTranslate({ count: ready.length })}
				</p>
				<p class="text-base-content/70">
					{m.library_subtitleTranslation_fromLanguages({
						languages: Object.entries(plan.sourceLanguages)
							.map(([lang, count]) => `${lang.toUpperCase()} (${count})`)
							.join(', ')
					})}
				</p>

				{#if alternatives.length > 1}
					<label class="form-control w-full">
						<span class="label-text mb-1 text-xs">{m.library_subtitleTranslation_source()}</span>
						<select
							class="select-bordered select w-full select-sm"
							value={sourceSubtitleId ?? ready[0].source?.subtitleId}
							onchange={(e) => chooseSource(e.currentTarget.value)}
							disabled={loading}
						>
							{#each alternatives as alt (alt.subtitleId)}
								<option value={alt.subtitleId}>{describeSource(alt)}</option>
							{/each}
						</select>
					</label>
				{:else if ready.length === 1 && ready[0].source}
					<p class="text-xs text-base-content/70">
						{m.library_subtitleTranslation_source()}: {describeSource(ready[0].source)}
					</p>
				{/if}

				<p class="font-medium">
					{#if plan.estimatedCostUsd !== null}
						{m.library_subtitleTranslation_estimatedCost({
							amount: formatUsd(plan.estimatedCostUsd)
						})}
					{:else if knownCost !== null}
						{m.library_subtitleTranslation_estimatedCostAtLeast({ amount: formatUsd(knownCost) })}
					{:else}
						{m.library_subtitleTranslation_estimatedCostUnknown()}
					{/if}
					{#if loading}<Loader2 size={12} class="ml-1 inline animate-spin" />{/if}
				</p>
				{#if breakdown?.hasReviewer}
					<p class="text-xs text-base-content/70" data-testid="cost-breakdown">
						{breakdown.translationUsd !== null
							? m.library_subtitleTranslation_costTranslation({
									amount: formatUsd(breakdown.translationUsd)
								})
							: m.library_subtitleTranslation_costTranslationNoPrice()}
						·
						{breakdown.reviewUsd !== null
							? m.library_subtitleTranslation_costReview({ amount: formatUsd(breakdown.reviewUsd) })
							: m.library_subtitleTranslation_costReviewNoPrice()}
					</p>
				{/if}
				<p class="text-xs text-base-content/50">{m.library_subtitleTranslation_estimateNote()}</p>
			{:else}
				<p>{m.library_subtitleTranslation_nothing()}</p>
			{/if}

			{#if aiTranslated > 0 || retranslate}
				<label class="flex cursor-pointer items-start gap-2 rounded-md border border-base-300 p-2">
					<input
						type="checkbox"
						class="checkbox mt-0.5 checkbox-sm"
						checked={retranslate}
						disabled={loading}
						onchange={(e) => setRetranslate(e.currentTarget.checked)}
					/>
					<span>
						<span class="font-medium">{m.library_subtitleTranslation_retranslate()}</span>
						<span class="block text-xs text-base-content/60">
							{retranslate
								? m.library_subtitleTranslation_retranslateReplacing({ count: replacing })
								: m.library_subtitleTranslation_retranslateHint({ count: aiTranslated })}
						</span>
					</span>
				</label>
			{/if}

			{#if skipCounts.length > 0}
				<div class="rounded-md bg-base-200 p-2 text-xs text-base-content/70">
					<div class="mb-1 font-semibold">
						{m.library_subtitleTranslation_skipped({ count: skipped.length })}
					</div>
					<ul class="list-inside list-disc">
						{#each skipCounts as [reason, count] (reason)}
							<li>{skipLabels[reason]()}{count > 1 ? ` (${count})` : ''}</li>
						{/each}
					</ul>
					{#if skipCounts.some(([reason]) => reason === 'no_backend')}
						<a
							class="mt-1 inline-block link link-primary"
							href={resolvePath('/settings/integrations/subtitle-translation')}
						>
							{m.library_subtitleTranslation_setUpBackend()}
						</a>
					{/if}
				</div>
			{/if}
		</div>
	{/if}

	<div class="modal-action">
		{#if memoryHref}
			<a class="btn mr-auto gap-1 btn-ghost btn-sm" href={resolvePath(memoryHref)}>
				<BookOpen size={14} />
				{m.library_translationMemory_action()}
			</a>
		{/if}
		<button class="btn btn-ghost btn-sm" onclick={onClose}>{m.action_cancel()}</button>
		<button
			class="btn gap-1 btn-primary btn-sm"
			onclick={confirm}
			disabled={loading || queueing || ready.length === 0}
		>
			{#if queueing}
				<Loader2 size={14} class="animate-spin" />
			{:else}
				<Languages size={14} />
			{/if}
			{m.library_subtitleTranslation_confirm()}
		</button>
	</div>
</ModalWrapper>
