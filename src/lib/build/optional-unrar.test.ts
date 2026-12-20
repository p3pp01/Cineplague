import { describe, expect, it } from 'vitest';

import { optionalUnrar, UNRAR_MISSING_MESSAGE, UNRAR_STUB_SOURCE } from './optional-unrar';

type Hook = (id: string) => string | null;

function hooks(installed: boolean) {
	const plugin = optionalUnrar(installed);
	return { resolveId: plugin.resolveId as unknown as Hook, load: plugin.load as unknown as Hook };
}

describe('optionalUnrar', () => {
	it('leaves imports alone when node-unrar-js is installed', () => {
		const { resolveId } = hooks(true);
		expect(resolveId('node-unrar-js')).toBeNull();
		expect(resolveId('node-unrar-js/esm/js/unrar.wasm?url&inline')).toBeNull();
	});

	it('maps the package and its files to one stub when it is missing', () => {
		const { resolveId, load } = hooks(false);
		const stubId = resolveId('node-unrar-js');
		expect(stubId).toBeTruthy();
		expect(resolveId('node-unrar-js/esm/js/unrar.wasm?url&inline')).toBe(stubId);
		expect(load(stubId as string)).toBe(UNRAR_STUB_SOURCE);
	});

	it('does not touch other packages', () => {
		const { resolveId, load } = hooks(false);
		expect(resolveId('node-unrar-jsx')).toBeNull();
		expect(resolveId('fflate')).toBeNull();
		expect(load('/src/lib/server/subtitles/archive-rar.ts')).toBeNull();
	});

	it('builds a stub whose extractor throws the explanatory message', async () => {
		const stub = await import(
			/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(UNRAR_STUB_SOURCE)}`
		);
		expect(stub.default).toBe('');
		expect(() => stub.createExtractorFromData()).toThrow(UNRAR_MISSING_MESSAGE);
	});
});
