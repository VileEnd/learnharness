# Notes canvas, release 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A third session kind, **Notes**. It is a full-size persistent canvas with the chat beside it. The AI stays quiet until asked; it writes editable blocks onto the canvas (`canvas_write`) and pins feedback notes (`annotate`) when the learner asks in the chat or presses **Check it**.

**Architecture:** `ChatKind` gains `"notes"`.
- **The board** is the existing revisioned drawing draft under the fixed key `board` (`DrawingStore.readDraft/writeDraft`, `PUT /api/chats/[id]/drawings/drafts/board`). Saves merge per object id: a pure three-way merge in core.
- **Every notes turn** carries a snapshot of the board as an ordinary drawing attachment on the user message. The existing attachment pipeline (vision transcript, plus the image when the model can see) gives the model the canvas, and the existing `annotate` tool targets that snapshot's object ids. Those ids are the live board's ids, so the marks render on the live board.
- **The notes agent** is built like the practice agent: its own prompt directory and tool registry. It does no extraction and no attribution.

**Tech Stack:** Next.js 16, React 19, TypeScript strict, pi-agent-core and pi-ai 1.7.0, node:test with tsx, linkedom.

**Spec:** `docs/superpowers/specs/2026-12-02-notes-canvas-design.md`. This plan covers its release 1: §1, §2 (except `pdfPage`) and §4 (`canvas_write`, `annotate` on the board, Check it), plus the "Who owns the board" call.

## Global Constraints

- The import law: `app/` uses only the `@/src/core` and `@/src/server` barrels; `components/` uses only `@/src/core`; `src/agent` never imports server or store; `src/core` never imports agent, server or store. Lint enforces it.
- Relative imports carry `.ts` extensions; use `import type` (`verbatimModuleSyntax`); `noUncheckedIndexedAccess` is on.
- The persisted record is the only source of truth. The board draft is the canvas's truth, and every other state is derived at read time.
- Notes sessions do **no automatic extraction and no attribution**, and write nothing to the graph (spec §1).
- **The AI only adds.** `canvas_write` never modifies or deletes an object without `by: "ai"`, and never modifies an existing AI object either (spec anti-goals).
- **Quiet until asked:** no model call happens for a notes session unless the learner sends a message or presses Check it (spec goal 3).
- **Fixed UI copy:**
  - sidebar button: "New notes"
  - type filter label: "Notes"
  - new-notes placeholder: "What are these notes about?"
  - toolbar button: "Check it"
  - Check it message: `Check this.` (whole board) or `Check this. Only the selected part: <id>.`
  - AI marker tooltip: "Written by the AI"
- Tests run with Node 26 (`export PATH=/home/test/.nvm/versions/node/v26.12.1/bin:$PATH`) and `--import ./tests/setup.ts`.
- Every task ends with `npm run typecheck`, `npm run lint` and the task's tests passing. The whole suite and `npm run build` run in Task 8.
- The repository is public: no real ids, hosts or emails in tests or docs.

## Review Focus

1. **A stroke is in progress when an AI write lands** (`board-changed` arrives, or a save gets a 409). The stroke being drawn must survive, and so must every finished stroke. Task 6 adds a test: merge while `drawing` is active, and the local scene keeps the in-progress stroke's eventual object.
2. **The learner deletes or moves an object the AI annotated.** A mark whose target object no longer exists is not drawn and does not throw; a moved object's mark follows it. Task 6 adds a test.
3. **Check it on an empty board, or while a turn is running.** The button is disabled and no message is sent. Task 6 adds a test.
4. **canvas_write on an empty board, and on a board that is already crowded.** New blocks never overlap existing objects' boxes, and placement is deterministic. Task 2 adds a test.
5. **Sending a chat message while a board save is still debounced.** The snapshot attached to the message is the engine's current scene, not the last saved one. Task 7 adds a test.

---

### Task 1: Core: the notes kind, AI provenance, dismissed marks, and the board merge

**Files:**
- Modify: `src/core/contracts/chat.ts` (ChatKind)
- Modify: `src/core/canvas-core.ts`: object base and scene type, `validateDrawingScene` keeping the new fields, and new exports
- Modify: `src/core/index.ts` (exports, if not already re-exported)
- Test: `tests/notes-board-core.test.ts`

**Interfaces:**
- Produces:
  - `type ChatKind = "teach" | "practice" | "notes"`
  - Every `DrawingObject` may carry `by?: "ai"`
  - `DrawingScene = { version: 1; objects: DrawingObject[]; dismissed?: string[] }`. `dismissed` holds annotate call ids the learner dismissed.
  - `export const NOTES_BOARD_ID = "board"`
  - `export function mergeScenes(base: DrawingScene, mine: DrawingScene, theirs: DrawingScene): DrawingScene`
  - `export function isNotesKind(kind: ChatKind | undefined): boolean`

- [ ] **Step 1: Write the failing tests** in `tests/notes-board-core.test.ts`:
  - `validateDrawingScene keeps by:"ai" and dismissed`: a scene with a text block `{…, by: "ai"}` and `dismissed: ["call_1"]` round-trips unchanged; `by: "bot"` returns `ok: false`.
  - `mergeScenes adds theirs' new objects`: base `[s1]`, mine `[s1, s2]`, theirs `[s1, a1(by ai)]` → ids `[s1, s2, a1]`.
  - `mergeScenes: my edit wins over an untouched theirs`: base `s1@x=0`, mine `s1@x=5`, theirs `s1@x=0` → `x=5`.
  - `mergeScenes: their delete applies when I did not touch it`: base `[s1, t1]`, mine `[s1, t1]`, theirs `[s1]` → `[s1]`.
  - `mergeScenes: my edit survives their delete`: base `[t1]`, mine `t1` edited, theirs `[]` → `[t1 edited]`.
  - `mergeScenes unions dismissed`: base `[]`, mine `["c1"]`, theirs `["c2"]` → contains both.
  - `isNotesKind("notes")` is true; `"practice"` and `undefined` are false.
- [ ] **Step 2: Run the tests and verify they fail.** Run `NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/notes-board-core.test.ts`. Expected: FAIL (`mergeScenes` is not exported).
- [ ] **Step 3: Implement.** Use object identity by `id` and compare with structural equality (JSON of the object). Order the result by `z`, then by id. `dismissed` is the sorted, deduplicated union and is left out when empty.
- [ ] **Step 4: Run the tests and verify they pass.** Run the same command. Expected: PASS. Also run `tests/canvas-core.test.ts`; it must still pass.
- [ ] **Step 5: Commit.** `git add -A src/core tests/notes-board-core.test.ts && git commit -m "Core: notes kind, AI provenance and the board merge"`

### Task 2: Core: the `canvas_write` input and block placement

**Files:**
- Modify: `src/core/canvas-core.ts`, or create `src/core/notes-canvas.ts` and export it from `src/core/index.ts`
- Test: `tests/notes-placement.test.ts`

**Interfaces:**
- Consumes: `DrawingScene`, `sceneBoundingBox` and `AnnotationTarget` from canvas-core.
- Produces:
  - `canvasWriteInputSchema` (typebox): `{ blocks: Array<{ type: "text" | "markdown" | "latex" | "table"; source?: string; cells?: string[][]; near?: { object: string } | { stroke: string }; side?: "right" | "below" }> }`, with 1–6 blocks.
  - `export const MAX_CANVAS_WRITE_BLOCKS = 6`
  - `export function canvasWriteProblems(input: CanvasWriteInput, scene: DrawingScene): string[]`
  - `export function placeBlocks(scene: DrawingScene, blocks: CanvasWriteInput["blocks"], newId: (i: number) => string): DrawingObject[]`. It returns new block objects with `by: "ai"` and z above the scene's maximum.

- [ ] **Step 1: Write the failing tests:**
  - **Empty board:** the first block is placed at `(0, 0)`, width 360.
  - **No anchor on a non-empty board:** placed below `sceneBoundingBox(scene)` with a gap of 32.
  - **`near: { object: "o1" }`, `side: "right"`:** x = o1's right edge + 32, y = o1's top.
  - **Crowded board:** none of 3 placed blocks' boxes intersects any existing object box, or each other.
  - **Rejections:** `canvasWriteProblems` names the unknown anchor id ("o9 is not on the board"), a table block without `cells`, a text block without `source`, and more than 6 blocks.
  - **Deterministic:** the same input placed twice gives identical results.
- [ ] **Step 2: Run the tests and verify they fail.** `NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/notes-placement.test.ts`
- [ ] **Step 3: Implement.**
  - Block height is an estimate: 28 × the source's line count (at least 1), plus 24. A table is 28 × its row count, plus 24.
  - On a collision, move down by the colliding box's height plus 32, and repeat until free.
- [ ] **Step 4: Run the tests and verify they pass.**
- [ ] **Step 5: Commit.** `"Core: canvas_write input and block placement"`

### Task 3: Agent: the `canvas_write` tool, notes prompts and `createNotesAgent`

**Files:**
- Create: `src/agent/tools/canvas-write.ts`
- Create: `src/agent/prompts/notes/00-base.md`, `src/agent/prompts/notes/10-doctrine.md`
- Modify: `src/agent/teacher-agent.ts` (`AgentKind` adds `"notes"`, its instructions entry, `createNotesAgent`, and the `TeachingAgent` union)
- Modify: `src/agent/prompt-segments.ts` (the notes agent gets the shared fragments the practice agent gets)
- Modify: `src/agent/models.ts:180` and `src/agent/request-log.ts:53` (`chatKind` gains `"notes"`)
- Test: `tests/notes-agent.test.ts`

**Interfaces:**
- Consumes:
  - from Task 2: `canvasWriteInputSchema`, `canvasWriteProblems`, `placeBlocks`
  - from Task 1: `NOTES_BOARD_ID`, `mergeScenes`
  - `DrawingStore.readDraft/writeDraft`
  - `annotateToolsFor` (from `tools/annotate.ts`)
- Produces:
  - `export interface NotesToolContext { chatId: string; chatStore: ChatStore; drawingStore: DrawingStore; onBoardChanged: () => void; libraryRoot?: string; libraryBeforeAccess?: () => void; documents?: …same as the practice ctx }`
  - `export function canvasWriteTool(ctx: NotesToolContext): AgentTool<…>`. Its name is `canvas_write`. It is non-terminating and runs sequentially.
  - `export function createNotesAgent(ctx: NotesToolContext, opts?: AgentBuildOptions)`. Its registry is `canvas_write`, `annotate`, the library tools (read, ls, find, grep) and `search_documents` when `documents` is set. It has no question tools and no plan tools.

- [ ] **Step 1: Write the failing tests** with a temp `LH_DATA_DIR` and the real drawing store:
  - **canvas_write on an empty board:** the board draft afterwards has rev 1 and one object with `by: "ai"`; `onBoardChanged` was called once; the tool result text names the new id.
  - **canvas_write on a board at rev 3:** it writes at rev 4 and keeps all 3 earlier objects unchanged.
  - **Bad anchor:** the result is an invalid-input result that lists the problem; the board is unchanged.
  - **Registry:** `createNotesAgent` has exactly `canvas_write`, `annotate` and the library tools; it does not have `quiz`, `plan_init` or `problem`.
  - **Prompt:** `composeInstructions("notes")` contains the text "Only add" and does not contain "probe_done".
- [ ] **Step 2: Run the tests and verify they fail.** `NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/notes-agent.test.ts`
- [ ] **Step 3: Implement the tool.**
  - Read the draft (absent counts as an empty scene at rev 0), place the blocks, and write with `baseRev`.
  - On a conflict, re-read and retry. Writes are synchronous and single-process, so one retry is enough, but loop at most 3 times.
  - Ids are `ai_<toolCallId-suffix>_<i>`.
- [ ] **Step 4: Write the prompts.**
  - `00-base.md`: the role. A notes partner in the learner's own canvas session, which stays quiet unless asked. The canvas arrives as a drawing snapshot attached to the learner's message (`[drawing drw_…]`).
  - `10-doctrine.md`:
    - Answer in the chat by default.
    - Use `canvas_write` when the learner asks for something on the canvas (a summary, a worked example, tasks, a cheat-sheet section), anchored near what it refers to.
    - On "Check this.", check the canvas or the named part for mistakes and gaps. Pin `annotate` notes anchored to **object or stroke ids** (not grid cells), then give a short chat summary.
    - Only add, and never claim to have changed the learner's work.
    - Keep tool field names verbatim with the schemas.
- [ ] **Step 5: Run the tests and verify they pass.** Also run `tests/annotate.test.ts`.
- [ ] **Step 6: Commit.** `"Agent: canvas_write and the notes agent"`

### Task 4: Server: the notes branch of a turn, the kind plumbing, creation and the board event

**Files:**
- Modify: `src/server/chat-handler.ts`
  - The branch around lines 624–700: `record.kind === "notes"` builds `createNotesAgent`, with `onBoardChanged: () => emit("board-changed", { chatId })`.
  - Lines 329, 332, 379, 384, 465, 867 and 872: the kind and purpose become `"notes"`.
  - Lines 801–809: no extraction and no attribution for notes.
- Modify: `src/server/attribution.ts:173` (skip notes), `src/server/usage.ts:117,165`, `src/server/compaction.ts:136`, `src/server/claude-code.ts:22` (`TURN_PURPOSES` adds `"notes"`)
- Modify: `src/core/events.ts`: `"board-changed": { chatId: string }`, plus `SERVER_EVENT_TYPES`
- Modify: `app/api/chats/route.ts:35`: accepts `kind: "notes"`
- Modify: `app/api/settings/prompts/route.ts:29`: adds `notes`
- Test: `tests/notes-flow.test.ts`, modelled on `tests/practice-flow.test.ts`, using the faux core

**Interfaces:**
- Consumes: `createNotesAgent` and `NotesToolContext` (Task 3); `isNotesKind` (Task 1).
- Produces:
  - `POST /api/chats` with `{ title, kind: "notes" }` creates a notes record and runs **no** turn.
  - The server event `board-changed` with `{ chatId }`.

- [ ] **Step 1: Write the failing tests:**
  - **Creating a notes session:** the record has `kind: "notes"`, no messages and no turn started.
  - **A notes turn with a faux `canvas_write` call:** the board draft gains one AI object, a `board-changed` event is emitted for the chat, and the turn persists.
  - **No extraction or attribution:** after a long notes turn (prose over `graph.extractionChunkTokens`), no extraction run is triggered.
  - **The request log line** has `chatKind: "notes"`.
- [ ] **Step 2: Run the tests and verify they fail.** `NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/notes-flow.test.ts`
- [ ] **Step 3: Implement the branch and the plumbing listed under Files.** Use `isNotesKind` wherever the code now compares against `"practice"` to skip graph side effects.
- [ ] **Step 4: Run the tests and verify they pass.** Also run `tests/practice-flow.test.ts` and `tests/chat-flow.test.ts`.
- [ ] **Step 5: Commit.** `"Server: notes turns, creation and the board event"`

### Task 5: Sidebar and new-notes creation

**Files:**
- Modify: `components/sidebar.tsx`:
  - a "New notes" button next to practice (around line 1268), going to `/chat/new?mode=notes`, `data-testid="new-session-notes"`;
  - the kind filter (line 1363) gets `["teach", "practice", "notes", "all"]` with the label "Notes";
  - a notes icon in rows (around line 315).
- Modify: `app/chat/new/page.tsx` (passes `mode="notes"`), `components/new-session.tsx`
- Test: `tests/render-sidebar.test.tsx` (extend it), `tests/notes-new-session.test.tsx`

**Interfaces:**
- Consumes: `POST /api/chats` with `kind: "notes"` (Task 4).
- Produces: `NewSession` with `mode: "teach" | "practice" | "notes"`.

- [ ] **Step 1: Write the failing tests:**
  - **The sidebar** renders "New notes", the filter has "Notes", and the Notes filter shows only `kind: "notes"` rows.
  - **New-notes creation:** with mode `notes`, submitting a title calls `POST /api/chats` with `{ title, kind: "notes" }` and does **not** send a first message. The router goes to `/chat/<id>`.
  - **An empty title** creates a session titled "Notes <date>" (Europe/Berlin date, `YYYY-MM-DD`).
- [ ] **Step 2: Run them and verify they fail.**
- [ ] **Step 3: Implement.**
  - The notes mode needs **no model keys** to create a session, because nothing runs, so the key guards are skipped.
  - The placeholder is "What are these notes about?".
- [ ] **Step 4: Run them and verify they pass.**
- [ ] **Step 5: Commit.** `"Sidebar: New notes and the Notes filter"`

### Task 6: The board: CanvasWorkspace `mode: "board"`

**Files:**
- Modify: `components/canvas/canvas-workspace.tsx`:
  - a new `mode: "board"`;
  - new props `embedded?: boolean`, `onCheck?: (selectedId: string | null) => void`, `boardRefreshKey?: number`, `onSceneRef?: (get: () => DrawingScene) => void`.
- Modify: `components/canvas/draft.ts`: a 409 is merged with `mergeScenes` and retried, not just reported.
- Modify: `components/canvas/canvas-objects.tsx`: `by: "ai"` objects get a faint accent left border and the tooltip "Written by the AI".
- Create: `components/notes/board-ink.ts`: `notesMarksOf(messages, board): Array<{ callId; marks; scene; box }>`. It folds `annotationsOf` over every snapshot drawing id in the record (`drawingIdsOfRecord`), skips call ids in `board.dismissed`, and drops marks whose target object or stroke is no longer on the board.
- Test: `tests/notes-board.test.tsx` (linkedom with `createRoot`)

**Interfaces:**
- Consumes:
  - Task 1: `mergeScenes`, `NOTES_BOARD_ID`
  - the server event `board-changed` (Task 4)
  - the existing `TeacherInk`
- Produces:
  - `<CanvasWorkspace mode="board" embedded chatId=… callId={NOTES_BOARD_ID} question="" onSubmit={() => {}} onMinimize={() => {}} onCheck=… messages=… turnBusy=… boardRefreshKey=… onSceneRef=… />`
  - `notesMarksOf` from `components/notes/board-ink.ts`

- [ ] **Step 1: Write the failing tests:**
  - **Board mode** renders no Submit, Hint or "Your thinking"; it renders the "Check it" button.
  - **Check it:** disabled on an empty board, disabled while `turnBusy`; with one stroke it calls `onCheck(null)`; with an object selected it calls `onCheck("o2")`.
  - **Merge while drawing (Review Focus 1):** while a stroke is in progress, a `boardRefreshKey` change merges the server board into the local one. After the stroke finishes, the scene holds the new AI object and the new stroke.
  - **A 409 on save** is merged and retried once, and ends saved with both sides' objects.
  - **`notesMarksOf` (Review Focus 2):** a mark on a deleted object is dropped; a mark on an object that moved is kept and placed at the board's current position; a dismissed call id is skipped.
  - **Dismissing a note** adds its call id to `dismissed` and saves.
- [ ] **Step 2: Run them and verify they fail.**
- [ ] **Step 3: Implement.**
  - Board mode reuses the toolbar.
  - `embedded` renders in normal flow, filling its parent, instead of as an overlay, and does not claim Esc or the back gesture.
  - Autosave stays at 2 s, with the localStorage mirror.
  - A `boardRefreshKey` change GETs the board and merges it as `mergeScenes(lastSaved, current, server)` without interrupting an active stroke: apply after `drawing` ends.
- [ ] **Step 4: Run them and verify they pass.** Also run `tests/render-canvas.test.tsx`.
- [ ] **Step 5: Commit.** `"Canvas: board mode with merge, AI provenance and Check it"`

### Task 7: The notes session page: layout, snapshots and Check it

**Files:**
- Modify: `components/chat.tsx`: when `kind === "notes"`, the session area becomes a two-pane layout:
  - the board (Task 6) is the main pane;
  - the existing transcript and composer go in a right side panel, about 420 px, collapsible, with the collapse state in localStorage `lh.notes.chatCollapsed`.
  - Below 768 px viewport width: tabs "Canvas" | "Chat" at the top of the session area. After a turn whose record has a `canvas_write` call, the chat tab shows a "Show on canvas" link.
  - The board shows for notes sessions on every device; `canvasCapable` does not gate it.
- Modify: `components/use-chat-session.ts` (or wherever `send` builds the user message): for notes sessions, before sending, take the current scene through `onSceneRef`. If it is non-empty, export a PNG, POST it to `/api/chats/[id]/drawings` (the existing endpoint) and add `{ kind: "drawing", id }` to the message's attachments.
- Wire `board-changed`: subscribe to the event for this chat and bump `boardRefreshKey`.
- Test: `tests/notes-session.test.tsx`

**Interfaces:**
- Consumes: Task 6's props, and the existing drawing upload and attachments.
- Produces: the notes page. Check it sends `Check this.` or `Check this. Only the selected part: <id>.` through the same send path.

- [ ] **Step 1: Write the failing tests:**
  - **A notes chat** renders the board pane and the chat panel; a teach chat renders neither the board nor the tabs.
  - **The snapshot is current (Review Focus 5):** a send with a scene changed after the last autosave uploads the **current** scene's PNG and adds the drawing attachment. Stub `fetch` and assert the upload happens before the message POST.
  - **Empty board:** a send adds no attachment.
  - **Check it** with `o2` selected sends the text `Check this. Only the selected part: o2.`
  - **At 400 px** the tabs render; after a turn with `canvas_write`, "Show on canvas" switches to the Canvas tab.
- [ ] **Step 2: Run them and verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and verify they pass.**
- [ ] **Step 5: Commit.** `"Notes page: canvas-first layout, snapshots and Check it"`

### Task 8: Mutation tests on the three pure functions

The owner asked for this on 2026-12-03. The project had no mutation testing before.

**Files:**
- Modify: `package.json`:
  - dev dependencies `@stryker-mutator/core` (latest stable);
  - script `"test:mutation": "stryker run"`.
- Create: `stryker.config.json`:
  - `testRunner: "command"`;
  - `commandRunner.command`: `NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/notes-board-core.test.ts tests/notes-placement.test.ts tests/notes-board.test.tsx`;
  - `mutate`: the functions `mergeScenes`, `placeBlocks` and `canvasWriteProblems` (Tasks 1–2) and `components/notes/board-ink.ts`. Use line ranges or separate files so the rest of canvas-core is not mutated;
  - `thresholds: { high: 90, low: 85, break: 85 }`;
  - `reporters: ["clear-text", "progress"]`.
- Modify: `.gitignore`: `.stryker-tmp/` and `reports/mutation/`.
- Tests: the existing test files from Tasks 1, 2 and 6, strengthened where mutants survive.

- [ ] **Step 1:** Install, then run `npm run test:mutation`. Record the score and the surviving mutants.
- [ ] **Step 2:** For each survivor, either add the simplest assertion that kills it (to the owning test file), or, if the mutant is equivalent (no behaviour change), write down why in the task report.
- [ ] **Step 3:** Run `npm run test:mutation` again. Expected: score ≥ 85 and the run does not break. `npm test` is still green.
- [ ] **Step 4:** Commit `"Mutation tests for the board merge, placement and note filter"`. `npm test` must not run Stryker: mutation testing is on demand only.

### Task 9: Docs, fixtures, full gates, visual check and release 0.94.0

**Files:**
- Modify: `docs/architecture.md`: a short Notes section next to Practice.
- Modify: `CLAUDE.md` "Key runtime mechanisms": one bullet on notes sessions (the board draft, snapshots, no extraction). Do **not** touch the local stray `c` on line 1; that file's uncommitted change is the owner's.
- Fixtures: run `tests/golden-fixtures.test.ts`. If it requires it (new optional fields `by` and `dismissed`), regenerate following `tests/fixtures/golden-data/README.md` by running the app.
- Modify: `package.json` / `package-lock.json`: version 0.94.0 (`npm version 0.94.0 --no-git-tag-version`).

- [ ] **Step 1:** Run `npm run typecheck && npm run lint && npm test && npm run build`. Expected: all clean. `npm test` reports `fail 0`. Restore `AGENTS.md` if `next build` rewrote it.
- [ ] **Step 2:** Run `node scripts/smoke-provider-runtime.mjs && node scripts/build-server.mjs && node scripts/smoke-server.mjs && node scripts/smoke-phone-overflow.mjs`. Expected: all ok.
- [ ] **Step 3: Visual check** on the production build at port 3021, driven by puppeteer-core with `/home/test/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome --no-sandbox`. Use a scratch `LH_DATA_DIR` and a faux or stubbed model (no paid calls).
  - Create notes from the sidebar.
  - Draw two strokes, type a Markdown block, and reload: everything is still there.
  - Make a faux turn that calls `canvas_write`: the block appears without a reload and is marked as AI. Its Check it notes render beside an object, and dismissing one survives a reload.
  - Screenshot at desktop 1440×900 and phone 412×915, light and dark, into the session scratchpad `notes-r1/`.
  - Stop the server by its PID.
- [ ] **Step 4:** Scan the diff for real hosts, ids and emails: `git diff origin/main | grep -niE "fritz|moyjak|192\.168|@gmail|@proton|storagebox"`. Expected: no output.
- [ ] **Step 5: Commit** `"Release 0.94.0: notes canvas"`. Then PR → merge → tag `v0.94.0` → GitHub release → `ssh root@learnharness.fritz.box systemctl start learnharness-deploy@latest`. Verify `current.target` is `v0.94.0` in `/var/lib/learnharness/deploy-state.json` (use grep; the VM has no jq). Always pass `--repo VileEnd/learnharness` to gh.
