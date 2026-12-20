/**
 * Build-time switch for RAR subtitle archives.
 *
 * `node-unrar-js` embeds RARLAB's UnRAR library, whose license is not the GPL
 * (see THIRD-PARTY-NOTICES.md). It is therefore optional: when the package is
 * not installed at build time, this plugin resolves every `node-unrar-js`
 * import to a stub, the build succeeds without it, and reading a RAR archive
 * fails with {@link UNRAR_MISSING_MESSAGE}, so the download is reported as
 * failed like any unreadable archive.
 *
 * To build without it: `npm ci`, then `rm -rf node_modules/node-unrar-js`
 * before `npm run build` (the Dockerfile does this with `--build-arg WITH_UNRAR=false`).
 */

import { createRequire } from 'node:module';
import type { Plugin } from 'vite';

export const UNRAR_PACKAGE = 'node-unrar-js';
export const UNRAR_MISSING_MESSAGE =
	'RAR support is not included in this build (node-unrar-js was not installed when it was built)';

const STUB_ID = '\0cineplague:unrar-not-installed';

/** Whether `node-unrar-js` can be resolved from the project root. */
export function isUnrarInstalled(): boolean {
	try {
		createRequire(import.meta.url).resolve(`${UNRAR_PACKAGE}/package.json`);
		return true;
	} catch {
		return false;
	}
}

/** The stub that replaces the package (and its inlined WebAssembly) when it is missing. */
export const UNRAR_STUB_SOURCE = `const message = ${JSON.stringify(UNRAR_MISSING_MESSAGE)};
export function createExtractorFromData() { throw new Error(message); }
export default '';
`;

/** Vite plugin: a no-op when the package is installed, a stub resolver otherwise. */
export function optionalUnrar(installed: boolean = isUnrarInstalled()): Plugin {
	return {
		name: 'cineplague:optional-unrar',
		enforce: 'pre',
		resolveId(id) {
			if (installed) return null;
			if (id === UNRAR_PACKAGE || id.startsWith(`${UNRAR_PACKAGE}/`)) return STUB_ID;
			return null;
		},
		load(id) {
			return id === STUB_ID ? UNRAR_STUB_SOURCE : null;
		}
	};
}
