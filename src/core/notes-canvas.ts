import type { ChatKind } from "./contracts/chat.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { healEncodedArguments } from "./argument-heal.ts";
import { canonicalJson, regionGrid, resolveTargetRect, sceneBoundingBox, tableRows, type AnnotationTarget, type Box, type DrawingObject, type DrawingScene } from "./canvas-core.ts";
import { attachmentsOf } from "./attachments.ts";

/** The one persistent board of a learner's notes space. */
export const NOTES_BOARD_ID = "board";

export function isNotesKind(kind: ChatKind | undefined): boolean {
	return kind === "notes";
}

/** Whether sessions of this kind feed the knowledge graph (extraction, attribution). Practice and notes do not. */
export function writesGraph(kind: ChatKind | undefined): boolean {
	return kind !== "practice" && kind !== "notes";
}

/** The board snapshots of a notes record (the drawings a send took of the board, `board: true` on a user
 *  message's attachment), oldest first, deduplicated. A free drawing the learner attached is never one. */
export function boardSnapshotIdsOfRecord(messages: readonly unknown[]): string[] {
	return [...new Set(messages.flatMap(boardSnapshotsOf))];
}

/** The board snapshot sent last (an unchanged or restored board repeats an earlier id). */
export function newestBoardSnapshotId(messages: readonly unknown[]): string | undefined {
	return messages.flatMap(boardSnapshotsOf).at(-1);
}

function boardSnapshotsOf(m: unknown): string[] {
	if ((m as { role?: string } | null)?.role !== "user") return [];
	return attachmentsOf(m).flatMap((ref) => (ref.kind === "drawing" && ref.board === true ? [ref.id] : []));
}

/** Same content, whatever order the fields come in (the server stores them in its own). */
export const sameObject = (a: DrawingObject | undefined, b: DrawingObject | undefined): boolean => a === b || (a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b));

/**
 * The ids `mine` must give up in a merge: an id absent from `base` that both sides created with different content
 * (two devices each took the next free `s`/`o` number). Theirs keeps the id; mine's object is renamed with its old
 * prefix (`s<n>` stays `s`, anything else becomes `o`) to max+1 of that prefix over the union of the three scenes, so neither stroke is lost. Computed once per merge
 * and applied to every scene rebased through that merge (the undo/redo history), so the rename is consistent.
 */
export function mergeRenames(base: DrawingScene, mine: DrawingScene, theirs: DrawingScene): Map<string, string> {
	const b = new Set(base.objects.map((o) => o.id));
	const t = new Map(theirs.objects.map((o) => [o.id, o]));
	// The next number per prefix: max+1 over every id on the three scenes (never a lower gap, which an undo entry
	// may still hold).
	const next = { s: 0, o: 0 };
	for (const o of [...base.objects, ...mine.objects, ...theirs.objects]) {
		const m = /^([so])(\d+)$/.exec(o.id);
		if (m) next[m[1] as "s" | "o"] = Math.max(next[m[1] as "s" | "o"], Number(m[2]));
	}
	const renames = new Map<string, string>();
	for (const o of mine.objects) {
		if (b.has(o.id) || !t.has(o.id) || sameObject(o, t.get(o.id))) continue;
		// The old id's prefix stays (the board numbers strokes and shapes `s`, typed objects `o`).
		const prefix = /^s\d+$/.test(o.id) ? "s" : "o";
		const id = `${prefix}${++next[prefix]}`;
		renames.set(o.id, id);
	}
	return renames;
}

/** `scene` with each renamed id replaced (objects only; the dismissed list holds call ids, not object ids). */
export function renameObjects(scene: DrawingScene, renames: ReadonlyMap<string, string>): DrawingScene {
	return { ...scene, objects: scene.objects.map((o) => (renames.has(o.id) ? { ...o, id: renames.get(o.id)! } : o)) };
}

/**
 * Three-way merge of two edits of one board (`mine` = learner, `theirs` = agent or another device) against their
 * common `base`. First `mine` gives up the ids both sides created differently (`renames`, mergeRenames by default),
 * so both objects survive. Then per object id: a side that changed or deleted it wins over a side that left it
 * untouched; mine wins a conflict. `dismissed` is the sorted union. Result is ordered by z, then id.
 */
export function mergeScenes(base: DrawingScene, mine: DrawingScene, theirs: DrawingScene, renames: ReadonlyMap<string, string> = mergeRenames(base, mine, theirs)): DrawingScene {
	const index = (s: DrawingScene) => new Map(s.objects.map((o) => [o.id, o]));
	const b = index(base);
	const m = index(renameObjects(mine, renames));
	const t = index(theirs);
	const out: DrawingObject[] = [];
	for (const id of new Set([...b.keys(), ...m.keys(), ...t.keys()])) {
		const mineTouched = !sameObject(b.get(id), m.get(id));
		const pick = mineTouched ? m.get(id) : t.get(id);
		if (pick) out.push(pick);
	}
	out.sort((x, y) => x.z - y.z || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
	const dismissed = [...new Set([...(mine.dismissed ?? []), ...(theirs.dismissed ?? [])])].sort();
	return { version: 1, objects: out, ...(dismissed.length ? { dismissed } : {}) };
}

// ---- canvas_write: the agent adds blocks to the board, never edits or removes ----

export const CANVAS_WRITE_TOOL = "canvas_write";
export const MAX_CANVAS_WRITE_BLOCKS = 6;
const BLOCK_WIDTH = 360;
const BLOCK_GAP = 32;
const LINE_HEIGHT = 28;
const BLOCK_PAD = 24;
/** About how many characters fit one line of a 360 px block (the text wraps there). */
const WRAP_CHARS = 42;
/** A markdown heading renders taller than a body line. */
const HEADING_EXTRA = 16;
/** A `$$…$$` display formula takes its own spaced line. */
const DISPLAY_MATH_EXTRA = 32;
/** No estimate grows a block past this; a longer one scrolls inside. */
const MAX_BLOCK_HEIGHT = 640;

/** The `canvas_write` tool's input schema. */
export const canvasWriteInputSchema = Type.Object({
	blocks: Type.Array(
		Type.Object({
			type: Type.Union([Type.Literal("text"), Type.Literal("markdown"), Type.Literal("latex"), Type.Literal("table")], { description: "text | markdown | latex | table" }),
			source: Type.Optional(Type.String({ description: "The content of a text, markdown or latex block" })),
			cells: Type.Optional(Type.Array(Type.Array(Type.String()), { description: "Rows of cells, for a table block" })),
			near: Type.Optional(
				Type.Union([Type.Object({ object: Type.String() }), Type.Object({ stroke: Type.String() }), Type.Object({ cell: Type.String() }), Type.Object({ cells: Type.String() })], {
					description: "What to place the block beside: an object id, a stroke id, or cells of the newest drawing's grid (handwriting), e.g. C4 or B2:D3",
				}),
			),
			side: Type.Optional(Type.Union([Type.Literal("right"), Type.Literal("below")], { description: "Which side of `near` (default right)" })),
		}),
		{ minItems: 1, maxItems: MAX_CANVAS_WRITE_BLOCKS, description: `1 to ${MAX_CANVAS_WRITE_BLOCKS} blocks` },
	),
});

export type CanvasWriteInput = {
	blocks: Array<{
		type: "text" | "markdown" | "latex" | "table";
		source?: string;
		cells?: string[][];
		near?: AnnotationTarget;
		side?: "right" | "below";
	}>;
};

/** The message the notes board's Hint button sends: about where the learner is stuck, or about the selected object. */
export function boardHintText(selectedId: string | null): string {
	return selectedId ? `${BOARD_HINT} About the selected part: ${selectedId}.` : BOARD_HINT;
}
const BOARD_HINT = "Hint, please.";
/** Is this user message a board hint request? */
export const isBoardHint = (content: unknown): boolean => typeof content === "string" && content.startsWith(BOARD_HINT);

/** What a recorded canvas_write call wrote, as markdown (the record keeps raw arguments, healed here as at the tool's
 *  boundary); undefined when it is no valid call. */
export function canvasWriteText(raw: unknown): string | undefined {
	const value = structuredClone(healEncodedArguments(raw, canvasWriteInputSchema as never));
	Value.Convert(canvasWriteInputSchema, value);
	if (!Value.Check(canvasWriteInputSchema, value)) return undefined;
	return (value as CanvasWriteInput).blocks
		.map((b) => (b.type === "table" ? tableRows(b.cells ?? []).join("\n") : b.type === "latex" ? `$$${b.source ?? ""}$$` : (b.source ?? "")))
		.join("\n\n");
}

const anchorId = (near: AnnotationTarget): string | null => ("object" in near ? near.object : "stroke" in near ? near.stroke : null);

/** The rectangle an object covers (points of a stroke, endpoints of a shape, the frame of a typed object); null for an empty stroke. */
function rectOf(o: DrawingObject): Box | null {
	let xs: number[], ys: number[];
	if (o.type === "stroke") { xs = o.points.map((p) => p[0]); ys = o.points.map((p) => p[1]); }
	else if (o.type === "shape") { xs = [o.x1, o.x2]; ys = [o.y1, o.y2]; }
	else { xs = [o.x, o.x + o.w]; ys = [o.y, o.y + o.h]; }
	if (xs.length === 0) return null;
	const x = Math.min(...xs), y = Math.min(...ys);
	return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** Where `near` points, in world units; null when it names nothing with a place. An object is looked up on the canvas
 *  first and then on the `snapshot` the agent saw (it may have been erased since); cells are read on the snapshot,
 *  whose grid they belong to, however much the canvas has grown. */
function anchorRect(near: AnnotationTarget, scene: DrawingScene, snapshot: DrawingScene | null): Box | null {
	const id = anchorId(near);
	if (id !== null) {
		const o = scene.objects.find((x) => x.id === id) ?? snapshot?.objects.find((x) => x.id === id);
		return o ? rectOf(o) : null;
	}
	const box = snapshot && sceneBoundingBox(snapshot);
	return snapshot && box ? resolveTargetRect(near, snapshot, box) : null;
}

function nearProblem(near: AnnotationTarget, scene: DrawingScene, snapshot: DrawingScene | null): string | null {
	const id = anchorId(near);
	if (id !== null) return [...scene.objects, ...(snapshot?.objects ?? [])].some((o) => o.id === id) ? null : `${id} is not on the board`;
	const cell = "cell" in near ? near.cell : (near as { cells: string }).cells;
	const box = snapshot && sceneBoundingBox(snapshot);
	if (!box) return `there is no drawing to read cell ${cell} on; use an object or a stroke, or leave near out`;
	return anchorRect(near, scene, snapshot) ? null : `cell ${cell} is not in the drawing's grid (A1 to H${regionGrid(box).rows}, a range is written B2:D3)`;
}

/** Why a canvas_write call cannot be placed, in words the model can act on; empty when it is fine. `snapshot` is the
 *  newest drawing the agent was shown of this canvas. */
export function canvasWriteProblems(input: CanvasWriteInput, scene: DrawingScene, snapshot: DrawingScene | null = null): string[] {
	const problems: string[] = [];
	const blocks = input.blocks ?? [];
	if (blocks.length === 0) problems.push("blocks is empty: give at least 1 block");
	if (blocks.length > MAX_CANVAS_WRITE_BLOCKS) problems.push(`too many blocks (${blocks.length}): at most ${MAX_CANVAS_WRITE_BLOCKS} per call`);
	blocks.forEach((b, i) => {
		if (b.type === "table") {
			if (!b.cells || b.cells.length === 0) problems.push(`block ${i + 1}: a table needs cells`);
		} else if (typeof b.source !== "string" || b.source === "") problems.push(`block ${i + 1}: a ${b.type} block needs a source`);
		const near = b.near && nearProblem(b.near, scene, snapshot);
		if (near) problems.push(`block ${i + 1}: ${near}`);
	});
	return problems;
}

/** The block's height, estimated from its content: wrapped lines at the block width, plus headings and display math
 *  (markdown), capped at MAX_BLOCK_HEIGHT. */
function blockHeight(b: CanvasWriteInput["blocks"][number]): number {
	if (b.type === "table") return Math.min(MAX_BLOCK_HEIGHT, LINE_HEIGHT * (b.cells?.length ?? 0) + BLOCK_PAD);
	const source = b.source ?? "";
	let rows = 0;
	let extra = 0;
	for (const line of source.split("\n")) {
		rows += Math.max(1, Math.ceil(line.length / WRAP_CHARS));
		if (b.type === "markdown" && /^#{1,6}\s/.test(line)) extra += HEADING_EXTRA;
	}
	if (b.type === "markdown") extra += Math.floor((source.match(/\$\$/g) ?? []).length / 2) * DISPLAY_MATH_EXTRA;
	return Math.min(MAX_BLOCK_HEIGHT, LINE_HEIGHT * rows + BLOCK_PAD + extra);
}

const intersects = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * New block objects for a canvas_write call (the input already passed canvasWriteProblems). Each block goes beside its
 * `near` anchor, else below everything on the board; a collision moves it down past the box it hit. Deterministic.
 */
export function placeBlocks(scene: DrawingScene, blocks: CanvasWriteInput["blocks"], newId: (i: number) => string, snapshot: DrawingScene | null = null): DrawingObject[] {
	const occupied: Box[] = [];
	for (const o of scene.objects) {
		const r = rectOf(o);
		if (r) occupied.push(r);
	}
	const bounds = sceneBoundingBox(scene, 0);
	const top = scene.objects.reduce((m, o) => Math.max(m, o.z), 0);
	const out: DrawingObject[] = [];
	blocks.forEach((b, i) => {
		const h = blockHeight(b);
		let x = 0, y = 0;
		const anchor = b.near ? anchorRect(b.near, scene, snapshot) : null;
		if (anchor) {
			if (b.side === "below") { x = anchor.x; y = anchor.y + anchor.h + BLOCK_GAP; }
			else { x = anchor.x + anchor.w + BLOCK_GAP; y = anchor.y; }
		} else if (bounds) {
			x = bounds.x; y = bounds.y + bounds.h + BLOCK_GAP;
		}
		for (;;) {
			const hit = occupied.find((r) => intersects({ x, y, w: BLOCK_WIDTH, h }, r));
			if (!hit) break;
			y += hit.h + BLOCK_GAP;
		}
		occupied.push({ x, y, w: BLOCK_WIDTH, h });
		const base = { id: newId(i), z: top + 1 + i, by: "ai" as const, x, y, w: BLOCK_WIDTH, h };
		out.push(b.type === "table" ? { ...base, type: "table", cells: b.cells ?? [] } : { ...base, type: b.type, source: b.source ?? "" });
	});
	return out;
}
