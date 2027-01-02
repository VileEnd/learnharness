/**
 * THE NOTES BOARD (Task 6): CanvasWorkspace `mode: "board"` mounted in linkedom with effects. The board draft
 * endpoint is a small in-memory fake (GET/PUT with the server's revision rule), so the merge on refresh, the
 * merge-and-retry on a 409, the unreadable board and Check it run against the real save path. Pointer events
 * drive the real CanvasEngine (linkedom has no 2D context, so painting is never scheduled).
 */

import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { annotationsOf, boardSnapshotIdsOfRecord, drawingIdsOfRecord, resolveTargetRect, sceneBoundingBox, type DrawingObject, type DrawingScene } from "../src/core";
import { patchObject } from "../components/canvas/object-edit.ts";
import { pickBoardDraft } from "../components/canvas/draft.ts";

(globalThis as Record<string, unknown>).React = React;
const dom = parseHTML("<!doctype html><html><body></body></html>");
const win = dom.window as unknown as Record<string, unknown>;
const store = new Map<string, string>();
win.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
win.getComputedStyle = () => ({ position: "absolute" });
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	IS_REACT_ACT_ENVIRONMENT: true,
	CSS: { supports: () => false },
	getComputedStyle: win.getComputedStyle,
	// No paint in linkedom (no 2D context): frames never run.
	requestAnimationFrame: () => 0,
	cancelAnimationFrame: () => {},
});

type Mod = typeof import("../components/canvas/canvas-workspace.tsx");
type InkMod = typeof import("../components/notes/board-ink.ts");
let CanvasWorkspace: Mod["CanvasWorkspace"];
let notesMarksOf: InkMod["notesMarksOf"];
let markedSnapshotIds: InkMod["markedSnapshotIds"];
let createRoot: typeof import("react-dom/client").createRoot;
before(async () => {
	({ CanvasWorkspace } = await import("../components/canvas/canvas-workspace.tsx"));
	({ notesMarksOf, markedSnapshotIds } = await import("../components/notes/board-ink.ts"));
	({ createRoot } = await import("react-dom/client"));
});

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	store.clear();
});

const scene = (...objects: DrawingObject[]): DrawingScene => ({ version: 1, objects });
const text = (id: string, x = 0, y = 0, extra: Partial<DrawingObject> = {}): DrawingObject => ({ id, z: 0, type: "text", x, y, w: 200, h: 80, source: id, ...extra }) as DrawingObject;
const aiBlock = (id = "ai_x_0"): DrawingObject => ({ id, z: 5, by: "ai", type: "markdown", x: 0, y: 300, w: 360, h: 52, source: "From the AI" });
const stroke = (id: string): DrawingObject => ({ id, z: 1, type: "stroke", brush: "pen", color: "ink", size: 4, points: [[10, 10, 0.5], [40, 40, 0.5]] });

/** The board draft endpoint: rev 0 = no draft (404), stale baseRev = 409 with the current draft, unreadable = 409 without one. */
function fakeServer(initial: DrawingScene | null) {
	const srv = {
		scene: initial ?? scene(),
		rev: initial ? 1 : 0,
		unreadable: false,
		/** A PUT refused with this status and body (not a 409). */
		refuse: null as { status: number; json: unknown } | null,
		snapshots: {} as Record<string, DrawingScene>,
		snapshotGets: [] as string[],
		puts: [] as Array<{ scene: DrawingScene; baseRev: number; status: number; keepalive?: boolean }>,
		gets: 0,
	};
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const snap = /\/drawings\/(drw_\w+)$/.exec(url);
		if (snap) srv.snapshotGets.push(snap[1]!);
		if (snap && srv.snapshots[snap[1]!]) return Response.json({ scene: srv.snapshots[snap[1]!] });
		if (!url.endsWith("/drawings/drafts/board")) return Response.json({ error: "Not found" }, { status: 404 });
		if (!init?.method || init.method === "GET") {
			srv.gets++;
			if (srv.unreadable || srv.rev === 0) return Response.json({ error: "Not found" }, { status: 404 });
			return Response.json({ scene: srv.scene, rev: srv.rev });
		}
		const body = JSON.parse(String(init.body)) as { scene: DrawingScene; baseRev: number };
		const reply = (status: number, json: unknown) => {
			srv.puts.push({ ...body, status, ...(init.keepalive ? { keepalive: true } : {}) });
			return Response.json(json, { status });
		};
		if (srv.unreadable) return reply(409, { error: "Conflict" });
		if (srv.refuse) return reply(srv.refuse.status, srv.refuse.json);
		if (body.baseRev !== srv.rev) return reply(409, { scene: srv.scene, rev: srv.rev });
		srv.scene = body.scene;
		srv.rev++;
		return reply(200, { rev: srv.rev });
	}) as typeof fetch;
	return srv;
}

/** Let effects, fetches and renders run: macrotask turns via setImmediate, which mock.timers leaves alone. */
const settle = (turns = 10) => act(async () => { for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r)); });
const AFTER_AUTOSAVE = 2200;
type Timers = { tick: (ms: number) => void };
/** Past the 2 s autosave on the mocked clock, then let the save (and a retry) finish. */
async function autosave(timers: Timers) {
	await act(async () => timers.tick(AFTER_AUTOSAVE));
	await settle(30);
}

type BoardProps = Partial<React.ComponentProps<Mod["CanvasWorkspace"]>>;
async function mount(props: BoardProps = {}) {
	let get: () => DrawingScene = () => scene();
	const host = dom.document.createElement("div");
	dom.document.body.append(host);
	const root = createRoot(host);
	const el = (p: BoardProps) => (
		<CanvasWorkspace mode="board" embedded chatId="c1" callId="board" question="" onSubmit={() => {}} onMinimize={() => {}} onSceneRef={(g) => (get = g)} {...props} {...p} />
	);
	await act(async () => root.render(el({})));
	await settle();
	const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
	return {
		host,
		q,
		scene: () => get(),
		rerender: async (p: BoardProps) => {
			await act(async () => root.render(el(p)));
			await settle();
		},
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

function fire(el: Element, type: string, props: Record<string, unknown> = {}) {
	const e = new (dom.window as unknown as { Event: typeof Event }).Event(type, { bubbles: true, cancelable: true });
	for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v });
	el.dispatchEvent(e);
}
const ptr = (x: number, y: number) => ({ pointerId: 1, pointerType: "mouse", button: 0, pressure: 0.5, clientX: x, clientY: y });
async function strokeDown(surface: Element) {
	await act(async () => {
		fire(surface, "pointerdown", ptr(10, 10));
		fire(surface, "pointermove", ptr(40, 40));
	});
}
async function strokeUp(surface: Element) {
	await act(async () => fire(surface, "pointerup", ptr(60, 60)));
	await settle();
}
const click = async (el: Element) => {
	await act(async () => fire(el, "click", { button: 0 }));
	await settle();
};
const ids = (s: DrawingScene) => s.objects.map((o) => o.id).sort();
/** One pen stroke from (at, at). */
const draw = async (b: Awaited<ReturnType<typeof mount>>, at: number) => {
	await act(async () => {
		fire(b.q("canvas-surface")!, "pointerdown", ptr(at, at));
		fire(b.q("canvas-surface")!, "pointermove", ptr(at + 30, at + 30));
		fire(b.q("canvas-surface")!, "pointerup", ptr(at + 30, at + 30));
	});
};

describe("board mode", () => {
	it("has no Submit, Hint or Your thinking; it has Check it", async () => {
		fakeServer(null);
		const b = await mount({ onHint: () => {} });
		assert.ok(!b.q("canvas-submit"), "no Submit");
		assert.ok(!b.q("canvas-hint"), "no Hint");
		assert.ok(!b.q("canvas-thinking"), "no thinking field");
		assert.ok(!b.host.textContent?.includes("Your thinking"));
		assert.ok(b.q("board-check"), "Check it");
		assert.match(b.q("board-check")!.textContent ?? "", /Check it/);
		assert.notEqual(b.q("canvas-workspace")!.getAttribute("role"), "dialog", "embedded: not a modal");
		await b.unmount();
	});

	it("Check it: disabled on an empty board and while a turn runs; sends null or the selected id", async () => {
		fakeServer(null);
		const calls: Array<string | null> = [];
		const empty = await mount({ onCheck: (id) => calls.push(id) });
		assert.ok(empty.q("board-check")!.hasAttribute("disabled"), "empty board");
		await strokeDown(empty.q("canvas-surface")!);
		await strokeUp(empty.q("canvas-surface")!);
		assert.ok(!empty.q("board-check")!.hasAttribute("disabled"));
		await click(empty.q("board-check")!);
		assert.deepEqual([...calls], [null]);
		await empty.rerender({ onCheck: (id) => calls.push(id), turnBusy: true });
		assert.ok(empty.q("board-check")!.hasAttribute("disabled"), "turn busy");
		await empty.unmount();

		fakeServer(scene(text("o1"), text("o2", 300, 0)));
		const b = await mount({ onCheck: (id) => calls.push(id) });
		await act(async () => fire(b.q("canvas-object-o2")!, "pointerdown", ptr(310, 10)));
		await settle();
		await click(b.q("board-check")!);
		assert.deepEqual([...calls], [null, "o2"]);
		await b.unmount();
	});

	it("a refresh during a stroke merges the server board after the stroke ends, keeping the stroke (Review Focus 1)", async () => {
		const srv = fakeServer(null);
		const b = await mount({ boardRefreshKey: 0 });
		await strokeDown(b.q("canvas-surface")!);
		// The AI writes while the pen is down.
		srv.scene = scene(aiBlock());
		srv.rev = 1;
		await b.rerender({ boardRefreshKey: 1 });
		assert.ok(srv.gets >= 2, "the refresh fetched the board");
		await strokeUp(b.q("canvas-surface")!);
		assert.deepEqual(ids(b.scene()), ["ai_x_0", "s1"]);
		await b.unmount();
	});

	it("a 409 on save is merged and retried once, and ends saved with both sides", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const b = await mount();
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		srv.scene = scene(aiBlock());
		srv.rev = 1;
		await autosave(t.mock.timers);
		assert.deepEqual(srv.puts.map((p) => p.status), [409, 200]);
		assert.deepEqual(ids(srv.scene), ["ai_x_0", "s1"]);
		assert.deepEqual(ids(b.scene()), ["ai_x_0", "s1"]);
		await b.unmount();
	});

	it("an unreadable board stops autosave, keeps the local mirror and says so", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		srv.unreadable = true;
		const b = await mount();
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		await autosave(t.mock.timers);
		assert.equal(srv.puts.length, 1);
		assert.match(b.host.textContent ?? "", /This canvas couldn't be read\./);
		await act(async () => {
			fire(b.q("canvas-surface")!, "pointerdown", ptr(100, 100));
			fire(b.q("canvas-surface")!, "pointermove", ptr(140, 140));
			fire(b.q("canvas-surface")!, "pointerup", ptr(140, 140));
		});
		await autosave(t.mock.timers);
		assert.equal(srv.puts.length, 1, "never PUT again over it");
		const mirror = JSON.parse(store.get("lh:draft:c1:board") ?? "null") as { scene: DrawingScene } | null;
		assert.deepEqual(ids(mirror!.scene), ["s1", "s2"]);
		await b.unmount();
		assert.equal(srv.puts.length, 1, "not even on unmount");
	});

	it("an AI write is one undo step; undoing further never brings it back, redo does (history rebased, not cleared)", async () => {
		const srv = fakeServer(null);
		const b = await mount({ boardRefreshKey: 0 });
		for (const at of [10, 100]) await draw(b, at);
		srv.scene = scene(aiBlock());
		srv.rev = 1;
		await b.rerender({ boardRefreshKey: 1 });
		assert.deepEqual(ids(b.scene()), ["ai_x_0", "s1", "s2"]);
		const steps = [["canvas-undo", ["s1", "s2"]], ["canvas-undo", ["s1"]], ["canvas-redo", ["s1", "s2"]], ["canvas-redo", ["ai_x_0", "s1", "s2"]]] as const;
		for (const [button, expected] of steps) {
			await click(b.q(button)!);
			assert.deepEqual(ids(b.scene()), expected);
		}
		await b.unmount();
	});

	it("an undone AI write stays gone after the save and a later write", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const b = await mount({ boardRefreshKey: 0 });
		srv.scene = scene(aiBlock());
		srv.rev = 1;
		await b.rerender({ boardRefreshKey: 1 });
		await click(b.q("canvas-undo")!);
		await autosave(t.mock.timers);
		assert.deepEqual(ids(srv.scene), []);
		srv.scene = scene(aiBlock("ai_y_0"));
		srv.rev++;
		await b.rerender({ boardRefreshKey: 2 });
		assert.deepEqual(ids(b.scene()), ["ai_y_0"]);
		await b.unmount();
	});

	it("a stroke id both devices took keeps both strokes, mine renamed; undo takes back the renamed one", async () => {
		const srv = fakeServer(scene(stroke("s1")));
		const b = await mount({ boardRefreshKey: 0 });
		await act(async () => {
			fire(b.q("canvas-surface")!, "pointerdown", ptr(500, 500));
			fire(b.q("canvas-surface")!, "pointermove", ptr(530, 530));
			fire(b.q("canvas-surface")!, "pointerup", ptr(530, 530));
		});
		assert.deepEqual(ids(b.scene()), ["s1", "s2"]);
		// Another device drew its own s2 meanwhile.
		srv.scene = scene(stroke("s1"), { ...stroke("s2"), points: [[100, 100, 0.5]] } as DrawingObject);
		srv.rev = 2;
		await b.rerender({ boardRefreshKey: 1 });
		assert.deepEqual(ids(b.scene()), ["s1", "s2", "s3"]);
		assert.deepEqual((b.scene().objects.find((o) => o.id === "s2") as { points: unknown }).points, [[100, 100, 0.5]], "theirs keeps s2");
		await click(b.q("canvas-undo")!);
		assert.deepEqual(ids(b.scene()), ["s1", "s2"]);
		assert.deepEqual((b.scene().objects.find((o) => o.id === "s2") as { points: unknown }).points, [[100, 100, 0.5]]);
		await b.unmount();
	});

	it("a refused save shows on the board alert: too big for the caps, else not saved; a later save clears it", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const b = await mount();
		const draw = async (at: number) => {
			await act(async () => {
				fire(b.q("canvas-surface")!, "pointerdown", ptr(at, at));
				fire(b.q("canvas-surface")!, "pointermove", ptr(at + 30, at + 30));
				fire(b.q("canvas-surface")!, "pointerup", ptr(at + 30, at + 30));
			});
		};
		srv.refuse = { status: 400, json: { error: "too many points (max 200000)" } };
		await draw(10);
		await autosave(t.mock.timers);
		assert.equal(b.q("board-alert")?.textContent, "This canvas is too big to save. Remove something or start new notes.");
		srv.refuse = { status: 413, json: { error: "Payload Too Large" } };
		await draw(60);
		await autosave(t.mock.timers);
		assert.equal(b.q("board-alert")?.textContent, "This canvas is too big to save. Remove something or start new notes.");
		srv.refuse = { status: 500, json: { error: "boom" } };
		await draw(110);
		await autosave(t.mock.timers);
		assert.equal(b.q("board-alert")?.textContent, "This canvas couldn't be saved. Your changes are kept on this device for now.");
		srv.refuse = null;
		await draw(160);
		await autosave(t.mock.timers);
		assert.equal(b.q("board-alert"), null);
		assert.deepEqual(ids(srv.scene), ["s1", "s2", "s3", "s4"]);
		await b.unmount();
	});

	it("the mirror is written by the autosave, not per stroke; a full localStorage does not stop the save", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const b = await mount();
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		assert.equal(store.get("lh:draft:c1:board"), undefined, "no mirror per stroke");
		await autosave(t.mock.timers);
		assert.deepEqual(ids((JSON.parse(store.get("lh:draft:c1:board")!) as { scene: DrawingScene }).scene), ["s1"]);
		const ls = win.localStorage as { setItem: (k: string, v: string) => void };
		const setItem = ls.setItem;
		ls.setItem = () => {
			throw new Error("QuotaExceededError");
		};
		try {
			await act(async () => {
				fire(b.q("canvas-surface")!, "pointerdown", ptr(100, 100));
				fire(b.q("canvas-surface")!, "pointermove", ptr(140, 140));
				fire(b.q("canvas-surface")!, "pointerup", ptr(140, 140));
			});
			await autosave(t.mock.timers);
		} finally {
			ls.setItem = setItem;
		}
		assert.deepEqual(ids(srv.scene), ["s1", "s2"], "saved despite the quota error");
		await b.unmount();
	});

	it("a task canvas still mirrors every commit at once (only the board waits for the autosave)", async () => {
		fakeServer(null);
		const b = await mount({ mode: "task", callId: "call_task1", question: "Draw it" });
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		const m = JSON.parse(store.get("lh:draft:c1:call_task1") ?? "null") as { scene: DrawingScene; dirty: boolean } | null;
		assert.ok(m, "mirrored before any autosave");
		assert.deepEqual([ids(m!.scene), m!.dirty], [["s1"], true]);
		await b.unmount();
	});

	it("hidden saves at once with a normal request; visible catches up; pagehide uses keepalive only under 60 KiB", async () => {
		const srv = fakeServer(null);
		const b = await mount();
		const doc = dom.document as unknown as { visibilityState: string };
		const setVisibility = async (v: string) => {
			Object.defineProperty(doc, "visibilityState", { value: v, configurable: true });
			await act(async () => fire(dom.document as unknown as Element, "visibilitychange"));
			await settle();
		};
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		await setVisibility("hidden");
		assert.deepEqual(srv.puts.map((p) => [p.status, p.keepalive]), [[200, undefined]], "saved without waiting for the autosave");
		srv.scene = scene(stroke("s1"), aiBlock());
		srv.rev = 2;
		const gets = srv.gets;
		await setVisibility("visible");
		assert.equal(srv.gets, gets + 1, "coming back refreshes");
		assert.deepEqual(ids(b.scene()), ["ai_x_0", "s1"]);
		// pagehide: a small board goes keepalive, a big one (> 60 KiB) as a plain request.
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		await act(async () => fire(dom.window as unknown as Element, "pagehide"));
		await settle();
		assert.equal(srv.puts.at(-1)!.keepalive, true);
		await b.unmount();
	});

	it("pagehide sends a board over 60 KiB as a plain request, never keepalive", async () => {
		const big = (id: string, y: number) => text(id, 0, y, { source: "x".repeat(19_000) });
		const srv = fakeServer(scene(big("o1", 0), big("o2", 100), big("o3", 200), big("o4", 300)));
		const b = await mount();
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		await act(async () => fire(dom.window as unknown as Element, "pagehide"));
		await settle();
		assert.equal(srv.puts.length, 1);
		assert.equal(srv.puts[0]!.keepalive, undefined);
		await b.unmount();
	});

	it("the snapshot handle saves pending board edits before it uploads", async () => {
		const srv = fakeServer(null);
		let snap: (() => Promise<string | undefined>) | undefined;
		const b = await mount({ onSceneRef: (_g, s) => (snap = s) });
		await strokeDown(b.q("canvas-surface")!);
		await strokeUp(b.q("canvas-surface")!);
		assert.equal(srv.puts.length, 0, "the autosave has not run yet");
		await act(async () => {
			await snap!().catch(() => undefined);
		});
		assert.deepEqual(srv.puts.map((p) => p.status), [200]);
		assert.deepEqual(ids(srv.scene), ["s1"]);
		await b.unmount();
	});

	it("an AI block carries the provenance look", async () => {
		fakeServer(scene(text("o1"), aiBlock()));
		const b = await mount();
		assert.equal(b.q("canvas-object-ai_x_0")!.getAttribute("title"), "Written by the AI");
		assert.equal(b.q("canvas-object-o1")!.getAttribute("title"), null);
		// A visible AI chip in place of the generated id; a learner block keeps its id chip.
		const ai = b.q("canvas-object-ai_x_0")!;
		assert.equal(ai.querySelector('[data-testid="canvas-object-ai"]')?.textContent, "AI");
		assert.doesNotMatch(ai.textContent ?? "", /ai_x_0/);
		assert.match(ai.className, /(^|\s)border-l-3(\s|$)/);
		assert.match(ai.className, /(^|\s)border-l-ai(\s|$)/);
		assert.doesNotMatch(ai.getAttribute("style") ?? "", /border/, "a utility, not an inline colour");
		assert.doesNotMatch(b.q("canvas-object-o1")!.className, /border-l-ai/);
		assert.equal(b.q("canvas-object-o1")!.querySelector('[data-testid="canvas-object-ai"]'), null);
		assert.match(b.q("canvas-object-o1")!.textContent ?? "", /o1/);
		await b.unmount();
	});

	it("the AI chip and header tint use the AI token, not the theme accent", async () => {
		fakeServer(scene(aiBlock()));
		const b = await mount();
		const chip = b.q("canvas-object-ai_x_0")!.querySelector('[data-testid="canvas-object-ai"]')!;
		assert.match(chip.className, /(^|\s)bg-ai(\s|$)/);
		assert.match(chip.className, /(^|\s)text-ai-foreground(\s|$)/);
		assert.match(chip.parentElement!.className, /(^|\s)bg-ai\/5(\s|$)/);
		assert.doesNotMatch(b.q("canvas-object-ai_x_0")!.outerHTML, /lh-accent/);
		await b.unmount();
	});
});

// ---- teacher ink on the live board ----

/** A notes send: the board snapshot rides the user message as a `board: true` drawing (Ruling R6). */
const snapshot = (drawingId: string) => ({ role: "user", content: "Check this.", attachments: [{ kind: "drawing", id: drawingId, board: true }] });
/** A free drawing the learner attached from the pad: never a board snapshot. */
const freeDrawing = (drawingId: string) => ({ role: "user", content: "look", attachments: [{ kind: "drawing", id: drawingId }] });
const annotate = (callId: string, drawingId: string, marks: unknown[]) => [
	{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "annotate", arguments: { drawingId, marks } }] },
	{ role: "toolResult", toolCallId: callId, toolName: "annotate", content: [{ type: "text", text: "ok" }], isError: false, details: { ok: true } },
];

const D1 = "drw_000000000001";
const D2 = "drw_000000000002";

describe("a task canvas the tutor writes on", () => {
	const task = { mode: "task", question: "Solve it." } as const;

	it("a save that meets the tutor's write keeps his stroke and the block", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const b = await mount(task);
		await draw(b, 10);
		srv.scene = scene(aiBlock());
		srv.rev = 1;
		await autosave(t.mock.timers);
		assert.deepEqual(srv.puts.map((p) => p.status), [409, 200]);
		assert.deepEqual(ids(srv.scene), ["ai_x_0", "s1"]);
		assert.deepEqual(ids(b.scene()), ["ai_x_0", "s1"]);
		await b.unmount();
	});

	it("the write arrives while he works, after the stroke in progress, as one undo step", async () => {
		const srv = fakeServer(null);
		const b = await mount({ ...task, boardRefreshKey: 0 });
		await strokeDown(b.q("canvas-surface")!);
		srv.scene = scene(aiBlock());
		srv.rev = 1;
		await b.rerender({ boardRefreshKey: 1 });
		assert.deepEqual(ids(b.scene()), [], "never mid-stroke");
		await strokeUp(b.q("canvas-surface")!);
		assert.deepEqual(ids(b.scene()), ["ai_x_0", "s1"]);
		await click(b.q("canvas-undo")!);
		assert.deepEqual(ids(b.scene()), ["s1"]);
		await b.unmount();
	});

	it("Hint saves his newest strokes before it asks, so the tutor writes beside them", async () => {
		const srv = fakeServer(null);
		const b = await mount({ ...task, onHint: () => {} });
		await draw(b, 10);
		await click(b.q("canvas-hint")!);
		assert.deepEqual(srv.puts.map((p) => [p.status, ids(p.scene)]), [[200, ["s1"]]]);
		await b.unmount();
	});

	const surface = (b: Awaited<ReturnType<typeof mount>>) => {
		b.q("canvas-surface")!.getBoundingClientRect = () => ({ width: 400, height: 300, left: 0, top: 0 }) as DOMRect;
	};
	it("Hint waits for a save already on its way, then saves what he drew since", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const b = await mount({ ...task, onHint: () => {} });
		const through = globalThis.fetch;
		let release!: () => void;
		const held = new Promise<void>((r) => (release = r));
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "PUT") await held;
			return through(input, init);
		}) as typeof fetch;
		await draw(b, 10);
		await autosave(t.mock.timers);
		await draw(b, 100);
		await click(b.q("canvas-hint")!);
		release();
		await settle(30);
		assert.deepEqual(srv.puts.map((p) => [p.status, ids(p.scene)]), [[200, ["s1"]], [200, ["s1", "s2"]]]);
		await b.unmount();
	});

	/** Where his own text stands on screen: it moves only when the view does. */
	const placeOf = (b: Awaited<ReturnType<typeof mount>>) => b.q("canvas-object-o1")!.getAttribute("style");

	it("a block outside the view is brought into view", async () => {
		const srv = fakeServer(scene(text("o1")));
		const b = await mount({ ...task, boardRefreshKey: 0 });
		surface(b);
		const before = placeOf(b);
		srv.scene = scene(text("o1"), { ...aiBlock(), y: 2000 } as DrawingObject);
		srv.rev++;
		await b.rerender({ boardRefreshKey: 1 });
		assert.notEqual(placeOf(b), before);
		assert.equal(b.q("canvas-notice"), null);
		await b.unmount();
	});

	it("the tutor's ink in the same hint does not pull the view away from the block", async () => {
		const srv = fakeServer(scene(text("o1")));
		srv.snapshots.drw_h = scene(text("o1"));
		const b = await mount({ ...task, boardRefreshKey: 0 });
		surface(b);
		const far = { ...aiBlock(), y: 2000 } as DrawingObject;
		srv.scene = scene(text("o1"), far);
		srv.rev++;
		await b.rerender({ boardRefreshKey: 1 });
		const atBlock = placeOf(b);
		const use = (id: string, name: string, args: unknown) => [
			{ id: `c_${id}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" },
			{ id: `t_${id}`, role: "toolResult", toolCallId: id, toolName: name, isError: false, content: [] },
		];
		const messages = [
			{ id: "r1", role: "custom", customType: "hint-request", content: "Hint", display: true, details: { callId: "board", drawingId: "drw_h" }, timestamp: 1 },
			...use("c1", "canvas_write", { blocks: [{ type: "markdown", source: "From the AI" }] }),
			...use("a1", "annotate", { drawingId: "drw_h", marks: [{ kind: "circle", target: { object: "o1" } }] }),
		];
		await b.rerender({ boardRefreshKey: 1, messages });
		assert.ok(b.q("canvas-ink"), "the mark is drawn");
		assert.equal(placeOf(b), atBlock);
		await b.unmount();
	});

	it("while he is drawing the view stays his: a note offers to show the block", async () => {
		const srv = fakeServer(scene(text("o1")));
		const b = await mount({ ...task, boardRefreshKey: 0 });
		surface(b);
		await draw(b, 10);
		const before = placeOf(b);
		srv.scene = scene(text("o1"), { ...aiBlock(), y: 2000 } as DrawingObject);
		srv.rev++;
		await b.rerender({ boardRefreshKey: 1 });
		assert.equal(placeOf(b), before);
		assert.match(b.q("canvas-notice")!.textContent!, /Your tutor wrote on the canvas/);
		await click(b.q("canvas-notice-show")!);
		assert.notEqual(placeOf(b), before);
		assert.equal(b.q("canvas-notice"), null);
		await b.unmount();
	});

	it("reopened, it shows what the tutor wrote since he last drew, and not once he has drawn after it", async () => {
		const real = dom.window.HTMLElement.prototype.getBoundingClientRect;
		dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 400, height: 300, left: 0, top: 0 }) as DOMRect;
		const below = { ...aiBlock(), y: 2000, z: 5 } as DrawingObject;
		const places: Array<string | null> = [];
		for (const s of [scene(text("o1")), scene(text("o1"), below), scene(text("o1"), below, { ...stroke("s9"), z: 9 } as DrawingObject)]) {
			fakeServer(s);
			const b = await mount(task);
			places.push(placeOf(b));
			await b.unmount();
		}
		dom.window.HTMLElement.prototype.getBoundingClientRect = real;
		assert.notEqual(places[1], places[0]);
		assert.equal(places[2], places[0]);
	});

	it("the drawing pad keeps its rule: another device's newer drawing wins", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const b = await mount({ ...task, mode: "free" });
		await draw(b, 10);
		srv.scene = scene(text("o1"));
		srv.rev = 1;
		await autosave(t.mock.timers);
		assert.deepEqual(ids(b.scene()), ["o1"]);
		await b.unmount();
	});
});

describe("notesMarksOf (Review Focus 2)", () => {
	const snap = scene(text("o1"), text("o2"), text("o9"), stroke("s7"));
	const snaps = new Map([[D1, snap]]);
	const record = [
		snapshot(D1),
		...annotate("call_a", D1, [{ kind: "circle", target: { object: "o1" } }, { kind: "cross", target: { object: "o9" } }]),
		...annotate("call_b", D1, [{ kind: "note", target: { object: "o2" }, label: "why?" }]),
		...annotate("call_c", D1, [{ kind: "check", target: { cell: "A1" } }, { kind: "arrow", from: { object: "o1" }, to: { object: "o9" } }]),
	];
	it("folds every snapshot's annotations (the record has them)", () => {
		assert.deepEqual(drawingIdsOfRecord(record), [D1]);
		assert.equal(annotationsOf(record, D1).length, 3);
	});
	it("drops a mark on a deleted object and keeps a moved one at its board position", () => {
		const board = scene(text("o1", 500, 400), text("o2"));
		const out = notesMarksOf(record, board, snaps);
		const a = out.find((e) => e.callId === "call_a")!;
		assert.deepEqual(a.marks, [{ kind: "circle", target: { object: "o1" } }], "o9 is gone");
		const r = resolveTargetRect({ object: "o1" }, a.scene, a.box)!;
		assert.deepEqual({ x: r.x, y: r.y }, { x: 500, y: 400 }, "the moved object's current place");
		assert.ok(!out.some((e) => e.callId === "call_c"), "a cell mark and an arrow with a missing end are dropped");
	});
	it("draws marks from board snapshots only, never from a free drawing attached to a message", () => {
		const free = [freeDrawing(D2), ...annotate("call_f", D2, [{ kind: "circle", target: { object: "o1" } }])];
		assert.deepEqual(boardSnapshotIdsOfRecord([...record, ...free]), [D1]);
		const out = notesMarksOf([...record, ...free], scene(text("o1"), text("o2")), new Map([...snaps, [D2, snap]]));
		assert.ok(!out.some((e) => e.callId === "call_f"));
	});
	it("skips a dismissed call id", () => {
		const out = notesMarksOf(record, { ...scene(text("o1"), text("o2")), dismissed: ["call_b"] }, snaps);
		assert.deepEqual(out.map((e) => e.callId), ["call_a"]);
	});
	it("a stroke erased and redrawn under the same id is not the marked one; an unloaded snapshot draws nothing", () => {
		const crossed = [snapshot(D1), ...annotate("call_x", D1, [{ kind: "cross", target: { stroke: "s7" } }])];
		assert.equal(notesMarksOf(crossed, scene(stroke("s7")), snaps).length, 1, "the same stroke keeps its mark");
		const redrawn = { ...stroke("s7"), points: [[200, 200, 0.5], [260, 210, 0.5]] } as DrawingObject;
		assert.deepEqual(notesMarksOf(crossed, scene(redrawn), snaps), []);
		assert.deepEqual(notesMarksOf(crossed, scene(stroke("s7")), new Map()), [], "snapshot not loaded yet");
	});
	it("dismissing a note adds its call id to dismissed and saves", async () => {
		const srv = fakeServer(scene(text("o1"), text("o2", 300, 0)));
		srv.snapshots[D1] = snap;
		const b = await mount({ messages: record });
		assert.ok(b.q("board-ink"), "the marks are drawn");
		await click(b.q("board-ink-dismiss-call_b")!);
		assert.deepEqual(b.scene().dismissed, ["call_b"]);
		assert.ok(!b.q("board-ink-dismiss-call_b"), "the note is gone");
		await settle();
		assert.deepEqual(srv.scene.dismissed, ["call_b"], "saved");
		await b.unmount();
	});
});

describe("only marked snapshots are fetched", () => {
	const D3 = "drw_000000000003";
	const D4 = "drw_000000000004";
	const D5 = "drw_000000000005";
	const mark = [{ kind: "circle", target: { object: "o1" } }];
	const record = [snapshot(D3), snapshot(D4), snapshot(D5), ...annotate("call_3", D3, mark), ...annotate("call_5", D5, mark), ...annotate("call_5b", D5, mark)];
	it("markedSnapshotIds: a snapshot with a non-dismissed annotate call, in record order", () => {
		assert.deepEqual(markedSnapshotIds(record), [D3, D5]);
		assert.deepEqual(markedSnapshotIds(record, ["call_5"]), [D3, D5], "one of D5's calls is still live");
		assert.deepEqual(markedSnapshotIds(record, ["call_5", "call_5b"]), [D3]);
		assert.deepEqual(markedSnapshotIds([freeDrawing(D4), ...annotate("call_f", D4, mark)]), [], "a free drawing is no snapshot");
	});
	it("the board downloads only the marked, non-dismissed snapshots", async () => {
		const srv = fakeServer({ ...scene(text("o1")), dismissed: ["call_5", "call_5b"] });
		const b = await mount({ messages: record });
		assert.deepEqual(srv.snapshotGets, [D3]);
		await b.unmount();
	});
});

describe("notesMarksOf: same-object rules and boxes", () => {
	const mark = (target: object) => ({ kind: "circle", target });
	/** One snapshot holding `marked`, one circle on it; the live board holds `live`. Returns the marks kept. */
	const kept = (marked: DrawingObject, live: DrawingObject | null, target: object, board?: Partial<DrawingScene>) => {
		const record = [snapshot(D1), ...annotate("c1", D1, [mark(target)])];
		const out = notesMarksOf(record, { ...scene(...(live ? [live] : [])), ...board }, new Map([[D1, scene(marked)]]));
		return out.length === 0 ? 0 : out[0]!.marks.length;
	};
	const shape = (x1: number, extra: Partial<DrawingObject> = {}): DrawingObject => ({ id: "h1", z: 1, type: "shape", shape: "line", color: "ink", strokeWidth: 2, x1, y1: 0, x2: 50, y2: 50, ...extra }) as DrawingObject;
	const table = (cell: string, x = 0): DrawingObject => ({ id: "t1", z: 1, type: "table", x, y: 0, w: 100, h: 50, cells: [[cell]] });
	const image = (assetId: string, x = 0): DrawingObject => ({ id: "i1", z: 1, type: "image", x, y: 0, w: 100, h: 50, assetId });

	it("a shape, table, image or text keeps its mark when it is the same content, moved or not", () => {
		assert.equal(kept(shape(0), shape(0), { object: "h1" }), 1);
		assert.equal(kept(table("a"), table("a", 300), { object: "t1" }), 1, "a moved table");
		assert.equal(kept(image("a1"), image("a1", 300), { object: "i1" }), 1, "a moved image");
		assert.equal(kept(text("o1"), text("o1", 300), { object: "o1" }), 1, "a moved text");
	});
	it("an object with the same id but other geometry or content loses its mark", () => {
		assert.equal(kept(shape(0), shape(7), { object: "h1" }), 0);
		assert.equal(kept(shape(0), shape(0, { shape: "rect" } as Partial<DrawingObject>), { object: "h1" }), 0);
		assert.equal(kept(table("a"), table("b"), { object: "t1" }), 0);
		assert.equal(kept(image("a1"), image("a2"), { object: "i1" }), 0);
		assert.equal(kept(text("o1"), text("o1", 0, 0, { source: "changed" } as Partial<DrawingObject>), { object: "o1" }), 0);
		assert.equal(kept(text("o1"), { ...shape(0), id: "o1" }, { object: "o1" }), 0, "another type under the id");
	});
	it("a stroke target that names a non-stroke object, or nothing, or a missing id, drops", () => {
		assert.equal(kept(text("o1"), text("o1"), { stroke: "o1" }), 0, "a text is not a stroke");
		assert.equal(kept(text("o1"), text("o1"), {}), 0);
		assert.equal(kept(text("o1"), null, { object: "o1" }), 0, "gone from the board");
		assert.equal(kept(text("o1"), text("o1"), { object: "o2" }), 0, "never in the snapshot");
	});
	it("an arrow is kept only when both ends are the marked objects", () => {
		const snap = scene(text("o1"), text("o2", 300));
		const arrow = [snapshot(D1), ...annotate("c1", D1, [{ kind: "arrow", from: { object: "o1" }, to: { object: "o2" } }])];
		const run = (board: DrawingScene) => notesMarksOf(arrow, board, new Map([[D1, snap]]));
		assert.equal(run(scene(text("o1"), text("o2", 300)))[0]?.marks.length, 1);
		assert.deepEqual(run(scene(text("o1"))), []);
		assert.deepEqual(run(scene(text("o2", 300))), []);
	});
	it("the box is the live board's bounding box; an unmeasurable board falls back to 256 square", () => {
		const record = [snapshot(D1), ...annotate("c1", D1, [mark({ object: "o1" })])];
		const live = scene(text("o1", 10, 20));
		const out = notesMarksOf(record, live, new Map([[D1, scene(text("o1"))]]));
		assert.deepEqual(out[0]!.box, sceneBoundingBox(live));
		assert.equal(out[0]!.scene, live);
		const bare = { ...stroke("s1"), points: [] } as DrawingObject;
		const rec2 = [snapshot(D1), ...annotate("c2", D1, [{ kind: "circle", target: { stroke: "s1" } }])];
		const out2 = notesMarksOf(rec2, scene(bare), new Map([[D1, scene(bare)]]));
		assert.deepEqual(out2[0]!.box, { x: 0, y: 0, w: 256, h: 256 });
	});
});

describe("object edits keep provenance", () => {
	it("a moved by:ai block is still by:ai", () => {
		const moved = patchObject(scene(aiBlock()), "ai_x_0", { x: 40, y: 50, w: 400, h: 60 });
		assert.equal(moved.objects[0]!.by, "ai");
		assert.equal((moved.objects[0] as { x: number }).x, 40);
	});
});

describe("pickBoardDraft", () => {
	it("merges unsaved local strokes onto a server board the AI wrote to while closed", () => {
		const base = scene(stroke("s1"));
		const local = { scene: scene(stroke("s1"), stroke("s2")), rev: 1, dirty: true, base };
		const server = { scene: scene(stroke("s1"), aiBlock()), rev: 2 };
		const picked = pickBoardDraft(server, local)!;
		assert.equal(picked.from, "merged");
		assert.equal(picked.rev, 2);
		assert.deepEqual(ids(picked.scene), ["ai_x_0", "s1", "s2"]);
		assert.deepEqual(picked.base, server.scene);
	});
	it("a legacy mirror without base keeps pickDraft's rule; an offline open continues from the mirror's base", () => {
		const local = { scene: scene(stroke("s1"), stroke("s2")), rev: 1, dirty: true };
		assert.equal(pickBoardDraft({ scene: scene(aiBlock()), rev: 2 }, local)!.from, "server");
		const base = scene(stroke("s1"));
		const offline = pickBoardDraft(null, { ...local, base })!;
		assert.equal(offline.from, "local");
		assert.deepEqual(offline.base, base);
	});
});
