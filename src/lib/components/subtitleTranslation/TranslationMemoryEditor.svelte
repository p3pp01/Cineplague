<script lang="ts">
	import { untrack } from 'svelte';
	import {
		ArrowLeft,
		BookOpen,
		Loader2,
		Lock,
		LockOpen,
		Pencil,
		Plus,
		Trash2
	} from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { getLanguageName } from '#lib/shared/languages.js';
	import {
		deleteTranslationMemoryEntry,
		getTranslationMemory,
		lockTranslationMemoryEntry,
		saveTranslationMemoryEntry
	} from '#lib/api/subtitle-translation.js';
	import type {
		TranslationMemoryEdit,
		TranslationMemoryEntry,
		TranslationMemoryKind,
		TranslationMemoryResponse
	} from '#lib/types/subtitle-translation.js';

	interface Props {
		scopeType: 'series' | 'movie';
		scopeId: string;
		/** The series or film page. */
		backHref: string;
	}

	let { scopeType, scopeId, backHref }: Props = $props();

	type Gender = 'female' | 'male' | 'group' | 'unknown';
	type TermKind = 'name' | 'place' | 'term' | 'other';

	let data = $state<TranslationMemoryResponse | null>(null);
	let language = $state<string | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let tab = $state<TranslationMemoryKind>('character');
	let filter = $state('');
	let busyId = $state<string | null>(null);
	let confirmDeleteId = $state<string | null>(null);

	// The form: `editing` is an entry id, 'new', or null when closed.
	let editing = $state<string | null>(null);
	let saving = $state(false);
	let fName = $state('');
	let fGender = $state<Gender>('unknown');
	let fAliases = $state('');
	let fSource = $state('');
	let fTarget = $state('');
	let fTermKind = $state<TermKind>('name');
	let fNote = $state('');
	let fText = $state('');
	let fEpisodeId = $state('');

	const tabs = $derived(
		(scopeType === 'series'
			? (['character', 'term', 'note', 'summary'] as const)
			: (['character', 'term', 'note'] as const)
		).map((kind) => ({
			kind,
			label: tabLabel(kind),
			count: data?.entries.filter((e) => e.kind === kind).length ?? 0
		}))
	);

	const episodeById = $derived(new Map((data?.episodes ?? []).map((e) => [e.id, e])));

	const visible = $derived.by(() => {
		const query = filter.trim().toLowerCase();
		const list = (data?.entries ?? []).filter((e) => e.kind === tab);
		const matching = query
			? list.filter((e) =>
					[e.source, e.target ?? '', String(e.data.note ?? ''), ...aliasesOf(e)]
						.join(' ')
						.toLowerCase()
						.includes(query)
				)
			: list;
		return [...matching].sort((a, b) => {
			if (tab === 'summary') return episodeOrder(a) - episodeOrder(b);
			if (tab === 'note') return a.updatedAt.localeCompare(b.updatedAt);
			return (
				Number(b.locked) - Number(a.locked) ||
				b.occurrences - a.occurrences ||
				a.source.localeCompare(b.source)
			);
		});
	});

	function tabLabel(kind: TranslationMemoryKind): string {
		switch (kind) {
			case 'character':
				return m.library_translationMemory_tabCharacters();
			case 'term':
				return m.library_translationMemory_tabTerms();
			case 'note':
				return m.library_translationMemory_tabNotes();
			case 'summary':
				return m.library_translationMemory_tabSummaries();
		}
	}

	function genderLabel(gender: unknown): string {
		switch (gender) {
			case 'female':
				return m.library_translationMemory_genderFemale();
			case 'male':
				return m.library_translationMemory_genderMale();
			case 'group':
				return m.library_translationMemory_genderGroup();
			default:
				return m.library_translationMemory_genderUnknown();
		}
	}

	function termKindLabel(kind: unknown): string {
		switch (kind) {
			case 'name':
				return m.library_translationMemory_termName();
			case 'place':
				return m.library_translationMemory_termPlace();
			case 'term':
				return m.library_translationMemory_termTerm();
			default:
				return m.library_translationMemory_termOther();
		}
	}

	function aliasesOf(entry: TranslationMemoryEntry): string[] {
		const aliases = entry.data.aliases;
		return Array.isArray(aliases) ? aliases.map(String) : [];
	}

	function conflictsOf(entry: TranslationMemoryEntry): string[] {
		const conflicts = entry.data.conflicts;
		if (!Array.isArray(conflicts)) return [];
		return [
			...new Set(
				conflicts
					.map((c) =>
						c && typeof c === 'object' ? String((c as { target?: unknown }).target ?? '') : ''
					)
					.filter(Boolean)
			)
		];
	}

	function episodeOrder(entry: TranslationMemoryEntry): number {
		const e = episodeById.get(entry.source);
		return e ? e.season * 10_000 + e.episode : Number.MAX_SAFE_INTEGER;
	}

	function episodeLabel(entry: TranslationMemoryEntry): string {
		const e = episodeById.get(entry.source);
		if (!e) return m.library_translationMemory_unknownEpisode();
		const pad = (n: number) => String(n).padStart(2, '0');
		return `S${pad(e.season)}E${pad(e.episode)}${e.title ? ` · ${e.title}` : ''}`;
	}

	async function load(lang?: string | null) {
		loading = true;
		error = null;
		try {
			const result = await getTranslationMemory(scopeType, scopeId, lang ?? undefined);
			data = result;
			language = result.language;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		void scopeType;
		void scopeId;
		untrack(() => {
			editing = null;
			void load();
		});
	});

	function chooseLanguage(lang: string) {
		editing = null;
		void load(lang);
	}

	function openNew() {
		editing = 'new';
		fName = fAliases = fSource = fTarget = fNote = fText = fEpisodeId = '';
		fGender = 'unknown';
		fTermKind = 'name';
	}

	function openEdit(entry: TranslationMemoryEntry) {
		editing = entry.id;
		fName = entry.source;
		fGender = (entry.data.gender as Gender) ?? 'unknown';
		fAliases = aliasesOf(entry).join(', ');
		fSource = entry.source;
		fTarget = entry.target ?? '';
		fTermKind = (entry.data.kind as TermKind) ?? 'other';
		fNote = String(entry.data.note ?? '');
		fText = entry.target ?? '';
		fEpisodeId = entry.source;
	}

	function formEdit(): TranslationMemoryEdit | null {
		switch (tab) {
			case 'character':
				if (!fName.trim()) return null;
				return {
					kind: 'character',
					name: fName.trim(),
					gender: fGender,
					aliases: fAliases
						.split(',')
						.map((a) => a.trim())
						.filter(Boolean)
						.slice(0, 8),
					note: fNote.trim()
				};
			case 'term':
				if (!fSource.trim() || !fTarget.trim()) return null;
				return {
					kind: 'term',
					source: fSource.trim(),
					target: fTarget.trim(),
					termKind: fTermKind,
					note: fNote.trim()
				};
			case 'note':
				return fText.trim() ? { kind: 'note', text: fText.trim() } : null;
			case 'summary':
				return fText.trim() && fEpisodeId
					? { kind: 'summary', episodeId: fEpisodeId, text: fText.trim() }
					: null;
		}
	}

	async function save() {
		const edit = formEdit();
		if (!edit || !language) return;
		saving = true;
		try {
			await saveTranslationMemoryEntry(
				scopeType,
				scopeId,
				language,
				edit,
				editing && editing !== 'new' ? editing : undefined
			);
			editing = null;
			toasts.success(m.library_translationMemory_saved());
			await load(language);
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			saving = false;
		}
	}

	async function toggleLock(entry: TranslationMemoryEntry) {
		busyId = entry.id;
		try {
			await lockTranslationMemoryEntry(scopeType, scopeId, entry.id, !entry.locked);
			entry.locked = !entry.locked;
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			busyId = null;
		}
	}

	async function remove(entry: TranslationMemoryEntry) {
		if (confirmDeleteId !== entry.id) {
			confirmDeleteId = entry.id;
			return;
		}
		confirmDeleteId = null;
		busyId = entry.id;
		try {
			await deleteTranslationMemoryEntry(scopeType, scopeId, entry.id);
			if (data) data.entries = data.entries.filter((e) => e.id !== entry.id);
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : String(e));
		} finally {
			busyId = null;
		}
	}
</script>

<div class="mx-auto w-full max-w-5xl space-y-4 p-4">
	<div class="flex flex-wrap items-center gap-3">
		<a class="btn btn-ghost btn-sm" href={resolvePath(backHref)}>
			<ArrowLeft size={16} />
			{m.action_back()}
		</a>
		<h1 class="flex items-center gap-2 text-xl font-semibold">
			<BookOpen size={20} />
			{m.library_translationMemory_title({ title: data?.title ?? '' })}
		</h1>
	</div>

	<p class="text-sm text-base-content/70">
		{scopeType === 'series'
			? m.library_translationMemory_introSeries()
			: m.library_translationMemory_introMovie()}
	</p>

	{#if loading && !data}
		<div class="flex items-center gap-2 py-6 text-sm text-base-content/70">
			<Loader2 size={16} class="animate-spin" />
			{m.common_loading()}
		</div>
	{:else if error}
		<div class="alert text-sm alert-error">{error}</div>
	{:else if data && !language}
		<div class="rounded-md bg-base-200 p-4 text-sm">{m.library_translationMemory_noLanguage()}</div>
	{:else if data}
		<div class="flex flex-wrap items-center gap-2">
			{#if data.languages.length > 1}
				<label class="flex items-center gap-2 text-sm">
					{m.library_translationMemory_language()}
					<select
						class="select-bordered select select-sm"
						value={language}
						onchange={(e) => chooseLanguage(e.currentTarget.value)}
						disabled={loading}
					>
						{#each data.languages as lang (lang)}
							<option value={lang}>{getLanguageName(lang)}</option>
						{/each}
					</select>
				</label>
			{:else if language}
				<span class="text-sm text-base-content/70">
					{m.library_translationMemory_language()}: {getLanguageName(language)}
				</span>
			{/if}
			{#if loading}<Loader2 size={14} class="animate-spin" />{/if}
		</div>

		<div role="tablist" class="tabs-border tabs">
			{#each tabs as t (t.kind)}
				<button
					role="tab"
					class="tab {tab === t.kind ? 'tab-active' : ''}"
					onclick={() => {
						tab = t.kind;
						editing = null;
						confirmDeleteId = null;
					}}
				>
					{t.label}
					<span class="ml-1 badge badge-ghost badge-sm">{t.count}</span>
				</button>
			{/each}
		</div>

		<p class="text-xs text-base-content/60">
			{#if tab === 'character'}
				{m.library_translationMemory_hintCharacters()}
			{:else if tab === 'term'}
				{m.library_translationMemory_hintTerms()}
			{:else if tab === 'note'}
				{m.library_translationMemory_hintNotes()}
			{:else}
				{m.library_translationMemory_hintSummaries()}
			{/if}
		</p>

		<div class="flex flex-wrap items-center gap-2">
			{#if tab !== 'note'}
				<input
					class="input-bordered input w-64 input-sm"
					placeholder={m.library_translationMemory_filter()}
					bind:value={filter}
				/>
			{/if}
			{#if tab !== 'summary' && editing === null}
				<button class="btn gap-1 btn-primary btn-sm" onclick={openNew}>
					<Plus size={14} />
					{m.action_add()}
				</button>
			{/if}
		</div>

		{#if editing !== null}
			<div class="space-y-2 rounded-md border border-base-300 bg-base-200 p-3 text-sm">
				{#if tab === 'character'}
					<div class="grid gap-2 sm:grid-cols-2">
						<label class="form-control">
							<span class="label-text text-xs">{m.library_translationMemory_name()}</span>
							<input class="input-bordered input input-sm" bind:value={fName} maxlength="60" />
						</label>
						<label class="form-control">
							<span class="label-text text-xs">{m.library_translationMemory_gender()}</span>
							<select class="select-bordered select select-sm" bind:value={fGender}>
								<option value="female">{genderLabel('female')}</option>
								<option value="male">{genderLabel('male')}</option>
								<option value="group">{genderLabel('group')}</option>
								<option value="unknown">{genderLabel('unknown')}</option>
							</select>
						</label>
						<label class="form-control sm:col-span-2">
							<span class="label-text text-xs">{m.library_translationMemory_aliases()}</span>
							<input class="input-bordered input input-sm" bind:value={fAliases} />
						</label>
					</div>
				{:else if tab === 'term'}
					<div class="grid gap-2 sm:grid-cols-3">
						<label class="form-control">
							<span class="label-text text-xs">{m.library_translationMemory_source()}</span>
							<input class="input-bordered input input-sm" bind:value={fSource} maxlength="100" />
						</label>
						<label class="form-control">
							<span class="label-text text-xs">{m.library_translationMemory_target()}</span>
							<input class="input-bordered input input-sm" bind:value={fTarget} maxlength="100" />
						</label>
						<label class="form-control">
							<span class="label-text text-xs">{m.library_translationMemory_termKind()}</span>
							<select class="select-bordered select select-sm" bind:value={fTermKind}>
								<option value="name">{termKindLabel('name')}</option>
								<option value="place">{termKindLabel('place')}</option>
								<option value="term">{termKindLabel('term')}</option>
								<option value="other">{termKindLabel('other')}</option>
							</select>
						</label>
					</div>
				{/if}
				{#if tab === 'character' || tab === 'term'}
					<label class="form-control">
						<span class="label-text text-xs">{m.library_translationMemory_note()}</span>
						<input
							class="input-bordered input input-sm"
							bind:value={fNote}
							maxlength={tab === 'character' ? 160 : 200}
						/>
					</label>
				{:else}
					<textarea
						class="textarea-bordered textarea w-full textarea-sm"
						rows={tab === 'summary' ? 6 : 3}
						maxlength={tab === 'summary' ? 1500 : 500}
						bind:value={fText}
						placeholder={tab === 'note' ? m.library_translationMemory_notePlaceholder() : ''}
					></textarea>
				{/if}
				<div class="flex justify-end gap-2">
					<button class="btn btn-ghost btn-sm" onclick={() => (editing = null)}>
						{m.action_cancel()}
					</button>
					<button
						class="btn gap-1 btn-primary btn-sm"
						onclick={save}
						disabled={saving || formEdit() === null}
					>
						{#if saving}<Loader2 size={14} class="animate-spin" />{/if}
						{m.action_save()}
					</button>
				</div>
				<p class="text-xs text-base-content/60">{m.library_translationMemory_editLocks()}</p>
			</div>
		{/if}

		{#if visible.length === 0}
			<div class="rounded-md bg-base-200 p-4 text-sm text-base-content/70">
				{m.library_translationMemory_empty()}
			</div>
		{:else}
			<ul class="divide-y divide-base-300 rounded-md border border-base-300">
				{#each visible as entry (entry.id)}
					<li class="flex items-start gap-3 p-3 text-sm">
						<div class="min-w-0 flex-1 space-y-1">
							{#if entry.kind === 'character'}
								<div class="flex flex-wrap items-center gap-2">
									<span class="font-medium">{entry.source}</span>
									<span
										class="badge badge-sm {entry.data.gender === 'unknown'
											? 'badge-warning'
											: 'badge-ghost'}"
									>
										{genderLabel(entry.data.gender)}
									</span>
									{#if aliasesOf(entry).length}
										<span class="text-xs text-base-content/60">
											{m.library_translationMemory_alsoCalled({
												names: aliasesOf(entry).join(', ')
											})}
										</span>
									{/if}
								</div>
								{#if entry.data.note}
									<div class="text-xs text-base-content/70">{entry.data.note}</div>
								{/if}
							{:else if entry.kind === 'term'}
								<div class="flex flex-wrap items-center gap-2">
									<span class="font-medium">{entry.source}</span>
									<span class="text-base-content/50">→</span>
									<span>{entry.target}</span>
									<span class="badge badge-ghost badge-sm">{termKindLabel(entry.data.kind)}</span>
								</div>
								{#if entry.data.note}
									<div class="text-xs text-base-content/70">{entry.data.note}</div>
								{/if}
								{#if conflictsOf(entry).length}
									<div class="text-xs text-warning">
										{m.library_translationMemory_conflicts({
											targets: conflictsOf(entry).join(', ')
										})}
									</div>
								{/if}
							{:else if entry.kind === 'summary'}
								<div class="font-medium">{episodeLabel(entry)}</div>
								<div class="text-xs whitespace-pre-line text-base-content/80">{entry.target}</div>
							{:else}
								<div class="whitespace-pre-line">{entry.target}</div>
							{/if}
							<div class="flex flex-wrap gap-2 text-xs text-base-content/50">
								<span>
									{entry.origin === 'user'
										? m.library_translationMemory_byYou()
										: m.library_translationMemory_byModel()}
								</span>
								{#if entry.kind === 'character' || entry.kind === 'term'}
									<span>{m.library_translationMemory_seen({ count: entry.occurrences })}</span>
								{/if}
							</div>
						</div>
						<div class="flex shrink-0 items-center gap-1">
							<button
								class="btn btn-square btn-ghost btn-xs {entry.locked ? 'text-success' : ''}"
								title={entry.locked
									? m.library_translationMemory_unlock()
									: m.library_translationMemory_lock()}
								aria-label={entry.locked
									? m.library_translationMemory_unlock()
									: m.library_translationMemory_lock()}
								disabled={busyId === entry.id}
								onclick={() => toggleLock(entry)}
							>
								{#if entry.locked}<Lock size={14} />{:else}<LockOpen size={14} />{/if}
							</button>
							<button
								class="btn btn-square btn-ghost btn-xs"
								title={m.action_edit()}
								aria-label={m.action_edit()}
								onclick={() => openEdit(entry)}
							>
								<Pencil size={14} />
							</button>
							<button
								class="btn btn-ghost btn-xs {confirmDeleteId === entry.id
									? 'btn-error'
									: 'btn-square'}"
								title={m.action_delete()}
								aria-label={m.action_delete()}
								disabled={busyId === entry.id}
								onclick={() => remove(entry)}
							>
								<Trash2 size={14} />
								{#if confirmDeleteId === entry.id}{m.library_translationMemory_confirmDelete()}{/if}
							</button>
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</div>
