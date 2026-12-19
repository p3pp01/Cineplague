/**
 * Group identical units and cut the groups into batches.
 *
 * Animated signs repeat the same text on dozens of lines (one per frame or
 * layer); grouping by role + encoded text translates each text once. Dialogue
 * is cut into scenes at long pauses and scenes are packed into batches, split
 * at the largest pause when too long (the llm-subtrans approach). Signs and
 * songs are batched separately because they sit outside the dialogue flow.
 */

import { encodeUnitText } from './markup.js';
import type {
	SubtitleDocument,
	TranslationBatch,
	TranslationGroup,
	TranslationOptions,
	UnitRole
} from './types.js';

export function buildGroups(
	doc: SubtitleDocument,
	translateRoles: ReadonlySet<UnitRole>
): TranslationGroup[] {
	const groups = new Map<string, TranslationGroup>();
	const ordered = [...doc.units].sort((a, b) => a.startMs - b.startMs);
	for (const unit of ordered) {
		if (!translateRoles.has(unit.role)) continue;
		const encoded = encodeUnitText(unit.rawText, unit.role, doc.format);
		if (!encoded.plain) continue;
		// Signs and songs: the same text is one group wherever it appears (the
		// prefix is restored per unit, so it is not part of the key). Dialogue:
		// only copies of the same line at the same time (stacked layers), because
		// the same English words spoken by different characters can need
		// different Italian (gender agreement, register).
		const key =
			unit.role === 'dialogue'
				? `${unit.role}\u0000${unit.startMs}\u0000${unit.endMs}\u0000${encoded.text}`
				: `${unit.role}\u0000${encoded.text}`;
		const existing = groups.get(key);
		if (existing) {
			existing.unitIds.push(unit.id);
			existing.endMs = Math.max(existing.endMs, unit.endMs);
			continue;
		}
		groups.set(key, {
			id: `g${groups.size + 1}`,
			role: unit.role,
			encoded,
			unitIds: [unit.id],
			startMs: unit.startMs,
			endMs: unit.endMs,
			speaker: unit.role === 'dialogue' ? unit.speaker : undefined
		});
	}
	return [...groups.values()];
}

/** Split `items` at the largest gap, never closer than `min` to either end. */
function splitAtLargestGap(
	items: TranslationGroup[],
	min: number
): [TranslationGroup[], TranslationGroup[]] {
	let best = Math.floor(items.length / 2);
	let bestGap = -1;
	for (let i = Math.max(min, 1); i <= items.length - Math.max(min, 1); i++) {
		const gap = items[i].startMs - items[i - 1].endMs;
		if (gap > bestGap) {
			bestGap = gap;
			best = i;
		}
	}
	return [items.slice(0, best), items.slice(best)];
}

function packScenes(scenes: TranslationGroup[][], min: number, max: number): TranslationGroup[][] {
	const batches: TranslationGroup[][] = [];
	let current: TranslationGroup[] = [];
	const flush = () => {
		if (current.length) batches.push(current);
		current = [];
	};
	const pushScene = (scene: TranslationGroup[]) => {
		if (scene.length > max) {
			const [a, b] = splitAtLargestGap(scene, min);
			pushScene(a);
			pushScene(b);
			return;
		}
		if (current.length + scene.length > max && current.length >= min) flush();
		if (current.length + scene.length > max) {
			// current is still too small to stand alone: top it up from this scene.
			const take = max - current.length;
			current.push(...scene.slice(0, take));
			flush();
			pushScene(scene.slice(take));
			return;
		}
		current.push(...scene);
	};
	for (const scene of scenes) pushScene(scene);
	flush();
	// A tiny trailing batch joins the previous one when it still fits.
	if (batches.length > 1) {
		const last = batches[batches.length - 1];
		const prev = batches[batches.length - 2];
		if (last.length < min && prev.length + last.length <= max + min) {
			prev.push(...last);
			batches.pop();
		}
	}
	return batches;
}

/** Dialogue scenes: a pause of at least `gapMs` starts a new scene. */
export function splitScenes(groups: TranslationGroup[], gapMs: number): TranslationGroup[][] {
	const scenes: TranslationGroup[][] = [];
	let current: TranslationGroup[] = [];
	let lastEnd = -Infinity;
	for (const g of groups) {
		if (current.length && g.startMs - lastEnd >= gapMs) {
			scenes.push(current);
			current = [];
		}
		current.push(g);
		lastEnd = Math.max(lastEnd, g.endMs);
	}
	if (current.length) scenes.push(current);
	return scenes;
}

export function buildBatches(
	groups: TranslationGroup[],
	options: Pick<TranslationOptions, 'sceneGapMs' | 'batchMin' | 'batchMax'>
): TranslationBatch[] {
	const dialogue = groups.filter((g) => g.role === 'dialogue');
	const signs = groups.filter((g) => g.role === 'sign');
	const songs = groups.filter((g) => g.role === 'song');

	const batches: TranslationBatch[] = [];
	for (const b of packScenes(
		splitScenes(dialogue, options.sceneGapMs),
		options.batchMin,
		options.batchMax
	)) {
		batches.push({ kind: 'dialogue', groups: b });
	}
	// Songs: one batch per song (lines close in time), so verses keep their sense.
	for (const b of packScenes(splitScenes(songs, 15_000), 1, options.batchMax)) {
		batches.push({ kind: 'song', groups: b });
	}
	for (let i = 0; i < signs.length; i += options.batchMax) {
		batches.push({ kind: 'sign', groups: signs.slice(i, i + options.batchMax) });
	}
	return batches;
}
