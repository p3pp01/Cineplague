/**
 * Legal notices shown in the interface (GPL-3.0 section 5(d), "Appropriate
 * Legal Notices"): copyright, license, no warranty and where to get the source.
 * Copyright lines and URLs are not translated; the surrounding text is, in
 * the `legal_*` messages. Keep them in step with README.md § License.
 */

import { GITHUB_REPO_URL } from '#lib/shared/bug-report.js';

export const LEGAL_COPYRIGHT_LINES = [
	'Copyright (C) 2025-2026 Cinephage Contributors',
	'Modifications Copyright (C) 2026 p3pp01'
] as const;

export const LEGAL_SOURCE_URL = GITHUB_REPO_URL;
export const LEGAL_LICENSE_URL = `${GITHUB_REPO_URL}/blob/main/LICENSE`;
export const LEGAL_NOTICES_URL = `${GITHUB_REPO_URL}/blob/main/THIRD-PARTY-NOTICES.md`;
export const LEGAL_UPSTREAM_URL = 'https://github.com/Cinephage/Cinephage';
export const LEGAL_TMDB_URL = 'https://www.themoviedb.org/';
/** TMDB's own "primary short" logo, unmodified, from themoviedb.org/about/logos-attribution. */
export const LEGAL_TMDB_LOGO_PATH = '/attribution/tmdb.svg';
