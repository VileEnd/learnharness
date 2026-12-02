/**
 * Notes-flow integration test: the third session kind (a board plus a chat,
 * quiet until asked). Mirrors practice-flow.test.ts: handleChatRequest + the
 * faux engine, zero tokens.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import { observeStream } from "../src/agent/request-log.ts";
import { setRequestSink } from "../src/agent/request-log.ts";
import { createNotesAgent } from "../src/agent/teacher-agent.ts";
import { NOTES_BOARD_ID, SERVER_EVENT_TYPES, subscribe } from "../src/core/index.ts";
import type { RequestLogLine } from "../src/core/contracts/usage.ts";
import { handleChatRequest } from "../src/server/chat-handler.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { chatStore } from "../src/store/chats.ts";
import { drawingStore } from "../src/store/drawings.ts";
import { POST as createChatRoute } from "../app/api/chats/route.ts";
import { PATHS } from "../config.ts";

process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const createdChats: string[] = [];
after(() => {
	for (const id of createdChats) {
		try {
			fs.unlinkSync(path.join(PATHS.chats, `${id}.json`));
		} catch {
			/* already gone */
		}
	}
});

function createNotesChat(title: string) {
	const chat = chatStore.createChat(title, "notes");
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	createdChats.push(chat.id);
	return chat;
}

function post(chatId: string, input: unknown): Request {
	return new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
}

async function drainTurn(req: Request, factory: Parameters<typeof handleChatRequest>[1]): Promise<void> {
	const cloned = req.clone();
	const ack = await handleChatRequest(req, factory);
	if (ack.status !== 200) assert.fail(`expected 200 ack, got ${ack.status}: ${await ack.text()}`);
	const { chatId } = (await cloned.json()) as { chatId: string };
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
}

function notesFactory(chatId: string, engine: PiEngine, onBoardChanged: () => void): Parameters<typeof handleChatRequest>[1] {
	return (opts) =>
		createNotesAgent(
			{ chatId, chatStore, drawingStore, onBoardChanged, libraryRoot: "/nonexistent-library" },
			{ engine, messages: opts.messages },
		);
}

function scripted(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { engine: undefined, model: faux.getModel(), streamFn: faux.streamSimple } as unknown as PiEngine;
}

describe("notes flow", () => {
	it("POST /api/chats with kind notes creates the record and starts no turn", async () => {
		const res = await createChatRoute(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "My notes", kind: "notes" }),
			}),
		);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { id?: string; chat?: { id: string } };
		const id = body.id ?? body.chat?.id;
		assert.ok(id);
		createdChats.push(id);
		const record = chatStore.getChat(id)!;
		assert.equal(record.kind, "notes");
		assert.equal(record.messages.length, 0);
		assert.equal(runningTurn(id), undefined);
	});

	it("a canvas_write turn adds an AI object, emits board-changed, and persists", async () => {
		const chat = createNotesChat("Test: notes write");
		const events: string[] = [];
		const off = subscribe((e) => {
			if (e.type === "board-changed") events.push((e as { chatId: string }).chatId);
		});
		const engine = scripted([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("canvas_write", { blocks: [{ type: "text", source: "Hello board" }] }, { id: "call-w1" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage([fauxText("Added a note.")]),
		]);
		try {
			await drainTurn(post(chat.id, { type: "text", text: "put a hello on the board" }), notesFactory(chat.id, engine, () => events.push(chat.id)));
		} finally {
			off();
		}
		const draft = drawingStore.readDraft(chat.id, NOTES_BOARD_ID);
		assert.equal(draft?.scene.objects.length, 1);
		assert.ok(events.includes(chat.id));
		const messages = chatStore.getChat(chat.id)!.messages;
		assert.ok(messages.some((m) => (m as { role?: string }).role === "toolResult" && (m as { toolName?: string }).toolName === "canvas_write"));
		assert.ok(messages.some((m) => JSON.stringify((m as { content?: unknown }).content).includes("Added a note.")));
	});

	it("board-changed is part of the event vocabulary the SSE channel wires", () => {
		assert.ok((SERVER_EVENT_TYPES as readonly string[]).includes("board-changed"));
	});

	it("a long notes turn never reaches the graph (no extraction, no attribution)", async () => {
		const chat = createNotesChat("Test: notes no extraction");
		const long = "A long explanation. ".repeat(2000);
		const engine = scripted([() => fauxAssistantMessage([fauxText(long)])]);
		await drainTurn(post(chat.id, { type: "text", text: "explain at length" }), notesFactory(chat.id, engine, () => {}));
		const { stores } = await import("../src/server/stores.ts");
		assert.deepEqual(stores.graphStore.readCoverage().filter((c: { chatId?: string }) => c.chatId === chat.id), []);
	});

	it("the request log line of a notes call carries chatKind notes", async () => {
		const lines: RequestLogLine[] = [];
		setRequestSink((l) => lines.push(l));
		try {
			const faux = createFauxCore({});
			faux.setResponses([() => fauxAssistantMessage([fauxText("hi")])]);
			const model = faux.getModel();
			const stream = observeStream(faux.streamSimple(model, { messages: [] } as never), {
				purpose: "notes",
				chatId: "chat_x",
				chatKind: "notes",
				provider: model.provider,
				model: model.id,
				startedAt: Date.now(),
			});
			for await (const _ of stream) void _;
		} finally {
			setRequestSink(null);
		}
		assert.equal(lines.length, 1);
		assert.equal(lines[0]!.chatKind, "notes");
		assert.equal(lines[0]!.category, "teaching");
	});
});
