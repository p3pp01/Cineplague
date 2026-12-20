import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openTranslationJobsStream } from './translation-jobs-stream.js';

class FakeEventSource {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 2;
	static instances: FakeEventSource[] = [];

	readyState = FakeEventSource.CONNECTING;
	closed = false;
	private listeners = new Map<string, ((event: Event) => void)[]>();

	constructor(public url: string) {
		FakeEventSource.instances.push(this);
	}

	addEventListener(type: string, listener: (event: Event) => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	close() {
		this.closed = true;
		this.readyState = FakeEventSource.CLOSED;
	}

	emit(type: string, data?: unknown) {
		const event = Object.assign(new Event(type), { data: JSON.stringify(data) });
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}

	/** An error response: the browser gives up on this source. */
	fail() {
		this.readyState = FakeEventSource.CLOSED;
		this.emit('error');
	}
}

const latest = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];

describe('openTranslationJobsStream', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		FakeEventSource.instances = [];
		vi.stubGlobal('EventSource', FakeEventSource);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('passes each jobs message on', () => {
		const onJobs = vi.fn();
		const close = openTranslationJobsStream(onJobs);

		latest().emit('jobs', [{ id: 'job-1' }]);

		expect(latest().url).toContain('/api/subtitles/translation/jobs/events');
		expect(onJobs).toHaveBeenCalledWith([{ id: 'job-1' }]);
		close();
	});

	it('reopens the stream after an error response, with a growing delay', () => {
		const close = openTranslationJobsStream(vi.fn());

		latest().fail();
		expect(FakeEventSource.instances).toHaveLength(1);
		vi.advanceTimersByTime(1_000);
		expect(FakeEventSource.instances).toHaveLength(2);

		latest().fail();
		vi.advanceTimersByTime(1_000);
		expect(FakeEventSource.instances).toHaveLength(2);
		vi.advanceTimersByTime(1_000);
		expect(FakeEventSource.instances).toHaveLength(3);
		close();
	});

	it('resets the delay once a message arrives', () => {
		const close = openTranslationJobsStream(vi.fn());

		latest().fail();
		vi.advanceTimersByTime(1_000);
		latest().emit('jobs', []);
		latest().fail();
		vi.advanceTimersByTime(1_000);

		expect(FakeEventSource.instances).toHaveLength(3);
		close();
	});

	it('leaves a dropped connection the browser is retrying alone', () => {
		const close = openTranslationJobsStream(vi.fn());

		latest().emit('error');
		vi.advanceTimersByTime(5_000);

		expect(FakeEventSource.instances).toHaveLength(1);
		expect(latest().closed).toBe(false);
		close();
	});

	it('reopens a stream that stays silent for 20 s', () => {
		const close = openTranslationJobsStream(vi.fn());
		const first = latest();

		vi.advanceTimersByTime(15_000);
		first.emit('jobs', []);
		vi.advanceTimersByTime(15_000);
		expect(FakeEventSource.instances).toHaveLength(1);

		vi.advanceTimersByTime(5_000 + 1_000);
		expect(first.closed).toBe(true);
		expect(FakeEventSource.instances).toHaveLength(2);
		close();
	});

	it('ignores messages from a replaced source and stops for good when closed', () => {
		const onJobs = vi.fn();
		const close = openTranslationJobsStream(onJobs);
		const first = latest();

		first.fail();
		vi.advanceTimersByTime(1_000);
		first.emit('jobs', [{ id: 'stale' }]);
		expect(onJobs).not.toHaveBeenCalled();

		close();
		expect(latest().closed).toBe(true);
		vi.advanceTimersByTime(60_000);
		expect(FakeEventSource.instances).toHaveLength(2);
	});
});
