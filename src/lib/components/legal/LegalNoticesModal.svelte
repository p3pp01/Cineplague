<script lang="ts">
	import { ExternalLink } from '@lucide/svelte';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import ModalHeader from '#lib/components/ui/modal/ModalHeader.svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { withBase } from '#lib/paths.js';
	import {
		LEGAL_COPYRIGHT_LINES,
		LEGAL_LICENSE_URL,
		LEGAL_NOTICES_URL,
		LEGAL_SOURCE_URL,
		LEGAL_TMDB_LOGO_PATH,
		LEGAL_TMDB_URL,
		LEGAL_UPSTREAM_URL
	} from '#lib/legal.js';

	interface Props {
		open: boolean;
		onClose: () => void;
		/** Running version, shown under the title when known. */
		version?: string;
	}

	let { open, onClose, version = '' }: Props = $props();

	const links = [
		{ href: LEGAL_LICENSE_URL, label: m.legal_linkLicense() },
		{ href: LEGAL_SOURCE_URL, label: m.legal_linkSource() },
		{ href: LEGAL_NOTICES_URL, label: m.legal_linkNotices() },
		{ href: LEGAL_UPSTREAM_URL, label: m.legal_linkUpstream() }
	];
</script>

<ModalWrapper {open} {onClose} maxWidth="xl" labelledBy="legal-notices-title">
	<div id="legal-notices-title">
		<ModalHeader title={m.legal_title()} {onClose} />
	</div>

	<div class="space-y-4 text-sm">
		<div>
			<p class="font-semibold">Cineplague</p>
			{#if version}
				<p class="text-xs text-base-content/60">{m.legal_version({ version })}</p>
			{/if}
		</div>

		<div class="space-y-0.5 text-xs text-base-content/80">
			{#each LEGAL_COPYRIGHT_LINES as line (line)}
				<p>{line}</p>
			{/each}
		</div>

		<p>{m.legal_fork()}</p>
		<p>{m.legal_license()}</p>
		<p class="text-base-content/70">{m.legal_warranty()}</p>
		<p class="text-base-content/70">{m.legal_unrar()}</p>

		<div class="flex items-center gap-3 text-base-content/70">
			<a href={LEGAL_TMDB_URL} target="_blank" rel="noopener noreferrer" class="shrink-0">
				<img src={withBase(LEGAL_TMDB_LOGO_PATH)} alt="TMDB" class="h-3 w-auto" />
			</a>
			<p>{m.legal_tmdb()}</p>
		</div>

		<ul class="flex flex-wrap gap-2 border-t border-base-300 pt-4">
			{#each links as link (link.href)}
				<li>
					<a
						href={link.href}
						target="_blank"
						rel="noopener noreferrer"
						class="btn gap-1 btn-ghost btn-sm"
					>
						{link.label}
						<ExternalLink class="h-3 w-3" />
					</a>
				</li>
			{/each}
		</ul>
	</div>
</ModalWrapper>
