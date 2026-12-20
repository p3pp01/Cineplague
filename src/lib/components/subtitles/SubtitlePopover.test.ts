// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/svelte';
import SubtitlePopover from './SubtitlePopover.svelte';

const subtitles = [
	{ id: 'sub-fr', language: 'fr', syncOffset: 0 },
	{ id: 'sub-it', language: 'it', syncOffset: 0, origin: 'ai_translation' }
];

describe('SubtitlePopover', () => {
	afterEach(() => cleanup());

	// The popover is a daisyUI dropdown that stays open only while focus is
	// inside it: if the focused delete button left the DOM, the popover would
	// close before the second click could confirm.
	it('keeps the same focused button between delete and confirm', async () => {
		const onDelete = vi.fn();
		render(SubtitlePopover, { props: { subtitles, hasFile: true, onDelete } });

		const button = screen.getAllByRole('button', { name: 'Delete subtitle' })[1];
		button.focus();
		await fireEvent.click(button);

		expect(button.isConnected).toBe(true);
		expect(document.activeElement).toBe(button);
		expect(button.textContent).toContain('Confirm');
		expect(onDelete).not.toHaveBeenCalled();

		await fireEvent.click(button);
		expect(onDelete).toHaveBeenCalledWith('sub-it');
	});

	it('moves focus to the panel before the deleted row goes away', async () => {
		const onDelete = vi.fn();
		render(SubtitlePopover, { props: { subtitles, hasFile: true, onDelete } });

		const button = screen.getAllByRole('button', { name: 'Delete subtitle' })[0];
		await fireEvent.click(button);
		await fireEvent.click(button);

		expect(onDelete).toHaveBeenCalledWith('sub-fr');
		expect(document.activeElement).toBe(screen.getByRole('dialog'));
	});

	it('moves focus to the panel before a re-sync disables its button', async () => {
		const onSync = vi.fn();
		render(SubtitlePopover, { props: { subtitles, hasFile: true, onSync } });

		await fireEvent.click(screen.getAllByRole('button', { name: 'Re-sync subtitle' })[0]);

		expect(onSync).toHaveBeenCalledWith('sub-fr');
		expect(document.activeElement).toBe(screen.getByRole('dialog'));
	});
});
