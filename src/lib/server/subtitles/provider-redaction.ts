/**
 * Redaction for subtitle provider API responses.
 *
 * `rowToConfig` decrypts the stored credential columns before returning, so
 * every route that serialises a provider must redact - GET, POST and PUT
 * alike. The single-provider GET previously spread `...provider`, which
 * returned the decrypted `settings` object (where definition keys like
 * `token` live) even though the top-level fields were redacted.
 */

const REDACTED = '[REDACTED]';

export interface SubtitleProviderLike {
	apiKey?: string | null;
	username?: string | null;
	password?: string | null;
	settings?: Record<string, unknown> | null;
}

function isSecretSettingKey(key: string): boolean {
	const lower = key.toLowerCase();
	return (
		lower.includes('key') ||
		lower.includes('password') ||
		lower.includes('secret') ||
		lower.includes('token')
	);
}

/** Redact a settings object's secret-looking values. */
export function redactProviderSettings(
	settings: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
	if (!settings) return null;
	return Object.fromEntries(
		Object.entries(settings).map(([key, value]) => [
			key,
			isSecretSettingKey(key) ? (value ? REDACTED : null) : value
		])
	);
}

/** Query parameter names whose values are credentials. */
const SECRET_QUERY_PARAM_RE =
	/^(?:api[_-]?key|key|token|access[_-]?token|auth|password|passwd|secret|sig|signature)$/i;

/**
 * Redact credential query parameters in a stored provider subtitle id.
 *
 * Some providers hand back download URLs as ids, and SubDL appended the
 * account's `api_key` to them: rows saved before that was stripped still
 * carry it in `subtitle_history` and `subtitle_blacklist`, which the API
 * lists. The value is replaced, the parameter name stays, so a redacted id
 * is still recognisable.
 */
export function redactProviderSubtitleId<T extends string | null | undefined>(id: T): T {
	if (typeof id !== 'string') return id;
	const queryStart = id.indexOf('?');
	if (queryStart === -1) return id;
	const hashStart = id.indexOf('#', queryStart);
	const end = hashStart === -1 ? id.length : hashStart;
	const query = id
		.slice(queryStart + 1, end)
		.split('&')
		.map((part) => {
			const eq = part.indexOf('=');
			const name = eq === -1 ? part : part.slice(0, eq);
			let decoded = name;
			try {
				decoded = decodeURIComponent(name);
			} catch {
				// Keep the raw name.
			}
			return eq !== -1 && SECRET_QUERY_PARAM_RE.test(decoded) ? `${name}=${REDACTED}` : part;
		})
		.join('&');
	return (id.slice(0, queryStart + 1) + query + id.slice(end)) as T;
}

/** Redact a provider for an API response. */
export function redactSubtitleProvider<T extends SubtitleProviderLike>(provider: T): T {
	return {
		...provider,
		apiKey: provider.apiKey ? REDACTED : null,
		password: provider.password ? REDACTED : null,
		settings: redactProviderSettings(provider.settings)
	};
}
