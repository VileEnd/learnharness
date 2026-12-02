import assert from "node:assert/strict";
import { test } from "node:test";
import { isNotesKind, mergeScenes, validateDrawingScene, type DrawingObject, type DrawingScene } from "../src/core/index.ts";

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
