/**
 * TEACHER INK ON THE LIVE BOARD (notes): the tutor annotates SNAPSHOTS of the board (each a `board: true` drawing
 * on a user message; never a free drawing he attached), but the learner keeps working on the live board. So every
 * snapshot's marks are folded (boardSnapshotIdsOfRecord + annotationsOf) and drawn against the LIVE board: object
 * and stroke targets resolve to where that object is now, so a moved object carries its mark, and a mark whose
 * object or stroke is gone is dropped (an arrow when either end is). Cell and range targets are dropped too: they name the snapshot's grid,
 * which means nothing on a board that has since grown or moved. Call ids in `board.dismissed` are skipped.
 *
 * A target must still be the SAME object the tutor marked, not just the same id: ids are max+1, so a stroke the
 * learner erased and redrew comes back under the old id. So each mark is checked against the snapshot it was made
 * on (`snapshots`, fetched by the caller): same id, same type, and for strokes and shapes the same geometry; a typed
 * block (which he may have moved) the same content. A snapshot not loaded yet contributes no marks.
 */
import { annotationsOf, boardSnapshotIdsOfRecord, sceneBoundingBox, type AnnotationMark, type AnnotationTarget, type Box, type DrawingObject, type DrawingScene } from "@/src/core";

export type BoardMarks = { callId: string; marks: AnnotationMark[]; scene: DrawingScene; box: Box };

const FALLBACK_BOX: Box = { x: 0, y: 0, w: 256, h: 256 };

/** What makes an object the same one: its geometry for ink (strokes, shapes), its content for typed blocks (which move). */
function identity(o: DrawingObject): string {
	switch (o.type) {
		case "stroke": return JSON.stringify([o.type, o.points]);
		case "shape": return JSON.stringify([o.type, o.shape, o.x1, o.y1, o.x2, o.y2]);
		case "table": return JSON.stringify([o.type, o.cells]);
		case "image": return JSON.stringify([o.type, o.assetId]);
		default: return JSON.stringify([o.type, o.source]);
	}
}

function onBoard(target: AnnotationTarget, board: DrawingScene, snapshot: DrawingScene): boolean {
	const t = target as { object?: unknown; stroke?: unknown };
	const id = typeof t.object === "string" ? t.object : typeof t.stroke === "string" ? t.stroke : null;
	if (id === null) return false;
	const marked = snapshot.objects.find((o) => o.id === id);
	const live = board.objects.find((o) => o.id === id);
	if (!marked || !live || (typeof t.stroke === "string" && live.type !== "stroke")) return false;
	return identity(marked) === identity(live);
}

/** The board snapshots worth fetching: those with at least one annotate call not in `dismissed`, in record order.
 *  A snapshot nobody marked (or whose marks were all dismissed) is never downloaded. */
export function markedSnapshotIds(messages: readonly unknown[], dismissed: readonly string[] = []): string[] {
	const skip = new Set(dismissed);
	return boardSnapshotIdsOfRecord(messages).filter((id) => annotationsOf(messages, id).some(({ callId }) => !skip.has(callId)));
}

/** The tutor's marks still drawable on the live board, one entry per annotate call, in record order. `snapshots`:
 *  the marked drawings' scenes by drawing id (a missing one contributes nothing until it loads). */
export function notesMarksOf(messages: readonly unknown[], board: DrawingScene, snapshots: ReadonlyMap<string, DrawingScene>): BoardMarks[] {
	const dismissed = new Set(board.dismissed ?? []);
	const box = sceneBoundingBox(board) ?? FALLBACK_BOX;
	const seen = new Set<string>();
	const out: BoardMarks[] = [];
	for (const drawingId of boardSnapshotIdsOfRecord(messages)) {
		const snapshot = snapshots.get(drawingId);
		if (!snapshot) continue;
		for (const { callId, marks } of annotationsOf(messages, drawingId)) {
			if (dismissed.has(callId) || seen.has(callId)) continue;
			seen.add(callId);
			const kept = marks.filter((m) => (m.kind === "arrow" ? onBoard(m.from, board, snapshot) && onBoard(m.to, board, snapshot) : onBoard(m.target, board, snapshot)));
			if (kept.length > 0) out.push({ callId, marks: kept, scene: board, box });
		}
	}
	return out;
}
