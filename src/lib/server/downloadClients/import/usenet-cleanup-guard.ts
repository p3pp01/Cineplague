/**
 * Safety checks before deleting a usenet download's source after import.
 *
 * The path comes from the download client (SABnzbd `storage`, NZBGet
 * `DestDir`) after path mapping, so a compromised or misconfigured client
 * decides what gets deleted. A recursive delete is only allowed for a path
 * that is plainly one download's own folder: inside the client's download
 * folders when those are configured, never a folder shared by many downloads,
 * never overlapping a library root folder, never in a protected tree.
 */
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface UsenetCleanupScope {
	/**
	 * The client's local download and temp folders. When any is set, the
	 * source must sit strictly inside one of them.
	 */
	clientRoots: string[];
	/** Folders shared by many downloads (client roots, category folders): never deleted themselves. */
	sharedRoots: string[];
	/** Library root folders: the source may not be one, sit inside one, or contain one. */
	libraryRoots: string[];
	/** Protected-tree check: path-guard's `isPathAllowed` in production. */
	isAllowed: (path: string) => Promise<boolean>;
}

/** A download's folder sits at least this deep, e.g. /data/usenet/complete/<name>. */
const MIN_SOURCE_DEPTH = 4;

async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		return resolve(path);
	}
}

function isWithin(path: string, scope: string): boolean {
	const rel = relative(scope, path);
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isStrictlyWithin(path: string, scope: string): boolean {
	return path !== scope && isWithin(path, scope);
}

/**
 * Why `sourcePath` must not be deleted, or null when it may be. Resolves
 * symlinks so a link cannot point the delete somewhere else; the caller
 * should delete the returned `realPath`.
 */
export async function checkUsenetSourceDeletable(
	sourcePath: string,
	scope: UsenetCleanupScope
): Promise<{ refusal: string; realPath?: undefined } | { refusal: null; realPath: string }> {
	const depth = resolve(sourcePath).split(sep).filter(Boolean).length;
	if (depth < MIN_SOURCE_DEPTH) return { refusal: 'path looks like a base directory' };

	const info = await lstat(sourcePath);
	if (info.isSymbolicLink()) return { refusal: 'source is a symbolic link' };

	const realPath = await realpath(sourcePath);

	const sharedRoots = await Promise.all(scope.sharedRoots.map(canonical));
	if (sharedRoots.includes(realPath)) {
		return { refusal: 'source is a download folder shared by other downloads' };
	}

	const clientRoots = await Promise.all(scope.clientRoots.map(canonical));
	if (clientRoots.length > 0 && !clientRoots.some((root) => isStrictlyWithin(realPath, root))) {
		return { refusal: "source is outside the download client's folders" };
	}

	const libraryRoots = await Promise.all(scope.libraryRoots.map(canonical));
	if (libraryRoots.some((root) => isWithin(realPath, root) || isWithin(root, realPath))) {
		return { refusal: 'source overlaps a library root folder' };
	}

	if (!(await scope.isAllowed(realPath))) {
		return { refusal: 'source is in a protected system or app folder' };
	}

	return { refusal: null, realPath };
}
