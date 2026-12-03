/**
 * Notes-flow integration test: the third session kind (a board plus a chat,
 * quiet until asked). Mirrors practice-flow.test.ts: handleChatRequest + the
 * faux engine, zero tokens.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { addProviderSource } from "../src/agent/models.ts";
import { setRequestSink } from "../src/agent/request-log.ts";
import { NOTES_BOARD_ID, SERVER_EVENT_TYPES, subscribe, writesGraph } from "../src/core/index.ts";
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

	it("board-changed is part of the event vocabulary the SSE channel wires", () => {
		assert.ok((SERVER_EVENT_TYPES as readonly string[]).includes("board-changed"));
	});

	it("the handler's own notes branch: canvas_write lands an AI object, board-changed fires, the log line says notes", async () => {
		const faux = fauxProvider({ provider: "faux-notes" });
		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("canvas_write", { blocks: [{ type: "text", source: "Hello board" }] }, { id: "w1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxText("Added.")]),
		]);
		addProviderSource({
			id: "faux-notes",
			sync: (m) => {
				if (!m.getModel("faux-notes", faux.models[0]!.id)) m.setProvider(faux.provider);
			},
			isCustom: () => false,
			isPriced: () => false,
		});
		const chat = chatStore.createChat("t", "notes");
		createdChats.push(chat.id);
		chatStore.saveSettings(chat.id, { model: { provider: "faux-notes", id: faux.models[0]!.id } });
		const events: string[] = [];
		const off = subscribe((e) => {
			if (e.type === "board-changed") events.push((e as { chatId: string }).chatId);
		});
		const lines: RequestLogLine[] = [];
		setRequestSink((l) => lines.push(l));
		try {
			const ack = await handleChatRequest(post(chat.id, { type: "text", text: "hi" }));
			if (ack.status !== 200) assert.fail(`${ack.status} ${await ack.text()}`);
			const h = runningTurn(chat.id);
			if (h) await new Response(h.subscribe()).text();
		} finally {
			off();
			setRequestSink(null);
		}
		assert.deepEqual(events, [chat.id]);
		const objects = drawingStore.readDraft(chat.id, NOTES_BOARD_ID)?.scene.objects ?? [];
		assert.equal(objects.length, 1);
		assert.equal((objects[0] as { by?: string }).by, "ai");
		const mine = lines.filter((l) => l.chatId === chat.id);
		assert.ok(mine.length > 0);
		assert.ok(mine.every((l) => l.chatKind === "notes" && l.purpose === "notes"));
	});

	it("writesGraph is false for practice and notes only", () => {
		assert.equal(writesGraph(undefined), true);
		assert.equal(writesGraph("teach"), true);
		assert.equal(writesGraph("practice"), false);
		assert.equal(writesGraph("notes"), false);
	});
});
