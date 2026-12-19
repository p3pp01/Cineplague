<script lang="ts">
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import TranslationJobList from '#lib/components/subtitleTranslation/TranslationJobList.svelte';
	import * as m from '#lib/paraglide/messages.js';
</script>

<svelte:head>
	<title>{m.settings_subtitleTranslation_jobsTitle()}</title>
</svelte:head>

<SettingsPage
	title={m.settings_subtitleTranslation_jobsTitle()}
	subtitle={m.settings_subtitleTranslation_jobsSubtitle()}
	backHref="/settings/integrations/subtitle-translation"
	backLabel={m.nav_subtitleTranslation()}
>
	<TranslationJobList />
</SettingsPage>
