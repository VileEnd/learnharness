/** Unit tests - the notes agent: canvas_write, its registry and its prompt (deterministic, no LLM). */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import { drawingStore } from "../src/store/drawings.ts";
import { notesTools, type NotesToolContext } from "../src/agent/tools/canvas-write.ts";
import { composeInstructions, createNotesAgent } from "../src/agent/teacher-agent.ts";
import { NOTES_BOARD_ID } from "../src/core/notes-canvas.ts";
import type { DrawingScene } from "../src/core/canvas-core.ts";

const canvasWriteTool = (ctx: NotesToolContext) => notesTools(ctx).canvas_write!;

let n = 0;
function setup() {
	const chatId = `c_notes_${process.pid}_${n++}`;
	let changed = 0;
	const ctx: NotesToolContext = {
		chatId,
		chatStore: { getChat: () => ({ messages: [] }) },
		drawingStore,
		onBoardChanged: () => void changed++,
		libraryRoot: "/nonexistent-library",
	};
	return { chatId, ctx, changed: () => changed };
}
const run = (t: ReturnType<typeof canvasWriteTool>, id: string, input: unknown) => t.execute(id, input as never, undefined as never);
const text = (r: Awaited<ReturnType<typeof run>>) => (r.content[0] as { text: string }).text;

test("canvas_write on an empty board writes rev 1 with an ai object and names the id", async () => {
	const { chatId, ctx, changed } = setup();
	const r = await run(canvasWriteTool(ctx), "call_abcdefghijkl", { blocks: [{ type: "text", source: "hello" }] });
	assert.notEqual(r.isError, true);
	const draft = drawingStore.readDraft(chatId, NOTES_BOARD_ID)!;
	assert.equal(draft.rev, 1);
	assert.equal(draft.scene.objects.length, 1);
	assert.equal((draft.scene.objects[0] as { by?: string }).by, "ai");
	assert.equal(draft.scene.objects[0]!.id, "ai_efghijkl_0");
	assert.match(text(r), /Wrote 1 block: ai_efghijkl_0\./);
	assert.equal(changed(), 1);
});

test("canvas_write at rev 3 writes rev 4 and keeps earlier objects", async () => {
	const { chatId, ctx } = setup();
	let scene: DrawingScene = { version: 1, objects: [] };
	let rev = 0;
	for (let i = 0; i < 3; i++) {
		scene = { version: 1, objects: [...scene.objects, { id: `u${i}`, z: i, type: "text", x: 0, y: i * 100, w: 100, h: 40, source: `m${i}` }] };
		const w = drawingStore.writeDraft(chatId, NOTES_BOARD_ID, scene, rev);
		assert.equal(w.ok, true);
		rev = (w as { rev: number }).rev;
	}
	assert.equal(rev, 3);
	await run(canvasWriteTool(ctx), "call_12345678", { blocks: [{ type: "markdown", source: "# x" }, { type: "latex", source: "x^2" }] });
	const draft = drawingStore.readDraft(chatId, NOTES_BOARD_ID)!;
	assert.equal(draft.rev, 4);
	assert.deepEqual(draft.scene.objects.slice(0, 3), scene.objects);
	assert.equal(draft.scene.objects.length, 5);
});

test("canvas_write with an empty toolCallId twice gives unique ids and a readable board", async () => {
	const { chatId, ctx } = setup();
	await run(canvasWriteTool(ctx), "", { blocks: [{ type: "text", source: "a" }, { type: "text", source: "b" }] });
	const r = await run(canvasWriteTool(ctx), "", { blocks: [{ type: "text", source: "c" }] });
	assert.notEqual(r.isError, true);
	const draft = drawingStore.readDraft(chatId, NOTES_BOARD_ID)!;
	assert.deepEqual(draft.scene.objects.map((o) => o.id), ["ai__0", "ai__1", "ai__2"]);
});

test("canvas_write with a bad anchor is invalid input and leaves the board alone", async () => {
	const { chatId, ctx, changed } = setup();
	const r = await run(canvasWriteTool(ctx), "call_zzzzzzzz", { blocks: [{ type: "text", source: "x", near: { object: "nope" } }] });
	assert.equal(r.isError, true);
	assert.match(text(r), /nope is not on the board/);
	assert.equal(drawingStore.readDraft(chatId, NOTES_BOARD_ID), null);
	assert.equal(changed(), 0);
});

test("the notes registry is canvas_write, annotate and the library tools", () => {
	const { ctx } = setup();
	const faux = createFauxCore({});
	const agent = createNotesAgent(ctx, { engine: { model: faux.getModel(), streamFn: faux.streamSimple } });
	const names = agent.state.tools.map((t: { name: string }) => t.name).sort();
	assert.deepEqual(names, ["annotate", "canvas_write", "find", "grep", "ls", "read"]);
});

test("the notes prompt says Only add and never mentions probe_done", () => {
	const p = composeInstructions("notes");
	assert.match(p, /Only add/);
	assert.doesNotMatch(p, /probe_done/);
});

test("notes ends no turn on any tool", async () => {
	const { NOTES_TURN_ENDERS, turnEndersFor } = await import("../src/agent/teacher-agent.ts");
	assert.deepEqual(NOTES_TURN_ENDERS, []);
	assert.deepEqual(turnEndersFor("notes"), []);
	assert.notDeepEqual(turnEndersFor("teacher"), []);
});

test("an unreadable board is never overwritten, by the store or by canvas_write", async () => {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const { PATHS } = await import("../config.ts");
	const { chatId, ctx, changed } = setup();
	drawingStore.writeDraft(chatId, NOTES_BOARD_ID, { version: 1, objects: [] }, 0);
	const file = path.join(PATHS.drawings, chatId, "drafts", `${NOTES_BOARD_ID}.json`);
	fs.writeFileSync(file, JSON.stringify({ rev: 2, scene: { version: 1, objects: [{ id: "x", type: "hologram" }] } }));
	const before = fs.readFileSync(file);
	assert.deepEqual(drawingStore.writeDraft(chatId, NOTES_BOARD_ID, { version: 1, objects: [] }, 0), { ok: false, current: null });
	assert.deepEqual(fs.readFileSync(file), before);
	const r = await run(canvasWriteTool(ctx), "call_abcdefgh", { blocks: [{ type: "text", source: "hi" }] });
	assert.equal(r.isError, true);
	assert.match(text(r), /could not be read, so nothing was written/);
	assert.deepEqual(fs.readFileSync(file), before);
	assert.equal(changed(), 0);
});

test("canvas_write retries after a concurrent write and keeps it", async () => {
	const { chatId, ctx, changed } = setup();
	const concurrent = { id: "u1", z: 0, type: "text" as const, x: 0, y: 0, w: 360, h: 40, source: "mine" };
	let first = true;
	const racing = {
		...drawingStore,
		writeDraft(c: string, id: string, scene: DrawingScene, baseRev: number) {
			if (first) {
				first = false;
				drawingStore.writeDraft(c, id, { version: 1, objects: [concurrent] }, baseRev);
			}
			return drawingStore.writeDraft(c, id, scene, baseRev);
		},
	};
	const r = await run(canvasWriteTool({ ...ctx, drawingStore: racing }), "call_racerace", { blocks: [{ type: "text", source: "added" }] });
	assert.notEqual(r.isError, true);
	const draft = drawingStore.readDraft(chatId, NOTES_BOARD_ID)!;
	assert.equal(draft.rev, 2);
	assert.equal(draft.scene.objects.length, 2);
	assert.deepEqual(draft.scene.objects.find((o) => o.id === "u1"), concurrent);
	const added = draft.scene.objects.find((o) => o.id === "ai_racerace_0")!;
	assert.ok(added);
	const a = added as { y: number; h: number };
	assert.ok(a.y >= concurrent.y + concurrent.h, "placed below the concurrent object");
	assert.equal(changed(), 1);
});
