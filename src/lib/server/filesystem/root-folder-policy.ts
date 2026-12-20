import { realpath } from 'node:fs/promises';
import { isAbsolute, parse, relative, resolve } from 'node:path';

/**
 * Folders a library root folder may never be, or sit inside.
 *
 * A root folder is an escape hatch of the path guard: it and everything below
 * it become browsable, importable and writable by the library. Registering `/`,
 * the app's data directory or an OS tree would hand all of that to the
 * library. Media mounts such as /data, /mnt, /media, /srv, /home, /opt, /var
 * and /tmp stay allowed.
 */
const ROOT_FOLDER_FORBIDDEN = [
	'/app',
	'/config',
	'/proc',
	'/sys',
	'/dev',
	'/etc',
	'/boot',
	'/bin',
	'/sbin',
	'/lib',
	'/lib32',
	'/lib64',
	'/usr',
	'/root',
	'/run'
];

async function canonical(path: string): Promise<string> {
	const absolute = resolve(path);
	try {
		return await realpath(absolute);
	} catch {
		return absolute;
	}
}

function isSameOrInside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Why a folder cannot be a root folder, or null when it can. */
export async function rootFolderPathProblem(
	folderPath: string,
	dataDir: string = process.env.DATA_DIR || 'data'
): Promise<string | null> {
	const dir = await canonical(folderPath);
	if (dir === parse(dir).root) return 'A root folder cannot be the filesystem root';

	const data = await canonical(dataDir);
	if (isSameOrInside(dir, data) || isSameOrInside(data, dir)) {
		return 'A root folder cannot be or contain the Cinephage data directory';
	}

	for (const forbidden of ROOT_FOLDER_FORBIDDEN) {
		if (isSameOrInside(dir, await canonical(forbidden))) {
			return `A root folder cannot be inside ${forbidden}`;
		}
	}
	return null;
}
