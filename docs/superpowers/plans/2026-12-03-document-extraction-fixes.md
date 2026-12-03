# Document extraction fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Document extraction yields general concepts (no exercise solutions), runs about 5× faster without stalling the server per piece, stops on a rejected key with a clear reason, can re-extract any stored document while keeping topics and connections, and keeps uploaded PDFs.

**Architecture:** Prompt rule in the extractor instructions; packing in `section-chunks.ts`; settle placement in the extraction pipeline; a typed `ProviderKeyRejectedError` raised where subagent provider errors surface (`pi-run.ts`) and honoured by both extraction loops; the existing `.nw` rebuild generalised to all documents; `retireSource` carries surviving chains over; `DocumentStore.saveOriginal`.

**Tech Stack:** TypeScript (strict, `verbatimModuleSyntax`, `.ts` import extensions), Next.js 16, node:test via tsx, pi-ai faux provider.

**Spec:** `docs/superpowers/specs/2026-12-03-document-extraction-fixes-design.md`

## Global Constraints

- Node 26 (`source ~/.nvm/nvm.sh && nvm use 26`); run tests with `NODE_ENV=test npx tsx --import ./tests/setup.ts --test <file>`.
- Import law (lint): `app/` imports only `@/src/core` and `@/src/server` barrels; `components/` only `@/src/core`; `src/agent` never imports server/store; `src/core` never imports agent/server/store.
- `NOTES_EXTRACTOR_INSTRUCTIONS` must not contain the word "topics" (pinned by an existing test).
- The repo is public: no real ids, hosts, IPs or emails in tests, docs or commits.
- Version 0.96.0 in `package.json` and `package-lock.json` (both `version` fields), in the same PR.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01LhT9KfMntoL1bYFHV9aLMH`.

## Review Focus

- A key rejected by the **auditor** stage (extractor fine) must stop the run the same way: Task 4 tests it.
- An import **aborted or partially failed after some pieces merged** must still get its one layout settle: Task 3 tests it.
- A replacement run that **re-asserts the same chain** must not end up with a duplicate assertion after the carry-over: Task 6 tests it.
- **Replace** (re-upload, not the reader button) goes through the same `retireSource` and must carry chains over too: covered because both paths call `retireSource`; Task 6 tests at that function.
- A **markdown/text import** must not write `original.pdf`: Task 7 tests it.

---

### Task 1: Exercise and course-logistics rule

**Files:**
- Modify: `src/agent/subagents/extraction.ts` (prompt constants near `DOCUMENT_FIELDS_RULE`, ~L529-548)
- Test: `tests/extraction.test.ts` (in `describe("session topics (PR 4)")` or a new `describe("exercise rule")`)

**Interfaces:**
- Produces: `export const EXERCISE_RULE: string`; `NOTES_EXTRACTOR_INSTRUCTIONS = \`${NOTES_PREAMBLE}\n\n${EXTRACTION_CORE}\n\n${EXERCISE_RULE}\``; `DOCUMENT_EXTRACTOR_INSTRUCTIONS = \`${DOCUMENT_PREAMBLE}\n\n${EXTRACTION_CORE}\n\n${EXERCISE_RULE}\n\n${DOCUMENT_FIELDS_RULE}\``. `EXTRACTOR_INSTRUCTIONS` (sessions) unchanged.

- [ ] **Step 1: Failing test** `it("document and notes prompts carry the exercise rule; the session prompt does not")`: `assert.ok(DOCUMENT_EXTRACTOR_INSTRUCTIONS.includes(EXERCISE_RULE))`, same for `NOTES_EXTRACTOR_INSTRUCTIONS`, `assert.ok(!EXTRACTOR_INSTRUCTIONS.includes(EXERCISE_RULE))`, `assert.match(EXERCISE_RULE, /never solve/i)`, `assert.ok(!EXERCISE_RULE.includes("topics"))`.
- [ ] **Step 2: Run, expect FAIL** (`EXERCISE_RULE` not exported).
- [ ] **Step 3: Implement.** Wording (exact copy, may be lightly edited for flow, must keep the three points and avoid the word "topics"):

```
EXERCISES AND COURSE ORGANISATION ARE NOT KNOWLEDGE. A task, its given data (a particular grammar, program,
automaton, table or graph), a worked or expected solution, and the result of applying a method to one instance are
never findings - and never solve a task yourself, not even to check it. What an exercise contributes is the general
ideas a correct solution rests on: the definitions, methods and results it requires, each stated in general form as
a reference would state it. Submit those; they are matched to the learner's existing concepts, which is how the
exercise gets linked to what it practises. Course organisation - dates, deadlines, points, grading and bonus rules,
contacts, how the course runs - is not knowledge either: drop it.
```
- [ ] **Step 4: Run the file, expect PASS** (whole `tests/extraction.test.ts`).
- [ ] **Step 5: Commit** `feat(extraction): exercises and course logistics are not knowledge`.

### Task 2: Pack small sections to the budget across headings

**Files:**
- Modify: `src/agent/subagents/section-chunks.ts:84-130` (`chunkDocument`, header comment)
- Modify: `tests/section-chunks.test.ts:1-40` (header comment, first test)
- Modify: `docs/architecture.md` (§ "Sections, topics…": "a chunk never spans two top-level headings"; § "Noweb sources": "the top level in use is `#`, where chunks break")

**Interfaces:** `chunkDocument(text, sections, budgetTokens): DocumentChunk[]` unchanged signature.

- [ ] **Step 1: Change the test** `"packs whole sections greedily across top-level headings"`: `chunkDocument(DOC, sections, 10_000)` → one chunk with section ids `["s1","s2","s3","s4"]`. Keep the other tests unchanged (budget split, oversize split, header).
- [ ] **Step 2: Run, expect FAIL** (2 chunks today).
- [ ] **Step 3: Implement:** drop the `top(last) !== top(piece)` condition and the now-unused `top` helper; a split piece still flushes before and after (unchanged).
- [ ] **Step 4: Run** `tests/section-chunks.test.ts` and `tests/documents-rebuild.test.ts` (offer sizes), expect PASS.
- [ ] **Step 5: Commit** `perf(documents): pack small sections up to the chunk budget`.

### Task 3: Layout once per document, none for a no-op chat batch

**Files:**
- Modify: `src/agent/subagents/extraction.ts` (chat batch merge ~L1515-1525; notes chunk merge ~L1730-1740; after the notes loop ~L1745-1775)
- Test: `tests/extraction.test.ts`

**Interfaces:** none new. Behaviour: notes/document path calls `settleGraphLayout(graphStore)` exactly once after the loop when `mergedStats.nodes > 0 || (mergedStats.chains ?? 0) > 0` (also when some pieces failed or the run was aborted), before the incomplete check throws; a settle failure there is reported as today (`NotesImportError("failed", mergedStats, …)`). Chat path: settle per batch only when that batch's `nodes > 0 || chains > 0`.

- [ ] **Step 1: Failing tests** (count `writePositions` calls through a wrapped `memoryLedgers()`):
  - `"a multi-chunk notes import settles the layout once"`: `getChunkTokens: () => 1`, two-line text, extractor returns one proposition per call, auditor `{ links: [] }` → `writes === 1`.
  - `"a notes import whose second chunk fails still settles once for what merged"`: second extractor call throws → rejects with `incomplete("partial", 1)` and `writes === 1`.
  - `"a chat batch that merges nothing does not touch the layout"`: chat extraction where extractor submits `{ propositions: [], chains: [] }` → `writes === 0`.
- [ ] **Step 2: Run, expect FAIL** (2 writes; 1 write).
- [ ] **Step 3: Implement** as described under Interfaces.
- [ ] **Step 4: Run** `tests/extraction.test.ts`, expect PASS (including the existing "post-merge layout failure" seam test).
- [ ] **Step 5: Commit** `perf(extraction): settle the layout once per document, never for a no-op merge`.

### Task 4: A rejected key stops the run and says so

**Files:**
- Modify: `src/core/settings.ts` (next to `ProviderKeyMissingError`), `src/core/index.ts` barrel only if a component needs it (it does not)
- Modify: `src/agent/subagents/pi-run.ts` (where `throw new Error(errorMessage)`)
- Modify: `src/agent/subagents/extraction.ts` (`NotesImportError` cause, notes loop, chat loop, `reportRun`/`onRunFinished`, `isReportable`)
- Modify: `src/server/push.ts` (`PushEvent` extraction `reason?: string`; body), `src/server/chat-handler.ts:171` (pass reason), `src/server/documents.ts` (`settle` passes reason)
- Test: `tests/extraction.test.ts`, `tests/push.test.ts`

**Interfaces:**
- Produces: `export class ProviderKeyRejectedError extends Error { readonly provider: string }` with `name = "ProviderKeyRejectedError"` and message `` `The ${label} API key was rejected. Update it in Settings → API keys, then re-extract.` `` (`label` from `AUTH_PROVIDER_KEYS`, as `providerKeyMissing` does); `export function isKeyRejectionMessage(message: string): boolean` true for a message starting with `401` or containing `authentication_error`, `invalid x-api-key`, `invalid_api_key` or `Incorrect API key`; `export function keyRejectionOf(err: unknown): ProviderKeyRejectedError | undefined` (the error itself or its `cause`).
- `runSubagent` throws `new ProviderKeyRejectedError(engine.model.provider)` (original text as `cause`) when `isKeyRejectionMessage(errorMessage)`.
- Notes loop: on a rejected piece, stop (no further pieces); throw `NotesImportError(outcome, mergedStats, rejection.message, { cause: rejection })` (`NotesImportError` constructor gains an optional `options?: ErrorOptions`). Chat loop: stop at the batch, rethrow after aggregating.
- `onRunFinished` payload gains `reason?: string`; push body for `status: "error"` with a reason: `` `${label}: ${reason}` ``, else unchanged.

- [ ] **Step 1: Failing tests**
  - `"a rejected key stops a notes import at the first chunk and names the reason"`: 3 one-line chunks, extractor engine whose response is `{ ...fauxAssistantMessage(""), stopReason: "error", errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }` → rejects with `NotesImportError` whose message matches `/API key was rejected/`, extractor called once.
  - `"a key rejected by the auditor stops the run too"`: extractor fine, auditor returns the same 401 → one auditor call, same rejection.
  - push: `payloadFor({ kind: "extraction", label: "Klausur", status: "error", reason: "The Anthropic API key was rejected. …" }).body` starts with `"Klausur: The Anthropic API key was rejected"`; without reason stays `"Klausur: could not finish"`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** per Interfaces; `isReportable` keeps reporting a rejection (it is the learner's to fix).
- [ ] **Step 4: Run** `tests/extraction.test.ts tests/push.test.ts tests/documents-service.test.ts`, expect PASS.
- [ ] **Step 5: Commit** `fix(extraction): stop on a rejected API key and say why`.

### Task 5: Re-extract any stored document

**Files:**
- Modify: `src/server/documents.ts` (`rebuildPlan`, `rebuild`, `rebuildOffer`, doc comments ~L779-830)
- Modify: `app/api/documents/[id]/rebuild/route.ts` (doc comment only)
- Modify: `components/document-reader.tsx` (`RebuildPanel` copy by kind; `rebuild` prop gains `kind: "noweb" | "text"`)
- Modify: `src/server/documents.ts` `get()` return type `rebuild?: { chunks: number; kind: "noweb" | "text" }`
- Test: `tests/documents-rebuild.test.ts` (`describe("offering a rebuild")`), `tests/render-documents.test.tsx` if it renders the panel

**Interfaces:**
- `rebuildPlan(meta, markdown)`: `.nw` unchanged (returns null once converted and on its derived source — keep that test); every other document returns `{ markdown, sourceId: nextSourceId(meta.contentHash, meta.sourceId), kind: "text" }`, so it is always offered.
- Panel copy for `kind: "text"`: idle `"Re-extract this document's concepts from its stored text (no upload, no new scan)."` + button `"Re-extract concepts…"`; confirm text names about N chunks and ≥2N model calls and that current concepts stay until the whole run succeeds; started `"Re-extraction started: follow it in the activity list."`. `.nw` copy unchanged.

- [ ] **Step 1: Failing tests:** replace `"any other document is not, and refuses one"` with `"any other document is offered a re-extraction from its stored text"` (`rebuild` equals `{ chunks: 1, kind: "text" }`; `service.rebuild(OLD_ID)` ok; awaiting completion extracts once under a new source id ≠ `OLD_SOURCE` and retires `OLD_SOURCE`); add `"a second request while one runs is refused as busy"`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/documents-rebuild.test.ts tests/render-documents.test.tsx tests/documents-service.test.ts`, expect PASS.
- [ ] **Step 5: Commit** `feat(documents): re-extract any document from its stored text`.

### Task 6: Connections survive a retirement

**Files:**
- Modify: `src/core/graph-deletion.ts` (`deleteChatTraces` option, `retireSource`)
- Test: `tests/documents-rebuild.test.ts` (`describe("retireSource")`)

**Interfaces:** `deleteChatTraces(graphStore, chatId, mode, opts?: { reassignChainsTo?: string })`; `retireSource` passes `{ reassignChainsTo: replacementId }`. A chain line whose provenance this deletion would empty is kept, with every point's `chatId` set to the replacement, when all its premises and its conclusion are live; it is dropped (not duplicated) when a line with the same `(premises, conclusion)` key already carries the replacement's provenance. `deleteSource` and chat deletion are unchanged.

- [ ] **Step 1: Failing test** `"keeps the old source's chains between surviving concepts, under the new source"`: nodes `a` (old+new), `b` (old+other), `dead` (old only); chains old:`[a]→b`, old:`[dead]→a`, new+old:`[b]→a` (same key asserted by both) → after `retireSource(graph,"old","new")`: chain `[a]→b` present with provenance only `new`; `[dead]→a` gone; exactly one line for `[b]→a`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/documents-rebuild.test.ts tests/graph.test.ts tests/topics-sections.test.ts`, expect PASS.
- [ ] **Step 5: Commit** `fix(graph): a re-extraction keeps the chains between surviving concepts`.

### Task 7: Keep uploaded originals

**Files:**
- Modify: `src/core/ports.ts` (`DocumentStore`), `src/store/documents.ts`, `src/server/documents.ts` (`importPdf` after `store.save`), test doubles implementing `DocumentStore` (typecheck lists them)
- Test: `tests/documents-service.test.ts` (or the suite that imports a PDF through a fake OCR)

**Interfaces:** `DocumentStore.saveOriginal(id: string, bytes: Uint8Array, ext: "pdf"): void` writes `<documents>/<id>/original.pdf` atomically; removed with the folder on delete; overwritten on replace.

- [ ] **Step 1: Failing tests** `"a PDF import keeps the uploaded original beside its text"` (bytes equal) and `"a text import writes no original"`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the suite, expect PASS.
- [ ] **Step 5: Commit** `feat(documents): keep the uploaded PDF beside its text`.

### Task 8: Docs, version, gates

**Files:** `docs/architecture.md` (documents § : originals kept, re-extract any document, rejected-key stop, settle once per document), `CLAUDE.md` only if a command or mechanism line becomes false, `package.json`, `package-lock.json`.

- [ ] **Step 1:** Update the docs lines; bump to `0.96.0`.
- [ ] **Step 2:** `npm run typecheck && npm test && npm run lint && npm run build` → all clean.
- [ ] **Step 3:** Grep the branch diff for private values (ids, hosts, IPs, emails); none.
- [ ] **Step 4: Commit** `chore: 0.96.0` (spec and plan included in the branch).

### Task 9: Ship and re-extract (operator)

- [ ] Push, open PR `--repo VileEnd/learnharness`, merge, tag `v0.96.0`, GitHub release, `ssh root@learnharness.fritz.box systemctl start learnharness-deploy@latest`, confirm `deploy-state.json` shows `v0.96.0` and the app is healthy.
- [ ] Snapshot the user's graph ledgers (backup copy on the VM) and record per-source and outside-source counts (nodes, chains, cross-topic chains, topic rows).
- [ ] Re-extract today's 19 documents through `POST /api/documents/<id>/rebuild` from inside the app container (tenant header, same-origin `Origin`), sequentially or a few at a time.
- [ ] Before/after report: per document concepts, chains, cross-topic chains, exercise-solution concepts gone; nothing outside those sources changed; wall time and layout runs from the logs.
