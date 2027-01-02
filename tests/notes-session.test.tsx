/**
 * THE NOTES PAGE (Task 7): the real Chat with kind "notes" mounted in linkedom over a scripted server. The board is
 * the main pane and the chat a side panel (tabs on a phone). Every send from the page takes the board as the
 * engine holds it NOW, uploads it (POST /drawings) and only then posts the message with the snapshot attached as a
 * `board: true` drawing; Check it is a send of fixed text. A teach chat has none of it. linkedom has no 2D context,
 * so painting never runs and the PNG export is replaced by one that names the scene's objects.
 */

import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { DrawingObject, DrawingScene, LhMessage } from "../src/core";

(globalThis as Record<string, unknown>).React = React;
const dom = parseHTML("<!doctype html><html><body></body></html>");
const win = dom.window as unknown as Record<string, unknown>;
const { document } = dom;
Object.assign(document, { oninput: null, compatMode: "CSS1Compat" });
const store = new Map<string, string>();
/** The viewport width the media queries answer for. */
let viewport = 1440;
const mediaMatches = (q: string) => {
	const max = /max-width:\s*(\d+)px/.exec(q);
	return max ? viewport <= Number(max[1]) : false;
};
Object.assign(win, {
	location: { hash: "", pathname: "/chat/chat_x", search: "", href: "http://localhost/chat/chat_x" },
	history: { replaceState() {}, pushState() {} },
	matchMedia: (q: string) => ({ matches: mediaMatches(q), addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
	localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
	screen: { width: 1440, height: 900 }, // canvas-capable: the Canvas pill would show where it is allowed
	getComputedStyle: () => ({ position: "absolute", getPropertyValue: () => "", paddingTop: "0px", paddingBottom: "0px" }),
});
Object.assign(globalThis, {
	window: dom.window,
	document,
	Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node,
	HTMLInputElement: dom.window.HTMLInputElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
	localStorage: win.localStorage,
	IS_REACT_ACT_ENVIRONMENT: true,
	CSS: { supports: () => true },
	getComputedStyle: win.getComputedStyle,
	// No paint in linkedom (no 2D context): frames never run.
	requestAnimationFrame: () => 0,
	cancelAnimationFrame: () => {},
	ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
});
Object.assign(dom.window.Element.prototype, { getAnimations: () => [], offsetWidth: 0, clientWidth: 0 });

type ChatMod = typeof import("../components/chat.tsx");
let Chat: ChatMod["Chat"];
let ServerEventsProvider: typeof import("../components/server-events.tsx").ServerEventsProvider;
let createRoot: typeof import("react-dom/client").createRoot;
let DraftShell: typeof import("../components/new-session.tsx").DraftShell;
before(async () => {
	({ Chat } = await import("../components/chat.tsx"));
	({ ServerEventsProvider } = await import("../components/server-events.tsx"));
	({ createRoot } = await import("react-dom/client"));
	({ DraftShell } = await import("../components/new-session.tsx"));
	// The PNG names the objects of the scene the engine holds when it is exported.
	const { CanvasEngine } = await import("../components/canvas/canvas-engine.ts");
	CanvasEngine.prototype.exportPng = async function (this: InstanceType<typeof CanvasEngine>) {
		return new Blob([`png:${this.getScene().objects.map((o) => o.id).join(",")}`], { type: "image/png" });
	};
});

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	store.clear();
	viewport = 1440;
});

const scene = (...objects: DrawingObject[]): DrawingScene => ({ version: 1, objects });
const text = (id: string, x = 0, y = 0): DrawingObject => ({ id, z: 0, type: "text", x, y, w: 200, h: 80, source: id }) as DrawingObject;
const SNAPSHOT_ID = "drw_0123456789ab";
const usage = { input: 0, output: 0, total: 0, cacheReads: 0, cacheWrites: 0 };

/** The scripted server: the board draft, the drawing upload, the chat POST and the record. Every request is logged in order. */
function fakeServer(board: DrawingScene | null, opts: { uploadFails?: boolean; record?: LhMessage[] } = {}) {
	const srv = {
		board: board ?? scene(),
		rev: board ? 1 : 0,
		log: [] as string[],
		uploads: [] as Array<{ scene: DrawingScene; png: string }>,
		posts: [] as Array<{ input: { type: string; text?: string; attachments?: unknown[] } }>,
		handlers: new Map<string, (data: string) => void>(),
		opens: [] as Array<() => void>,
		/** While set, the drawing upload waits for it (an upload still in flight). */
		uploadGate: null as Promise<void> | null,
	};
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		srv.log.push(`${method} ${url}`);
		if (url.endsWith("/drawings/drafts/board")) {
			if (method === "GET") return srv.rev === 0 ? Response.json({ error: "Not found" }, { status: 404 }) : Response.json({ scene: srv.board, rev: srv.rev });
			const body = JSON.parse(String(init!.body)) as { scene: DrawingScene; baseRev: number };
			srv.board = body.scene;
			srv.rev++;
			return Response.json({ rev: srv.rev });
		}
		if (url === "/api/chats/chat_x/drawings" && method === "POST") {
			if (srv.uploadGate) await srv.uploadGate;
			if (opts.uploadFails) return Response.json({ error: "The drawing is too large." }, { status: 413 });
			const form = init!.body as FormData;
			srv.uploads.push({ scene: JSON.parse(String(form.get("scene"))) as DrawingScene, png: await (form.get("png") as Blob).text() });
			return Response.json({ drawingId: SNAPSHOT_ID });
		}
		if (url === "/api/chat") {
			srv.posts.push(JSON.parse(String(init!.body)));
			return new Response(new ReadableStream({ start: (c) => c.close() }), { headers: { "Content-Type": "text/event-stream" } });
		}
		if (url.includes("/api/jobs")) return Response.json({ jobs: [], turnInFlight: false });
		if (url === "/api/chats/chat_x") return Response.json({ messages: opts.record ?? [] });
		return Response.json({ providers: [], models: [] });
	}) as typeof fetch;
	return srv;
}

const settle = (turns = 10) => act(async () => { for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r)); });

async function mountChat(kind: "teach" | "notes", srv: ReturnType<typeof fakeServer>, initialMessages: LhMessage[] = []) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<AppRouterContext.Provider value={{} as never}>
				<ServerEventsProvider connect={() => ({ close() {}, onOpen: (cb) => void srv.opens.push(cb), onEvent: (name, cb) => void srv.handlers.set(name, cb) })}>
					<Chat chatId="chat_x" title="t" initialMessages={initialMessages} kind={kind} initialConfigured />
				</ServerEventsProvider>
			</AppRouterContext.Provider>,
		);
	});
	await settle(20);
	const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
	return {
		host,
		q,
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

function fire(el: Element, type: string, props: Record<string, unknown> = {}) {
	const e = new dom.window.Event(type, { bubbles: true, cancelable: true });
	for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v });
	el.dispatchEvent(e);
}
const ptr = (x: number, y: number) => ({ pointerId: 1, pointerType: "mouse", button: 0, pressure: 0.5, clientX: x, clientY: y });
async function drawStroke(surface: Element, from = 10) {
	await act(async () => {
		fire(surface, "pointerdown", ptr(from, from));
		fire(surface, "pointermove", ptr(from + 30, from + 30));
		fire(surface, "pointerup", ptr(from + 50, from + 50));
	});
	await settle();
}
const click = async (el: Element) => {
	await act(async () => fire(el, "click", { button: 0 }));
	await settle(20);
};
/** The chat composer's field (a text block on the board may hold a textarea of its own). */
const composerOf = (host: HTMLElement) => host.querySelector('[data-testid="notes-chat"] form textarea') as unknown as HTMLTextAreaElement;
async function typeAndSend(host: HTMLElement, value: string) {
	const field = composerOf(host);
	assert.ok(field, "the composer");
	const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(field, value);
		field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
	await act(async () => field.closest("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
	await settle(20);
}
/** A notes turn that called canvas_write (an error result when `failed`), then answered. */
const wroteTurn = (failed = false): LhMessage[] => [
	{ id: "u1", role: "user", content: "write the definition", timestamp: 1 } as unknown as LhMessage,
	{
		id: "a1", role: "assistant", stopReason: "toolUse", usage, timestamp: 1, provider: "openrouter", model: "test",
		content: [{ type: "toolCall", id: "cw1", name: "canvas_write", arguments: { blocks: [] } }],
	} as unknown as LhMessage,
	{ id: "r1", role: "toolResult", toolCallId: "cw1", toolName: "canvas_write", isError: failed, content: [{ type: "text", text: failed ? "no" : "ok" }], timestamp: 1 } as unknown as LhMessage,
	{ id: "a2", role: "assistant", stopReason: "stop", usage, timestamp: 1, provider: "openrouter", model: "test", content: [{ type: "text", text: "Done." }] } as unknown as LhMessage,
];
const postsOf = (srv: ReturnType<typeof fakeServer>) => srv.log.filter((l) => l === "POST /api/chats/chat_x/drawings" || l === "POST /api/chat");

describe("the notes page", () => {
	it("a notes chat renders the board and the chat panel, with no plan, prober or Canvas pill; a teach chat renders neither", async () => {
		const notes = await mountChat("notes", fakeServer(null));
		assert.ok(notes.q("notes-board"), "the board pane");
		assert.ok(notes.q("canvas-workspace"), "the board itself");
		assert.ok(notes.q("notes-chat"), "the chat panel");
		assert.ok(composerOf(notes.host), "the composer is in the chat panel");
		assert.ok(!notes.q("notes-tabs"), "no tabs on a wide screen");
		assert.ok(!notes.q("plan-chip"), "no plan pill");
		assert.ok(!notes.host.querySelector('[data-phase="probe"]'), "no prober chip");
		assert.ok(!notes.q("stats-canvas"), "no Canvas pill");
		assert.ok(!notes.host.textContent?.includes("probing"), "no prober copy");
		await notes.unmount();

		const teach = await mountChat("teach", fakeServer(null));
		assert.ok(!teach.q("notes-board"), "no board");
		assert.ok(!teach.q("canvas-workspace"));
		assert.ok(!teach.q("notes-tabs"), "no tabs");
		assert.ok(teach.q("stats-canvas"), "the teach chat keeps its Canvas pill");
		await teach.unmount();
	});

	it("the chat panel collapses, and the choice is kept in localStorage", async () => {
		const page = await mountChat("notes", fakeServer(null));
		await click(page.q("notes-chat-collapse")!);
		assert.equal(store.get("lh.notes.chatCollapsed"), "1");
		assert.ok(page.q("notes-chat")!.hasAttribute("hidden"), "collapsed");
		await page.unmount();
		const again = await mountChat("notes", fakeServer(null));
		assert.ok(again.q("notes-chat")!.hasAttribute("hidden"), "still collapsed after a reload");
		await click(again.q("notes-chat-expand")!);
		assert.equal(store.get("lh.notes.chatCollapsed"), "0");
		assert.ok(!again.q("notes-chat")!.hasAttribute("hidden"));
		await again.unmount();
	});

	it("never sends anything on mount", async () => {
		const srv = fakeServer(scene(text("o1")));
		const page = await mountChat("notes", srv);
		assert.deepEqual(postsOf(srv), []);
		await page.unmount();
	});

	it("a send uploads the board as it is NOW (after the last autosave) before the message, attached as the board snapshot (Review Focus 5)", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const srv = fakeServer(null);
		const page = await mountChat("notes", srv);
		const surface = page.q("canvas-surface")!;
		await drawStroke(surface, 10);
		await act(async () => t.mock.timers.tick(2200));
		await settle(20);
		assert.equal(srv.board.objects.length, 1, "the first stroke was autosaved");
		await drawStroke(surface, 200);
		assert.equal(srv.board.objects.length, 1, "the second stroke is not saved yet");

		await typeAndSend(page.host, "what is this?");
		assert.deepEqual(postsOf(srv), ["POST /api/chats/chat_x/drawings", "POST /api/chat"], "the upload comes first");
		assert.equal(srv.uploads[0]!.scene.objects.length, 2, "the current scene, not the autosaved one");
		assert.equal(srv.uploads[0]!.png, `png:${srv.uploads[0]!.scene.objects.map((o) => o.id).join(",")}`);
		assert.deepEqual(srv.posts[0]!.input, { type: "text", text: "what is this?", attachments: [{ kind: "drawing", id: SNAPSHOT_ID, board: true }] });
		await page.unmount();
	});

	it("an empty board sends the message with no attachment and no upload", async () => {
		const srv = fakeServer(null);
		const page = await mountChat("notes", srv);
		await typeAndSend(page.host, "hello");
		assert.deepEqual(postsOf(srv), ["POST /api/chat"]);
		assert.deepEqual(srv.posts[0]!.input, { type: "text", text: "hello" });
		await page.unmount();
	});

	it("a failed upload shows the error and sends nothing; the text goes back to the composer", async () => {
		const srv = fakeServer(scene(text("o1")), { uploadFails: true });
		const page = await mountChat("notes", srv);
		await typeAndSend(page.host, "look");
		assert.deepEqual(postsOf(srv), ["POST /api/chats/chat_x/drawings"]);
		assert.match(page.q("notes-error")?.textContent ?? "", /too large/);
		assert.equal(composerOf(page.host).value, "look");
		await page.unmount();
	});

	it("Check it sends `Check this.` or the selected part, through the same snapshot path", async () => {
		const srv = fakeServer(scene(text("o1"), text("o2", 300, 0)));
		const page = await mountChat("notes", srv);
		await click(page.q("board-check")!);
		assert.deepEqual(postsOf(srv), ["POST /api/chats/chat_x/drawings", "POST /api/chat"]);
		assert.deepEqual(srv.posts[0]!.input, { type: "text", text: "Check this.", attachments: [{ kind: "drawing", id: SNAPSHOT_ID, board: true }] });
		await page.unmount();

		const srv2 = fakeServer(scene(text("o1"), text("o2", 300, 0)));
		const again = await mountChat("notes", srv2);
		await act(async () => fire(again.q("canvas-object-o2")!, "pointerdown", ptr(310, 10)));
		await settle();
		await click(again.q("board-check")!);
		assert.equal(srv2.posts[0]!.input.text, "Check this. Only the selected part: o2.");
		assert.deepEqual(srv2.posts[0]!.input.attachments, [{ kind: "drawing", id: SNAPSHOT_ID, board: true }]);
		await again.unmount();
	});

	it("Hint sends `Hint, please.` or the selected part, through the same snapshot path", async () => {
		const srv = fakeServer(scene(text("o1"), text("o2", 300, 0)));
		const page = await mountChat("notes", srv);
		await click(page.q("board-hint")!);
		assert.deepEqual(postsOf(srv), ["POST /api/chats/chat_x/drawings", "POST /api/chat"]);
		assert.deepEqual(srv.posts[0]!.input, { type: "text", text: "Hint, please.", attachments: [{ kind: "drawing", id: SNAPSHOT_ID, board: true }] });
		await page.unmount();

		const srv2 = fakeServer(scene(text("o1"), text("o2", 300, 0)));
		const again = await mountChat("notes", srv2);
		await act(async () => fire(again.q("canvas-object-o2")!, "pointerdown", ptr(310, 10)));
		await settle();
		await click(again.q("board-hint")!);
		assert.equal(srv2.posts[0]!.input.text, "Hint, please. About the selected part: o2.");
		await again.unmount();
	});

	it("one send at a time: Check it pressed twice posts once, and a composer send during the upload is held with its text kept", async () => {
		const srv = fakeServer(scene(text("o1")));
		let release!: () => void;
		srv.uploadGate = new Promise((r) => (release = r));
		const page = await mountChat("notes", srv);
		await act(async () => {
			fire(page.q("board-check")!, "click", { button: 0 });
			fire(page.q("board-check")!, "click", { button: 0 });
		});
		await settle(20);
		assert.ok(page.q("board-check")!.hasAttribute("disabled"), "Check it waits while the snapshot uploads");
		await typeAndSend(page.host, "and this?");
		assert.equal(composerOf(page.host).value, "and this?", "the composer send is held, its text kept");
		release();
		await settle(30);
		assert.deepEqual(postsOf(srv), ["POST /api/chats/chat_x/drawings", "POST /api/chat"], "one upload, one message");
		assert.equal(srv.posts[0]!.input.text, "Check this.");
		assert.equal(composerOf(page.host).value, "and this?");
		await page.unmount();
	});

	it("never continues on its own (Ruling R8): not on mount, sync, reconnect, record-changed or turn-settled", async () => {
		const ending = wroteTurn().slice(0, 3); // the record ends on canvas_write's result: a continuation would be owed
		const srv = fakeServer(null, { record: ending });
		const page = await mountChat("notes", srv, ending);
		await act(async () => srv.opens.forEach((open) => open())); // the first open: nothing missed
		await act(async () => srv.opens.forEach((open) => open())); // a reconnect: the resync syncs the record
		await act(async () => srv.handlers.get("record-changed")!(JSON.stringify({ chatId: "chat_x" })));
		assert.ok(srv.handlers.has("turn-settled"), "the page listens for turn-settled, so the step below really fires");
		await act(async () => srv.handlers.get("turn-settled")!(JSON.stringify({ chatId: "chat_x" })));
		await settle(40);
		assert.ok(srv.log.includes("GET /api/chats/chat_x"), "the record was synced");
		assert.deepEqual(postsOf(srv), [], "no POST /api/chat");
		await page.unmount();
	});

	it("a reconnect refetches the board (a board-changed missed while the channel was down)", async () => {
		const srv = fakeServer(scene(text("o1")));
		const page = await mountChat("notes", srv);
		srv.board = scene(text("o1"), text("ai_1", 0, 300));
		srv.rev = 2;
		await act(async () => srv.opens.forEach((open) => open()));
		await act(async () => srv.opens.forEach((open) => open()));
		await settle(20);
		assert.ok(page.q("canvas-object-ai_1"), "the AI's block is on the board");
		await page.unmount();
	});

	it("the composer asks about the notes; a sent board snapshot is a Canvas chip, a free drawing keeps its thumbnail", async () => {
		const FREE = "drw_00000000abcd";
		const sent = [
			{ id: "u1", role: "user", content: "Check this.", timestamp: 1, attachments: [{ kind: "drawing", id: SNAPSHOT_ID, board: true }, { kind: "drawing", id: FREE }] } as unknown as LhMessage,
		];
		const page = await mountChat("notes", fakeServer(null), sent);
		assert.equal(composerOf(page.host).getAttribute("placeholder"), "Ask about your notes\u2026");
		const chips = [...page.host.querySelectorAll('[data-testid="sent-attachment"]')];
		assert.deepEqual(chips.map((c) => c.getAttribute("data-kind")), ["board", "drawing"]);
		assert.equal(chips[0]!.textContent, "Canvas");
		assert.ok(!chips[0]!.querySelector("img"), "no thumbnail for the board");
		await page.unmount();
	});

	it("board-changed for this chat refetches the board", async () => {
		const srv = fakeServer(scene(text("o1")));
		const page = await mountChat("notes", srv);
		const gets = () => srv.log.filter((l) => l === "GET /api/chats/chat_x/drawings/drafts/board").length;
		const before = gets();
		srv.board = scene(text("o1"), text("ai_1", 0, 300));
		srv.rev = 2;
		await act(async () => srv.handlers.get("board-changed")!(JSON.stringify({ chatId: "other" })));
		await settle(20);
		assert.equal(gets(), before, "another chat's board is not ours");
		await act(async () => srv.handlers.get("board-changed")!(JSON.stringify({ chatId: "chat_x" })));
		await settle(20);
		assert.equal(gets(), before + 1);
		assert.ok(page.q("canvas-object-ai_1"), "the AI's block is on the board");
		await page.unmount();
	});

	it("at 400 px: tabs Canvas | Chat; after a turn with canvas_write, Show on canvas switches to the Canvas tab", async () => {
		viewport = 400;
		const wrote = wroteTurn();
		const page = await mountChat("notes", fakeServer(null), wrote);
		const tabs = page.q("notes-tabs")!;
		assert.ok(tabs, "the tabs");
		assert.deepEqual([...tabs.querySelectorAll('[role="tab"]')].map((b) => b.textContent), ["Canvas", "Chat"]);
		assert.ok(!page.q("notes-board")!.hasAttribute("hidden"), "the Canvas tab first");
		assert.ok(page.q("notes-chat")!.hasAttribute("hidden"));
		const underline = (id: string) => /(^|\s)border-b-foreground(\s|$)/.test(page.q(id)!.className);
		assert.deepEqual([underline("notes-tab-canvas"), underline("notes-tab-chat")], [true, false], "the active tab is underlined in full ink");
		await click(page.q("notes-tab-chat")!);
		assert.deepEqual([underline("notes-tab-canvas"), underline("notes-tab-chat")], [false, true]);
		assert.ok(page.q("notes-board")!.hasAttribute("hidden"));
		assert.ok(!page.q("notes-chat")!.hasAttribute("hidden"));
		await click(page.q("notes-show-on-canvas")!);
		assert.ok(!page.q("notes-board")!.hasAttribute("hidden"), "back on the Canvas tab");
		assert.ok(page.q("notes-chat")!.hasAttribute("hidden"));
		await page.unmount();

		const plain = await mountChat("notes", fakeServer(null), wrote.slice(0, 1).concat(wrote[3]!));
		await click(plain.q("notes-tab-chat")!);
		assert.ok(!plain.q("notes-show-on-canvas"), "no canvas_write in the turn: no link");
		await plain.unmount();

		const failed = await mountChat("notes", fakeServer(null), wroteTurn(true));
		await click(failed.q("notes-tab-chat")!);
		assert.ok(!failed.q("notes-show-on-canvas"), "a canvas_write that failed wrote nothing: no link");
		await failed.unmount();
	});
});

describe("the notes draft page", () => {
	it("has no Canvas pill (the teach draft keeps it)", async () => {
		const mountShell = async (mode: "teach" | "notes") => {
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);
			await act(async () => root.render(<DraftShell busy={false} text="" onChange={() => {}} onSend={() => {}} mode={mode} />));
			const has = !!host.querySelector('[data-testid="stats-canvas"]');
			await act(async () => root.unmount());
			host.remove();
			return has;
		};
		globalThis.fetch = (async () => Response.json({ providers: [], models: [] })) as typeof fetch;
		assert.equal(await mountShell("teach"), true);
		assert.equal(await mountShell("notes"), false);
	});
});
