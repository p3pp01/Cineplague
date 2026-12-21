<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import {
		RefreshCw,
		Trash2,
		Search,
		Captions,
		CaptionsOff,
		Loader2,
		Clock3,
		Languages
	} from '@lucide/svelte';
	import SubtitleBadge from './SubtitleBadge.svelte';
	import SubtitleSyncBadge from './SubtitleSyncBadge.svelte';

	interface Subtitle {
		id: string;
		language: string;
		isForced?: boolean;
		isHearingImpaired?: boolean;
		format?: string;
		wasSynced?: boolean;
		syncOffset?: number | null;
		isImage?: boolean;
		isEmbedded?: boolean;
		origin?: string | null;
	}

	interface Props {
		subtitles: Subtitle[];
		hasFile: boolean;
		syncingId?: string | null;
		deletingId?: string | null;
		onSync?: (subtitleId: string) => void;
		onDelete?: (subtitleId: string) => void;
		onSearch?: () => void;
		onAutoSearch?: () => void;
		/** Open "Translate with AI" for this item. */
		onTranslate?: () => void;
		/** Tri-state subtitle gate: null inherits from the series. */
		wantsSubtitles?: boolean | null;
		/** Persist a gate change (true force-on / false off / null inherit). */
		onWantsSubtitlesChange?: (value: boolean | null) => void;
	}

	let {
		subtitles,
		hasFile,
		syncingId = null,
		deletingId = null,
		onSync,
		onDelete,
		onSearch,
		onAutoSearch,
		onTranslate,
		wantsSubtitles = null,
		onWantsSubtitlesChange
	}: Props = $props();

	let confirmDeleteId = $state<string | null>(null);
	let panel = $state<HTMLDivElement | null>(null);

	const externalSubtitles = $derived(subtitles.filter((s) => !s.isEmbedded));
	const embeddedSubtitles = $derived(subtitles.filter((s) => s.isEmbedded));

	function formatOffset(syncOffset?: number | null): string {
		if (syncOffset === null || syncOffset === undefined) return m.settings_subtitles_notSynced();
		const seconds = syncOffset / 1000;
		const rounded = Math.abs(seconds) >= 10 ? seconds.toFixed(1) : seconds.toFixed(2);
		const prefix = seconds > 0 ? '+' : '';
		return `${prefix}${rounded}s`;
	}

	// The popover is a daisyUI dropdown, open only while focus is inside it, so
	// the focused delete button must never leave the DOM: one button serves
	// both steps, and focus moves to the panel before the row goes away.
	function handleDelete(subtitleId: string) {
		if (confirmDeleteId === subtitleId) {
			panel?.focus({ preventScroll: true });
			onDelete?.(subtitleId);
			confirmDeleteId = null;
		} else {
			confirmDeleteId = subtitleId;
		}
	}

	// A disabled button loses focus too, which would close the popover.
	function handleSync(subtitleId: string) {
		panel?.focus({ preventScroll: true });
		onSync?.(subtitleId);
	}

	function cancelDelete() {
		confirmDeleteId = null;
	}
</script>

<div
	bind:this={panel}
	tabindex="0"
	role="dialog"
	class="dropdown-content z-50 w-72 rounded-lg border border-base-300 bg-base-200 p-3 shadow-xl sm:w-80"
	onmouseleave={cancelDelete}
>
	{#if onWantsSubtitlesChange}
		<label
			class="mb-2 flex items-center justify-between gap-2 border-b border-base-300 pb-2 text-xs"
		>
			<span class="font-semibold text-base-content/70">{m.library_mediaInfo_subtitles()}</span>
			<select
				class="select-bordered select w-24 select-xs"
				value={wantsSubtitles === null ? 'inherit' : wantsSubtitles ? 'on' : 'off'}
				onchange={(event) => {
					const value = (event.currentTarget as HTMLSelectElement).value;
					onWantsSubtitlesChange(value === 'inherit' ? null : value === 'on');
				}}
			>
				<option value="inherit">{m.library_subtitleProfile_inherit()}</option>
				<option value="on">{m.common_on()}</option>
				<option value="off">{m.common_off()}</option>
			</select>
		</label>
	{/if}
	{#if !hasFile}
		<div class="py-2 text-center text-sm text-base-content/50">
			{m.settings_subtitles_noMediaFile()}
		</div>
	{:else if subtitles.length === 0}
		<!-- No subtitles at all -->
		<div class="space-y-3">
			<div class="py-2 text-center text-sm text-base-content/50">
				<CaptionsOff size={20} class="mx-auto mb-1 text-base-content/30" />
				{m.settings_subtitles_noSubtitles()}
			</div>
			<div class="flex gap-2">
				{#if onAutoSearch}
					<button class="btn flex-1 gap-1 btn-primary btn-xs" onclick={onAutoSearch}>
						<Captions size={12} />
						{m.settings_subtitles_autoDownload()}
					</button>
				{/if}
				{#if onSearch}
					<button class="btn flex-1 gap-1 btn-outline btn-xs" onclick={onSearch}>
						<Search size={12} />
						{m.action_search()}
					</button>
				{/if}
			</div>
			{#if onTranslate}
				<button class="btn w-full gap-1 btn-ghost btn-xs" onclick={onTranslate}>
					<Languages size={12} />
					{m.library_subtitleTranslation_action()}
				</button>
			{/if}
		</div>
	{:else}
		<div class="space-y-2">
			<!-- External subtitles (downloaded) -->
			{#if externalSubtitles.length > 0}
				<div class="text-xs font-semibold text-base-content/50">
					{m.settings_subtitles_downloadedSubtitles()}
				</div>
				{#each externalSubtitles as sub (sub.id)}
					<div class="flex items-center justify-between gap-2 rounded-md bg-base-100 px-2 py-1.5">
						<div class="flex min-w-0 flex-col gap-1">
							<div class="flex items-center gap-1.5">
								<SubtitleBadge
									language={sub.language}
									isForced={sub.isForced}
									isHearingImpaired={sub.isHearingImpaired}
									format={sub.format}
									isAiTranslation={sub.origin === 'ai_translation'}
									size="xs"
								/>
								{#if sub.wasSynced}
									<SubtitleSyncBadge
										wasSynced={sub.wasSynced}
										syncOffset={sub.syncOffset}
										size="xs"
									/>
								{/if}
							</div>
							<div class="flex items-center gap-1 text-xs text-base-content/50">
								<Clock3 size={10} />
								<span>{formatOffset(sub.syncOffset)}</span>
							</div>
						</div>

						<div class="flex shrink-0 items-center gap-1">
							{#if onSync}
								<button
									class="btn btn-ghost btn-xs"
									onclick={() => handleSync(sub.id)}
									disabled={syncingId === sub.id}
									title={m.settings_subtitles_reSyncSubtitle()}
								>
									{#if syncingId === sub.id}
										<Loader2 size={12} class="animate-spin" />
									{:else}
										<RefreshCw size={12} />
									{/if}
								</button>
							{/if}
							{#if onDelete}
								<button
									class="btn btn-xs {confirmDeleteId === sub.id || deletingId === sub.id
										? 'btn-error'
										: 'btn-ghost text-error/60 hover:text-error'}"
									onclick={() => handleDelete(sub.id)}
									disabled={deletingId === sub.id}
									title={m.settings_subtitles_deleteSubtitle()}
								>
									{#if deletingId === sub.id}
										<Loader2 size={12} class="animate-spin" />
									{:else if confirmDeleteId === sub.id}
										{m.settings_subtitles_confirmDelete()}
									{:else}
										<Trash2 size={12} />
									{/if}
								</button>
							{/if}
						</div>
					</div>
				{/each}
			{/if}

			<!-- Embedded subtitles -->
			{#if embeddedSubtitles.length > 0}
				<div class="text-xs font-semibold text-base-content/50">
					{m.settings_subtitles_embeddedSubtitles()}
				</div>
				{#each embeddedSubtitles as sub (sub.id)}
					<div class="flex items-center gap-1.5 rounded-md bg-base-100/50 px-2 py-1.5">
						<SubtitleBadge
							language={sub.language}
							isForced={sub.isForced}
							isHearingImpaired={sub.isHearingImpaired}
							format={sub.format}
							isImage={sub.isImage}
							size="xs"
						/>
						<span class="text-xs text-base-content/40"
							>{sub.isImage
								? m.settings_subtitles_embeddedImageTag()
								: m.settings_subtitles_embeddedTag()}</span
						>
					</div>
				{/each}
			{/if}

			<!-- Actions -->
			<div class="border-t border-base-300 pt-2">
				<div class="flex gap-2">
					{#if onAutoSearch}
						<button class="btn flex-1 gap-1 btn-ghost btn-xs" onclick={onAutoSearch}>
							<Captions size={12} />
							{m.settings_subtitles_autoDownload()}
						</button>
					{/if}
					{#if onSearch}
						<button class="btn flex-1 gap-1 btn-ghost btn-xs" onclick={onSearch}>
							<Search size={12} />
							{m.settings_subtitles_searchSubs()}
						</button>
					{/if}
				</div>
				{#if onTranslate}
					<button class="btn mt-1 w-full gap-1 btn-ghost btn-xs" onclick={onTranslate}>
						<Languages size={12} />
						{m.library_subtitleTranslation_action()}
					</button>
				{/if}
			</div>
		</div>
	{/if}
</div>
