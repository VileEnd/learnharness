# Continue Unit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One click on the home page starts (or reopens) a short practice unit that the app chose from the learner's modules, and after 25 active minutes the session offers to stop.

**Architecture:** Modules are a new settings section (`learning`). A pure function in `src/core/units.ts` picks the next unit from the modules, the documents, the graph, the learner states and the chat records; `GET /api/learner/next-unit` serves it. A unit is a normal practice session whose graph-context marker carries `unit: { module, new }`. Everything else (which units ran, what was offered, active time) is derived from those records.

**Tech Stack:** TypeScript (strict, `verbatimModuleSyntax`, `.ts` import extensions), Next.js 16 route handlers and client components, node:test via tsx, pi-ai faux provider.

**Spec:** `docs/superpowers/specs/2026-12-31-continue-unit-design.md`

## Global Constraints

- Node 26; single file: `NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/<file>`.
- Import law (lint): `app/` imports only the `@/src/core` and `@/src/server` barrels, `components/` only `@/src/core`; `src/core` never imports agent, server or store.
- Nothing about the choice is stored. The only new persisted data are the `learning` settings section and the optional `unit` in the graph-context marker's details; both are additive, so no version bump and no fixture regeneration.
- Constants: unit size 4, at most 3 repeats while new concepts remain, moved to the back after 2 offers without evidence, end offer after 25 active minutes, a gap counts 10 minutes at most.
- The prompt block is copied verbatim from the spec.
- The repo is public: neutral example names only, no real courses, hosts, ids or addresses.
- No version bump, push or deploy in this plan.

## Review Focus

- **Ten or more sections:** `s10` must sort after `s2` (order by position in the document, not by id text). Task 3.
- **A replaced document** keeps its id but gets a new graph source; the module must follow it. Modules store document ids, the choice reads `sourceId` at read time. Task 3.
- **A module paused while its unit has an open problem** must not be reopened. Task 3.
- **`target: []` in a unit** is healed to "absent" today and must still be refused there, while practice sessions without a unit keep posing untagged problems. Task 2.
- **A unit reopened the next day** must not count the night as active time. Task 3.

## Readings of the spec

- *Oldest first* applies to shaky concepts too (by their latest evidence), so more than three shaky concepts rotate.
- *Without any evidence* means since the offers: two units offered the concept and nothing was recorded after the first of them began. "The back" is behind every other candidate, repeats and new.
- Concepts without a section follow the ones with a section in the same document.
- A concept found in several documents of a module sits at its first place.
- The end offer is derived, so it returns at each later pause after "One more".

---

### Task 1: The `learning` settings section

**Files:**
- Modify: `src/core/settings.ts` (types, `sanitizeLearning`, `sanitizeUserSettings`), `src/server/settings-body.ts` (`parseLearningSettingsBody`, `SETTINGS_SECTIONS`)
- Test: `tests/settings-body.test.ts`, `tests/settings.test.ts`

**Interfaces:**
- Produces: `interface LearningModule { id: string; name: string; documents: string[]; active: boolean }`; `interface LearningSettings { modules?: LearningModule[] }`; `UserSettings.learning?: LearningSettings`; `parseLearningSettingsBody(body: unknown): SettingsBodyResult<LearningSettings>`; section key `learning`.

- [ ] **Step 1: Failing tests.** Parser: a valid body round-trips with the name trimmed; a blank name, a repeated module id, a non-string document and a non-boolean `active` are each refused; `SETTINGS_SECTIONS` lists `learning`. Sanitizer: a malformed module is dropped and its valid neighbour kept.
- [ ] **Step 2: Run both files, expect FAIL.**
- [ ] **Step 3: Implement.** The read side drops bad modules, the write side answers with an error naming the module index; both drop repeated documents.
- [ ] **Step 4: Run, expect PASS. Commit** `Modules setting: the learning section`.

### Task 2: The unit marker, required targets and the prompt

**Files:**
- Modify: `src/core/native-messages.ts` (marker builder, `unitOf`), `app/api/chats/route.ts`, `src/agent/tools/practice.ts`, `src/agent/prompts/practice/00-base.md`
- Test: `tests/graph-context.test.ts`, `tests/practice-flow.test.ts`

**Interfaces:**
- Produces: `interface UnitMark { module: string; new: string[] }`; `newGraphContextMessage(picks, chains, unit?: UnitMark)`; `unitOf(messages: readonly LhMessage[]): { mark: UnitMark; concepts: GraphContextPick[]; startedAt: number } | null`; `PracticeGate.unit: boolean`; `POST /api/chats` accepts `graphContext.unit`.
- The marker line of a new concept reads `- [id] (new) name: statement`. Without a unit the marker is unchanged, details included.

- [ ] **Step 1: Failing tests.** Marker: `(new)` only on the new pick, `details.unit` set, `unitOf` returns it, and `unitOf` is null for a marker without a unit. Route: `unit` on a practice chat lands in the marker with ids outside the picks dropped; on a teach chat it is ignored. Flow: in a unit, `problem` with `target: []` is refused and the slot stays free, the same call with a target poses, and after `conclude` (solved) `deriveEvidence` + `deriveLearnerState` give the concept `learning`; the model's prompt contained `(new)`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** In a unit the tool's schema makes `target` required and its description loses the "omit" advice; the unknown-target refusal loses it too. The new prompt block goes between the opening section and "Tool mechanics".
- [ ] **Step 4: Run both files and `tests/practice-agents.test.ts`, expect PASS. Commit** `Practice units: marker, required target, worked example first`.

### Task 3: Choosing the unit, active time, the endpoint

**Files:**
- Create: `src/core/units.ts`, `src/server/next-unit-now.ts`, `app/api/learner/next-unit/route.ts`
- Modify: `src/core/contracts/learner.ts` (`NextUnit`), `src/core/index.ts`, `src/server/index.ts`
- Test: `tests/units.test.ts`

**Interfaces:**
- Consumes: `LearningModule`, `unitOf`, `activeProblemOf`, `buildLearnerSnapshot`, `readSettingsRecord`.
- Produces:
  - `type NextUnit = { kind: "none"; activeModules: boolean } | { kind: "resume"; module: { id: string; name: string }; chatId: string; concepts: GraphContextPick[] } | { kind: "start"; module: { id: string; name: string }; concepts: GraphContextPick[]; new: string[] }`
  - `chooseUnit(input: { modules; documents; nodes; states; chats }): NextUnit`
  - `activeTimeMs(messages: readonly { timestamp: number }[]): number`, `UNIT_END_MS`
  - `nextUnitNow(now?: Date): NextUnit`

- [ ] **Step 1: Failing tests**, one per rule: topic order (document order, then section position with `s10` after `s2`, then graph order; a replaced document's new source); at most 3 repeats while new ones remain and 4 when none do, shaky before due, due oldest first; modules alternate, a module without a unit first, ties in list order, paused and empty modules skipped; an open problem reopens its session, not when the module is paused; two offers without evidence move a concept to the back, one does not; no active module and nothing to offer; active time caps a gap at 10 minutes. One route test: `GET` with a module over a seeded document and node returns `start`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Units come from the practice records through `unitOf`; the route stays a thin `withTenant` GET with `dynamic = "force-dynamic"`.
- [ ] **Step 4: Run, expect PASS. Commit** `The next unit: chosen at read time`.

### Task 4: Settings → Modules

**Files:**
- Create: `components/settings/modules-section.tsx`
- Modify: `components/settings/settings-dialog.tsx`, `components/settings-signal.ts`, `components/settings/controls.tsx` (`CommitInput` takes a `className`)
- Test: `tests/render-settings.test.tsx`

**Interfaces:**
- Produces: `ModulesSection({ learning, onSectionChange })` (loads the library), `ModulesEditor({ …, library })` (the markup), `moveItem<T>(list: readonly T[], index: number, delta: -1 | 1): T[]`; dialog section id `modules`; `write("learning", …)`; `SettingsSection` union gains `"learning"`.

- [ ] **Step 1: Failing render test:** the nav has `settings-nav-modules`; a module shows its name, its Active switch and its documents in order; a document id missing from the library is still listed and removable; no modules shows the empty text and "Add module".
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** with the existing kit (`SettingsGroup`, `CommitInput`, `Toggle`, `MenuShell` + `SearchMenuList` for the document picker). Up, down and remove per document; "Remove module" asks once inline.
- [ ] **Step 4: Run, expect PASS. Commit** `Settings: edit modules`.

### Task 5: The Continue button on the home page

**Files:**
- Create: `components/continue-button.tsx`
- Modify: `components/home.tsx`, `components/start-session.ts` (`graphContext.unit?`)
- Test: `tests/continue-button.test.tsx`

**Interfaces:**
- Consumes: `NextUnit`, `SessionStarter.start`, `useSettledBump`, `useSettingsSaved`, `useSettingsDialog().open("modules")`.
- Produces: `useNextUnit(): NextUnit | null`; `ContinueButton({ unit, busy, onStart, onResume, onModules })`; `unitSession(unit: Extract<NextUnit, { kind: "start" }>)`, the `SessionCreation` body.

- [ ] **Step 1: Failing tests:** the button names module and concepts for `start` and `resume`; `none` renders its text and calls `onModules`; `unitSession` yields `kind: "practice"`, the propositions and `unit`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Starting goes through the same guards as a typed session (setup missing opens the setup dialog) and the same error line. While the first request runs, or if it fails, no button is shown.
- [ ] **Step 4: Run, expect PASS. Commit** `Home: one click continues the next unit`.

### Task 6: The end of a unit

**Files:**
- Modify: `components/composer.tsx`, `components/chat.tsx`
- Test: `tests/render-composer.test.tsx`, `tests/chat-stream-render.test.tsx`, `tests/notes-session.test.tsx` (both mount `Chat`, which now needs a router)

**Interfaces:**
- Consumes: `unitOf`, `activeTimeMs`, `UNIT_END_MS`, `nextReady`.
- Produces: `Composer` prop `onOneMore?: () => void`; when set, the pause shows "One more" beside the main button, which reads "Done for today" and runs `onNext`.

- [ ] **Step 1: Failing tests:** composer with `onOneMore` shows both buttons and no "Next problem"; typed text brings back the send button; a mounted `Chat` in a unit's pause past 25 active minutes shows the offer, and the same transcript with short gaps shows "Next problem"; "Done for today" pushes `/`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Enter runs the main button, as everywhere in the composer. On a phone the two buttons get their own row.
- [ ] **Step 4: Run, expect PASS. Commit** `Units: offer to stop after 25 active minutes`.

### Task 7: Docs, gates, browser

- [ ] **Step 1:** `docs/architecture.md`: a section "7a. Units" (modules setting, choice, marker, end) and the seam directory row.
- [ ] **Step 2:** `npm run typecheck`, `npm test`, `npm run lint`, `npm run build`: all clean.
- [ ] **Step 3:** Production build with a throwaway `LH_DATA_DIR` on a free port: home (no module, a unit, a reopened unit), Settings → Modules, the end offer; 390 px and 1280 px wide.
- [ ] **Step 4: Commit** `Docs: units`.
