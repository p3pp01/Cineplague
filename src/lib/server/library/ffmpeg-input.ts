/**
 * Protocols ffmpeg and ffprobe may open for one input.
 *
 * Without a whitelist a media file can steer them elsewhere: an HLS playlist
 * or a concat list saved as movie.mkv names http:// or tcp:// URLs, and ffmpeg
 * fetches them from the server's network. A local file only needs `file` (and
 * `pipe`); a .strm stream, already checked against the trusted hosts, needs
 * HTTP and TLS.
 */
const LOCAL_PROTOCOLS = 'file,pipe';
const STREAM_PROTOCOLS = 'http,https,tcp,tls,crypto,data';

/** `-protocol_whitelist` for `input`; place it before `-i` (or the ffprobe input). */
export function inputProtocolArgs(input: string): string[] {
	const isStream = /^https?:\/\//i.test(input);
	return ['-protocol_whitelist', isStream ? STREAM_PROTOCOLS : LOCAL_PROTOCOLS];
}
