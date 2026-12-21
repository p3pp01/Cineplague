/**
 * Cancelling a task marks its history row 'cancelled' and aborts its signal.
 * The task code may still reach its own completeTask()/failTask() call after
 * that (it stops at the next checkpoint, not instantly): those must not turn
 * the cancelled run back into 'completed' or 'failed'.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDatabase } from '../../../test/db-helper';
import { taskHistory } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { getTaskHistoryService } = await import('./TaskHistoryService');

function row(id: string) {
	return testDb.db.select().from(taskHistory).where(eq(taskHistory.id, id)).get();
}

describe('TaskHistoryService.cancelTask', () => {
	beforeEach(async () => {
		const service = getTaskHistoryService();
		// Drop any run a previous test left registered in the singleton.
		await service.cancelTask('cutoffUnmet');
		testDb.db.delete(taskHistory).run();
	});

	it('aborts the run, marks it cancelled and frees the task', async () => {
		const service = getTaskHistoryService();
		const ctx = await service.createExecutionContext('cutoffUnmet');

		expect(await service.cancelTask('cutoffUnmet')).toBe(true);

		expect(ctx.abortSignal.aborted).toBe(true);
		expect(() => ctx.checkCancelled()).toThrow();
		expect(row(ctx.historyId)?.status).toBe('cancelled');
		expect(row(ctx.historyId)?.completedAt).toBeTruthy();
		expect(service.isTaskRunning('cutoffUnmet')).toBe(false);
		expect(await service.cancelTask('cutoffUnmet')).toBe(false);
	});

	it('keeps a cancelled run cancelled when the task completes afterwards', async () => {
		const service = getTaskHistoryService();
		const ctx = await service.createExecutionContext('cutoffUnmet');
		await service.cancelTask('cutoffUnmet');

		await service.completeTask(ctx.historyId, { itemsProcessed: 3 });

		expect(row(ctx.historyId)?.status).toBe('cancelled');
		expect(row(ctx.historyId)?.results).toBeNull();
	});

	it('keeps a cancelled run cancelled when the task fails afterwards', async () => {
		const service = getTaskHistoryService();
		const ctx = await service.createExecutionContext('cutoffUnmet');
		await service.cancelTask('cutoffUnmet');

		await service.failTask(ctx.historyId, ['boom']);

		expect(row(ctx.historyId)?.status).toBe('cancelled');
		expect(row(ctx.historyId)?.errors).toBeNull();
	});

	it('still completes a run that was not cancelled', async () => {
		const service = getTaskHistoryService();
		const ctx = await service.createExecutionContext('cutoffUnmet');

		await service.completeTask(ctx.historyId, { itemsProcessed: 1 });

		expect(row(ctx.historyId)?.status).toBe('completed');
		expect(service.isTaskRunning('cutoffUnmet')).toBe(false);
	});
});
