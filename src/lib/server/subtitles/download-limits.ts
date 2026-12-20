/**
 * Size limits for subtitle downloads and archives.
 *
 * Hostile or misbehaving providers must not be able to exhaust memory:
 * subtitles are tiny, so anything beyond these caps is rejected. Providers
 * read their HTTP bodies through `readSubtitleResponse` and unpack ZIPs inside
 * these limits, so the checks run before anything is inflated, not after.
 */
export const MAX_SUBTITLE_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB (multi-sub archives)
export const MAX_SUBTITLE_ARCHIVE_ENTRIES = 200;
export const MAX_SUBTITLE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB

const MB = 1024 * 1024;

function tooLarge(maxBytes: number): Error {
	return new Error(`Subtitle download exceeds the ${Math.round(maxBytes / MB)} MB limit`);
}

type ReadableResponse = Pick<Response, 'arrayBuffer'> & {
	body?: ReadableStream<Uint8Array> | null;
	headers?: Pick<Headers, 'get'>;
};

/**
 * Read a provider response into a Buffer, refusing bodies above `maxBytes`.
 * A declared Content-Length over the cap is refused before reading; otherwise
 * the stream is counted as it arrives and cancelled once it passes the cap.
 */
export async function readSubtitleResponse(
	response: ReadableResponse,
	maxBytes = MAX_SUBTITLE_DOWNLOAD_BYTES
): Promise<Buffer> {
	const declared = Number(response.headers?.get('content-length') ?? Number.NaN);
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw tooLarge(maxBytes);
	}

	if (!response.body) {
		// Bodiless responses (and minimal test doubles) only offer arrayBuffer().
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.length > maxBytes) throw tooLarge(maxBytes);
		return buffer;
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw tooLarge(maxBytes);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total);
}
