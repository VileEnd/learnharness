# Hints written on the canvas: implementation plan

**Goal:** Pressing Hint makes the tutor write next to the learner's work, on task canvases and the notes board.

**Architecture:** `canvas_write` gets a resolver for the canvas it writes to and is registered for prober, teacher
and practice beside `annotate`. The workspace's board merge applies to every shared draft (board and task).

**Spec:** `docs/superpowers/specs/2027-01-02-canvas-hints-design.md`

## Global constraints

- Composed teacher prompt at most 60,000 characters (59,990 before this change); fragments at most 8,000.
- No new stored fields; no change to the scene format.
- Gates: typecheck, all tests, lint, build, packaging checks.

## Review focus

- A tutor write while a stroke is in progress, and unsaved strokes at the moment of the write.
- Undo past a tutor write, then redo.
- A practice problem posed without `canvas`: nothing to write on.
- A hint without a snapshot (empty canvas, or the dock's button).
- Killing a slot whose process already failed must not swallow its stored error.

## Tasks

1. **Claude Code slots.** `LiveProcess` gets `readonly holdsSlot: boolean`; `killOldestLiveProcess(): boolean` in
   `live-processes.ts`. `ClaudeLaunchError` gets `readonly busy`. `startProcess` retries a busy run after freeing
   one slot (`BUSY_RETRY_MS`, at most `BUSY_RETRIES`). Tests: `tests/claude-code-stream.test.ts`.
2. **Placing.** `near` takes `{cell}` / `{cells}`; `canvasWriteProblems(input, scene, snapshot?)` and
   `placeBlocks(scene, blocks, newId, snapshot?)`. Tests: `tests/notes-placement.test.ts`.
3. **The tool.** `CanvasWriteContext.board(): { id; snapshotId? } | null`; `canvasWriteToolsFor(ctx)` armed like
   `annotate`; `openCanvasTaskId(messages)` in `native-messages.ts`; the handler wires `onBoardChanged` for all
   kinds. Tests: `tests/notes-agent.test.ts`, `tests/canvas-write-task.test.ts`.
4. **What the model reads.** Structured text marks the tutor's objects. `unmarkedSubmission` accepts a clean
   `canvas_write` in a hint turn; the hint steer asks for it. Tests: `canvas-core`, `turn-nudge`.
5. **The record's view.** `hintsFor` adds `onCanvas` (the written text); strip, list and a chat card use it.
6. **Merge and undo.** Task drafts merge; `CanvasEngine.mergeScene(next, rebase, before?)`. Tests:
   `tests/notes-board.test.tsx`.
7. **Hint on the notes board,** reveal, and the note while drawing. `boardHintText(selectedId)` in `notes-canvas.ts`.
8. **Prompts.** One ladder in `shared/24-drawings.md`; notes and practice doctrine point to it.
9. **Docs, version 0.104.0, model runs, browser check, release.**
