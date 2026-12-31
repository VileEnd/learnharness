/**
 * After a restart nobody may be around to wake the index (it is built on first
 * use), so the server start itself collects the embedding batches a user left
 * pending. A stub fetch plays OpenRouter with one finished batch.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-doc-resume-"));
process.env.LH_DATA_DIR = dir;
process.env.LH_AUTH_FILE = path.join(dir, "auth-test.json");
process.env.LH_MULTI_USER = "1";
process.env.NEXT_RUNTIME = "nodejs";
process.env.OPENROUTER_API_KEY = "key";
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { runAsTenant } = await import("../src/core/tenant-context.ts");
const { documentStore } = await import("../src/store/documents.ts");
const { fingerprint } = await import("../src/core/documents.ts");
const { chunkDocument } = await import("../src/core/doc-search.ts");
const { register } = await import("../instrumentation.ts");

const MODEL = "google/gemini-embedding-2";
const DOC = "doc_000000000001";
const TEXT = "# Semaphoren\n\nSemaphoren zählen freie Ressourcen.";
const as = <T>(id: string, fn: () => T): T => runAsTenant({ id, name: id, isAdmin: false }, fn);

it("a server start collects finished batches, only for users who have some", async (t) => {
	const { contentHash, minhash, sections } = fingerprint(TEXT);
	const units = chunkDocument(TEXT, sections).length;
	for (const user of ["user-a", "user-b"]) {
		as(user, () =>
			documentStore.save(
				{ id: DOC, contentHash, minhash, title: "Sema", summary: "", topics: [], filenames: ["x.md"], importedAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", origin: "markdown", sections, sourceId: DOC },
				TEXT,
			),
		);
	}
	as("user-a", () => documentStore.writePendingBatches([{ batchId: "batch_1", model: MODEL, submittedAt: Date.now() - 60_000, docs: { [DOC]: { contentHash, units } } }]));

	const calls: string[] = [];
	const results = Array.from({ length: units }, (_, i) => ({ custom_id: `${DOC}~${i}`, response: { status_code: 200, body: { data: [{ index: 0, embedding: [1, 2, 3] }] } }, error: null }));
	t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
		calls.push(`${init?.method ?? "GET"} ${String(url).split("/batches")[1]}`);
		return Response.json(init?.method === "DELETE" ? {} : { id: "batch_1", status: "completed", results });
	});

	await register();
	for (let i = 0; i < 100 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));

	assert.deepEqual(calls, ["GET /batch_1", "DELETE /batch_1"], "collected once, nothing submitted for the other user");
	assert.equal(as("user-a", () => documentStore.readVectors(DOC))?.model, MODEL);
	assert.deepEqual(as("user-a", () => documentStore.readPendingBatches()), []);
	assert.equal(as("user-b", () => documentStore.readVectors(DOC)), null);
});
