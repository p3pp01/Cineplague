/**
 * The terminal message once the import budget is spent. It keeps the last
 * reason still on the row: "Import failed after 11 attempts" alone tells the
 * user nothing about what to fix.
 */
export function maxAttemptsMessage(attempts: number, lastError: string | null | undefined): string {
	const base = `Import failed after ${attempts} attempts`;
	const reason = lastError?.trim();
	if (!reason || reason.startsWith('Import failed after ')) return base;
	return `${base}: ${reason}`;
}

/**
 * Error codes that describe this machine, not the release: a name the
 * filesystem rejects, a full or read-only disk, missing permissions, I/O or
 * descriptor exhaustion. Any release would fail the same way, so such a
 * failure must not blocklist the release it happened to hit.
 */
const LOCAL_FILESYSTEM_ERROR =
	/\b(ENAMETOOLONG|ENOSPC|EDQUOT|EROFS|EACCES|EPERM|EIO|EMFILE|ENFILE)\b/;

export function isLocalFilesystemError(message: string | null | undefined): boolean {
	return !!message && LOCAL_FILESYSTEM_ERROR.test(message);
}
