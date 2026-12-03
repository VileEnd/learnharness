/**
 * GOLDEN FIXTURES (owner ruling, 2026-10-10): real user data, verbatim,
 * read through the PRODUCTION read paths. tests/fixtures/golden-data/ is a
 * real data dir (see its README); this suite copies it to a temp dir, points
 * the stores at it via the LH_DATA_DIR seam (set BEFORE any config-loading
 * import — every app-module import is dynamic), and asserts:
 *
 *   1. every record parses and passes the contract folds the app itself
 *      runs (phases, pending questions/problems, plan tree, summaries);
 *   2. the LLM wire flattening (toLlmMessages) turns each full record into
 *      a legal provider message list — the strongest property a record has;
 *   3. the graph derivation builds from the real ledgers end-to-end;
 *   4. marker COVERAGE: every custom-marker kind of the current contract
 *      appears in real data here (a new marker without a fixture update
 *      fails this suite);
 *   5. reads are READ-ONLY: after everything above, the copy is
 *      byte-identical to the fixture source.
 *
 * THE FIXTURE LAW: an intentional format change updates the fixtures in the
 * same commit; an unintentional one fails here.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = path.join(HERE, "fixtures", "golden-data");

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-golden-"));
fs.cpSync(GOLDEN, TMP, { recursive: true });
process.env.LH_DATA_DIR = TMP;

const { chatStore } = await import("../src/store/chats.ts");
const { drawingStore } = await import("../src/store/drawings.ts");
const { attachmentStore } = await import("../src/store/attachments.ts");
const { attachmentsOf } = await import("../src/core/attachments.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const { readRenderSettings } = await import("../src/store/render-settings.ts");
const { sessionFolderStore } = await import("../src/store/session-folders.ts");
const { sessionFoldersView } = await import("../src/core/session-folders.ts");
const { getGraph, deriveView } = await import("../src/core/graph.ts");
const { sanitizeRenderSettings } = await import("../src/core/render-settings.ts");
const { toLlmMessages } = await import("../src/core/native-messages.ts");
const { phaseAt3Lh } = await import("../src/core/phases.ts");
const { resolveQuizMechanic } = await import("../src/core/settings-resolution.ts");
const { danglingQuestionOf, activeProblemOf } = await import("../src/core/native-messages.ts");

const TEACH = "chat_mv27rrra_feff23b6";
const EXERCISES = "chat_mvqwyk18_da3a4b82";
const PRACTICE = "chat_mv293wv5_10656952";
const CANVAS = "chat_mvr17zp1_fb98d9b6";
const MATRIX = "chat_mvr78knt_bfaafe31";
const ATTACH = "chat_mwvgz1ng_6a749221";
const NOTES = "chat_mx6unp3q_cb7c9fbc";

function snapshotTree(dir: string): Map<string, Buffer> {
	const out = new Map<string, Buffer>();
	for (const name of fs.readdirSync(dir)) {
		const p = path.join(dir, name);
		const st = fs.statSync(p);
		if (st.isDirectory()) for (const [k, v] of snapshotTree(p)) out.set(`${name}/${k}`, v);
		else out.set(name, fs.readFileSync(p));
	}
	return out;
}
const BEFORE = snapshotTree(TMP);

test.after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

// ── chats: records, folds, and the wire ─────────────────────────────────────

test("chats: both fixture records parse through the production read path", () => {
	const list = chatStore.listChats();
	const ids = new Set(list.map((c) => c.id));
	assert.ok(ids.has(TEACH), "the teach master record lists");
	assert.ok(ids.has(PRACTICE), "the practice lifecycle record lists");
	assert.ok(ids.has(MATRIX), "the cross-model canvas record lists");

	for (const id of [TEACH, PRACTICE, EXERCISES, CANVAS, ATTACH, NOTES]) {
		const r = chatStore.getChat(id);
		assert.ok(r, `${id} reads`);
		assert.ok(Array.isArray(r!.messages) && r!.messages.length > 0);
		// the folds the app itself runs per render/turn:
		assert.equal(typeof phaseAt3Lh(r!.messages), "string", "the phase fold runs clean");
		assert.equal(danglingQuestionOf(r!.messages), null, "no dangling question tool call");
		activeProblemOf(r!.messages); // must not throw
	}
});

test("drawings: the canvas chat's submitted drawing reads through the DrawingStore", () => {
	const marker = chatStore.getChat(CANVAS)!.messages.find((m) => (m as { customType?: string }).customType === "work-submission" && (m as { details?: { drawingId?: string } }).details?.drawingId) as { details: { drawingId: string } } | undefined;
	assert.ok(marker, "a submission carries a drawingId");
	assert.ok(drawingStore.getScene(CANVAS, marker.details.drawingId), "the scene reads");
	assert.ok(drawingStore.getPng(CANVAS, marker.details.drawingId), "the snapshot reads");
});

test("attachments: every image and drawing a record names reads through its store", () => {
	const ms = chatStore.getChat(ATTACH)!.messages;
	const refs = ms.flatMap((m) => attachmentsOf(m));
	const kinds = new Set(ms.filter((m) => attachmentsOf(m).length > 0).map((m) => m.role));
	assert.deepEqual([...kinds].sort(), ["toolResult", "user"], "a message and an answer's thinking carry attachments");
	assert.ok(refs.some((r) => r.kind === "image") && refs.some((r) => r.kind === "drawing"));
	for (const ref of refs) {
		if (ref.kind === "image") {
			assert.ok(attachmentStore.getImage(ATTACH, ref.id), `${ref.id} reads`);
			assert.ok(attachmentStore.readTranscript(ATTACH, ref.id), `${ref.id} has its cached description`);
		} else {
			assert.ok(drawingStore.getPng(ATTACH, ref.id), `${ref.id} reads`);
			assert.ok(drawingStore.readTranscript(ATTACH, ref.id), `${ref.id} has its cached transcript`);
		}
	}
	// No attachment context (any caller but a turn): notes, never an empty text block.
	const wire = toLlmMessages(ms as never);
	assert.ok(JSON.stringify(wire).includes("[Image attached; description unavailable]"));
	assert.ok(wire.every((m) => !("attachments" in m)), "the user message's record field never reaches the wire");
});

test("canvas chat: refused probe_done calls conclude nothing; the clean one hands off", async () => {
	// Real data (live run, 2026-10-27): the prober graded its sketch and called
	// probe_done twice in the same turn; both were refused as "canvas task
	// still open" (the record was frozen at the turn's write-ahead; fixed
	// since, workGate). The probe must stay open through them, and only the
	// later clean probe_done may flip the phase and hand off.
	const { hasProbeDone, activeWorkOf } = await import("../src/core/native-messages.ts");
	const ms = chatStore.getChat(CANVAS)!.messages;
	const idx = (pred: (m: Record<string, unknown>) => boolean) => ms.map((m, i) => (pred(m as never) ? i : -1)).filter((i) => i >= 0);
	const doneResults = idx((m) => m.role === "toolResult" && m.toolName === "probe_done");
	const refused = doneResults.filter((i) => (ms[i] as { details?: { ok?: boolean } }).details?.ok === false);
	const clean = doneResults.filter((i) => (ms[i] as { details?: { ok?: boolean } }).details?.ok === true);
	assert.ok(refused.length >= 1 && clean.length === 1, "the record carries refused and concluding probe_done results");
	for (const i of refused) {
		assert.equal(phaseAt3Lh(ms, i), "probe", `refused probe_done at ${i} keeps the probe`);
		assert.equal(hasProbeDone(ms.slice(0, i + 1)), false);
	}
	assert.equal(phaseAt3Lh(ms, clean[0]!), "plan");
	assert.equal(hasProbeDone(ms.slice(0, clean[0]! + 1)), true);
	const handoff = idx((m) => m.role === "custom" && m.customType === "probe-handoff");
	assert.ok(handoff.length === 1 && handoff[0]! > clean[0]!, "the handoff steer follows the clean probe_done");
	// Every canvas task in the record is closed (graded with its exact id, or dismissed).
	assert.equal(activeWorkOf(ms), null);
});

test("canvas chat: stored drawings keep palette names and the export carries the grid", async () => {
	const { createCanvas, loadImage } = await import("@napi-rs/canvas");
	const ids = chatStore
		.getChat(CANVAS)!
		.messages.map((m) => (m as { details?: { drawingId?: string } }).details?.drawingId)
		.filter((id): id is string => typeof id === "string");
	assert.ok(ids.length >= 2);
	for (const id of new Set(ids)) {
		const scene = drawingStore.getScene(CANVAS, id)!;
		for (const o of scene.objects as Array<{ type: string; color?: string }>) {
			if (o.type === "stroke") assert.match(o.color ?? "", /^[a-z]+$/, `stroke colour is a palette name, not ${o.color}`);
		}
		const png = drawingStore.getPng(CANVAS, id)!;
		assert.equal(Buffer.from(png.subarray(1, 4)).toString("latin1"), "PNG");
		// The region grid: the first column boundary (W/8) is a faint line over
		// (nearly) the whole height of the browser's exportPng output.
		const img = await loadImage(Buffer.from(png));
		const c = createCanvas(img.width, img.height);
		const ctx = c.getContext("2d");
		ctx.drawImage(img, 0, 0);
		const x = Math.round(img.width / 8);
		let lined = 0;
		for (let y = 0; y < img.height; y++) {
			const band = ctx.getImageData(x - 2, y, 5, 1).data;
			let hit = false;
			for (let k = 0; k < band.length; k += 4) if (band[k]! < 245 && band[k + 3]! > 0) hit = true;
			if (hit) lined++;
		}
		assert.ok(lined / img.height > 0.9, `grid line at x=${x} covers ${lined}/${img.height} rows`);
	}
});

test("cross-model canvas chat: numbered hint request, refused grade, stroke-digest annotate", async () => {
	// Real data (M6 live matrix, 2026-10-27, qwen/qwen3.8-flash prober on a
	// scratch dev server): the cross-model robustness PR writes numbered
	// hint-request markers (details.n, "Hint request N ..."), and a grade with
	// a hallucinated id is refused (naming the valid id) before the clean one.
	const { hintRequestText, nextHintNumber, hintsFor, activeWorkOf } = await import("../src/core/native-messages.ts");
	const { gradedQuestionIds } = await import("../src/core/learner.ts");
	const ms = chatStore.getChat(MATRIX)!.messages;
	assert.equal(typeof phaseAt3Lh(ms), "string", "the phase fold runs clean");
	activeProblemOf(ms);
	const hints = ms.filter((m) => (m as { customType?: string }).customType === "hint-request") as unknown as Array<{ content: string; details: { callId: string; n?: number } }>;
	assert.equal(hints.length, 1);
	const { callId, n } = hints[0]!.details;
	assert.equal(n, 1, "the marker carries its number");
	// the fixture is a raw record written before the rewording: it keeps its old marker text
	assert.equal(hints[0]!.content, "Hint request 1 for this task — give the next rung only.");
	assert.equal(nextHintNumber(ms, callId), 2, "the next request derives n = 2 from the record");
	const [hint] = hintsFor(ms, callId);
	assert.ok(hint && typeof hint.text === "string" && hint.text.length > 0, "the hint reply derives from the record");
	const grades = ms.filter((m) => (m as { role?: string; toolName?: string }).role === "toolResult" && (m as { toolName?: string }).toolName === "grade") as Array<{ isError?: boolean }>;
	assert.deepEqual(grades.map((g) => g.isError === true), [true, false], "one refused grade, then the clean one");
	assert.deepEqual([...gradedQuestionIds(ms as never)], [callId], "the refused grade counts in no fold");
	assert.equal(activeWorkOf(ms), null, "the graded sketch task is closed");
	const annotated = ms.some((m) => (m as { content?: unknown }).content instanceof Array
		&& ((m as { content: Array<{ type?: string; name?: string; arguments?: { marks?: Array<{ target?: { stroke?: string } }> } }> }).content)
			.some((b) => b.type === "toolCall" && b.name === "annotate" && (b.arguments?.marks ?? []).some((k) => typeof k.target?.stroke === "string")));
	assert.ok(annotated, "annotate targets a stroke by its digest id");
});

test("chats: the LLM wire flattening turns each full record into a legal provider message list", () => {
	for (const id of [TEACH, PRACTICE, EXERCISES, CANVAS, MATRIX, ATTACH, NOTES]) {
		const r = chatStore.getChat(id)!;
		const wire = toLlmMessages(r.messages as never);
		assert.ok(wire.length > 0);
		for (const m of wire) {
			assert.ok(["system", "user", "assistant", "toolResult"].includes(m.role), `legal role ${m.role} in ${id}`);
			// every toolResult answers a call that appeared BEFORE it
			if (m.role === "toolResult") {
				const t = m as { toolCallId: string };
				assert.ok(
					wire.some((w) => w.role === "assistant" && JSON.stringify(w).includes(t.toolCallId)),
					`toolResult ${t.toolCallId} has its calling assistant message`,
				);
			}
		}
		// no assistant toolCall left unanswered (the dangling-call synthesis covers aborts)
		const answered = new Set(wire.filter((w) => w.role === "toolResult").map((w) => (w as { toolCallId: string }).toolCallId));
		for (const m of wire) {
			if (m.role !== "assistant") continue;
			for (const b of (m as { content: Array<{ type: string; id?: string }> }).content) {
				if (b.type === "toolCall" && b.id) assert.ok(answered.has(b.id), `call ${b.id} is answered on the wire`);
			}
		}
	}
});

test("markers: the fixture pair covers EVERY custom-marker kind of the current contract", () => {
	// The coverage law: a new customType added to the contract without real
	// fixture data fails here — extend the fixtures in the same commit.
	const EXPECTED = [
		"graph-context",
		"probe-handoff",
		"subagent-steer",
		"subagent-abort",
		"plan-block",
		"practice-thinking",
		"practice-next",
		"problem-dismissed",
		"compaction",
		"work-submission",
		"work-dismissed",
		"hint-request",
	] as const;
	const seen = new Set<string>();
	for (const id of [TEACH, PRACTICE, EXERCISES, CANVAS, MATRIX]) {
		for (const m of chatStore.getChat(id)!.messages) {
			if ((m as { role?: string }).role === "custom") seen.add((m as { customType: string }).customType);
		}
	}
	for (const kind of EXPECTED) assert.ok(seen.has(kind), `marker ${kind} appears in real fixture data`);
});

test("tools: the core tool surface appears in real fixture data", () => {
	// A living inventory, not an exhaustive pin: teach tools in the teach
	// record, practice tools in the practice record. New TOOLS don't fail
	// this (they fail their own suites) — the pinned CORE set must simply
	// stay representable in real records.
	const teachTools = new Set<string>();
	const practiceTools = new Set<string>();
	for (const m of chatStore.getChat(TEACH)!.messages) {
		for (const b of (m as { content?: Array<{ type?: string; name?: string }> }).content ?? []) {
			if (b.type === "toolCall" && b.name) teachTools.add(b.name);
		}
	}
	for (const m of chatStore.getChat(PRACTICE)!.messages) {
		for (const b of (m as { content?: Array<{ type?: string; name?: string }> }).content ?? []) {
			if (b.type === "toolCall" && b.name) practiceTools.add(b.name);
		}
	}
	for (const t of ["quiz", "ask_user_question", "plan_init", "probe_done", "recall", "explain", "research", "demo", "visual", "pdf"]) {
		assert.ok(teachTools.has(t), `teach tool ${t} exercised in the fixture record`);
	}
	for (const t of ["problem", "conclude"]) {
		assert.ok(practiceTools.has(t), `practice tool ${t} exercised in the fixture record`);
	}
});

// ── the graph: ledgers through the full derivation ──────────────────────────

test("graph: the real ledgers parse through their shape guards", () => {
	assert.ok(graphStore.readNodes().length >= 250, "nodes parse");
	assert.ok(graphStore.readChains().length >= 150, "chains parse");
	assert.ok(graphStore.readCheckpoints().length >= 5, "session checkpoints parse");
	assert.ok(graphStore.readCoverage().length >= 90, "coverage entries parse");
	assert.ok(graphStore.readSources().length >= 1, "imported-notes sources parse");
});

test("graph: getGraph + deriveView build the snapshot end-to-end", () => {
	const derived = getGraph(graphStore);
	assert.ok(derived.nodes.length >= 250, "merged nodes");
assert.ok(derived.chains.length >= 150, "chains survive derivation");
	const view = deriveView(derived);
	assert.ok(view.nodes.length >= 250, "the view carries every proposition");
	// chains are the stored truth; the view renders each as an implication
	// node with premise→implication→conclusion arrows (the derived image),
	// and contracts each to direct premise→conclusion LOGICAL edges.
	assert.ok(view.impLinks.length >= 90, "every unique chain renders into the view (lines merged by premises+conclusion)");
	assert.ok(view.edges.length >= view.impLinks.length, "premise/conclusion arrows drawn");
	assert.ok(view.logicalEdges.length > 0, "logical edge contraction runs");
});

test("graph: render-settings sanitize and positions parse", () => {
	const raw = readRenderSettings();
	assert.ok(raw, "render-settings.json reads");
	const clean = sanitizeRenderSettings(raw);
	assert.ok(clean.nodeSize > 0 && typeof clean.labelZoom === "number", "sanitizes to concrete knobs");
	const positionsFile = JSON.parse(fs.readFileSync(path.join(TMP, "graph", "positions.json"), "utf8")) as {
		positions: Record<string, unknown>;
	};
	assert.ok(Object.keys(positionsFile.positions).length >= 300, "positions parse");
});

// ── jobs + settings ─────────────────────────────────────────────────────────

test("jobs: the kind × status matrix parses through the job store", () => {
	const kinds = new Set<string>();
	const statuses = new Set<string>();
	for (const f of fs.readdirSync(path.join(GOLDEN, "jobs"))) {
		const id = f.replace(/\.json$/, "");
		const j = jobStore.getJob(id);
		assert.ok(j, `${id} reads through the job store`);
		assert.ok(["research", "demo", "visual", "pdf"].includes(j!.kind), `${id}: known kind`);
		assert.ok(["done", "error"].includes(j!.status), `${id}: terminal status`);
		kinds.add(j!.kind);
		statuses.add(j!.status);
	}
	assert.deepEqual([...kinds].sort(), ["demo", "pdf", "research", "visual"], "every job kind is fixture-d");
	assert.deepEqual([...statuses].sort(), ["done", "error"], "both terminal statuses are fixture-d");
});

test("jobs: delivery-era records keep their saved input and delivery state", () => {
	const delivered = jobStore.getJob("job_mvqv5fhr_cd425a41");
	assert.ok(delivered, "the delivered research job reads");
	assert.equal(delivered!.status, "done");
	assert.deepEqual(delivered!.delivery, { kind: "result", status: "delivered" });
	assert.equal(typeof (delivered!.input as { question?: unknown }).question, "string", "dispatch input saved");
	assert.ok(delivered!.result, "worker result saved");

	const aborted = jobStore.getJob("job_mvqv5fhu_71d106c0");
	assert.ok(aborted, "the aborted research job reads");
	assert.equal(aborted!.status, "error");
	assert.deepEqual(aborted!.delivery, { kind: "abort", status: "delivered" });
	assert.equal(typeof (aborted!.input as { question?: unknown }).question, "string", "dispatch input saved");

	// Legacy records carry neither field and must never be replayed.
	const legacy = jobStore.getJob("job_mv282vv0_e7b89c9b");
	assert.equal(legacy!.delivery, undefined);
	assert.equal(legacy!.input, undefined);
});

test("settings: the stamped record parses", () => {
	const s = settingsStore.readSettings();
	assert.ok(s, "settings record reads");
	assert.equal(s!.version, 2, "settings carry their version stamp (v2: themes)");
	assert.equal(s!.appearance?.theme, "system", "the theme choice written by PUT /api/settings/appearance");
	assert.ok(s!.models && typeof s!.models === "object", "model slots present");
	assert.equal(resolveQuizMechanic(s!.agent), "mixed", "the sanitizer keeps agent.quizMechanic");
	assert.equal(s!.agent?.turnSpendCapUsd, 1, "the sanitizer keeps agent.turnSpendCapUsd (written by PUT /api/settings/agent)");
});

test("session folders: the record reads and every assignment derives against a real chat", () => {
	const record = sessionFolderStore.readFolders();
	assert.equal(record.version, 1);
	assert.equal(record.folders.length, 2);
	const view = sessionFoldersView(record, new Set(chatStore.listChats().map((c) => c.id)));
	assert.equal(Object.keys(view.assignments).length, 2, "both assignments point at a golden chat and a live folder");
});

// ── read-only: readers never write ──────────────────────────────────────────

test("notes chat: a v2 record, a board snapshot, the AI's block on the board draft, a dismissed annotate", async () => {
	const { boardSnapshotIdsOfRecord, NOTES_BOARD_ID } = await import("../src/core/notes-canvas.ts");
	const { annotationsOf } = await import("../src/core/canvas-core.ts");
	const { markedSnapshotIds } = await import("../components/notes/board-ink.ts");
	const r = chatStore.getChat(NOTES)!;
	assert.equal(r.kind, "notes");
	assert.equal(r.version, 2, "notes records are stamped version 2 (Ruling R11)");
	assert.equal(chatStore.listChats().find((c) => c.id === NOTES)?.kind, "notes");
	const [snap, ...more] = boardSnapshotIdsOfRecord(r.messages);
	assert.ok(snap && more.length === 0, "one board snapshot rides the learner's message");
	assert.ok(drawingStore.getScene(NOTES, snap), "the snapshot scene reads");
	assert.ok(drawingStore.getPng(NOTES, snap), "the snapshot PNG reads");
	assert.ok(drawingStore.readTranscript(NOTES, snap), "the snapshot has its cached transcript");
	const board = drawingStore.readDraft(NOTES, NOTES_BOARD_ID);
	assert.ok(board, "the board draft reads");
	const ai = board!.scene.objects.filter((o) => o.by === "ai");
	assert.equal(ai.length, 1, "canvas_write's block is on the board");
	assert.match(ai[0]!.id, /^ai_/);
	const [annotate, ...others] = annotationsOf(r.messages, snap);
	assert.ok(annotate && others.length === 0, "one annotate call on the snapshot");
	assert.deepEqual(board!.scene.dismissed, [annotate.callId], "the learner dismissed it");
	assert.deepEqual(markedSnapshotIds(r.messages, board!.scene.dismissed), [], "so the snapshot is no longer fetched");
	const calls = (r.messages as Array<{ role: string; content?: unknown }>).flatMap((m) => (m.role === "assistant" && Array.isArray(m.content) ? (m.content as Array<{ type: string; name?: string }>) : [])).filter((b) => b.type === "toolCall").map((b) => b.name);
	assert.deepEqual(calls, ["canvas_write", "annotate"]);
});

test("read-only: after every read above, the data dir is byte-identical to the fixture source", () => {
	const after = snapshotTree(TMP);
	assert.deepEqual([...after.keys()].sort(), [...BEFORE.keys()].sort(), "no files added or removed");
	for (const [name, buf] of after) {
		assert.ok(BEFORE.has(name), `${name} existed before`);
		assert.deepEqual(buf, BEFORE.get(name), `${name} unchanged by reads`);
	}
});

test("golden fixtures: answered exercise calls cover first-try, retries with a hint, and a give-up", () => {
	const answers: Array<{ kind?: string; attempts?: number; hintsUsed?: number; gaveUp?: boolean; verdict?: { outcome?: string } }> = [];
	for (const m of chatStore.getChat(EXERCISES)!.messages) {
		const r = m as { role?: string; toolName?: string; details?: typeof answers[number] };
		if (r.role === "toolResult" && r.toolName === "exercise" && r.details?.kind === "exercise") answers.push(r.details);
	}
	assert.ok(answers.length >= 3, "three answered exercise calls");
	assert.ok(answers.some((a) => a.attempts === 1 && a.hintsUsed === 0 && a.verdict?.outcome === "correct"), "a first-try correct");
	assert.ok(answers.some((a) => (a.attempts ?? 0) > 1 && (a.hintsUsed ?? 0) > 0 && a.verdict?.outcome === "correct"), "retries with a hint");
	assert.ok(answers.some((a) => a.gaveUp === true), "a give-up");
});
