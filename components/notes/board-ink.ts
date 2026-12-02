/**
 * TEACHER INK ON THE LIVE BOARD (notes): the tutor annotates SNAPSHOTS of the board (each a drawing id in the
 * record), but the learner keeps working on the live board. So every snapshot's marks are folded
 * (drawingIdsOfRecord + annotationsOf) and drawn against the LIVE board: object and stroke targets resolve to
 * where that object is now, so a moved object carries its mark, and a mark whose object or stroke is gone is
 * dropped (an arrow when either end is). Cell and range targets are dropped too: they name the snapshot's grid,
 * which means nothing on a board that has since grown or moved. Call ids in `board.dismissed` are skipped.
 */
import { annotationsOf, drawingIdsOfRecord, sceneBoundingBox, type AnnotationMark, type AnnotationTarget, type Box, type DrawingScene } from "@/src/core";

export type BoardMarks = { callId: string; marks: AnnotationMark[]; scene: DrawingScene; box: Box };

const FALLBACK_BOX: Box = { x: 0, y: 0, w: 256, h: 256 };

function onBoard(target: AnnotationTarget, board: DrawingScene): boolean {
	const t = target as { object?: unknown; stroke?: unknown };
	if (typeof t.object === "string") return board.objects.some((o) => o.id === t.object);
	if (typeof t.stroke === "string") return board.objects.some((o) => o.id === t.stroke && o.type === "stroke");
	return false;
}

/** The tutor's marks still drawable on the live board, one entry per annotate call, in record order. */
export function notesMarksOf(messages: readonly unknown[], board: DrawingScene): BoardMarks[] {
	const dismissed = new Set(board.dismissed ?? []);
	const box = sceneBoundingBox(board) ?? FALLBACK_BOX;
	const seen = new Set<string>();
	const out: BoardMarks[] = [];
	for (const drawingId of drawingIdsOfRecord(messages)) {
		for (const { callId, marks } of annotationsOf(messages, drawingId)) {
			if (dismissed.has(callId) || seen.has(callId)) continue;
			seen.add(callId);
			const kept = marks.filter((m) => (m.kind === "arrow" ? onBoard(m.from, board) && onBoard(m.to, board) : onBoard(m.target, board)));
			if (kept.length > 0) out.push({ callId, marks: kept, scene: board, box });
		}
	}
	return out;
}
