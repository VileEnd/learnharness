import assert from "node:assert/strict";
import { test } from "node:test";
import { canvasWriteProblems, placeBlocks, sceneBoundingBox, type CanvasWriteInput, type DrawingObject, type DrawingScene } from "../src/core/index.ts";

const text = (id: string, x: number, y: number, w = 100, h = 50): DrawingObject => ({ id, z: 1, type: "text", x, y, w, h, source: "hi" });
const scene = (...objects: DrawingObject[]): DrawingScene => ({ version: 1, objects });
const ids = (i: number) => `n${i}`;
const box = (o: DrawingObject) => o as Extract<DrawingObject, { x: number; w: number }>;
const overlap = (a: DrawingObject, b: DrawingObject) => {
	const p = box(a), q = box(b);
	return p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;
};

test("empty board: first block at origin, width 360", () => {
	const [b] = placeBlocks(scene(), [{ type: "text", source: "a\nb" }], ids);
	assert.deepEqual([box(b!).x, box(b!).y, box(b!).w, box(b!).h], [0, 0, 360, 28 * 2 + 24]);
	assert.equal(b!.by, "ai");
	assert.equal(b!.id, "n0");
});

test("no anchor: below the unpadded bounding box with a gap of 32", () => {
	const s = scene(text("o1", 10, 20));
	const bb = sceneBoundingBox(s, 0)!;
	const [b] = placeBlocks(s, [{ type: "markdown", source: "x" }], ids);
	assert.equal(box(b!).x, bb.x);
	assert.equal(box(b!).y, bb.y + bb.h + 32);
	assert.equal(b!.z, 2);
});

test("near object, right: right edge + 32, same top", () => {
	const s = scene(text("o1", 10, 20), text("o2", 900, 900));
	const [b] = placeBlocks(s, [{ type: "latex", source: "x", near: { object: "o1" }, side: "right" }], ids);
	assert.equal(box(b!).x, 142);
	assert.equal(box(b!).y, 20);
});

test("near object, below: under it with a gap of 32", () => {
	const s = scene(text("o1", 10, 20));
	const [b] = placeBlocks(s, [{ type: "text", source: "x", near: { object: "o1" }, side: "below" }], ids);
	assert.equal(box(b!).x, 10);
	assert.equal(box(b!).y, 102);
});

test("near stroke anchors on the stroke's box", () => {
	const s = scene({ id: "s1", z: 1, type: "stroke", brush: "pen", color: "#000", size: 2, points: [[0, 0, 1], [40, 30, 1]] });
	const [b] = placeBlocks(s, [{ type: "text", source: "x", near: { stroke: "s1" }, side: "right" }], ids);
	assert.equal(box(b!).x, 72);
	assert.equal(box(b!).y, 0);
});

test("crowded board: placed blocks collide with nothing and each other", () => {
	const s = scene(text("o1", 0, 0, 360, 100), text("o2", 0, 132, 360, 100));
	const placed = placeBlocks(s, [1, 2, 3].map(() => ({ type: "text" as const, source: "x", near: { object: "o1" }, side: "below" as const })), ids);
	assert.equal(placed.length, 3);
	for (const [i, p] of placed.entries()) {
		for (const o of s.objects) assert.equal(overlap(p, o), false);
		for (const q of placed.slice(i + 1)) assert.equal(overlap(p, q), false);
	}
	assert.deepEqual(placed.map((p) => p.z), [2, 3, 4]);
});

test("table height is 28 per row plus 24", () => {
	const [t] = placeBlocks(scene(), [{ type: "table", cells: [["a"], ["b"], ["c"]] }], ids);
	assert.equal(box(t!).h, 108);
});

test("problems: unknown anchor, missing cells, missing source, too many", () => {
	const s = scene(text("o1", 0, 0));
	assert.deepEqual(canvasWriteProblems({ blocks: [{ type: "text", source: "x", near: { object: "o1" } }] }, s), []);
	assert.ok(canvasWriteProblems({ blocks: [{ type: "text", source: "x", near: { object: "o9" } }] }, s).some((p) => p.includes("o9 is not on the board")));
	assert.ok(canvasWriteProblems({ blocks: [{ type: "text", source: "x", near: { stroke: "s9" } }] }, s).some((p) => p.includes("s9 is not on the board")));
	assert.ok(canvasWriteProblems({ blocks: [{ type: "table" }] }, s).some((p) => p.includes("cells")));
	assert.ok(canvasWriteProblems({ blocks: [{ type: "text" }] }, s).some((p) => p.includes("source")));
	const seven: CanvasWriteInput = { blocks: Array.from({ length: 7 }, () => ({ type: "text" as const, source: "x" })) };
	assert.ok(canvasWriteProblems(seven, s).some((p) => p.includes("6")));
});

test("deterministic", () => {
	const s = scene(text("o1", 0, 0));
	const input: CanvasWriteInput["blocks"] = [{ type: "text", source: "a" }, { type: "table", cells: [["x"]] }];
	assert.deepEqual(placeBlocks(s, input, ids), placeBlocks(s, input, ids));
});

test("problems: exact messages, 1-based block numbers, the limit is inclusive", () => {
	const s = scene(text("o1", 0, 0));
	assert.deepEqual(canvasWriteProblems({ blocks: [] }, s), ["blocks is empty: give at least 1 block"]);
	assert.deepEqual(canvasWriteProblems({} as CanvasWriteInput, s), ["blocks is empty: give at least 1 block"]);
	const six: CanvasWriteInput = { blocks: Array.from({ length: 6 }, () => ({ type: "text" as const, source: "x" })) };
	assert.deepEqual(canvasWriteProblems(six, s), []);
	assert.deepEqual(canvasWriteProblems({ blocks: [{ type: "text", source: "x" }, { type: "table", cells: [] }, { type: "latex", source: "" }, { type: "text", source: "x", near: { object: "zz" } }] }, s), [
		"block 2: a table needs cells",
		"block 3: a latex block needs a source",
		"block 4: zz is not on the board",
	]);
	assert.deepEqual(canvasWriteProblems({ blocks: [{ type: "table", cells: [["a"]] }, { type: "markdown", source: 5 as unknown as string }] }, s), ["block 2: a markdown block needs a source"]);
	assert.deepEqual(canvasWriteProblems({ blocks: Array.from({ length: 7 }, () => ({ type: "text" as const, source: "x" })) }, s), ["too many blocks (7): at most 6 per call"]);
});

test("placed objects carry their content; missing content becomes empty", () => {
	const [t, m, tb, bare, bareText] = placeBlocks(scene(), [{ type: "text", source: "t" }, { type: "latex", source: "x^2" }, { type: "table", cells: [["a", "b"]] }, { type: "table" }, { type: "markdown" }], ids);
	assert.deepEqual([t!.type, (t as { source: string }).source], ["text", "t"]);
	assert.deepEqual([m!.type, (m as { source: string }).source], ["latex", "x^2"]);
	assert.deepEqual([tb!.type, (tb as { cells: string[][] }).cells], ["table", [["a", "b"]]]);
	assert.deepEqual([bare!.type, (bare as { cells: string[][] }).cells, box(bare!).h], ["table", [], 24]);
	assert.deepEqual([bareText!.type, (bareText as { source: string }).source, box(bareText!).h], ["markdown", "", 52]);
});

test("a collision moves the block down by the hit box's height plus the gap", () => {
	const s = scene(text("o1", 0, 0), text("o2", 132, 0));
	const [b] = placeBlocks(s, [{ type: "text", source: "x", near: { object: "o1" } }], ids);
	assert.deepEqual([box(b!).x, box(b!).y], [132, 82]);
});

test("boxes that only touch the block do not collide", () => {
	const touch = [text("l", 32, 0), text("r", 492, 0), text("t", 132, -50), text("u", 132, 52)];
	const s = scene(text("o1", 0, 0), ...touch);
	const [b] = placeBlocks(s, [{ type: "text", source: "x", near: { object: "o1" } }], ids);
	assert.deepEqual([box(b!).x, box(b!).y], [132, 0]);
});

test("near a shape anchors on its endpoints; an empty stroke is no anchor and no obstacle", () => {
	const shape: DrawingObject = { id: "h1", z: 1, type: "shape", shape: "line", color: "#000", strokeWidth: 2, x1: 50, y1: 80, x2: 10, y2: 20 };
	const [b] = placeBlocks(scene(shape), [{ type: "text", source: "x", near: { object: "h1" }, side: "right" }], ids);
	assert.deepEqual([box(b!).x, box(b!).y], [82, 20]);
	const empty: DrawingObject = { id: "e1", z: 1, type: "stroke", brush: "pen", color: "#000", size: 2, points: [] };
	const [c] = placeBlocks(scene(empty, text("o1", 5, 5)), [{ type: "text", source: "x", near: { stroke: "e1" } }, { type: "text", source: "y" }], ids);
	assert.deepEqual([box(c!).x, box(c!).y], [5, 87], "no anchor: below the others");
});

test("height estimate: lines wrap at about 42 characters of the 360 px width", () => {
	const h = (source: string, type: "text" | "markdown" | "latex" = "text") => box(placeBlocks(scene(), [{ type, source }], ids)[0]!).h;
	assert.equal(h("x".repeat(42)), 28 + 24);
	assert.equal(h("x".repeat(43)), 28 * 2 + 24);
	assert.equal(h(`${"x".repeat(100)}\n\nend`), 28 * (3 + 1 + 1) + 24, "an empty line is still a line");
	assert.equal(h("x".repeat(43), "latex"), 28 * 2 + 24);
});

test("height estimate: markdown headings and $$ display math add height; plain text does not", () => {
	const h = (source: string, type: "text" | "markdown" = "markdown") => box(placeBlocks(scene(), [{ type, source }], ids)[0]!).h;
	assert.equal(h("# Title\nbody"), 28 * 2 + 24 + 16);
	assert.equal(h("###### Six\n####### seven\n#nospace"), 28 * 3 + 24 + 16);
	assert.equal(h("# Title\nbody", "text"), 28 * 2 + 24);
	assert.equal(h("$$x^2$$"), 28 + 24 + 32);
	assert.equal(h("$$\nx\n$$ and $$y$$"), 28 * 3 + 24 + 32 * 2);
	assert.equal(h("$$ x"), 28 + 24, "an unclosed $$ is no display");
	assert.equal(h("$$x$$", "text"), 28 + 24);
});

test("height estimate: capped at 640 for text and tables", () => {
	const [t, tb] = placeBlocks(scene(), [{ type: "text", source: "x\n".repeat(100) }, { type: "table", cells: Array.from({ length: 50 }, () => ["a"]) }], ids);
	assert.equal(box(t!).h, 640);
	assert.equal(box(tb!).h, 640);
	assert.equal(box(placeBlocks(scene(), [{ type: "text", source: "x\n".repeat(21) }], ids)[0]!).h, 22 * 28 + 24, "just under the cap");
});

test("near grid cells places beside that part of the snapshot, which is how handwriting is anchored", () => {
	const ink = (id: string, x: number, y: number): DrawingObject => ({ id, z: 1, type: "stroke", brush: "pen", color: "ink", size: 2, points: [[x, y, 1], [x + 40, y + 40, 1]] });
	// Padded box 0..800 x 0..400: 8 columns and 4 rows of 100.
	const snapshot = scene(ink("s1", 32, 32), ink("s2", 728, 328));
	assert.deepEqual(canvasWriteProblems({ blocks: [{ type: "text", source: "x", near: { cells: "A1:B2" } }] }, snapshot, snapshot), []);
	const [right, below] = placeBlocks(snapshot, [{ type: "text", source: "x", near: { cell: "A1" } }, { type: "text", source: "y", near: { cells: "A1:B2" }, side: "below" }], ids, snapshot);
	assert.deepEqual([box(right!).x, box(right!).y], [132, 0]);
	assert.deepEqual([box(below!).x, box(below!).y], [0, 232]);
});

test("cells are read on the snapshot the tutor saw, not on the canvas as it has grown since", () => {
	const seen = scene(text("o1", 32, 32, 736, 336));
	const now = scene(...seen.objects, text("o2", 32, 2000, 736, 336));
	const [b] = placeBlocks(now, [{ type: "text", source: "x", near: { cell: "H1" } }], ids, seen);
	assert.deepEqual([box(b!).x, box(b!).y], [832, 0]);
});

test("an object erased since the snapshot still anchors where it was", () => {
	const seen = scene(text("o1", 10, 20), text("o2", 500, 20));
	const now = scene(text("o2", 500, 20));
	const input: CanvasWriteInput = { blocks: [{ type: "text", source: "x", near: { object: "o1" }, side: "below" }] };
	assert.deepEqual(canvasWriteProblems(input, now, seen), []);
	const [b] = placeBlocks(now, input.blocks, ids, seen);
	assert.deepEqual([box(b!).x, box(b!).y], [10, 102]);
});

test("problems: a cell outside the grid names the valid ones; cells need a snapshot", () => {
	const s = scene(text("o1", 32, 32, 736, 336));
	const input: CanvasWriteInput = { blocks: [{ type: "text", source: "x", near: { cell: "Z9" } }] };
	assert.deepEqual(canvasWriteProblems(input, s, s), ["block 1: cell Z9 is not in the drawing's grid (A1 to H4, a range is written B2:D3)"]);
	assert.deepEqual(canvasWriteProblems(input, s), ["block 1: there is no drawing to read cell Z9 on; use an object or a stroke, or leave near out"]);
});
