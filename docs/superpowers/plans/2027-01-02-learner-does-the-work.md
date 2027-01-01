# The learner does the work: implementation plan

**Goal:** In teaching sessions a wrong answer no longer shows the solution, and known concepts open with a task.

**Architecture:** "Held" is derived: quiz and exercise from their own verdict, explain/recall from a clean
`grade` joined onto the part by `projectView`. The guard gets the learner's met concepts injected.

**Spec:** `docs/superpowers/specs/2027-01-02-learner-does-the-work-design.md`

## Global constraints

- No new stored fields; records stay readable both ways.
- Button text: `Show answer`. Reading threshold: 600 non-whitespace characters. Reply after a miss: 20.
- Gates: typecheck, all tests, lint, build, packaging checks.

## Review focus

- A record from before this change: an ungraded explain keeps its answer reachable through the button.
- A multi-select miss: the picks are marked, the missed right options are not.
- A `grade` that was refused must not open a solution.
- A grade arriving later must update a card that is already on screen.
- "Start expanded: Why" must not open a held solution.

## Tasks

1. **Cards.** `components/answered-card.tsx` takes `solved?: boolean`; held = not dismissed and not
   (quiz `correct`; explain/recall `solved`; exercise `correct` or `gaveUp`). `components/artifacts/grade-chip.tsx`
   opens its reveal only for `correct`, else behind the button. Shared button: `components/show-answer.tsx`.
   Tests: `tests/held-solution.test.tsx`; adjust the quiz pin in `tests/render-cards.test.tsx`.
2. **The grade join.** `correctlyGradedIds(messages): ReadonlySet<string>` in `native-messages.ts`;
   `projectView` sets `part.solved = true` on explain/recall parts; `chat.tsx` passes it on.
3. **Guard.** `followsMiss(messages)` in `native-messages.ts`; `teachGuardFor(view)` (with `view.metConcepts?`) returns
   `(tool, type, concepts)`; `metConcepts` wired in `chat-handler.ts`. Tests: `tests/teach-guard.test.ts`.
4. **Arrival.** `readingLengthSinceLastInput(messages): number` and `READING_MIN_CHARS = 600`; both reveal
   checks in `chat.tsx` use them.
5. **Prompts and tool descriptions,** pinned in `tests/prompt-tool-agreement.test.ts`.
6. **Docs, version 0.103.0, model runs, browser check, release.**
