import type { BackendConfig, BackendRequest, BackendResult, TranslationBackend } from './types.js';

export type * from './types.js';

/**
 * The vendor SDKs are loaded on the first call, not at startup: the server
 * does not pay for SDKs nobody configured, and one that fails to load only
 * fails the jobs of that backend.
 */
async function loadBackend(config: BackendConfig): Promise<TranslationBackend> {
	switch (config.kind) {
		case 'anthropic': {
			const { AnthropicBackend } = await import('./anthropic.js');
			return new AnthropicBackend(config);
		}
		case 'google': {
			const { GoogleBackend } = await import('./google.js');
			return new GoogleBackend(config);
		}
		case 'openai':
		case 'openai_compatible': {
			const { OpenAIBackend } = await import('./openai.js');
			return new OpenAIBackend(config);
		}
	}
}

export function createBackend(config: BackendConfig): TranslationBackend {
	let loaded: Promise<TranslationBackend> | null = null;
	return {
		config,
		async complete(request: BackendRequest): Promise<BackendResult> {
			// A failed load is not kept, so the next call tries again.
			loaded ??= loadBackend(config).catch((error: unknown) => {
				loaded = null;
				throw error;
			});
			return (await loaded).complete(request);
		}
	};
}
