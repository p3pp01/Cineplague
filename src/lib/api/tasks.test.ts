import { describe, it, expect, vi, beforeEach } from 'vitest';

const client = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn(), apiPut: vi.fn() }));
vi.mock('./client.js', () => client);

const { cancelTask, CANCEL_TASK_TIMEOUT_MS } = await import('./tasks.js');

describe('cancelTask', () => {
	beforeEach(() => vi.clearAllMocks());

	it('posts to the cancel endpoint with a timeout signal', async () => {
		client.apiPost.mockResolvedValue({ success: true, message: 'ok' });

		await cancelTask('cutoffUnmet');

		expect(client.apiPost).toHaveBeenCalledTimes(1);
		const [url, body, options] = client.apiPost.mock.calls[0];
		expect(url).toBe('/api/tasks/cutoffUnmet/cancel');
		expect(body).toBeUndefined();
		expect(options.signal).toBeInstanceOf(AbortSignal);
		expect(CANCEL_TASK_TIMEOUT_MS).toBeGreaterThan(0);
	});

	it('turns a request that never got an answer into a readable error', async () => {
		client.apiPost.mockRejectedValue(new DOMException('signal timed out', 'TimeoutError'));

		await expect(cancelTask('cutoffUnmet')).rejects.toThrow(
			'The server did not answer the cancel request'
		);
	});

	it('passes server errors through unchanged', async () => {
		client.apiPost.mockRejectedValue(new Error("Task 'cutoffUnmet' is not running"));

		await expect(cancelTask('cutoffUnmet')).rejects.toThrow("Task 'cutoffUnmet' is not running");
	});

	it('really aborts a request that hangs past the timeout', async () => {
		client.apiPost.mockImplementation(
			(_url: string, _body: unknown, { signal }: { signal: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason));
				})
		);

		await expect(cancelTask('cutoffUnmet', 20)).rejects.toThrow(
			'The server did not answer the cancel request'
		);
	});
});
