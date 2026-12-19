/**
 * Rows of "Compare models": one per test, plus the translated files of each
 * model and title. Only the comparison runner writes progress and results.
 */

import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	subtitleTranslationComparisonOutputs,
	subtitleTranslationComparisons
} from '#lib/server/db/schema.js';
import type {
	ComparisonListItem,
	ComparisonProgress,
	ComparisonResults,
	ComparisonSettings,
	ComparisonStatus,
	ComparisonView
} from '#lib/shared/subtitle-translation-compare.js';
import type { ComparedUnit } from './scoring.js';

export type ComparisonRow = typeof subtitleTranslationComparisons.$inferSelect;

export const FINISHED_COMPARISON_STATUSES: ComparisonStatus[] = [
	'completed',
	'failed',
	'cancelled'
];

export function initialComparisonProgress(settings: ComparisonSettings): ComparisonProgress {
	return {
		phase: 'queued',
		runsDone: 0,
		runsTotal: settings.contestants.length * settings.titles.length,
		judgeBatchesDone: 0,
		judgeBatchesTotal: 0,
		current: []
	};
}

export function comparisonView(row: ComparisonRow): ComparisonView {
	return {
		id: row.id,
		status: row.status as ComparisonStatus,
		settings: row.settings,
		progress: row.progress ?? initialComparisonProgress(row.settings),
		results: row.results ?? null,
		estimatedCostUsd: row.estimatedCostUsd,
		costUsd: row.costUsd,
		error: row.error,
		createdAt: row.createdAt,
		startedAt: row.startedAt,
		completedAt: row.completedAt
	};
}

export function comparisonListItem(row: ComparisonRow): ComparisonListItem {
	const { results, ...view } = comparisonView(row);
	return { ...view, summary: results?.summary ?? [] };
}

export type ComparisonCancelResult = 'cancelled' | 'cancel_requested' | 'finished' | 'not_found';

export class ComparisonStore {
	constructor(private readonly now: () => Date = () => new Date()) {}

	private stamp(): string {
		return this.now().toISOString();
	}

	create(settings: ComparisonSettings, estimatedCostUsd: number | null): ComparisonRow {
		const at = this.stamp();
		return db
			.insert(subtitleTranslationComparisons)
			.values({
				status: 'queued',
				settings,
				progress: initialComparisonProgress(settings),
				estimatedCostUsd,
				costUsd: 0,
				createdAt: at,
				updatedAt: at
			})
			.returning()
			.get();
	}

	get(id: string): ComparisonRow | null {
		return (
			db
				.select()
				.from(subtitleTranslationComparisons)
				.where(eq(subtitleTranslationComparisons.id, id))
				.get() ?? null
		);
	}

	list(limit = 50): ComparisonRow[] {
		return db
			.select()
			.from(subtitleTranslationComparisons)
			.orderBy(desc(subtitleTranslationComparisons.createdAt))
			.limit(limit)
			.all();
	}

	/** Take the oldest queued test and mark it running; null when none waits. */
	claimNext(): ComparisonRow | null {
		return db.transaction((tx) => {
			const next = tx
				.select({ id: subtitleTranslationComparisons.id })
				.from(subtitleTranslationComparisons)
				.where(eq(subtitleTranslationComparisons.status, 'queued'))
				.orderBy(asc(subtitleTranslationComparisons.createdAt))
				.limit(1)
				.get();
			if (!next) return null;
			const at = this.stamp();
			return (
				tx
					.update(subtitleTranslationComparisons)
					.set({ status: 'running', startedAt: at, updatedAt: at })
					.where(
						and(
							eq(subtitleTranslationComparisons.id, next.id),
							eq(subtitleTranslationComparisons.status, 'queued')
						)
					)
					.returning()
					.get() ?? null
			);
		});
	}

	setProgress(id: string, progress: ComparisonProgress): void {
		db.update(subtitleTranslationComparisons)
			.set({ progress, updatedAt: this.stamp() })
			.where(eq(subtitleTranslationComparisons.id, id))
			.run();
	}

	/** Add the cost of one call; returns the new total. */
	addCost(id: string, usd: number): number {
		const row = db
			.update(subtitleTranslationComparisons)
			.set({
				costUsd: sql`${subtitleTranslationComparisons.costUsd} + ${usd}`,
				updatedAt: this.stamp()
			})
			.where(eq(subtitleTranslationComparisons.id, id))
			.returning({ costUsd: subtitleTranslationComparisons.costUsd })
			.get();
		return row?.costUsd ?? 0;
	}

	isCancelRequested(id: string): boolean {
		return Boolean(
			db
				.select({ c: subtitleTranslationComparisons.cancelRequested })
				.from(subtitleTranslationComparisons)
				.where(eq(subtitleTranslationComparisons.id, id))
				.get()?.c
		);
	}

	requestCancel(id: string): ComparisonCancelResult {
		const row = this.get(id);
		if (!row) return 'not_found';
		if (FINISHED_COMPARISON_STATUSES.includes(row.status as ComparisonStatus)) return 'finished';
		if (row.status === 'queued') {
			this.finish(id, 'cancelled', { error: 'Cancelled before it started' });
			return 'cancelled';
		}
		db.update(subtitleTranslationComparisons)
			.set({ cancelRequested: true, updatedAt: this.stamp() })
			.where(eq(subtitleTranslationComparisons.id, id))
			.run();
		return 'cancel_requested';
	}

	finish(
		id: string,
		status: Extract<ComparisonStatus, 'completed' | 'failed' | 'cancelled'>,
		data: {
			results?: ComparisonResults | null;
			error?: string | null;
			progress?: ComparisonProgress;
		}
	): void {
		const at = this.stamp();
		const patch: Partial<ComparisonRow> = {
			status,
			completedAt: at,
			updatedAt: at,
			error: data.error ?? null
		};
		if (data.results !== undefined) patch.results = data.results;
		if (data.progress) patch.progress = data.progress;
		db.update(subtitleTranslationComparisons)
			.set(patch)
			.where(eq(subtitleTranslationComparisons.id, id))
			.run();
	}

	/** After a restart: a test that was running cannot resume (its calls are not cached). */
	recoverInterrupted(): number {
		const at = this.stamp();
		const result = db
			.update(subtitleTranslationComparisons)
			.set({
				status: 'failed',
				error: 'Interrupted by a restart',
				completedAt: at,
				updatedAt: at
			})
			.where(eq(subtitleTranslationComparisons.status, 'running'))
			.run();
		return result.changes;
	}

	delete(id: string): boolean {
		return (
			db
				.delete(subtitleTranslationComparisons)
				.where(eq(subtitleTranslationComparisons.id, id))
				.run().changes > 0
		);
	}

	saveOutput(input: {
		comparisonId: string;
		contestant: string;
		title: string;
		format: string;
		output: string | null;
		units: ComparedUnit[];
	}): string {
		const row = db
			.insert(subtitleTranslationComparisonOutputs)
			.values({ ...input, createdAt: this.stamp() })
			.onConflictDoUpdate({
				target: [
					subtitleTranslationComparisonOutputs.comparisonId,
					subtitleTranslationComparisonOutputs.contestant,
					subtitleTranslationComparisonOutputs.title
				],
				set: { format: input.format, output: input.output, units: input.units }
			})
			.returning({ id: subtitleTranslationComparisonOutputs.id })
			.get();
		return row.id;
	}

	getOutput(comparisonId: string, outputId: string) {
		return (
			db
				.select()
				.from(subtitleTranslationComparisonOutputs)
				.where(
					and(
						eq(subtitleTranslationComparisonOutputs.comparisonId, comparisonId),
						eq(subtitleTranslationComparisonOutputs.id, outputId)
					)
				)
				.get() ?? null
		);
	}
}

export const comparisonStore = new ComparisonStore();
