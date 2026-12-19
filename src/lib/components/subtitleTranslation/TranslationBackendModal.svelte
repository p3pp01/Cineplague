<script lang="ts">
	import { ModalWrapper, ModalHeader, ModalFooter } from '#lib/components/ui/modal/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type {
		TranslationBackendInput,
		TranslationBackendKind,
		TranslationBackendView,
		TranslationEffort,
		TranslationModelPrice
	} from '#lib/types/subtitle-translation.js';

	interface Props {
		open: boolean;
		/** Null to add a new backend. */
		backend: TranslationBackendView | null;
		/** Models with a built-in price, by service. */
		knownModels: Record<string, string[]>;
		saving?: boolean;
		onClose: () => void;
		onSave: (input: TranslationBackendInput) => void;
	}

	let { open, backend, knownModels, saving = false, onClose, onSave }: Props = $props();

	const REDACTED = '[REDACTED]';
	const DEFAULT_MODELS: Record<TranslationBackendKind, string> = {
		anthropic: 'claude-sonnet-5-5',
		openai: 'gpt-6.1-terra',
		google: 'gemini-3.1-flash-lite',
		openai_compatible: ''
	};
	const KINDS: Array<{ value: TranslationBackendKind; label: () => string }> = [
		{ value: 'openai', label: m.settings_subtitleTranslation_kindOpenai },
		{ value: 'anthropic', label: m.settings_subtitleTranslation_kindAnthropic },
		{ value: 'google', label: m.settings_subtitleTranslation_kindGoogle },
		{ value: 'openai_compatible', label: m.settings_subtitleTranslation_kindCompatible }
	];

	let name = $state('');
	let kind = $state<TranslationBackendKind>('openai');
	let model = $state('');
	let baseUrl = $state('');
	let apiKey = $state('');
	let effort = $state<TranslationEffort | ''>('low');
	let overridePrice = $state(false);
	let prices = $state<TranslationModelPrice>({
		input: 0,
		cachedInput: 0,
		cacheWrite: 0,
		output: 0
	});

	$effect(() => {
		if (!open) return;
		name = backend?.name ?? '';
		kind = backend?.kind ?? 'openai';
		model = backend?.model ?? DEFAULT_MODELS.openai;
		baseUrl = backend?.baseUrl ?? '';
		apiKey = backend?.apiKey ? REDACTED : '';
		effort = backend ? (backend.settings?.effort ?? '') : 'low';
		overridePrice = Boolean(backend?.settings?.prices);
		prices = {
			...(backend?.settings?.prices ?? { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 })
		};
	});

	function changeKind(next: TranslationBackendKind) {
		const previousDefault = DEFAULT_MODELS[kind];
		kind = next;
		if (!model || model === previousDefault) model = DEFAULT_MODELS[next];
		if (!name || KINDS.some((k) => k.label() === name)) {
			name = KINDS.find((k) => k.value === next)?.label() ?? name;
		}
	}

	const suggestions = $derived(knownModels[kind] ?? []);
	const valid = $derived(
		name.trim().length > 0 &&
			model.trim().length > 0 &&
			(kind !== 'openai_compatible' || baseUrl.trim().length > 0)
	);

	function save() {
		if (!valid) return;
		const settings: TranslationBackendInput['settings'] = {};
		if (effort) settings.effort = effort;
		if (overridePrice) settings.prices = { ...prices };
		onSave({
			name: name.trim(),
			kind,
			model: model.trim(),
			baseUrl: kind === 'openai_compatible' ? baseUrl.trim() : null,
			// Unchanged '[REDACTED]' keeps the saved key on the server.
			apiKey: apiKey === REDACTED ? REDACTED : apiKey.trim() || null,
			settings: Object.keys(settings).length ? settings : null
		});
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="xl" labelledBy="translation-backend-title">
	<div id="translation-backend-title">
		<ModalHeader
			title={backend
				? m.settings_subtitleTranslation_backendModalEdit()
				: m.settings_subtitleTranslation_backendModalAdd()}
			{onClose}
		/>
	</div>

	<div class="space-y-3">
		<label class="form-control w-full">
			<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_fieldKind()}</span>
			<select
				class="select-bordered select w-full select-sm"
				value={kind}
				onchange={(e) => changeKind(e.currentTarget.value as TranslationBackendKind)}
			>
				{#each KINDS as option (option.value)}
					<option value={option.value}>{option.label()}</option>
				{/each}
			</select>
		</label>

		<label class="form-control w-full">
			<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_fieldName()}</span>
			<input class="input-bordered input w-full input-sm" bind:value={name} maxlength="100" />
		</label>

		{#if kind === 'openai_compatible'}
			<label class="form-control w-full">
				<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_fieldBaseUrl()}</span>
				<input
					class="input-bordered input w-full input-sm"
					bind:value={baseUrl}
					placeholder="http://localhost:11434/v1"
				/>
			</label>
		{/if}

		<label class="form-control w-full">
			<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_fieldModel()}</span>
			<input
				class="input-bordered input w-full input-sm"
				bind:value={model}
				list="translation-model-suggestions"
			/>
			<datalist id="translation-model-suggestions">
				{#each suggestions as suggestion (suggestion)}
					<option value={suggestion}></option>
				{/each}
			</datalist>
			{#if kind === 'openai'}
				<span class="mt-1 text-xs text-base-content/50"
					>{m.settings_subtitleTranslation_fieldModelHint()}</span
				>
			{/if}
		</label>

		<label class="form-control w-full">
			<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_fieldApiKey()}</span>
			<input
				type="password"
				class="input-bordered input w-full input-sm"
				bind:value={apiKey}
				autocomplete="off"
			/>
			{#if backend?.apiKey}
				<span class="mt-1 text-xs text-base-content/50"
					>{m.settings_subtitleTranslation_fieldApiKeyKeep()}</span
				>
			{/if}
		</label>

		<label class="form-control w-full">
			<span class="label-text mb-1 text-sm">{m.settings_subtitleTranslation_fieldEffort()}</span>
			<select class="select-bordered select w-full select-sm" bind:value={effort}>
				<option value="">{m.settings_subtitleTranslation_effortDefault()}</option>
				<option value="minimal">minimal</option>
				<option value="low">low</option>
				<option value="medium">medium</option>
				<option value="high">high</option>
			</select>
		</label>

		<div>
			<label class="flex cursor-pointer items-center gap-2 text-sm">
				<input type="checkbox" class="checkbox checkbox-sm" bind:checked={overridePrice} />
				{m.settings_subtitleTranslation_fieldPrices()}
			</label>
			<p class="mt-1 text-xs text-base-content/50">
				{m.settings_subtitleTranslation_fieldPricesHint()}
			</p>
			{#if overridePrice}
				<div class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
					<label class="form-control">
						<span class="label-text text-xs">{m.settings_subtitleTranslation_priceInput()}</span>
						<input
							type="number"
							min="0"
							step="0.01"
							class="input-bordered input input-sm"
							bind:value={prices.input}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs"
							>{m.settings_subtitleTranslation_priceCachedInput()}</span
						>
						<input
							type="number"
							min="0"
							step="0.01"
							class="input-bordered input input-sm"
							bind:value={prices.cachedInput}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs"
							>{m.settings_subtitleTranslation_priceCacheWrite()}</span
						>
						<input
							type="number"
							min="0"
							step="0.01"
							class="input-bordered input input-sm"
							bind:value={prices.cacheWrite}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs">{m.settings_subtitleTranslation_priceOutput()}</span>
						<input
							type="number"
							min="0"
							step="0.01"
							class="input-bordered input input-sm"
							bind:value={prices.output}
						/>
					</label>
				</div>
			{/if}
		</div>
	</div>

	<ModalFooter onCancel={onClose} onSave={save} {saving} saveDisabled={!valid} />
</ModalWrapper>
