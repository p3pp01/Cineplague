import { AnthropicBackend } from './anthropic.js';
import { GoogleBackend } from './google.js';
import { OpenAIBackend } from './openai.js';
import type { BackendConfig, TranslationBackend } from './types.js';

export type * from './types.js';

export function createBackend(config: BackendConfig): TranslationBackend {
	switch (config.kind) {
		case 'anthropic':
			return new AnthropicBackend(config);
		case 'google':
			return new GoogleBackend(config);
		case 'openai':
		case 'openai_compatible':
			return new OpenAIBackend(config);
	}
}
