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
