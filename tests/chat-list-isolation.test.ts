import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PATHS } from "../config.ts";
import { chatStore } from "../src/store/chats.ts";

test("one damaged session file never empties the session list, and stays untouched", () => {
	const healthy = chatStore.createChat("Healthy session");
	const file = path.join(PATHS.chats, "chat_damaged.json");
	for (const bytes of ["null", "[]", "7", "{}", "{ broken"]) {
		fs.writeFileSync(file, bytes);
		assert.deepEqual(chatStore.listChats().map((chat) => chat.id), [healthy.id], bytes);
		assert.equal(fs.readFileSync(file, "utf8"), bytes);
	}
	for (const bytes of ["null", "[]", "7"]) {
		fs.writeFileSync(file, bytes);
		assert.equal(chatStore.getChat("chat_damaged"), null, bytes);
	}
});
