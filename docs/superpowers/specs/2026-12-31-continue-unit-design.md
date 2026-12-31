# Continue: a one-click short unit

## Why

Starting is the bottleneck. A new session opens with an empty field, so the learner has to decide
what to learn and how before the first task appears. A session also has no natural end. The subject
may be hard; getting into it may not be.

**Done when** one click on the home page, with no typing, leads to the first task in under 60 seconds.

## What the code and data say

- Time from the opening message to the first task, measured on existing sessions: practice 28 and
  44 s, teach 98 to 211 s. Most of the practice time is library lookups to find material.
- Practice evidence counts only through the `target` tag. Untagged practice is never attributed
  (`unattributedItems` leaves practice out on purpose).
- A session's result per concept is its last event, and the streak counts sessions. A unit must
  therefore be a new session each time, or spaced review never advances.
- Concepts from stored documents carry their section, so a script's own order is available.

## Approaches (owner picked the first)

1. **Always practice; new concepts open with a worked example (picked).** Fast, and fits the limit
   of one afternoon. Less depth than a lesson, and it needs a small addition to the practice prompt.
2. Practice for known concepts, teach for new ones. Deeper, but misses the 60 s on every new topic.
3. A separate short-unit session kind with its own prompt. The best long-term fit, but too large now.

## Design

**Modules (setting).** A new settings section `learning`: a list of modules, each with a name and an
ordered list of library documents, and each active or paused. Several can be active at once, because
modules are studied side by side. The topic order is the documents' order, then the section order
inside each document. Concepts without a section (documents extracted before sections were recorded),
and concepts sharing one, keep the order in which they entered the graph, which follows the text.
Edited under Settings → Modules.

A module holds what should be practised, not everything about the subject. A 600-concept textbook
stays in the library as a reference; exercise sheets, mock exams and slides define the module.

**Choosing the unit.** A pure function in `src/core`. Paused modules and everything outside the
modules are never considered:

1. The latest unit of an active module still has an open problem: reopen that session.
2. Otherwise pick the module: the active one whose last unit is longest ago, one without any unit
   first, ties in list order. Two active modules therefore alternate. A module with nothing to offer
   (no documents, or nothing due and nothing new) is skipped.
3. Then a new unit of 4 concepts from it: shaky ones first, then due ones (oldest first), at most 3
   together while new ones remain, so every unit has something new. The rest are the next unchecked
   concepts in order.
4. A concept offered in two units without any evidence moves to the back, so one that cannot be
   practised never blocks the queue.

`GET /api/learner/next-unit` returns the choice. It is derived at read time and nothing is stored.

**Home.** A button above the composer names the module and the concepts. One click starts the unit.
With no active module, it opens Settings → Modules instead.

**The session.** A normal practice session. The graph-context marker's details also carry
`unit: { module, new: [ids] }`, and its text marks the new concepts. In a unit, the `problem` tool
requires `target`, so every result counts.

**Prompt.** Added to `practice/00-base.md`, after the opening section:

> **New concepts.** The session context may mark propositions as *new*: he has never worked on them.
> Never open a new one with a cold problem. Show one worked example first, as tight as a model
> solution, then pose an easy `problem` of the same kind on a fresh surface, which he solves himself.
> Pose from the session context directly: no library lookup before the first problem.

**The end.** After 25 minutes of active time (gaps between messages count for 10 minutes at most),
the next pause between problems offers "Done for today" as the main button and "One more" beside it.
It never interrupts a problem. "Done for today" returns to the home page, where the button already
shows the next start. Misses are shaky by then, so they come first next time. This is code, not the
agent: no extra model call, and it cannot be forgotten.

## Not in this change

Deadlines, a daily plan, reminders, correction and exam modes, and attribution of free-form practice.

## Checks

- Unit tests for the choice (alternating and paused modules, order, reopening, the two-offers rule)
  and for active time.
- One flow test: a unit's marker, the required `target`, and the resulting learner state.
- Three timed starts on a production build with a real library. All must be under 60 s.
