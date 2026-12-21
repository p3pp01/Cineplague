// @vitest-environment jsdom
/**
 * The cancel button of a running task (table row on desktop, card on mobile).
 * A cancel that fails, or never gets an answer, used to leave the button
 * disabled with a spinner for as long as the task kept running - hours for
 * cutoffUnmet - with no way to try again.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import type { UnifiedTask } from '#lib/server/tasks/UnifiedTaskRegistry.js';

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toasts }));
vi.mock('#lib/api/tasks.js', () => ({ setTaskInterval: vi.fn() }));

const { default: TaskTableRow } = await import('./TaskTableRow.svelte');
const { default: TaskCard } = await import('./TaskCard.svelte');

const runningTask: UnifiedTask = {
	id: 'cutoffUnmet',
	name: 'Cutoff Unmet Search',
	description: 'Search for upgrades',
	category: 'scheduled',
	runEndpoint: '/api/search/cutoff-unmet',
	defaultIntervalHours: 24,
	lastRunTime: null,
	nextRunTime: null,
	intervalHours: 24,
	isRunning: true,
	enabled: true
};

function renderRow(onCancelTask: (taskId: string) => Promise<void>) {
	const table = document.createElement('table');
	const tbody = document.createElement('tbody');
	table.appendChild(tbody);
	document.body.appendChild(table);
	render(TaskTableRow, {
		target: tbody,
		props: {
			task: runningTask,
			now: Date.now(),
			history: [],
			onRunTask: vi.fn(),
			onCancelTask,
			onShowHistory: vi.fn()
		}
	});
	return screen.getByTitle('Cancel') as HTMLButtonElement;
}

function renderCard(onCancelTask: (taskId: string) => Promise<void>) {
	render(TaskCard, {
		props: {
			task: runningTask,
			now: Date.now(),
			history: [],
			onRunTask: vi.fn(),
			onCancelTask,
			onShowHistory: vi.fn()
		}
	});
	return screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
}

describe.each([
	['table row', renderRow],
	['card', renderCard]
])('cancel button (%s)', (_label, renderButton) => {
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => {
		cleanup();
		document.body.innerHTML = '';
	});

	it('sends the cancel for the task and stays busy while it is accepted', async () => {
		const onCancelTask = vi.fn().mockResolvedValue(undefined);
		const button = renderButton(onCancelTask);

		await fireEvent.click(button);

		expect(onCancelTask).toHaveBeenCalledWith('cutoffUnmet');
		// Accepted: the spinner stays until the task:cancelled event arrives.
		await waitFor(() => expect(button.disabled).toBe(true));
		expect(toasts.error).not.toHaveBeenCalled();
	});

	it('shows the error and re-enables the button when the cancel fails', async () => {
		const onCancelTask = vi
			.fn()
			.mockRejectedValueOnce(new Error('The server did not answer the cancel request.'))
			.mockResolvedValueOnce(undefined);
		const button = renderButton(onCancelTask);

		await fireEvent.click(button);

		await waitFor(() =>
			expect(toasts.error).toHaveBeenCalledWith('The server did not answer the cancel request.')
		);
		await waitFor(() => expect(button.disabled).toBe(false));

		// A second attempt goes out.
		await fireEvent.click(button);
		expect(onCancelTask).toHaveBeenCalledTimes(2);
	});
});
