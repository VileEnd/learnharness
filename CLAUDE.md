# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

`AGENTS.md` applies in full. In short: this is Next.js 16, which differs from older versions, so read the relevant guide in `node_modules/next/dist/docs/` before writing Next code. Never guess a design or implementation decision. Investigate, ask with AskUserQuestion (one question per call), get the plan approved, then implement.

## What this is

LearnHarness is a self-hosted, browser-only learning app: a Next.js standalone server in Docker, behind Caddy + oauth2-proxy + Keycloak (`deploy/`, `docs/self-hosting.md`), installable as a PWA. (This is a fork; the upstream Electron desktop shell and the ChatGPT/Copilot/Grok subscription connections were removed.) A prober agent assesses the learner, then a teacher agent authors a plan tree and teaches with quiz/ask questions. Separate practice sessions pose problems. Teaching sessions accumulate into a persistent knowledge graph of propositions and reasoning chains, and the graph is the home page. The LLM engine is pi-ai (`@earendil-works/pi-ai` / `pi-agent-core`), and the client wire is the native one: pi agent events streamed as SSE with no translation (`src/server/pi/ui-stream.ts`). Users bring their own provider keys (BYOK), and models come from settings slots (strong/cheap/vision), not env.

## Commands

```bash
npm run dev            # http://localhost:3000 (localhost only; see docs/development.md for the network override)
npm run dev:fresh      # new-user simulator: empty .fresh-data/, env keys hidden, port 3005 (ports 3000–3004 refused)
npm run build          # standalone output

npm test               # full suite: node:test via tsx, deterministic (no LLM, no network)
npm run typecheck      # tsc --noEmit
npm run lint           # eslint; its only job is the import law (see below)
npm run test:mutation  # Stryker on the notes board merge/placement/filter; on demand, slow, not a gate

# single test file / single test
NODE_ENV=test npx tsx --import ./tests/setup.ts --test tests/chat-flow.test.ts
NODE_ENV=test npx tsx --import ./tests/setup.ts --test --test-name-pattern="<regex>" tests/chat-flow.test.ts

# Python tests for the standalone data skill (skills/learnharness/), separate from the app suite
python3 -B -m unittest discover -s tests/skills -v
# Python tests for the VM's deploy scripts (deploy/nixos/deploy.py, wg-apply.py): no Docker, no network
python3 -I -B -m unittest discover -s tests/deploy -v
# extraction quality rig: real pipeline of two refs on the owner's cases, key relayed via the server (docs/development.md "Extraction rig"; costs money, never in CI)
npm run rig -- --base origin/main --candidate .

# standalone packaging checks (CI order, after npm run build; the Dockerfile runs them too)
node scripts/smoke-provider-runtime.mjs && node scripts/build-server.mjs && node scripts/smoke-server.mjs && node scripts/smoke-image-runtime.mjs

# the image and the full stack
docker build -t learnharness:local .
cd deploy && cp .env.example .env && docker compose up -d --build

# the production VM (home Proxmox VM 104): OpenTofu + NixOS, see docs/self-hosting.md §1
deploy/proxmox/tofu.sh plan|apply        # needs ~/.config/learnharness/proxmox.env (token + state passphrase), site.env and site/
deploy/nixos/rebuild.sh switch --target-host root@learnharness.fritz.box   # needs ~/.config/learnharness/site/site.nix (hostnames, endpoint, root key)
ssh root@learnharness.fritz.box systemctl start learnharness-deploy@latest   # deploy the newest vX.Y.Z tag (@v1.2.3 a tag, @main untagged changes); a reboot never builds
ssh root@learnharness.fritz.box systemctl start learnharness-rollback        # back to the previous deploy, no build (refused if Keycloak/Postgres images differ; learnharness-rollback-force)
ssh root@learnharness.fritz.box systemctl restart learnharness-stack        # does NOT deploy: restarts the recorded deploy (use learnharness-deploy@ above)
```

Gates on every change: typecheck, all tests, lint, and `next build` must be clean; CI also builds and boots the Docker image. CI runs Node 26.

## Architecture

Canonical spec: `docs/architecture.md` (layers, systems, invariants, seam directory). Design decisions are in `docs/vision.md`. Deployment is in `docs/self-hosting.md`. Note: architecture §7 is kept as history for an older problem-set pipeline (`data/practice`, `/practice`, `practice-pipeline.ts`) that no longer exists. Practice is now a chat session kind (`ChatRecord.kind === "practice"`; absent means teach), with its own prompts in `src/agent/prompts/practice/` and tools `problem`/`conclude` in `src/agent/tools/practice.ts`. Practice sessions do no extraction and write nothing to the graph.

### Layers and the import law (lint-enforced)

```
app/          SHELL   route handlers (transport) + pages     → may import @/src/core and @/src/server barrels ONLY
components/   SHELL   UI (render only)                        → may import @/src/core barrel ONLY
src/server    SERVER  composition roots + named seams, no business logic
src/agent     AGENT   prober/teacher/practice agents, tools, prompts, sub-agents, extraction → never imports server/store
src/core      CORE    pure domain: contracts/, ports.ts, merger/derivation, coverage, plan-tree… → never imports agent/server/store
src/store     STORE   fs adapters implementing core ports; the only code touching data/
```

- Two barrels form the whole public API: `src/core/index.ts` (browser-safe only; node-bound modules like `graph.ts` and `coverage.ts` are deliberately excluded, so server code imports them directly) and `src/server/index.ts`.
- Two composition roots: `src/server/stores.ts` (instantiates storage adapters) and `src/server/chat-handler.ts` (wires one turn). The agent layer gets every dependency through factories (`createTeacherAgent`, `createTeacherTools`, `createJobRunner`, `createExtractionPipeline`, …).
- `tests/` and `scripts/` are outside the lint law.
- `tsconfig` is strict with `noUncheckedIndexedAccess` and `verbatimModuleSyntax` (use `import type`). Relative imports use explicit `.ts` extensions.

### Key runtime mechanisms

- **Turn pipeline** (`handleChatRequest`): one turn per chat (`turn-liveness.ts`; a concurrent POST gets 409 and the client retries). The record is persisted write-ahead before streaming. Agents are stateless and rebuilt per turn from the persisted record (`toLlmMessages` in `src/core/native-messages.ts` turns the record into pi messages; `src/server/pi/` streams pi events as SSE). The first `probe_done` part in a transcript switches the prober to the teacher.
- **Notes sessions** (`ChatRecord.kind === "notes"`, `src/core/notes-canvas.ts`): a persistent canvas (the board draft `drafts/board.json`) with a chat beside it. The AI is quiet until asked; a send attaches a board snapshot (attachment ref `board: true`), `canvas_write` appends blocks marked `by: "ai"` to the stored draft under its revision check (it never edits the learner's objects), `annotate` notes can be dismissed, and `board-changed` tells the open canvas to refetch and merge (`mergeScenes` runs in the browser; an id both sides created stays theirs and the learner's object is renamed). `writesGraph(kind)` is false: no extraction, nothing enters the graph. The client never auto-continues a notes turn. Notes records are stamped schema version 2 (teach/practice 1). Details: `docs/architecture.md` §7b.
- **Client-side question tools**: `quiz`/`ask_user_question` have no server `execute`. The browser grades via `core/question-core` and returns the result as the tool output. Option shuffling is seeded by toolCallId.
- **Plan tree**: authored once via `plan_init` (a mermaid subset, parsed deterministically). Statuses are derived from tagged quiz calls and never mutated.
- **Ack-and-steer jobs**: `research`/`demo`/`visual` return an immediate ack. Demo verification launches a system Chrome/Chromium via puppeteer-core (`CHROME_PATH`; the image installs Chromium). A background runner finishes and builds a steer message, and the wake pipeline (`src/server/jobs.ts`) delivers it exactly once as a server-side turn (deterministic `steer_<jobId>` ids).
- **Knowledge graph**: the extraction pipeline (extractor → auditor → deterministic merger in `core/graph.ts`) is the **sole graph writer**. It is triggered when a chat's uncovered teacher-prose tokens exceed `graph.extractionChunkTokens`, and it runs serially per source. Ledgers in `data/graph/*.jsonl` are append-only. `GET /api/graph` is a pure derivation (`deriveView`). The one sanctioned non-pipeline write is `PUT /api/graph/positions`.
- **Documents**: imports go through the document library (`DocumentStore`, `data/documents/<docId>/`, `src/server/documents.ts`, `POST /api/documents/{check,import}`). Identity is content (`docId` from the PDF bytes or the normalised text, never the filename); a repeat is skipped by default, with Replace / Import as new as the learner's overrides. This reverses the earlier "always re-extract" rule (the dedup lives in the document service, in front of the extraction pipeline, which still processes whatever it is handed). Replace extracts the new version under a fresh source and retires the old one behind the rebuild guards (`swapSource`); `DELETE /api/documents/[id]` removes the document and every concept only it supports (`deleteSource` in `core/graph-deletion.ts`, shared concepts stay), refused while any extraction runs; `PATCH` sets a user title (`DocumentMeta.titleSet`) that describe, rebuild and replace keep. PDFs go through the optional OCR sidecar (`OCR_URL`). Library text is searchable (`src/core/doc-search.ts` BM25 + `src/server/doc-index.ts` embeddings via OpenRouter, indexed through the Batch API by default (`documents.embeddingBatch`, pending batches in `data/documents/pending-batches.json` via the `DocumentStore` port), queries on the sync endpoint, merged by RRF; keyword-only without a key, never blocking) and the agents find things with `search_documents` (`src/agent/tools/documents.ts`, gate `agent.documentTools`; hits are document sections and graph concepts, each with its library file path, concept vectors persisted by `src/store/concept-vectors.ts`) and read them through the rooted `read`/`ls`/`find`/`grep` over the generated OKF library (`read_document` and `list_documents` are retired; old transcripts still render them). Stored documents are extracted along their own sections (section-aware chunking; each proposition carries `topics` and `section`); topic membership is the append-only `data/graph/topics.jsonl`, written only by the merger, with a pre-extraction alias table (`topic-aliases.json`) folding variant spellings; the graph can group by source or by topic (`groupBy` render setting, layout stays source-based). A re-uploaded original of an old import (file name → legacy `src_` id, nodes, no document) is attached to its existing graph source without re-extraction. A noweb `.nw` file is converted to markdown on import (`src/core/noweb.ts`); any stored document can be re-extracted from the reader (`POST /api/documents/[id]/rebuild`, a raw `.nw` import converted first), which replaces its concepts only after the whole new extraction has succeeded (a re-extraction from the stored text has no share guard; Replace and the `.nw` rebuild keep it, and a refused swap removes the run's own concepts and says why); chains between surviving concepts carry over. A PDF import keeps the uploaded bytes as `original.pdf` beside `document.md`; a text Replace removes it.
- **Request log and cost counter**: every paid call (LLM, embeddings, batch, OCR, search) is one metadata-only line in `data/logs/requests-YYYY-MM.jsonl` (Europe/Berlin months) through an injected, never-throwing sink; dollars are priced at read time, and only provider-reported cost is stored. The one-time backfill, `/api/usage*`, the home pill and Settings → Usage: `docs/architecture.md` §10.6.
- **Tenancy**: with `LH_MULTI_USER=1` (compose sets it) every route and page runs inside `withTenant`/`withPageTenant` (`src/server/tenant.ts`), keyed by the Keycloak `sub` from Caddy's `X-Auth-Request-User`; per-user data lives in `data/users/<sub>/`, shared files in `data/global/`, and unset means one implicit `LOCAL_TENANT`. `withTenant` also refuses a state-changing request that comes from another site (`src/server/same-origin.ts`). Per-user state is reached through the ambient scope (`src/core/tenant-context.ts`); see `docs/architecture.md` Tenancy.
- **Push events**: one SSE channel (`GET /api/events`, bus in `core/events.ts`). Events only notify; consumers then refetch from normal endpoints. Content writers like `saveMessages` deliberately emit nothing.
- **Prompts**: `src/agent/system-prompt.md` (shared base), plus numeric-prefixed `*.md` fragments per agent directory in sorted order, plus a `shared/` appendix. Only files matching the numeric prefix enter the prompt (see `src/agent/prompts/README.md`). Tool field names cited in prompts must match the schemas verbatim.
- **Outbound guard**: every model-steered or user-supplied outbound fetch (the research tools, push endpoints, the demo browser) goes through `src/agent/outbound.ts`, which refuses internal addresses; new such fetches must use it.
- **Service worker**: served by `app/sw.js/route.ts` from `src/server/pwa/sw.js` with the build id embedded, so a deploy changes its bytes.
- **Access control lives outside the app**: there is no authentication in the Next server (no `proxy.ts`); the routes trust the identity headers Caddy forwards, which is why Caddy strips client-sent `X-Auth-Request-*`. Only Caddy publishes ports, and it forwards a request only after oauth2-proxy accepts the Keycloak session (group `learnharness`). The web manifest and icons are deliberately public. Never publish the app container's port directly.

### Invariants to preserve

- The persisted record is the only source of truth. State is derived at read time, never dual-tracked.
- Idempotency comes from deterministic keys (steer ids, coverage fingerprints, path-hash source ids).
- LLMs judge and code mechanizes. A failed LLM stage checkpoints nothing.
- Side-channel failures (extraction, usage, naming) are contained and never touch the response or the persist.
- Absent values (tokens, prices) render as absent, never as zero.
- Records stamped with a newer schema `version` than the build are refused on read.

## Data and tests

- `data/` (or `$LH_DATA_DIR`; `/data/data` in the image) holds plain JSON/JSONL records and is never committed. `LH_AUTH_FILE` relocates the BYOK key store (`/data/auth.json`). `.env.local` holds dev secrets only. `deploy/.env` and `deploy/volumes/` are git-ignored.
- Tests inject engines with pi-ai's faux provider (`createFauxCore`/`fauxAssistantMessage`/`fauxToolCall`) and stub `globalThis.fetch` where transport matters. Render tests use `renderToStaticMarkup`; tests that need a DOM or effects use linkedom (`parseHTML`, and `createRoot` for effects). Some suites set an isolated `LH_DATA_DIR` before any config-loading import, which means app-module imports must be dynamic. Every other suite gets a per-process temp `LH_DATA_DIR` and `LH_AUTH_FILE` from the `tests/setup.ts` preload (removed on exit), so no test touches the real `data/` or `auth.json`; the preload also makes `globalThis.fetch` throw for any non-loopback host. Always run tests with `--import ./tests/setup.ts` (as `npm test` does).
- **Fixture law**: `tests/fixtures/golden-data/` is a real data dir produced by the app and never hand-edited. Any intentional on-disk format change must update these fixtures in the same commit, regenerated by running the app (see its README). `tests/golden-fixtures.test.ts` enforces this.
- Native binaries (`@napi-rs/canvas`, `@resvg/resvg-js`) are traced for the build platform, so the image builds its own payload; never copy a standalone tree in from another OS. `scripts/migrate-subscription-routes.ts` rewrites desktop-era subscription model routes in a migrated data dir.
