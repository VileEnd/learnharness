# Notes canvas and exam prep: design

Date: 2026-12-02. Status: draft for owner approval.

## Intent and why

The owner wants a free place to think next to the AI, not another lesson: a canvas to scribble on, take notes, build a cheat sheet, or work through a PDF, with a chat beside it. The AI helps when asked, in the chat and directly on the canvas.

The main concrete use is **exam prep**. In the owner's words: "going through past exams doing them and then seeing what was there, put it together". In practice:

1. Put a past exam (a PDF) on a canvas and solve it on or beside the pages.
2. Have it checked, with **points per task** when the official solution or marking scheme is available.
3. Across several past exams, see which topics and task types recur and how the learner scored, then build a cheat sheet from that.
4. Have the AI **create mock exams** in the same style.

Teaching and Practice sessions stay as they are. Notes is a third, learner-led kind.

## Goals

1. A **Notes** session kind next to Teaching and Practice. It works with folders, search, type filter and the session list like the other two.
2. The session's main pane is a **persistent canvas**, an endless page that keeps everything, built on the existing canvas editor (`components/canvas/`: pen, pencil, marker, shapes, text, Markdown, LaTeX, table, image, pan and zoom, undo).
3. A **chat beside the canvas**. The AI is **quiet until asked**: no model call happens while the learner writes.
4. A **"Check it" button** in the canvas toolbar checks the whole canvas or the current selection. Feedback is pinned as notes beside the spots, using the existing teacher-ink notes, plus a short chat message.
5. **The AI writes onto the canvas as real content.** It can add a summary, a worked example, tasks, or a cheat-sheet section. What it writes is editable, movable and deletable, undoes in one step, and is lightly marked as written by the AI.
6. **PDFs on the canvas.** The learner places a PDF from the library, or a new upload that goes through the library import first, as pages. They mark up the pages and write around them.
7. **Marks on a PDF: a per-document switch.** With "Carry my marks across canvases" on (study guides), marks follow the PDF to every canvas and the reader. With it off (the default, for exams), marks belong to that canvas, so an exam can be tried again on clean pages. **They never enter the knowledge graph** and are never offered for it. The graph keeps learning from the document's text only, as today.
8. **Exam grading.** If a solution or marking scheme for the exam exists, in the library or on the canvas, "Check it" grades like a marker: points per task, a total, and a note where points were lost. Without one, it gives right/wrong with notes and **no points**. Absent stays absent, never an invented number.
9. **"Put it together" overview.** For a set of graded exams, show which topics and task types recur, how often, and the learner's score on each. From there, one action builds a cheat sheet (a new canvas or a section) and another asks for a practice task on a weak topic.
10. **Mock exams.** From the past exams the learner has worked, the AI creates a new exam canvas in the same style and length, weighted toward the recurring topics and the learner's weak ones. It keeps a hidden marking scheme so "Check it" can grade it with points.
11. **Export** a canvas as PDF or PNG, including PDF pages and marks, so it can be printed or solved on paper.
12. **"Add to my knowledge?"** The learner can choose to send a notes canvas's own content (typed blocks, plus handwriting read by the vision reader) to the extraction pipeline. It is never automatic, and PDF marks are always excluded.

## Non-goals

- No prober, no plan tree and no quizzes unless the learner asks in the chat.
- No live "watching" tutor. Nothing runs while the learner writes.
- No real-time collaboration between users, and no sharing of canvases between tenants.
- No changes to how Teaching or Practice sessions work.
- No editing of the PDF itself. Marks are a layer; the PDF file stays untouched.

## Anti-goals (fail even if it technically works)

- A PDF mark, or anything from a notes canvas the learner did not choose to add, shows up in the knowledge graph or the learner model.
- The AI overwrites or moves the learner's own content. It only adds, and the learner's own strokes and blocks are never changed by a tool.
- Points shown without a solution to grade against.
- Writing on the canvas feels laggy, or loses strokes, because of saves or AI activity.
- A notes canvas that works on desktop but is unusable on a phone or tablet with a pen. The owner uses a tablet and a Pixel.

## Constraints from the project

- Import law: `app/` and `components/` reach the rest only through the `@/src/core` and `@/src/server` barrels. Agents never import server or store; storage lives behind core ports in `src/store`.
- The persisted record is the only source of truth, and state is derived at read time. The exam overview is a derivation over grading results, never a separately maintained table.
- One turn pipeline (`handleChatRequest`): the notes chat is a normal session turn with its own agent and tools.
- Tenancy: all of it is per user (`data/users/<sub>/`), inside `withTenant`.
- Outbound guard and the request log apply as usual. Every paid call (vision reads, grading) is one request-log line.
- The fixture law: new on-disk formats need golden fixtures regenerated by running the app.
- MathML stays for math (owner ruling); KaTeX for prose.
- The repository is public: no real ids or hosts in tests or docs.

## Approaches considered

- **A. Notes as a third session kind (chosen by the owner, 2026-12-02).** It reuses the session record, the turn pipeline, folders, search, usage, tenancy, the live-event channel and background jobs. The canvas is a persistent scene owned by the session, and the chat drives it through tools. The cost is a canvas-first layout for the session page, including phones.
- B. A separate Notebook area with its own storage and a lightweight chat. Dropped: it duplicates the turn pipeline, tenancy, usage and folders, and makes a second way of talking to the AI.
- C. A third-party whiteboard (Excalidraw or tldraw). Dropped: it loses the pressure pen, teacher ink, LaTeX, Markdown and table blocks, and the drawing tool schemas the agents already read. tldraw also needs a paid licence.

## The design

### 1. Session kind and page

- `ChatKind` gains `"notes"`. Like practice, a notes session does **no automatic extraction** and writes nothing to the graph on its own.
- "New notes" sits next to "Teaching" and "Practice" in the sidebar. The type filter gains Notes, and the session list shows a notes icon.
- The session page for a notes session has the **canvas as the main pane and the chat as a side panel** on desktop and tablet. The side panel can be collapsed. On a phone the two are tabs (Canvas | Chat), and a chat reply that wrote on the canvas offers "Show on canvas".

### 2. The canvas (persistent scene)

- One scene per notes session, saved under the session's drawing directory (a "board" alongside today's drafts), with the same optimistic revision scheme as `DrawingStore.writeDraft`. Two tabs or devices never silently overwrite each other; a conflict reloads the newer scene and replays the local change when it doesn't overlap.
- Saving is debounced and never blocks drawing.
- Scene objects stay the existing ones, plus two additions:
  - **`pdfPage`**: `{ docId, page, x, y, w, h }`. It shows page `page` of library document `docId`.
  - **Provenance** on any object: `by: "ai"` for content a tool wrote, absent for the learner's own content. That drives the light "AI" marking and the rule that tools never modify learner objects.
- The existing `annotate` marks (teacher ink: circle, underline, check, cross, note, arrow) are reused for "Check it" feedback. On a notes canvas they target the live board instead of a frozen submission, and the learner can dismiss them.

### 3. PDFs

- **The original file must be kept.** Today the library stores only a PDF's markdown (OCR) and meta, not the PDF bytes. From now on, PDF imports also store `original.pdf` in `data/documents/<docId>/`.
- An existing PDF document without its original can be completed by re-uploading the same PDF. Identity is already by PDF bytes (`pdfSha256`), so it attaches to the existing document without re-extraction, the same pattern as the legacy re-upload attach. The picker shows such documents as "needs the original file".
- Pages render client-side with `pdfjs-dist` (already a dependency), at a resolution that follows zoom.
- **Marks on a page: carried across canvases or kept per attempt, a switch per document (owner ruling 2026-12-02).** Exam PDFs want a clean page on every try; big study guides want one growing layer of notes that the learner reads and builds on over many sessions.
  - Each PDF document has a switch, **"Carry my marks across canvases"**. The learner can flip it in the reader and from the page's menu on a canvas. It is stored per user on the document.
  - **On (shared):** every mark on that PDF's pages, on any canvas and in the reader, goes to one shared layer: `data/documents/<docId>/marks.json` (per user, under the tenant's documents), revisioned like the board. It shows everywhere the page is shown.
  - **Off (per attempt, the default):** marks on a page belong to that canvas's board, keyed by `docId` + page. A second canvas with the same PDF starts clean, which suits past exams.
  - **Switching (my call):** turning the switch on or off never moves or deletes existing marks. Attempt marks stay with their canvas, and shared marks stay shared but are hidden on canvases while the switch is off. In the reader they are always shown.
  - **The reader (my call):** it always writes to the shared layer, whatever the switch says.
  - **Which page a stroke belongs to (my call):** the page where the stroke starts. A stroke that starts outside every page belongs to the canvas, even if it crosses onto a page.
- The document reader gets a "Pages" tab for PDF documents (it shows markdown today). It shows the shared marks, and can show one attempt's marks on top (listed by session title and date).
- Extraction, search and the OKF library never read `marks.json`. A test pins that the extraction input for a document is unchanged by marks.
- Deleting a document deletes its marks. A canvas that shows a deleted document's page shows a "document removed" placeholder.

### 4. The notes agent and its tools

- A notes agent with its own prompt directory (`src/agent/prompts/notes/`), on the session's model like the other kinds.
- Each turn gets the canvas as content: typed blocks as text, PDF pages as their document text plus page images, and handwriting via the existing vision reader (one read per changed region, cached by content hash so unchanged ink is not re-read). If the session model can see images, it also gets the rendered canvas.
- Tools, with mechanics only in their descriptions (when to use them belongs in the prompt):
  - `canvas_write`: place a text, Markdown, LaTeX or table block at a free spot, near an anchor (an object id or a region), or under a heading. Marked `by: "ai"`. Never edits learner objects.
  - `annotate`: the existing tool, pointed at the board.
  - `grade_exam`: record the result of grading one exam. It holds the tasks (number, topic, task type, points scored, max points, note anchor), the total, and which solution was used. With no solution, points are absent.
  - `make_exam`: create a mock exam as a new notes session, with its pages written as blocks. Its marking scheme is stored in the call and hidden from the learner until it is graded.
- **"Check it"** sends a fixed user turn ("Check this", plus the selection, if any). It is visible in the chat, so the record stays honest.
- Grading uses the solution if one is found: a library document the learner linked to the exam (a "Solution for…" link on the document, set in the picker), or a solution on the canvas. The agent never invents points.

### 5. "Put it together" overview

- A view per folder, or per explicit selection of notes sessions, that derives, from every `grade_exam` result in those sessions:
  - topics and task types, with how many exams they appear in;
  - the learner's points per topic, where points exist.
- Actions:
  - **"Build cheat sheet"**: a chat turn in a new notes session that writes the recurring task types, the method for each, and the learner's corrected solutions.
  - **"Practice task on this"**: a turn that writes one task onto a canvas.
  - **"Make a mock exam"**: the `make_exam` tool.

### 6. Export

- Export the canvas, or the current selection, as **PDF** (vector where possible, with PDF pages embedded) and **PNG**. This extends the existing PNG export.
- A setting for "include AI notes" (on by default) and "include check marks" (off by default, so a blank mock exam prints clean).

### 7. "Add to my knowledge?"

- A button on a notes session sends the canvas's own content (typed blocks, plus the vision transcript of the handwriting) through the existing extraction pipeline as a new source, after a preview that lists what would be extracted.
- PDF pages and their marks are never part of that content.
- Removing the source later uses the existing `deleteSource` path.

## Release order (proposed)

1. Notes kind, page layout, persistent board, and the chat with `canvas_write` and "Check it" (annotate on the board).
2. PDFs: keeping originals, `pdfPage` objects, per-document marks, and the reader's Pages tab.
3. Export (PDF/PNG) and "Add to my knowledge?".
4. Exam grading (`grade_exam`, solution linking) and the overview.
5. Mock exams (`make_exam`).

Each release ships on its own and is usable.

## Calls made while writing (not owner rulings; check these)

- **Who owns the board (my call).** The board file is the canvas's source of truth. `canvas_write` writes its `by: "ai"` objects into the board on the server, under the same revision check, and the call in the record keeps a copy of what it wrote as history. Saves merge **per object id**: tools only add objects, and the learner's client only changes the objects it touched. A revision conflict therefore re-applies the local change onto the newer board, with no lost strokes and no silent overwrite. A save never sends a stroke that is still being drawn. "Check it" marks live in the call, as `annotate` marks do today; dismissing one writes a small dismissed-ids list on the board.
- **Exam identity (my call).** An exam is its PDF `docId`, or for a mock exam the id of the mock-exam session. Within one session, the newest `grade_exam` for an exam replaces the earlier ones. The overview counts exams, not gradings; a new attempt (see the marks ruling) counts as a new attempt of the same exam, and the overview shows the best or latest score per attempt.
- **Topic names (my call).** Each user has one exam-topic list. `grade_exam` must reuse a listed topic or add a new one, and the tool refuses a near-duplicate and names the existing topic. The overview lets the learner merge two topics. The graph's topic names may be *read* as suggestions, but nothing is written to the graph.
- **Mock exam marking scheme (my call).** "Make a mock exam" first creates the new mock-exam session, and its first turn calls `make_exam` there, so the scheme lives in that session's own record. The scheme is left out of the rendered chat and **out of the agent's context**, except on a "Check it" turn. The learner asking "what's the answer to 3?" gets a hint, not the scheme.
- **Adding to knowledge twice (my call).** Each notes session has one deterministic source id. Adding it again replaces the earlier extraction through the existing Replace path (`swapSource`), so concepts are never duplicated. The preview shows what changed since the last add.
- **Solution links (my call).** The link "this is the solution for exam X" is stored on the notes session (exam `docId` → solution `docId`), not on the document. One solution may serve several exams. Deleting a linked document drops the link, and grading falls back to no points.

## Left to the builder

- The exact board file layout and conflict-merge strategy, within "never silently overwrite".
- Block placement ("free spot") heuristics.
- The vision-read granularity and cache key.
- Phone layout details within "tabs, with Show on canvas".
- The schema field names, beyond those named here.
- Whether PDF export uses a library or the existing canvas export path; it must be self-hosted, with no network.
