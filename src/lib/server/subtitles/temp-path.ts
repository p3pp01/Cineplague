import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

/**
 * A temporary file next to `finalPath`, for an atomic write-then-rename.
 *
 * The name does not repeat the final name: a subtitle named after a long video
 * file fits the 255-byte limit of Linux filesystems, but the same name plus a
 * UUID suffix may not (ENAMETOOLONG on the temporary file only).
 */
export function siblingTempPath(finalPath: string, tag = 'tmp'): string {
	return join(dirname(finalPath), `.cinephage-${randomUUID()}.${tag}`);
}
