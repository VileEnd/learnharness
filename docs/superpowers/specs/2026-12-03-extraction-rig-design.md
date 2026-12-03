# Extraction quality rig: design

Status: proposed 2026-12-03.

## Why

Changes to the extraction prompts were judged on one or two runs. 0.96.2 shipped on a guess that turned out wrong. 0.96.3 needed a hand-built replay of the production request to find the real cause: two instructions conflict on an exam, and the model resolves the conflict differently from run to run.

The owner wants a repeatable way to measure extraction quality before a change ships. What matters most to them is whether concepts link across documents: "topics and connections to other topic fields still persist and the AI knows them".

## Goals

- Run the real pipeline (extractor, auditor, merger) from any git ref on chosen cases, several times each.
- Compare a candidate ref against a baseline ref in one report.
- Measure per case:
  - which sections yielded findings
  - how many concepts link to the learner's other documents
  - bundled names
  - task-shaped names
  - new and linked concepts
  - chains
  - cost
- Check anchor links: concepts a case must link to.
- Never write to live data. The Anthropic key never leaves the server.

## Non-goals

- An AI grader for statements. It was considered and not chosen: it roughly doubles cost, and the grader can be wrong too.
- Running in CI or `npm test`. Every run costs money, so this is a manual tool. Only its pure metric functions are unit-tested.
- Detecting the same concept in two languages ("Dominator" / "Dominators").
- A UI. The output is a Markdown report plus JSON.
- Parallel runs.

## Anti-goals

- A rig whose requests differ from production's. The rig never rebuilds prompts or requests itself: it imports the pipeline from the ref under test and lets that code make the requests.
- Real documents, document ids, hostnames or concept lists in the public repo. Cases, the snapshot and reports live outside it.

## Owner decisions (2026-12-03)

- **Depth: the full pipeline on a copy of the graph.** Considered and not chosen:
  - extractor only: cheaper, but it can't see links
  - full pipeline plus an AI grader: double the cost, and the grader is fallible
- **Key: a relay through the server.** Each model call goes over ssh to the app container, which adds the stored key. Considered and not chosen:
  - a separate local test key
  - both, with the relay as the default
- **Scoring: metrics for every case, plus anchor links for some cases.** Considered and not chosen:
  - metrics only
  - written expectations for every case

## Design

### Where things live

**In the repo**, under `scripts/extraction-rig/`. `scripts/` is outside the lint law.

- `metrics.ts`: pure functions from one run's merged graph to its metrics, plus the bundled-name and task-name heuristics. Unit-tested in `tests/extraction-rig.test.ts`, which runs in `npm test` with no network.
- `relay.cjs`: the relay that runs inside the app container.
- `pull.ts`: takes the snapshot.
- `run.ts`: runs one ref over all cases.
- `compare.ts`: the entry point. It runs both refs and writes the report.
- An npm script `rig` that runs `compare.ts`.

**Outside the repo:**

- `~/.config/learnharness/rig.env`:
  - `RIG_SSH` (user@host)
  - `RIG_CONTAINER`
  - `RIG_BUDGET_USD` (default 3)
- `~/.config/learnharness/rig/cases.json`: the cases.
- `~/.cache/learnharness-rig/`, which holds:
  - `snapshot/`
  - `worktrees/`
  - `runs/<timestamp>/`, each with `report.md` and `results.json`

### Snapshot (`pull.ts`)

`pull.ts` reads over ssh and never writes on the server. It finds the tenant directory the same way the existing runner does: the single directory under the data dir's `users/`. It copies:

- `graph/` in full, including `topics.jsonl`, `topic-aliases.json`, `sources.json` and the concept vectors. Position backups are left out.
- `settings.json`
- `document.md` and `meta.json` of every document named in the cases

It saves them to `snapshot/` together with the pull time. The report prints that time, because the graph changes as the learner imports.

### A case

```json
{ "name": "exam-compilers", "doc": "doc_…", "sections": ["s3", "s4"], "anchors": ["FIRST-Menge", "FOLLOW-Menge"] }
```

- `sections` is optional; the default is the whole document.
- `anchors` is optional. An anchor is a link target: the exact name of a concept that other documents support. It is resolved to a node id on the run's copy, after step 2 below. If the name doesn't resolve, or the concept was removed with the case's own document, the rig stops with an error before any money is spent. A run hits an anchor when the anchor's node id is among the run's concepts, which means the auditor linked a finding to it. Merging as an alias counts as a hit.
- The case's stretch is the selected sections, in document order. Their text is joined and the section offsets are rebased onto it. It is chunked exactly as production does, with the snapshot's chunk budget. Every section metric counts only the selected sections.

### One run (`run.ts`)

`run.ts` runs in its own process per ref. It imports `createExtractionPipeline` and the stores from the ref's worktree, with `LH_DATA_DIR` set before those imports, the way `scripts/import-notes.ts` and the isolated test suites do. For each case and each run:

1. Copy the snapshot to a fresh temporary data dir in the single-tenant layout: `LH_MULTI_USER` is unset, so the tenant's files sit at the data dir root.
2. Remove all of the case document's sources from the copy, with `deleteSource` in `src/core/graph-deletion.ts`. Those are the `sourceId` in its `meta.json`, plus the legacy `src_` ids that `legacySourceIds` derives from each of its file names. Afterwards the rig checks that no node still has provenance from any of them. The run then sees the graph as if this document had never been imported:
   - Concepts only this document supported are gone.
   - Shared concepts stay, supported by the other sources.

   Without this step, the auditor would link the run's findings to the document's own earlier concepts, and "links to other documents" would be meaningless.

   For a case that selects only some sections, the whole document is still removed. So links from the stretch to the same document's other sections are not measured. This limitation is accepted.

   A document the library holds twice, as two different files, still finds its twin. The report marks a case whose links mostly go to a document with the same title.
3. Call `importNotes` with a fresh source id and the stretch's title, text, sections and topics. This is the document door, the same one a rebuild uses.
4. Read the copy's graph and the request log, and compute the metrics.

The rig wraps `globalThis.fetch` so that a request to `api.anthropic.com` goes through the relay. Anything else fails loudly: the document path makes no other paid calls.

The rig builds the pipeline the way `import-notes.ts` does: the stores plus the chunk and digest budgets. It passes no `onRunFinished`, `onChatMerged` or `canonicalizeTopics`, so no pushes, no attribution and no topic agent run. Engines come from the snapshot's `settings.json` slots, through the ref's own `resolveEngine` path. That gives the same model and effort as production.

The key-presence gate runs before any request. To pass it, the temporary `LH_AUTH_FILE` holds a placeholder Anthropic key, and the relay replaces it with the real one. Before spending anything, the rig resolves the extractor and auditor engines. If either is not an Anthropic model, the whole rig run stops.

### The relay (`relay.cjs`)

- The script runs as `docker exec -i <container> node -e <script>`, with the request on stdin: method, url, headers without credentials, and body.
- It refuses everything except `POST https://api.anthropic.com/v1/messages`.
- It reads the key from the container's auth file and adds it as `x-api-key`. It never prints the key.
- It sends the request and writes `{status, headers, body}` back on stdout. The body is the full SSE text, buffered.

On this machine, the fetch wrapper spawns one ssh per call and returns a `Response` built from that envelope. pi-ai then parses the SSE as usual.

### Metrics (per run)

- `concepts`: nodes whose provenance includes the run's source.
- `new`: concepts that exist only because of this run.
- `linked`: concepts that also have provenance from a source other than the run's, including concepts the run joined as an alias. `linkRate` = linked / concepts.
- `sections`: sections of the stretch with at least one finding, out of all sections in the stretch, plus the list of sections without findings.
- `bundled`: names that join ideas, listed by name:
  - "/" between words
  - " und ", " and ", " sowie "
  - "&"
  - two terms joined by a comma
- `taskNamed`: names that point at one task, listed by name:
  - Aufgabe, Task, Übung, Exercise, Beispiel
  - an "(a)"-style label
  - instance-specific numbers such as "ggT(1346,200)"
- `chains`: chains of the run's source.
- `cost`: in USD, priced from the request log at read time with `src/server/pricing.ts`, plus tokens.
- `anchors`: for each anchor, whether this run's concepts include it.

The report shows each metric per ref as the mean and the min–max over runs. Anchors show as "hit in k of N runs". Anchors are the only pass/fail part.

### Report (`compare.ts`)

```
npm run rig -- --base origin/main --candidate <ref or .>
```

- `.` means the current working tree, uncommitted changes included.
- A ref other than `.` is checked out as a worktree under the cache. Its `node_modules` is a symlink to the main checkout's.
- The report has:
  - one table per case: metric rows, with base and candidate columns
  - an anchor table
  - the flagged names and empty sections per ref
  - the total cost
  - the snapshot time
- `report.md` and `results.json` are written. The report is also printed.

### Budget and safety

- Before spending, the rig makes a deliberately high estimate and prints it. Per chunk and run it assumes:
  - the extractor reads the chunk plus its instructions
  - the auditor reads twice that
  - 3k output tokens each
  
  The estimate is multiplied by runs and refs. The rig refuses to start above `RIG_BUDGET_USD`.
- A running total of the actual cost is the real guard. No new run starts once it passes the budget.
- Live data is never written: `pull.ts` only reads, and runs work on temporary copies, deleted afterwards.
- Defaults: 3 runs per case and ref, sequential.

### First use

- Base: `origin/main` (0.96.3).
- Candidate: the split-per-task wording of `EXERCISE_RULE` that was tested by hand on 2026-12-03.
- The first cases sit in the owner's cases file: two exams, an exercise sheet, a script stretch and a solutions sheet.

### Left to the builder

- How the fetch wrapper spawns ssh and builds the `Response`.
- The worktree and `node_modules` mechanics.
- The exact heuristic patterns, pinned by unit tests.
- The fresh source id scheme.
