<script lang="ts">
	import { page } from '$app/state';
	import TranslationMemoryEditor from '#lib/components/subtitleTranslation/TranslationMemoryEditor.svelte';
	import * as m from '#lib/paraglide/messages.js';

	const id = $derived(page.params.id ?? '');
</script>

<svelte:head>
	<title>{m.library_translationMemory_pageTitle()}</title>
</svelte:head>

<TranslationMemoryEditor scopeType="movie" scopeId={id} backHref={`/library/movie/${id}`} />
