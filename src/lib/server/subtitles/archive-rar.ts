/**
 * RAR subtitle archives.
 *
 * Some providers (SubSource, inherited from Subscene) serve a subtitle as a RAR
 * archive instead of a ZIP. The archive is read with node-unrar-js, the
 * official unrar library compiled to WebAssembly: no native binary, no files
 * written to disk. Its entries are handed back in the same shape as ZIP
 * entries so the download path picks one with `selectSubtitleZipEntry`.
 *
 * The WebAssembly binary is inlined into the bundle (`?url&inline`, a data URL) and only loaded
 * the first time a RAR shows up: the package's own lookup reads it from a path
 * next to its script, which does not exist once the server is bundled.
 *
 * node-unrar-js is optional because UnRAR is not GPL-licensed: a build made
 * without it gets a stub (src/lib/build/optional-unrar.ts) and every RAR
 * archive then fails to read with an explanatory error.
 */

import { extname } from 'node:path';
import { createExtractorFromData } from 'node-unrar-js';
import { isSubtitleExtension, type ZipEntryLike } from './subtitle-content';

/** `Rar!\x1a\x07`: the start of the RAR 1.5-4.x (`\x00`) and RAR 5 (`\x01\x00`) signatures. */
const RAR_SIGNATURE = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]);

/** Whether the bytes are a RAR archive. */
export function isRarContent(content: Buffer): boolean {
	return (
		content.length >= RAR_SIGNATURE.length &&
		content.subarray(0, RAR_SIGNATURE.length).equals(RAR_SIGNATURE)
	);
}

/** Caps applied before anything is extracted. */
export interface RarLimits {
	maxEntries: number;
	maxUncompressedBytes: number;
}

let unrarWasm: Promise<ArrayBuffer> | null = null;

/** The unrar WebAssembly binary, decoded once from the inlined data URL. */
function loadUnrarWasm(): Promise<ArrayBuffer> {
	unrarWasm ??= import('node-unrar-js/esm/js/unrar.wasm?url&inline')
		.then(({ default: dataUrl }) => {
			const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
			const bytes = Buffer.from(base64, 'base64');
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		})
		.catch((error: unknown) => {
			// Do not cache a failed load: the next archive tries again.
			unrarWasm = null;
			throw error;
		});
	return unrarWasm;
}

/**
 * Read the subtitle entries of a RAR archive.
 *
 * The entry count and the total unpacked size are checked against `limits`
 * from the file headers, before anything is extracted. Only entries with a
 * subtitle extension are extracted; directories and other files are dropped.
 * Throws when the archive cannot be read (corrupt, encrypted) or breaks a cap.
 */
export async function readRarEntries(content: Buffer, limits: RarLimits): Promise<ZipEntryLike[]> {
	// A copy in a plain ArrayBuffer: the Buffer may sit in a shared pool.
	const data = new Uint8Array(content).buffer;
	const extractor = await createExtractorFromData({ data, wasmBinary: await loadUnrarWasm() });

	const headers = [...extractor.getFileList().fileHeaders];
	if (headers.length > limits.maxEntries) {
		throw new Error(
			`Subtitle rar archive has too many entries (${headers.length} > ${limits.maxEntries})`
		);
	}
	const totalUnpacked = headers.reduce((sum, header) => sum + header.unpSize, 0);
	if (totalUnpacked > limits.maxUncompressedBytes) {
		throw new Error(
			`Subtitle rar archive expands to ${Math.round(totalUnpacked / (1024 * 1024))} MB, above the ${Math.round(
				limits.maxUncompressedBytes / (1024 * 1024)
			)} MB cap`
		);
	}

	const wanted = headers
		.filter((header) => !header.flags.directory && isSubtitleExtension(extname(header.name)))
		.map((header) => header.name);
	if (wanted.length === 0) return [];

	const entries: ZipEntryLike[] = [];
	// The generator must be drained: extraction happens as it is iterated.
	for (const file of extractor.extract({ files: wanted }).files) {
		if (!file.extraction) continue;
		const data = Buffer.from(file.extraction);
		entries.push({
			entryName: file.fileHeader.name,
			isDirectory: false,
			getData: () => data
		});
	}
	return entries;
}
