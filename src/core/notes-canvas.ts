import type { ChatKind } from "./contracts/chat.ts";
import type { DrawingObject, DrawingScene } from "./canvas-core.ts";

/** The one persistent board of a learner's notes space. */
export const NOTES_BOARD_ID = "board";

export function isNotesKind(kind: ChatKind | undefined): boolean {
	return kind === "notes";
}

const same = (a: DrawingObject | undefined, b: DrawingObject | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Three-way merge of two edits of one board (`mine` = learner, `theirs` = agent) against their common `base`.
 * Per object id: a side that changed or deleted it wins over a side that left it untouched; mine wins a conflict.
 * `dismissed` is the sorted union. Result is ordered by z, then id.
 */
export function mergeScenes(base: DrawingScene, mine: DrawingScene, theirs: DrawingScene): DrawingScene {
	const index = (s: DrawingScene) => new Map(s.objects.map((o) => [o.id, o]));
	const b = index(base);
	const m = index(mine);
	const t = index(theirs);
	const out: DrawingObject[] = [];
	for (const id of new Set([...b.keys(), ...m.keys(), ...t.keys()])) {
		const mineTouched = !same(b.get(id), m.get(id));
		const pick = mineTouched ? m.get(id) : t.get(id);
		if (pick) out.push(pick);
	}
	out.sort((x, y) => x.z - y.z || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
	const dismissed = [...new Set([...(mine.dismissed ?? []), ...(theirs.dismissed ?? [])])].sort();
	return { version: 1, objects: out, ...(dismissed.length ? { dismissed } : {}) };
}
