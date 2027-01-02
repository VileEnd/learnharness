/** canvas_write on a canvas task: the tutor writes a hint into the open task's draft (deterministic, no LLM). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProberTools, createTeacherTools } from "../src/agent/tools.ts";
import { practiceTools } from "../src/agent/tools/practice.ts";
import { newHintRequest, openCanvasTaskId, type LhMessage } from "../src/core/native-messages.ts";
import type { DrawingScene } from "../src/core/canvas-core.ts";
import { drawingStore } from "../src/store/drawings.ts";
import { call, result } from "./learner-helpers.ts";

const posed = (id: string, tool = "work", args: Record<string, unknown> = { question: "Solve it." }): LhMessage[] => [call(id, tool, args), result(id, tool, { ok: true })];
const line: DrawingScene = { version: 1, objects: [{ id: "o1", z: 1, type: "text", x: 40, y: 40, w: 200, h: 60, source: "3x = 12 hint?" }] };

let n = 0;
function setup(messages: LhMessage[], opts: { canvas?: boolean } = {}) {
	const chatId = `c_hint_${process.pid}_${n++}`;
	let changed = 0;
	const ctx = {
		chatId,
		chatStore: { getChat: () => ({ messages }) } as never,
		drawingStore,
		canvas: opts.canvas ?? true,
		onBoardChanged: () => void changed++,
		libraryRoot: "/nonexistent-library",
	};
	return { chatId, ctx, changed: () => changed };
}
type Registry = Record<string, { execute: (id: string, input: never, signal: never) => Promise<{ content: unknown[]; isError?: boolean }> }>;
const write = async (registry: Registry, blocks: unknown) => {
	const r = await registry.canvas_write!.execute("call_hinthint", { blocks } as never, undefined as never);
	return { error: r.isError === true, text: (r.content[0] as { text: string }).text };
};

describe("canvas_write on a canvas task", () => {
	it("teacher, prober and practice write into the draft of the task that is open", async () => {
		const registries: Array<[string, LhMessage[], (ctx: never) => unknown]> = [
			["work", posed("w1"), (ctx) => createTeacherTools(ctx)],
			["sketch", posed("k1", "sketch"), (ctx) => createProberTools(ctx)],
			["problem", posed("p1", "problem", { statement: "Solve it.", canvas: true }), (ctx) => practiceTools(ctx)],
		];
		for (const [tool, messages, create] of registries) {
			const id = openCanvasTaskId(messages)!;
			const { chatId, ctx, changed } = setup(messages);
			drawingStore.writeDraft(chatId, id, line, 0);
			const r = await write(create(ctx as never) as Registry, [{ type: "markdown", source: "What does the 3 do to x?", near: { object: "o1" } }]);
			assert.equal(r.error, false, `${tool}: ${r.text}`);
			const draft = drawingStore.readDraft(chatId, id)!;
			assert.equal(draft.rev, 2);
			assert.deepEqual(draft.scene.objects[0], line.objects[0], "his own work is untouched");
			const added = draft.scene.objects[1] as { by?: string; x: number; y: number };
			assert.deepEqual([added.by, added.x, added.y], ["ai", 272, 40]);
			assert.equal(changed(), 1);
		}
	});

	it("reads grid cells on the newest drawing he sent for that task", async () => {
		const { chatId, ctx } = setup([]);
		const { drawingId } = drawingStore.saveSubmission(chatId, line, new Uint8Array([1]));
		const messages = [...posed("w1"), newHintRequest("w1", 1, { drawingId })];
		const registry = createTeacherTools({ ...ctx, chatStore: { getChat: () => ({ messages }) } as never } as never) as unknown as Registry;
		drawingStore.writeDraft(chatId, "w1", line, 0);
		assert.equal((await write(registry, [{ type: "text", source: "x", near: { cell: "H1" } }])).error, false);
		const added = drawingStore.readDraft(chatId, "w1")!.scene.objects[1] as { x: number };
		// The padded box is 264 wide from x 8, so column H ends at 272.
		assert.equal(added.x, 304);
	});

	it("an undo back to an earlier drawing reads the cells on that one (drawing ids repeat)", async () => {
		const { chatId, ctx } = setup([]);
		const wide: DrawingScene = { version: 1, objects: [{ ...line.objects[0]!, w: 900 } as DrawingScene["objects"][number]] };
		const [a, b] = [line, wide].map((s) => drawingStore.saveSubmission(chatId, s, new Uint8Array([1])).drawingId);
		const messages = [...posed("w1"), ...[a, b, a].map((drawingId, i) => newHintRequest("w1", i + 1, { drawingId: drawingId! }))];
		const registry = createTeacherTools({ ...ctx, chatStore: { getChat: () => ({ messages }) } as never } as never) as unknown as Registry;
		drawingStore.writeDraft(chatId, "w1", line, 0);
		await write(registry, [{ type: "text", source: "x", near: { cell: "H1" } }]);
		assert.equal((drawingStore.readDraft(chatId, "w1")!.scene.objects[1] as { x: number }).x, 304);
	});

	it("with no open canvas it refuses and says to answer in the chat", async () => {
		const closed = [...posed("w1"), call("g1", "grade", { question: "w1", grade: "correct" }), result("g1", "grade", { ok: true })];
		const noCanvas = posed("p1", "problem", { statement: "Solve it." });
		for (const registry of [createTeacherTools(setup(closed).ctx as never), practiceTools(setup(noCanvas).ctx as never)]) {
			const r = await write(registry as unknown as Registry, [{ type: "text", source: "x" }]);
			assert.equal(r.error, true);
			assert.match(r.text, /no open canvas.*chat/i);
		}
	});

	it("is armed like annotate: on a canvas turn, or when the record already holds a drawing", () => {
		const names = (messages: LhMessage[], canvas: boolean) => Object.keys(createTeacherTools(setup(messages, { canvas }).ctx as never)).filter((t) => t === "annotate" || t === "canvas_write").sort();
		assert.deepEqual(names([], true), ["annotate", "canvas_write"]);
		assert.deepEqual(names([...posed("w1"), newHintRequest("w1", 1, { drawingId: "drw_1" })], false), ["annotate", "canvas_write"]);
		assert.deepEqual(names([], false), []);
	});
});
