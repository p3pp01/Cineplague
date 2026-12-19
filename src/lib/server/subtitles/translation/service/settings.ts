/**
 * Translator settings: one row (id 'default'), created with the defaults the
 * first time it is read.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { subtitleTranslationSettings } from '#lib/server/db/schema.js';
import {
	DEFAULT_TRANSLATION_OPTIONS,
	type HonorificsPolicy,
	type TranslationOptions
} from '../types.js';

export type SubtitleTranslationSettings = typeof subtitleTranslationSettings.$inferSelect;

export type SubtitleTranslationSettingsPatch = Partial<
	Omit<SubtitleTranslationSettings, 'id' | 'updatedAt'>
>;

const ROW_ID = 'default';

export function getTranslationSettings(): SubtitleTranslationSettings {
	const row = db
		.select()
		.from(subtitleTranslationSettings)
		.where(eq(subtitleTranslationSettings.id, ROW_ID))
		.get();
	if (row) return row;
	db.insert(subtitleTranslationSettings).values({ id: ROW_ID }).onConflictDoNothing().run();
	return db
		.select()
		.from(subtitleTranslationSettings)
		.where(eq(subtitleTranslationSettings.id, ROW_ID))
		.get()!;
}

export function updateTranslationSettings(
	patch: SubtitleTranslationSettingsPatch
): SubtitleTranslationSettings {
	getTranslationSettings();
	db.update(subtitleTranslationSettings)
		.set({ ...patch, updatedAt: new Date().toISOString() })
		.where(eq(subtitleTranslationSettings.id, ROW_ID))
		.run();
	return getTranslationSettings();
}

/** Pipeline options for one job from the saved settings. */
export function translationOptionsFor(
	settings: SubtitleTranslationSettings,
	sourceLanguage: string,
	targetLanguage: string
): TranslationOptions {
	return {
		...DEFAULT_TRANSLATION_OPTIONS,
		sourceLanguage,
		targetLanguage,
		translateSigns: settings.translateSigns,
		translateSongs: settings.translateSongs,
		honorifics: settings.honorifics as HonorificsPolicy,
		characterSheet: settings.characterSheet,
		sceneGapMs: settings.sceneGapMs,
		batchMin: settings.batchMin,
		batchMax: settings.batchMax,
		readingSpeedCps: settings.readingSpeedCps,
		maxLineChars: settings.maxLineChars,
		shortenLongLines: settings.shortenLongLines,
		shortenThresholdPercent: settings.shortenThresholdPercent
	};
}
