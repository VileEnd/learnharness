# Extraction Quality Rig: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One command, `npm run rig -- --base <ref> --candidate <ref|.>`, runs the real extraction pipeline of two code versions on the owner's cases and writes a side-by-side quality report. Every run works on a temporary copy of the graph, and every model call goes through the server's key relay.

**Architecture:**
- A pure metrics module, unit-tested.
- A relay script that runs inside the app container, plus a fetch wrapper that reaches it over ssh.
- A snapshot puller.
- A one-run runner, one child process per run. It imports the pipeline from the ref's worktree into a fresh temporary data dir.
- An orchestrator that prepares worktrees, enforces the budget, runs everything and renders the report.

**Tech Stack:** Node 26, tsx, TypeScript strict, `node:test`, ssh, tar, git worktrees.

**Spec:** `docs/superpowers/specs/2026-12-03-extraction-rig-design.md`

## Global Constraints

- All code lives in `scripts/extraction-rig/`, which is outside the lint law. Tests go in `tests/extraction-rig.test.ts`.
- Relative imports use explicit `.ts` extensions. Use `import type` for type-only imports. The code must compile under the repo's strict `tsconfig`, including `noUncheckedIndexedAccess`.
- Nothing in the repo names a real host, document id, tenant id, concept list or course document. Those live in:
  - `~/.config/learnharness/rig.env`, with keys `RIG_SSH`, `RIG_CONTAINER`, `RIG_DATA_DIR` (default `/data/data`) and `RIG_BUDGET_USD` (default `3`)
  - `~/.config/learnharness/rig/cases.json`
  - `~/.cache/learnharness-rig/`
- `npm test` makes no network call and spends nothing. Only pure functions are tested.
- The relay forwards only `POST https://api.anthropic.com/v1/messages`. It never prints the key.
- The rig never writes on the server or to the live data. Runs work on temporary copies and delete them afterwards.
- Defaults: 3 runs per case and ref, sequential, with base and candidate alternating run by run.

## Review Focus

These are the cases most likely to go wrong without a test. Each gets its test in the task named.

1. **A response that isn't 200.** A relay answer with status 429 or 500 must reach pi-ai as that status with its body, so pi's own retry and error paths behave as in production. A crash in the wrapper would be wrong. Task 2.
2. **An anchor that resolves to nothing, or to a node the case's own document removed.** The rig must stop before any spend and name the anchor. Task 4, through `resolveAnchors`.
3. **A case whose sections are not contiguous, or name a section the document doesn't have.** An unknown id stops the rig with an error. Non-contiguous sections are joined in document order. Task 4, through `buildStretch`.
4. **A run that fails mid-pipeline.** For example, the extractor never submits. The run must be recorded as failed, with its error message and its cost, and count in the totals. The comparison must not abort. Task 3, through `summarize`.
5. **Hitting the budget halfway.** No new run starts. The report says how many runs were skipped, and it still renders what finished. Task 5, through `renderReport`.

---

### Task 1: Metrics and report rendering (pure)

**Files:**
- Create: `scripts/extraction-rig/metrics.ts`
- Test: `tests/extraction-rig.test.ts`

**Interfaces:**
- Produces:
  - `RigNode = { id: string; name: string; provenance: { chatId: string; section?: string }[] }`
  - `RigChain = { id: string; premises: string[]; conclusion: string; provenance: { chatId: string }[] }`
  - `bundledName(name: string): boolean`
  - `taskShapedName(name: string): boolean`
  - `runMetrics(i: { nodes: RigNode[]; chains: RigChain[]; runSource: string; sections: string[]; anchors: Record<string, string>; costUsd: number | null; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } }): RunMetrics`
  - `RunMetrics = { concepts; new; linked; linkRate; sectionsHit; sectionsTotal; emptySections: string[]; bundled: string[]; taskNamed: string[]; chains; anchorHits: Record<string, boolean>; costUsd: number | null; tokens; error?: string }`
  - `summarize(runs: RunMetrics[]): CaseSummary`. Numbers come as `{ mean, min, max }` over successful runs. Also: anchor hits as `k of N`, flagged names with how many runs produced them, empty sections with counts, failed runs with their errors, and total cost including failed runs.
  - `renderReport(r: { snapshotAt: string; base: string; candidate: string; cases: { name: string; base: CaseSummary; candidate: CaseSummary; twinTitle?: boolean }[]; skippedRuns: number; totalUsd: number }): string`, which returns Markdown.

**Definitions** (from the spec):
- A **concept** is a node whose provenance has `chatId === runSource`.
- A concept is **new** when all its provenance is `runSource`.
- A concept is **linked** when any provenance point has another `chatId`.
- A **section is hit** when some concept's `runSource` provenance carries that section.
- A **chain** counts when its provenance includes `runSource`.

- [ ] **Step 1: Write the failing tests**
  - `bundledName` is true for:
    - `"FIRST/FOLLOW/neutralisierbar"`
    - `"Dominatoren und natürliche Schleifen"`
    - `"FIRST, FOLLOW, neutralisierbar"`
    - `"mitosis and meiosis"`
  - `bundledName` is false for:
    - `"FIRST-Menge"`
    - `"LL(1) ⊂ LR(1)"`
    - `"Satz von Lagrange"`
    - `"Implikation als ¬A ∨ B"`
    - `"Regular expression to ε-NFA"`
  - `taskShapedName` is true for:
    - `"ggT(1346,200)"`
    - `"Eulersche Phi-Funktion von 125"`
    - `"Regex und NEA für Aufgabe (c)"`
    - `"Potenzmengenkonstruktion für den NEA der Aufgabe"`
  - `taskShapedName` is false for:
    - `"LR(1) ⊊ eindeutige kontextfreie Sprachen"`
    - `"SLR(1)-Parser"`
    - `"Eulersche φ-Funktion"`
    - `"Satz von Lagrange"`
  - `runMetrics` on a 4-node fixture:
    - one node only in `rs` and in section `s3`
    - one node in `rs` and `other`
    - one node only in `other`
    - one node in `rs`, with section `s4`
    - sections `["s3","s4","s5"]`, anchor `{A: id-of-the-linked-node}`

    The expected result: `concepts 3`, `new 2`, `linked 1`, `linkRate 1/3`, `sectionsHit 2`, `emptySections ["s5"]`, `anchorHits {A: true}`.
  - `summarize` over runs with `concepts` 4, 10 and failed: `{ mean: 7, min: 4, max: 10 }`, with one failure listed and the cost including the failed run.
  - `renderReport` contains a row for `linkRate`, the anchor line `A: 1 of 2` (base), and `skipped 3 runs` when `skippedRuns` is 3.

- [ ] **Step 2: Run the tests and confirm they fail**

  `NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/extraction-rig.test.ts`

  Expected: FAIL, with module not found.

- [ ] **Step 3: Implement `metrics.ts`**
  - The heuristics are regexes:
    - **Bundled:** "/" between letters; ` und `, ` and `, ` sowie `; `&`; or a comma between two capitalised or uppercase terms.
    - **Task-shaped:** `\b(Aufgabe|Task|Übung|Exercise|Beispiel)\b`; `\(\s*[a-z]\s*\)`; a number tuple `\(\d+\s*,\s*\d+\)`; ` von \d+`; or a number with at least 3 digits.
  - The report has one Markdown table per case: metric rows, with base and candidate columns showing `mean (min–max)`. After it come the anchor lines, the flagged names, and the empty sections and failures per ref. A case with `twinTitle` gets a note that its links may go to a duplicate of the same document.

- [ ] **Step 4: Run the tests and confirm they pass** (same command).

- [ ] **Step 5: Commit**: "Extraction rig: metrics and report".

### Task 2: Relay and the fetch wrapper

**Files:**
- Create: `scripts/extraction-rig/relay.cjs`
- Create: `scripts/extraction-rig/relay-fetch.ts`
- Test: `tests/extraction-rig.test.ts`

**Interfaces:**
- `relay.cjs`:
  - Exports `checkRelayRequest(req: { method: string; url: string }): string | null`, which returns an error message or null.
  - When run as a script (`node -e`), it reads one JSON request from stdin: `{ method, url, headers, body }`. It checks the request, reads `ANTHROPIC_API_KEY` from `process.env.LH_AUTH_FILE || "/data/auth.json"`, removes any incoming `x-api-key` and `authorization`, sets `x-api-key`, and POSTs.
  - It writes `{ status, headers, body }` as JSON to stdout, with the body as the full text. On refusal or error it writes `{ status: 599, headers: {}, body: <message> }`.
  - It exits 0, and never logs the key.
- `relay-fetch.ts`:
  - Exports `relayFetch(transport: (envelope: string) => Promise<string>): typeof fetch`.
  - Exports `sshTransport(cfg: { ssh: string; container: string }): (envelope: string) => Promise<string>`. It spawns `ssh <ssh> docker exec -i <container> node -e <relay source>` with separate argv entries, writes the envelope to stdin, and resolves stdout.
  - `relayFetch` strips `x-api-key` and `authorization` from outgoing headers, and refuses any URL other than `https://api.anthropic.com/v1/messages` by throwing `Error("rig: refused <url>")`. It maps the envelope to `new Response(body, { status, headers })`.

- [ ] **Step 1: Write the failing tests**
  - `checkRelayRequest`:
    - accepts `POST https://api.anthropic.com/v1/messages`
    - refuses `GET` on that URL
    - refuses `https://openrouter.ai/api/v1/chat/completions`
    - refuses `https://api.anthropic.com/v1/files`

    Use `createRequire` to load the `.cjs`.
  - `relayFetch`, with a stub transport that records the envelope and returns `{status:429, headers:{"retry-after":"1"}, body:"slow down"}`:
    - The Response has status 429, body `"slow down"`, and header `retry-after`.
    - The recorded envelope has no `x-api-key` header, even though the request set one.
    - A request to another URL rejects with `rig: refused`.

- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement both files.**
- [ ] **Step 4: Run them and confirm they pass.**
- [ ] **Step 5: Commit**: "Extraction rig: key relay through the server".

### Task 3: Config, cases and snapshot

**Files:**
- Create: `scripts/extraction-rig/config.ts`
- Create: `scripts/extraction-rig/pull.ts`
- Test: `tests/extraction-rig.test.ts`

**Interfaces:**
- `loadRigEnv(file = ~/.config/learnharness/rig.env): { ssh: string; container: string; dataDir: string; budgetUsd: number }`. It parses `KEY=value` lines. A missing `RIG_SSH` or `RIG_CONTAINER` throws an error that names the file.
- `Case = { name: string; doc: string; sections?: string[]; anchors?: string[] }`
- `parseCases(json: string): Case[]`. It validates the shape and unique names, and throws `cases.json: <what>`.
- `CACHE = ~/.cache/learnharness-rig`. The snapshot lives at `CACHE/snapshot` and holds `graph/`, `settings.json`, `documents/<id>/{document.md,meta.json}` and `pulled-at`.
- `pull.ts` (a CLI, `npm run rig -- pull`). It lists `<dataDir>/users` in the container and requires exactly one tenant. It streams `tar -C <tenantDir> -cf - graph settings.json documents/<each case doc>` over ssh, excluding `graph/positions.json.*` backups, and extracts into a fresh `snapshot.tmp` that it then renames to `snapshot`. Finally it writes `pulled-at`.

- [ ] **Step 1: Write the failing tests**
  - `parseCases` accepts a two-case file.
  - `parseCases` rejects a duplicate name, a missing `doc`, and a `sections` value that isn't an array of strings.
  - `loadRigEnv` on a temp file with only `RIG_SSH` throws, naming `RIG_CONTAINER`.
  - `loadRigEnv` defaults `budgetUsd` to 3 and `dataDir` to `/data/data`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement both files.**
- [ ] **Step 4: Run them and confirm they pass. Then run `npm run rig -- pull` for real against the owner's cases.**

  Expected: `snapshot/graph/nodes.jsonl` exists, and every case document has its `meta.json`.
- [ ] **Step 5: Commit**: "Extraction rig: config, cases and snapshot".

### Task 4: The one-run runner

**Files:**
- Create: `scripts/extraction-rig/run.ts`
- Create: `scripts/extraction-rig/stretch.ts`
- Test: `tests/extraction-rig.test.ts`

**Interfaces:**
- `stretch.ts` (pure):
  - `buildStretch(markdown: string, meta: { sections: DocumentSection[] }, pick?: string[]): { text: string; sections: DocumentSection[] }`
    - No `pick`: the front-matter-stripped body, with offsets shifted. This mirrors `extract()` in `src/server/documents.ts`.
    - With `pick`: the picked sections in document order, their texts joined with `"\n\n"`, and offsets rebased onto the joined text.
    - An unknown id throws `unknown section <id>`.
  - `resolveAnchors(nodes: RigNode[], names: string[]): Record<string, string>`. It maps each name to the id of the node with that exact name. A name with no node, or with more than one, throws `anchor "<name>": <reason>`.
- `run.ts` is a CLI run in a child process:

  ```
  tsx run.ts --worktree <dir> --case <name> --run <i> --out <file.json>
  ```

  It assumes a working directory that already holds a fresh data dir under `CACHE/tmp/<uuid>`:
  1. Set the environment before any app import:
     - `LH_DATA_DIR=<tmp>`
     - `LH_AUTH_FILE=<tmp>/auth.json`, containing a placeholder key
     - `ANTHROPIC_API_KEY=rig-placeholder`
     - `LH_MULTI_USER` deleted
     - `NODE_ENV=production`
  2. Copy `snapshot/graph` and `snapshot/settings.json` into `<tmp>`.
  3. Set `globalThis.fetch = relayFetch(sshTransport(env))`.
  4. Dynamically import these modules from `<worktree>`:
     - `src/store/graph.ts`, for `graphStore`
     - `src/core/graph-deletion.ts`, for `deleteSource`
     - `src/core/documents.ts`, for `legacySourceIds` and `parseFrontMatter`
     - `src/core/graph.ts`, for `getGraph`
     - `src/server/stores.ts`, for `stores` and `effectiveSettings`
     - `src/core/settings-resolution.ts`, for `resolveRoleSpec`
     - `src/server/model-gate.ts`, for `readSettingsView`
     - `src/agent/models.ts`, for `piEngineForSpec`
     - `src/agent/subagents/extraction.ts`, for `createExtractionPipeline`
     - `src/core/usage.ts`, for `lineCost`
     - `src/server/pricing.ts`, for `createPricer`
  5. Delete the document's sources, then assert that none remain:
     - `meta.sourceId`
     - `legacySourceIds(f)` for each of `meta.filenames`
  6. Resolve the anchors.
  7. Resolve the extractor and auditor specs, and stop unless both providers are `anthropic`.
  8. Build the pipeline: `createExtractionPipeline({ ...stores, engineFor: (role, opts) => spec ? piEngineForSpec(spec, { purpose: role, ...opts, role }) : undefined, getChunkTokens, getDigestTokens })`, with no other callbacks.
  9. Call `importNotes({ id: "doc_" + 12 random hex, title: meta.title, filePath: meta.filenames[0] ?? meta.title, text, sections, topics: meta.topics })`.
  10. Catch any error into `error`.
  11. Read `getGraph` and the tmp request log, price each line with `lineCost(line, createPricer())`, and compute `runMetrics`.
  12. Write a `RunMetrics` JSON to `--out`, with the error included if there was one.
  13. Delete the tmp dir.

- [ ] **Step 1: Write the failing tests**
  - `buildStretch`, on a fixture document with front matter and three sections:
    - whole document: the body without the front matter, with offsets that slice to each section's original text
    - `pick ["s3","s1"]`: s1 then s3, joined, with rebased offsets that slice to the same texts
    - an unknown id throws
  - `resolveAnchors`:
    - resolves a unique name
    - throws for a missing name
    - throws for a duplicate name
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement `stretch.ts` and `run.ts`.**
- [ ] **Step 4: Run the tests and confirm they pass. Then do one real run:** the math-exam case, 1 run, on the current worktree. It costs about $0.07.

  Expected: a `RunMetrics` file with `concepts > 0`, `costUsd > 0` and no `error`. The live graph's line count is unchanged before and after.
- [ ] **Step 5: Commit**: "Extraction rig: one run on a copy of the graph".

### Task 5: Orchestrator, budget and the npm script

**Files:**
- Create: `scripts/extraction-rig/compare.ts`
- Modify: `package.json` (add `"rig": "tsx scripts/extraction-rig/compare.ts"`)
- Test: `tests/extraction-rig.test.ts`

**Interfaces:**
- `estimateUsd(stretchTokens: number[], runs: number, refs: number, price: { input: number; output: number }): number`. It is pure. Per chunk and run, it counts extractor input as `chunk + 3000`, auditor input as `2 × chunk + 3000`, and output as `2 × 3000`.
- `compare.ts`:
  - `pull`: run `pull.ts`.
  - Otherwise, take `--base <ref> --candidate <ref|.> [--runs N] [--cases a,b]`. A ref that isn't `.` becomes a worktree at `CACHE/worktrees/<sha>` via `git worktree add --detach`, reused if it exists, with `node_modules` symlinked to the main checkout's.
  - Load the snapshot and the cases.
  - Run the estimate and refuse above the budget.
  - For each case and each run, run base and then candidate as child processes, keeping a running total. Once the total passes the budget, stop starting runs and count the skipped ones.
  - Summarize, then write `CACHE/runs/<timestamp>/{results.json,report.md}` and print the report.
  - A case is marked `twinTitle` when another document in the snapshot has the same title prefix up to the first ":" and supplies most of the case's links.

- [ ] **Step 1: Write the failing test**: `estimateUsd([1000], 3, 2, { input: 2e-6, output: 1e-5 })` returns the hand-computed value. Each chunk and run costs `(4000 + 5000) × 2e-6 + 6000 × 1e-5`, which is $0.078; times 6 runs, that's $0.468.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement `compare.ts` and add the npm script.**
- [ ] **Step 4: Run all the gates:**
  - typecheck
  - lint
  - `npm test`
  - build

  All must be clean.
- [ ] **Step 5: Commit**: "Extraction rig: compare two versions".

### Task 6: Docs, the owner's first cases and the first comparison

**Files:**
- Modify: `docs/development.md`. Add an "Extraction rig" section: what it is, the config files outside the repo, `pull`, `compare`, the budget, and that cases are kept out of the repo.
- Modify: `CLAUDE.md`. Add one line under Commands: `npm run rig -- --base origin/main --candidate .`. Change nothing else.
- Modify: `package.json`, bumping the version to 0.96.4.
- Outside the repo:
  - `~/.config/learnharness/rig.env`
  - `~/.config/learnharness/rig/cases.json`, with the 5 approved cases and anchors

- [ ] **Step 1: Write the docs and the outside config.**
- [ ] **Step 2: Run the gates again, then open the PR. Merge, tag, release and deploy following the release flow.**
- [ ] **Step 3: Prepare the candidate.** Create a branch with the split-per-task wording of `EXERCISE_RULE` (tested by hand 2026-12-03) and its test.
- [ ] **Step 4: Run the comparison:** `npm run rig -- pull`, then `npm run rig -- --base origin/main --candidate <branch>`.

  Expected: the report covers 5 cases, and the total stays under the $3 budget.
- [ ] **Step 5: Bring the report to the owner.** Whether to ship the wording is the owner's decision, so it is not part of this plan.
