// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import TranslateWithAiModal from './TranslateWithAiModal.svelte';

const estimateMock = vi.hoisted(() => vi.fn());
const queueMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/api/subtitle-translation.js', () => ({
	estimateSubtitleTranslation: estimateMock,
	queueSubtitleTranslation: queueMock
}));

const requirement = { tag: 'it', variant: 'regular', accessibility: 'any' };

function source(subtitleId: string, kind: 'sidecar' | 'embedded' = 'sidecar') {
	return {
		kind,
		subtitleId,
		streamIndex: kind === 'embedded' ? 5 : null,
		trackTitle: kind === 'embedded' ? 'Full Subs' : null,
		isDefault: kind === 'embedded',
		language: 'en',
		format: kind === 'embedded' ? 'ass' : 'srt',
		isForced: false,
		isHearingImpaired: false,
		wasSynced: kind === 'embedded',
		matchScore: null
	};
}

const alternatives = [source('embedded:5', 'embedded'), source('sub-en')];

function plan(scope: { retranslate?: boolean; sourceSubtitleId?: string }) {
	if (!scope.retranslate) {
		return {
			items: [
				{
					episodeId: 'ep-1',
					requirement,
					requirementKey: 'it|regular|any',
					source: null,
					alternatives: [],
					estimate: null,
					skip: 'ai_translated',
					replaceSubtitleId: 'ai-old'
				}
			],
			translatable: 0,
			estimatedCostUsd: 0,
			sourceLanguages: {}
		};
	}
	const chosen =
		alternatives.find((a) => a.subtitleId === scope.sourceSubtitleId) ?? alternatives[0];
	return {
		items: [
			{
				episodeId: 'ep-1',
				requirement,
				requirementKey: 'it|regular|any',
				source: chosen,
				alternatives,
				estimate: { units: 10, groups: 1, characters: 100, costUsd: 0.09 },
				replaceSubtitleId: 'ai-old'
			}
		],
		translatable: 1,
		estimatedCostUsd: 0.09,
		sourceLanguages: { en: 1 }
	};
}

describe('TranslateWithAiModal', () => {
	beforeEach(() => {
		estimateMock.mockReset();
		queueMock.mockReset();
		estimateMock.mockImplementation(async (scope) => plan(scope));
	});

	afterEach(() => cleanup());

	it('keeps the retranslate switch and the chosen source once picked', async () => {
		render(TranslateWithAiModal, {
			props: {
				open: true,
				scope: { episodeId: 'ep-1' },
				title: 'Azumanga S01E01',
				onClose: vi.fn()
			}
		});

		const toggle = (await screen.findByRole('checkbox')) as HTMLInputElement;
		await fireEvent.click(toggle);
		await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());
		expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
		expect(estimateMock).toHaveBeenLastCalledWith({ episodeId: 'ep-1', retranslate: true });

		await fireEvent.change(screen.getByRole('combobox'), { target: { value: 'sub-en' } });
		await waitFor(() =>
			expect(estimateMock).toHaveBeenLastCalledWith({
				episodeId: 'ep-1',
				retranslate: true,
				sourceSubtitleId: 'sub-en'
			})
		);
		expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
		expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('sub-en');
		// Opening resets once; the two choices re-estimate once each, nothing more.
		expect(estimateMock).toHaveBeenCalledTimes(3);
	});

	it('shows the split between translator and reviewer, and a floor when one has no price', async () => {
		estimateMock.mockImplementation(async () => ({
			...plan({ retranslate: true }),
			estimatedCostUsd: null,
			costBreakdown: { translationUsd: 0.08, reviewUsd: null, hasReviewer: true }
		}));
		render(TranslateWithAiModal, {
			props: { open: true, scope: { episodeId: 'ep-1' }, title: 'X', onClose: vi.fn() }
		});
		const line = await screen.findByTestId('cost-breakdown');
		expect(line.textContent).toMatch(/Translation: \$0\.08/);
		expect(line.textContent).toMatch(/Review: no price/);
		expect(screen.getByText(/at least \$0\.08/)).toBeTruthy();
	});

	it('shows no split without a reviewer', async () => {
		estimateMock.mockImplementation(async () => ({
			...plan({ retranslate: true }),
			costBreakdown: { translationUsd: 0.09, reviewUsd: null, hasReviewer: false }
		}));
		render(TranslateWithAiModal, {
			props: { open: true, scope: { episodeId: 'ep-1' }, title: 'X', onClose: vi.fn() }
		});
		await screen.findByText(/about \$0\.09/);
		expect(screen.queryByTestId('cost-breakdown')).toBeNull();
	});
});
