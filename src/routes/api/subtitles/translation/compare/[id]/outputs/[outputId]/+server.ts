import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { comparisonStore } from '#lib/server/subtitles/translation/compare/store.js';

function safeName(text: string): string {
	return (
		text
			.replace(/[^\p{L}\p{N}._ -]+/gu, '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 120) || 'subtitle'
	);
}

/** GET /api/subtitles/translation/compare/[id]/outputs/[outputId]: download a test translation. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const row = comparisonStore.get(event.params.id);
	const output = row ? comparisonStore.getOutput(row.id, event.params.outputId) : null;
	if (!row || !output || output.output === null) {
		return Response.json({ error: 'File not found' }, { status: 404 });
	}
	const title = row.settings.titles.find((t) => t.key === output.title);
	const model = row.settings.contestants.find((c) => c.key === output.contestant);
	const name = `${safeName(title?.label ?? output.title)}.${safeName(model?.model ?? output.contestant)}.${row.settings.targetLanguage}.${output.format}`;
	return new Response(output.output, {
		headers: {
			'Content-Type': 'text/plain; charset=utf-8',
			'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
		}
	});
};
