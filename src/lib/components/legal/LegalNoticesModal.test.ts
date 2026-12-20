// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import LegalNoticesModal from './LegalNoticesModal.svelte';
import {
	LEGAL_COPYRIGHT_LINES,
	LEGAL_LICENSE_URL,
	LEGAL_SOURCE_URL,
	LEGAL_TMDB_LOGO_PATH
} from '#lib/legal.js';

describe('LegalNoticesModal', () => {
	afterEach(() => cleanup());

	it('shows the copyright, license, warranty and TMDB notices with the version', () => {
		const { getByText } = render(LegalNoticesModal, {
			props: { open: true, onClose: () => {}, version: 'e1af3961' }
		});

		for (const line of LEGAL_COPYRIGHT_LINES) expect(getByText(line)).toBeTruthy();
		expect(getByText(/GNU General Public License as published/)).toBeTruthy();
		expect(getByText(/WITHOUT ANY WARRANTY/)).toBeTruthy();
		expect(getByText(/not endorsed or certified by TMDB/)).toBeTruthy();
		expect(getByText(/e1af3961/)).toBeTruthy();
	});

	it('shows the TMDB logo next to the attribution', () => {
		const { getByAltText } = render(LegalNoticesModal, {
			props: { open: true, onClose: () => {} }
		});
		expect(getByAltText('TMDB').getAttribute('src')).toContain(LEGAL_TMDB_LOGO_PATH);
	});

	it('links the license and the source of this fork', () => {
		const { container } = render(LegalNoticesModal, { props: { open: true, onClose: () => {} } });
		const hrefs = [...container.ownerDocument.querySelectorAll('a')].map((a) => a.href);

		expect(hrefs).toContain(LEGAL_LICENSE_URL);
		expect(hrefs).toContain(LEGAL_SOURCE_URL);
		expect(LEGAL_SOURCE_URL).toBe('https://github.com/p3pp01/Cineplague');
	});

	it('renders nothing while closed and closes from the header button', async () => {
		const onClose = vi.fn();
		const closed = render(LegalNoticesModal, { props: { open: false, onClose } });
		expect(closed.queryByText(LEGAL_COPYRIGHT_LINES[0])).toBeNull();
		cleanup();

		const { getAllByRole } = render(LegalNoticesModal, { props: { open: true, onClose } });
		const closeButton = getAllByRole('button').find((b) => b.getAttribute('aria-label'));
		await fireEvent.click(closeButton as HTMLElement);
		expect(onClose).toHaveBeenCalled();
	});
});
