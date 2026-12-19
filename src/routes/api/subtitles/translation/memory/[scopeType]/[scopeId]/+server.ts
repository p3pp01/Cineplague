import type { RequestHandler } from './$types';
import { and, eq, inArray } from 'drizzle-orm';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { db } from '#lib/server/db/index.js';
import { episodes, movies, series } from '#lib/server/db/schema.js';
import { getLanguageProfileService } from '#lib/server/subtitles/services/LanguageProfileService.js';
import {
	memoryLanguageSchema,
	memoryLockSchema,
	memorySaveSchema
} from '#lib/server/subtitles/translation/service/api.js';
import {
	deleteMemoryEntry,
	listMemory,
	memoryLanguages,
	MemoryEntryExistsError,
	MemoryEntryNotFoundError,
	saveMemoryByUser,
	setMemoryLocked,
	type MemoryScope
} from '#lib/server/subtitles/translation/service/memory.js';

type ScopeType = MemoryScope['scopeType'];

/** The series or film, or null when the scope does not exist. */
function resolveScope(
	scopeType: string,
	scopeId: string
): { type: ScopeType; title: string } | null {
	if (scopeType === 'series') {
		const row = db.select({ title: series.title }).from(series).where(eq(series.id, scopeId)).get();
		return row ? { type: 'series', title: row.title } : null;
	}
	if (scopeType === 'movie') {
		const row = db.select({ title: movies.title }).from(movies).where(eq(movies.id, scopeId)).get();
		return row ? { type: 'movie', title: row.title } : null;
	}
	return null;
}

const notFound = () => Response.json({ error: 'Series or film not found' }, { status: 404 });

/**
 * GET /api/subtitles/translation/memory/[scopeType]/[scopeId]?language=it
 * The memory of a series or film in one target language, the languages that
 * have memory or are asked for by its subtitle profile, and labels for the
 * episodes that have a summary.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const { scopeType, scopeId } = event.params;
	const scope = resolveScope(scopeType, scopeId);
	if (!scope) return notFound();

	const effective = await getLanguageProfileService().getEffectiveSubtitleRequirements(
		scope.type === 'series' ? { seriesId: scopeId } : { movieId: scopeId }
	);
	// Jobs keep memory under the requirement's tag, as written in the profile.
	const wanted = (effective?.requirements ?? []).map((r) => r.tag);
	const languages = [...new Set([...memoryLanguages(scope.type, scopeId), ...wanted])].sort();

	const asked = event.url.searchParams.get('language');
	const parsed = asked ? memoryLanguageSchema.safeParse(asked) : null;
	if (parsed && !parsed.success) {
		return Response.json({ error: 'Invalid language' }, { status: 400 });
	}
	const language = parsed?.data ?? languages[0] ?? null;
	const entries = language
		? listMemory({ scopeType: scope.type, scopeId, targetLanguage: language })
		: [];

	const summaryIds = entries.filter((e) => e.kind === 'summary').map((e) => e.source);
	const episodeLabels = summaryIds.length
		? db
				.select({
					id: episodes.id,
					season: episodes.seasonNumber,
					episode: episodes.episodeNumber,
					title: episodes.title
				})
				.from(episodes)
				.where(and(eq(episodes.seriesId, scopeId), inArray(episodes.id, summaryIds)))
				.all()
		: [];

	return Response.json({
		success: true,
		scopeType: scope.type,
		scopeId,
		title: scope.title,
		languages: language && !languages.includes(language) ? [...languages, language] : languages,
		language,
		entries,
		episodes: episodeLabels
	});
};

/** POST: add or change an entry; the user's edit locks it. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const { scopeType, scopeId } = event.params;
	const scope = resolveScope(scopeType, scopeId);
	if (!scope) return notFound();
	const body = await parseBody(event.request, memorySaveSchema);

	if (body.entry.kind === 'summary') {
		if (scope.type !== 'series') {
			return Response.json({ error: 'Only series have episode summaries' }, { status: 400 });
		}
		const episode = db
			.select({ id: episodes.id })
			.from(episodes)
			.where(and(eq(episodes.id, body.entry.episodeId), eq(episodes.seriesId, scopeId)))
			.get();
		if (!episode) return Response.json({ error: 'Episode not found' }, { status: 404 });
	}

	try {
		const entry = saveMemoryByUser(
			{ scopeType: scope.type, scopeId, targetLanguage: body.language },
			body.entry,
			body.id
		);
		return Response.json({ success: true, entry });
	} catch (error) {
		if (error instanceof MemoryEntryNotFoundError) {
			return Response.json({ error: error.message }, { status: 404 });
		}
		if (error instanceof MemoryEntryExistsError) {
			return Response.json({ error: error.message }, { status: 409 });
		}
		throw error;
	}
};

/** PATCH: lock or unlock an entry. */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const { scopeType, scopeId } = event.params;
	const scope = resolveScope(scopeType, scopeId);
	if (!scope) return notFound();
	const body = await parseBody(event.request, memoryLockSchema);
	if (!setMemoryLocked(scope.type, scopeId, body.id, body.locked)) {
		return Response.json({ error: 'Memory entry not found' }, { status: 404 });
	}
	return Response.json({ success: true });
};

/** DELETE ?id=…: remove an entry. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const { scopeType, scopeId } = event.params;
	const scope = resolveScope(scopeType, scopeId);
	if (!scope) return notFound();
	const id = event.url.searchParams.get('id');
	if (!id) return Response.json({ error: 'id is required' }, { status: 400 });
	if (!deleteMemoryEntry(scope.type, scopeId, id)) {
		return Response.json({ error: 'Memory entry not found' }, { status: 404 });
	}
	return Response.json({ success: true });
};
