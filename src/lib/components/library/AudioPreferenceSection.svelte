<script lang="ts">
	/**
	 * Read-only audio language summary for movie/series details pages: the
	 * audio preference in force (resolved like acquisition does), which of
	 * its languages the files on disk actually have, and the profile it comes
	 * from. Editing stays in the language profile.
	 */
	import { m } from '#lib/paraglide/messages.js';
	import { getLanguageName } from '#lib/shared/languages.js';
	import type {
		AudioPreferenceDisplay,
		AudioPreferenceDisplayLanguage
	} from '#lib/shared/audio-preference-display.js';
	import type { EffectiveLanguageProfileSource } from '#lib/shared/language-profile.js';
	import { resolvePath } from '#lib/utils/routing.js';

	interface Props {
		audio: AudioPreferenceDisplay | null;
		/** Name of the governing language profile. */
		profileName?: string | null;
		/** Level the profile was resolved from. */
		source?: EffectiveLanguageProfileSource | null;
		/** Probed audio contradicts the preference (import verifier). */
		audioShortfall?: boolean;
		/** Show the link to the language profile settings. */
		showSettingsLink?: boolean;
	}

	let {
		audio,
		profileName = null,
		source = null,
		audioShortfall = false,
		showSettingsLink = false
	}: Props = $props();

	function sourceLabel(value: EffectiveLanguageProfileSource | null): string | null {
		switch (value) {
			case 'movie':
			case 'series':
				return m.library_audioPreference_sourceItem();
			case 'library':
				return m.library_audioPreference_sourceLibrary();
			case 'default':
				return m.library_audioPreference_sourceDefault();
			default:
				return null;
		}
	}

	type Status = { label: string; tone: 'success' | 'info' | 'ghost' };

	function status(
		language: AudioPreferenceDisplayLanguage,
		display: AudioPreferenceDisplay
	): Status {
		if (display.probedFiles === 0) {
			return { label: m.library_audioPreference_unknown(), tone: 'ghost' };
		}
		if (language.filesWithLanguage === 0) {
			return {
				label:
					display.probedFiles === 1
						? m.library_audioPreference_absentOne()
						: m.library_audioPreference_absentMany(),
				tone: 'ghost'
			};
		}
		if (language.filesWithLanguage === display.probedFiles) {
			return {
				label:
					display.probedFiles === 1
						? m.library_audioPreference_presentOne()
						: m.library_audioPreference_presentAll({ count: display.probedFiles }),
				tone: 'success'
			};
		}
		return {
			label: m.library_audioPreference_partial({
				count: language.filesWithLanguage,
				total: display.probedFiles
			}),
			tone: 'info'
		};
	}

	const toneClass: Record<Status['tone'], string> = {
		success: 'badge-success',
		info: 'badge-info',
		ghost: 'badge-ghost'
	};

	let origin = $derived(sourceLabel(source));
</script>

<section class="rounded-box border border-base-300 bg-base-100 p-4">
	<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
		<h3 class="text-sm font-semibold">{m.library_audioPreference_title()}</h3>
		<div class="flex flex-wrap items-center gap-2">
			{#if audioShortfall}
				<span class="badge badge-sm badge-warning" title={m.library_audioShortfall_title()}>
					{m.library_audioShortfall_badge()}
				</span>
			{/if}
			{#if profileName}
				<span class="badge badge-ghost badge-sm" title={origin ?? undefined}>{profileName}</span>
			{/if}
		</div>
	</div>

	<p class="mb-3 text-xs text-base-content/60">
		{m.library_audioPreference_help()}
		{#if origin}
			<span>({origin})</span>
		{/if}
		{#if showSettingsLink}
			<a class="link link-hover" href={resolvePath('/settings/library/languages')}>
				{m.library_audioPreference_editProfile()}
			</a>
		{/if}
	</p>

	{#if !audio || audio.languages.length === 0}
		<p class="text-sm text-base-content/70">{m.library_audioPreference_none()}</p>
	{:else}
		<ol class="flex flex-col gap-1.5">
			{#each audio.languages as language, index (language.tag)}
				{@const fileStatus = status(language, audio)}
				<li class="flex flex-wrap items-center gap-2 rounded-lg bg-base-200/50 px-2.5 py-1.5">
					<span class="w-5 text-right text-xs text-base-content/50">{index + 1}.</span>
					<span class="text-sm">
						{getLanguageName(language.tag)}
						{#if language.isOriginal}
							<span class="text-xs text-base-content/60"
								>({m.library_audioPreference_original()})</span
							>
						{/if}
					</span>
					<span class="badge badge-sm {toneClass[fileStatus.tone]}">{fileStatus.label}</span>
					{#if audio.upgradeTarget === language.tag}
						<span class="badge badge-outline badge-sm">
							{m.library_audioPreference_upgradeTargetBadge()}
						</span>
					{/if}
				</li>
			{/each}
		</ol>
	{/if}

	{#if audio && (audio.languages.length > 0 || audio.totalFiles > 0)}
		<dl class="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-base-content/70">
			{#if audio.languages.length > 0}
				<div class="flex gap-1">
					<dt>{m.settings_languages_profiles_audioMode()}:</dt>
					<dd class="font-medium text-base-content">
						{audio.mode === 'require'
							? m.settings_languages_profiles_audioModeRequire()
							: m.settings_languages_profiles_audioModePrefer()}
						{#if audio.requireAll}
							· {m.library_audioPreference_requireAll()}
						{/if}
					</dd>
				</div>
				<div class="flex gap-1">
					<dt>{m.library_audioPreference_upgrades()}:</dt>
					<dd class="font-medium text-base-content">
						{audio.upgradeTarget
							? m.library_audioPreference_upgradesUntil({
									language: getLanguageName(audio.upgradeTarget)
								})
							: m.settings_languages_profiles_upgradeAudioNever()}
						{#if audio.upgradeTarget && audio.upgradeAllowLowerQuality}
							· {m.library_audioPreference_lowerQuality()}
						{/if}
					</dd>
				</div>
			{/if}
			{#if audio.totalFiles > 0}
				<div class="flex gap-1">
					<dt>{m.library_audioPreference_fileAudio()}:</dt>
					<dd class="font-medium text-base-content">
						{audio.fileLanguages.length > 0
							? audio.fileLanguages.map((tag) => getLanguageName(tag)).join(', ')
							: m.library_audioPreference_unknown()}
						{#if audio.probedFiles > 0 && audio.probedFiles < audio.totalFiles}
							<span class="font-normal text-base-content/70">
								({m.library_audioPreference_measured({
									count: audio.probedFiles,
									total: audio.totalFiles
								})})
							</span>
						{/if}
					</dd>
				</div>
			{/if}
		</dl>
	{/if}
</section>
