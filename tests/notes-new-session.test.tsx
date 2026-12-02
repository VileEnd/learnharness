/**
 * New notes: the title becomes the session title and NOTHING runs. No
 * first message is stashed for the chat page and none is posted ("quiet
 * until asked"); no model or key guard applies.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { it } from "node:test";
import { startDraftSession, notesTitle } from "../components/new-session.tsx";

function harness() {
	const calls: { url: string; method?: string; body?: unknown }[] = [];
	const stash: Record<string, string> = {};
	const prev = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
	Object.defineProperty(globalThis, "sessionStorage", {
		configurable: true,
		value: { getItem: (k: string) => stash[k] ?? null, setItem: (k: string, v: string) => { stash[k] = v; }, removeItem: (k: string) => { delete stash[k]; } },
	});
	const fetchLike = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
		return Response.json({ id: "n1" });
	}) as typeof fetch;
	const restore = () => {
		if (prev) Object.defineProperty(globalThis, "sessionStorage", prev);
		else Reflect.deleteProperty(globalThis, "sessionStorage");
	};
	return { calls, stash, fetchLike, restore };
}

it("a notes draft creates { title, kind: notes }, stashes nothing and sends no message", async () => {
	const h = harness();
	try {
		const target = await startDraftSession("Linear algebra", h.fetchLike, "notes");
		assert.equal(target, "/chat/n1");
		assert.equal(h.calls.length, 1, "only the create call");
		assert.deepEqual(h.calls[0]!.body, { title: "Linear algebra", kind: "notes" });
		assert.equal(h.calls[0]!.url, "/api/chats");
		assert.deepEqual(h.stash, {}, "nothing for the chat page to auto-send");
	} finally {
		h.restore();
	}
});

it("an empty title creates Notes <Berlin date>", async () => {
	const h = harness();
	try {
		await startDraftSession("   ", h.fetchLike, "notes");
		const title = (h.calls[0]!.body as { title: string }).title;
		assert.match(title, /^Notes \d{4}-\d{2}-\d{2}$/);
		assert.equal(notesTitle(new Date("2026-12-03T23:30:00Z")), "Notes 2026-12-04");
	} finally {
		h.restore();
	}
});

it("a teach draft still stashes its first message and an empty one is refused", async () => {
	const h = harness();
	try {
		assert.equal(await startDraftSession("  ", h.fetchLike), null);
		await startDraftSession("hello", h.fetchLike);
		assert.ok(Object.keys(h.stash).length > 0);
	} finally {
		h.restore();
	}
});
