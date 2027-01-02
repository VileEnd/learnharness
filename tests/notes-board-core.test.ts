import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import { boardSnapshotIdsOfRecord, canvasWriteInputSchema, isNotesKind, mergeRenames, mergeScenes, renameObjects, NOTES_BOARD_ID, validateDrawingScene, writesGraph, type DrawingObject, type DrawingScene } from "../src/core/index.ts";
import { mergeBoardConflict, pickBoardDraft } from "../components/canvas/draft.ts";

const box = (id: string, z: number, x = 0, by?: "ai"): DrawingObject => ({ id, z, type: "text", x, y: 0, w: 10, h: 10, source: id, ...(by ? { by } : {}) });
const scene = (objects: DrawingObject[], dismissed?: string[]): DrawingScene => ({ version: 1, objects, ...(dismissed ? { dismissed } : {}) });
const ids = (s: DrawingScene) => s.objects.map((o) => o.id);

test('validateDrawingScene keeps by:"ai" and dismissed', () => {
	const s = scene([box("o1", 1, 0, "ai")], ["call_1"]);
	const r = validateDrawingScene(s);
	assert.ok(r.ok);
	assert.deepEqual(r.scene, s);
	assert.equal(validateDrawingScene(scene([{ ...box("o1", 1), by: "bot" } as unknown as DrawingObject])).ok, false);
});

test("mergeScenes adds theirs' new objects", () => {
	const base = scene([box("s1", 1)]);
	assert.deepEqual(ids(mergeScenes(base, scene([box("s1", 1), box("s2", 2)]), scene([box("s1", 1), box("a1", 3, 0, "ai")]))), ["s1", "s2", "a1"]);
});

test("mergeScenes: my edit wins over an untouched theirs", () => {
	const r = mergeScenes(scene([box("s1", 1, 0)]), scene([box("s1", 1, 5)]), scene([box("s1", 1, 0)]));
	assert.equal((r.objects[0] as { x: number }).x, 5);
});

test("mergeScenes: their delete applies when I did not touch it", () => {
	const r = mergeScenes(scene([box("s1", 1), box("t1", 2)]), scene([box("s1", 1), box("t1", 2)]), scene([box("s1", 1)]));
	assert.deepEqual(ids(r), ["s1"]);
});

test("mergeScenes: my edit survives their delete", () => {
	const r = mergeScenes(scene([box("t1", 1)]), scene([box("t1", 1, 7)]), scene([]));
	assert.deepEqual(r.objects, [box("t1", 1, 7)]);
});

test("mergeScenes unions dismissed", () => {
	const r = mergeScenes(scene([]), scene([], ["c1"]), scene([], ["c2"]));
	assert.deepEqual(r.dismissed, ["c1", "c2"]);
	assert.equal("dismissed" in mergeScenes(scene([]), scene([]), scene([])), false);
});

test("isNotesKind", () => {
	assert.equal(isNotesKind("notes"), true);
	assert.equal(isNotesKind("practice"), false);
	assert.equal(isNotesKind(undefined), false);
});

test("writesGraph is false for practice and notes only; the board id", () => {
	assert.deepEqual([undefined, "teach", "practice", "notes"].map((k) => writesGraph(k as never)), [true, true, false, false]);
	assert.equal(NOTES_BOARD_ID, "board");
});

test("mergeScenes: theirs edits an object I left alone, theirs wins", () => {
	const r = mergeScenes(scene([box("s1", 1, 0)]), scene([box("s1", 1, 0)]), scene([box("s1", 1, 9)]));
	assert.deepEqual(r.objects, [box("s1", 1, 9)]);
});

test("mergeScenes: both edit the same object, mine wins", () => {
	const r = mergeScenes(scene([box("s1", 1, 0)]), scene([box("s1", 1, 5)]), scene([box("s1", 1, 9)]));
	assert.deepEqual(r.objects, [box("s1", 1, 5)]);
});

test("mergeScenes: I delete while theirs edits, the delete wins", () => {
	const r = mergeScenes(scene([box("s1", 1, 0)]), scene([]), scene([box("s1", 1, 9)]));
	assert.deepEqual(r.objects, []);
});

test("mergeScenes orders by z, not insertion, and equal z by id", () => {
	const base = scene([]);
	const r = mergeScenes(base, scene([box("a", 3), box("c", 1), box("b", 1), box("d", 1)]), scene([box("e", 2)]));
	assert.deepEqual(ids(r), ["b", "c", "d", "e", "a"]);
	assert.deepEqual(ids(mergeScenes(base, scene([box("c", 1), box("b", 1), box("a", 1)]), scene([]))), ["a", "b", "c"]);
});

test("mergeScenes: dismissed is a sorted union; an empty one is dropped", () => {
	assert.deepEqual(mergeScenes(scene([]), scene([], ["b"]), scene([], ["a"])).dismissed, ["a", "b"]);
	assert.deepEqual(mergeScenes(scene([]), scene([]), scene([], ["x"])).dismissed, ["x"]);
	assert.deepEqual(mergeScenes(scene([]), scene([], ["x"]), scene([])).dismissed, ["x"]);
	assert.equal("dismissed" in mergeScenes(scene([]), scene([], []), scene([], [])), false);
});

test("validateDrawingScene rejects a non-string dismissed", () => {
	assert.equal(validateDrawingScene({ version: 1, objects: [], dismissed: [1] }).ok, false);
});

test("boardSnapshotIdsOfRecord: board snapshots on user messages only, once each", () => {
	const ref = (id: string, board?: true) => ({ kind: "drawing", id, ...(board ? { board } : {}) });
	const ids = boardSnapshotIdsOfRecord([
		null,
		{ role: "assistant", attachments: [ref("drw_000000000009", true)] },
		{ role: "toolResult", details: { attachments: [ref("drw_000000000008", true)] } },
		{ role: "user", attachments: [ref("drw_000000000001", true), ref("drw_000000000002")] },
		{ role: "user", attachments: [ref("drw_000000000001", true), ref("drw_000000000003", true)] },
	]);
	assert.deepEqual(ids, ["drw_000000000001", "drw_000000000003"]);
});

test("canvasWriteInputSchema accepts 1 to 6 well-formed blocks and nothing else", () => {
	const ok = (v: unknown) => Value.Check(canvasWriteInputSchema, v);
	for (const type of ["text", "markdown", "latex"]) assert.equal(ok({ blocks: [{ type, source: "x" }] }), true, type);
	assert.equal(ok({ blocks: [{ type: "table", cells: [["a"]], near: { object: "o1" }, side: "below" }] }), true);
	assert.equal(ok({ blocks: [{ type: "text", source: "x", near: { stroke: "s1" }, side: "right" }] }), true);
	const one = { type: "text", source: "x" };
	assert.equal(ok({ blocks: Array(6).fill(one) }), true);
	assert.equal(ok({ blocks: Array(7).fill(one) }), false);
	assert.equal(ok({ blocks: [] }), false);
	assert.equal(ok({}), false);
	assert.equal(ok({ blocks: [{ type: "image", source: "x" }] }), false);
	assert.equal(ok({ blocks: [{ ...one, side: "left" }] }), false);
	assert.equal(ok({ blocks: [{ ...one, near: { cell: "A1" } }, { ...one, near: { cells: "B2:D3" } }] }), true);
	assert.equal(ok({ blocks: [{ ...one, near: { place: "A1" } }] }), false);
	assert.equal(ok({ blocks: [{ type: "table", cells: ["a"] }] }), false);
	assert.equal(ok({ blocks: [{ type: "text", source: 1 }] }), false);
});

test("the same block is the same whatever order its fields come in (the server writes them in its own)", () => {
	const local = { id: "o1", z: 1, x: 5, y: 5, type: "text", w: 240, h: 110, source: "x" } as DrawingObject;
	const stored = { id: "o1", z: 1, type: "text", x: 5, y: 5, w: 240, h: 110, source: "x" } as DrawingObject;
	// The save went through but its answer was lost: the block is on both sides and in no base.
	const merged = mergeBoardConflict(scene([]), scene([local]), { scene: scene([stored]), rev: 1 });
	assert.deepEqual([ids(merged.scene), merged.save], [["o1"], false]);
});

test("mergeBoardConflict: save only when the merge holds something the server lacks", () => {
	const o1 = box("o1", 1), o2 = box("o2", 2);
	const server = (objects: DrawingObject[], dismissed?: string[]) => ({ scene: scene(objects, dismissed), rev: 4 });
	const merge = (base: DrawingScene, mine: DrawingScene, srv: ReturnType<typeof server>) => mergeBoardConflict(base, mine, srv);
	const same = merge(scene([o1]), scene([o1]), server([o1, o2]));
	assert.deepEqual([same.save, same.rev, ids(same.scene)], [false, 4, ["o1", "o2"]]);
	assert.equal(merge(scene([o1]), scene([o1, o2]), server([o1])).save, true, "I added one");
	assert.equal(merge(scene([o1, o2]), scene([o1]), server([o1, o2])).save, true, "I deleted one: the server's is a superset");
	assert.equal(merge(scene([o1]), scene([box("o1", 1, 5)]), server([o1])).save, true, "I edited one");
	assert.equal(merge(scene([o1]), scene([o2]), server([o1])).save, true, "same count, other ids");
	assert.equal(merge(scene([o1, o2]), scene([o1, box("o2", 2, 5)]), server([o1, o2])).save, true, "I edited one of two");
	assert.equal(merge(scene([o1]), scene([o1], ["c"]), server([o1])).save, true, "I dismissed a note");
	assert.equal(merge(scene([o1]), scene([o1]), server([o1], ["c"])).save, false, "their dismissal alone");
	assert.equal(merge(scene([o1]), scene([o1]), server([o1], ["b", "a"])).save, false, "dismissed order does not matter");
	assert.equal(merge(scene([o1]), scene([o1], ["b"]), server([o1], ["b", "a"])).save, false);
});

test("pickBoardDraft: merge only when the server moved on past a dirty mirror with a base", () => {
	const o1 = box("o1", 1), o2 = box("o2", 2), o3 = box("o3", 3);
	const base = scene([o1]);
	const mirror = (rev: number, dirty = true, withBase = true) => ({ scene: scene([o1, o2]), rev, dirty, ...(withBase ? { base } : {}) });
	const srv = (rev: number) => ({ scene: scene([o1, o3]), rev });
	assert.equal(pickBoardDraft(srv(2), mirror(1))!.from, "merged");
	const same = pickBoardDraft(srv(2), mirror(2))!;
	assert.deepEqual([same.from, same.rev, ids(same.scene)], ["local", 2, ["o1", "o2"]], "same revision: the mirror continues");
	assert.equal(pickBoardDraft(srv(1), mirror(2))!.from, "local", "the mirror is ahead");
	const clean = pickBoardDraft(srv(2), mirror(1, false))!;
	assert.deepEqual([clean.from, clean.base], ["server", srv(2).scene], "a clean mirror on an older revision: the server wins, its scene is the base");
	assert.deepEqual(pickBoardDraft(srv(2), mirror(3, false))!.base, srv(2).scene);
	assert.equal(pickBoardDraft(null, null), null);
	const legacy = pickBoardDraft(srv(1), mirror(2, true, false))!;
	assert.deepEqual([legacy.from, legacy.base], ["local", srv(1).scene], "no mirror base: the server's scene");
	assert.deepEqual(pickBoardDraft(null, mirror(2, true, false))!.base, { version: 1, objects: [] }, "nothing else: an empty board");
	assert.deepEqual(pickBoardDraft(null, mirror(2))!.base, base);
});

test("mergeScenes: an id both sides created differently keeps both, mine renamed to the next free number", () => {
	const stroke = (id: string, x: number): DrawingObject => ({ id, z: 1, type: "stroke", brush: "pen", color: "ink", size: 4, points: [[x, x, 0.5]] });
	const r = mergeScenes(scene([stroke("s1", 0)]), scene([stroke("s1", 0), stroke("s2", 500)]), scene([stroke("s1", 0), stroke("s2", 100)]));
	assert.deepEqual(r.objects, [stroke("s1", 0), stroke("s2", 100), stroke("s3", 500)]);
	assert.deepEqual(ids(mergeScenes(scene([]), scene([box("o1", 1)]), scene([box("o1", 1)]))), ["o1"], "the same new object is not duplicated");
});

test("mergeRenames: the old prefix stays, numbered max+1 over the union (never a lower gap); several clashes stay distinct", () => {
	const stroke = (id: string, x: number): DrawingObject => ({ id, z: 1, type: "stroke", brush: "pen", color: "ink", size: 4, points: [[x, x, 0.5]] });
	const shape = (id: string, x: number): DrawingObject => ({ id, z: 1, type: "shape", shape: "line", color: "ink", strokeWidth: 2, x1: x, y1: 0, x2: 10, y2: 10 });
	const base = scene([stroke("s1", 0), box("o5", 1)]);
	const mine = scene([stroke("s1", 0), box("o5", 1), stroke("s3", 5), shape("s4", 6), box("o7", 2, 9), stroke("x1", 8)]);
	const theirs = scene([stroke("s1", 0), box("o5", 1), stroke("s3", 2), shape("s4", 3), box("o7", 2, 3), stroke("s9", 4), stroke("x1", 1)]);
	assert.deepEqual([...mergeRenames(base, mine, theirs)], [["s3", "s10"], ["s4", "s11"], ["o7", "o8"], ["x1", "o9"]]);
	assert.deepEqual(renameObjects(scene([stroke("s2", 5)], ["c1"]), new Map([["s2", "s5"]])), scene([stroke("s5", 5)], ["c1"]));
});
