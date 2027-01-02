# Hints written on the canvas

Status: approved by the owner on 2027-01-02.

## Why

A learner who is stuck writes "hint" or a question where they are stuck. Today a task canvas answers with
small marks and a text strip at the bottom, and the notes board answers in the chat. The help should stand
where the work is, and it should get them to the next step themselves: the goal is learning, not being shown.

## What changes

1. **Hint** answers on the canvas, next to the spot. The learner presses it; nothing happens before that.
   Task canvases keep their button, the notes board gets one.
2. The tutor writes with `canvas_write` (today notes only). Its blocks carry the AI marker and can be moved,
   deleted and **undone in one step**.
3. Each request on the same spot goes one step further: a question about the spot; the idea or rule; the next
   line with gaps to fill; then a worked example on a different case and a small new task. Past that spot, it
   starts again at the question.
4. No answer unless they ask outright for the solution. A plain look-up question is answered straight.
5. "Check it" on the notes board says where it breaks, not what the correction is.
6. A turn on Claude Code no longer fails because three other chats wait for an answer: the one that has
   waited longest gives up its slot and picks up from the record when its answer comes.

## Goals and non-goals

- Goal: the same hint rules on task canvases and the notes board, written once (`shared/24-drawings.md`).
- Goal: nothing the learner drew is ever lost to a tutor write.
- Not: watching the learner write, tidying handwriting, PDFs on the canvas (separate work).

## Approaches considered

- **Real blocks through `canvas_write` (chosen).** Exists, is readable at any length, renders formulas, and the
  learner can work with it. Needs task drafts to merge the way the notes board does.
- Longer `annotate` labels: no storage change, but ink labels are short, cannot hold a formula or an example,
  and cannot be moved.
- Noticing pauses by itself: breaks "quiet until asked" and costs a model call per pause.

## Decisions

- **Where it is written.** The open task's draft (`drafts/<callId>`), or the notes board's. The tool resolves it
  from the record; the model passes no id. No open canvas: the call is refused and the hint goes in the chat.
- **Placing.** `near` also takes grid cells of the newest snapshot, because handwriting has no id and short
  strokes are not listed. An object erased since the snapshot still anchors where it was.
- **Merging.** A task canvas merges server writes like the board. Two devices on one task now keep both sides
  instead of the later one losing. The free drawing pad keeps its rule.
- **Undo.** A tutor write is one undo step. Undoing it and then undoing further never brings it back.
- **Seeing it.** A new block outside the view is brought into view once; while the learner is drawing, a note
  "Your tutor wrote on the canvas" with Show appears instead.
- **Strip and list.** The strip stays for "Getting a hint…" and for hints that came as text. The list of hints
  also holds the ones written on the canvas, so a deleted block can be read again. In the chat the write is one
  quiet line that opens to its content.
- **The model is told** which objects are the tutor's, so it never credits its own text to the learner.

## Left to the builder

Names, the exact wording of the prompt within its size limit, and the test split.
