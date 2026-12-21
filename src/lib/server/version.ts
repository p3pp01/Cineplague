import { PLACEHOLDER_PACKAGE_VERSION } from '#lib/version.js';

function readVersion(value: string | undefined | null): string | null {
	const normalized = value?.trim();
	if (!normalized) return null;
	if (normalized === PLACEHOLDER_PACKAGE_VERSION) return null;
	return normalized;
}

export function resolveAppVersion(): string {
	return (
		readVersion(process.env.APP_VERSION) ??
		readVersion(process.env.npm_package_version) ??
		'dev-local'
	);
}

declare const __CINEPLAGUE_BUILD_COMMIT__: string | undefined;

const BUILD_COMMIT =
	typeof __CINEPLAGUE_BUILD_COMMIT__ === 'string' ? __CINEPLAGUE_BUILD_COMMIT__ : '';

/**
 * Short git commit of the running code. The build's own commit
 * (APP_BUILD_COMMIT at build time) comes first: a build deployed onto an
 * older image runs newer code than the image's APP_COMMIT (VCS_REF build
 * arg in the Docker runtime stage), which is the fallback. Unknown for
 * non-container dev runs.
 */
export function resolveAppCommit(buildCommit: string = BUILD_COMMIT): string {
	return readVersion(buildCommit) ?? readVersion(process.env.APP_COMMIT) ?? 'unknown';
}
