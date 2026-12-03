# Document extraction: right concepts for the teacher, faster, recoverable

Date: 2026-12-03. Status: approved by the owner 2026-12-03.

## Why

On 2026-12-03 the owner imported 19 PDFs (Compilerbau and AuD course material). Every import "could not finish": the Anthropic key had been revoked, and each of the 375 pieces failed one by one with a vague push. After re-uploading, the review of the run and of how the agents consume the graph found:

- Exercises and exams become **concepts holding their solutions**: about 15% of the new concepts. On a blank exam the extractor computed FIRST/FOLLOW sets and an SLR(1) trace and stored them as true knowledge. One concept ("Rückwärtskante und Schleife") holds the model's own self-correction as its statement. The exercise section's "Concepts from this section" then lists answers instead of the general concepts the task rests on. The teacher's exercise workflow (`prompts/shared/30-library.md`) needs those general concepts, and `me/` fills with concepts nobody can "hold".
- **Speed:** a full graph layout (300 ticks over ~4,750 view nodes, about 7 s on the VM, synchronous so the server stalls) runs after every merged piece, even when nothing was added. Pieces never cross a top-level heading, and OCR'd slides make every slide a top-level heading, so 19 documents became 375 pieces averaging 590 tokens against a 4,096 budget. The batch takes about 3 hours.
- No way to re-extract stored documents: the owner had to upload again and pay for OCR twice. The original PDFs are not kept.

What already works and must not regress: the auditor's matching to existing concepts (24 of today's findings linked, retrieval finds the twin first), section and page anchoring, chains, topics, search.

## Goals

1. Document extraction yields the general concepts the material teaches. Exercises link (through the auditor) to the general concepts they require and never put solutions in the graph. Course logistics stay out.
2. An import of today's size takes minutes, not hours, and stops stalling the server after every piece.
3. A rejected API key stops the run at once and the learner is told why.
4. Any stored document can be re-extracted from its stored text, without upload or OCR, and **topics, connections (chains, including cross-topic ones) and learner history survive** for every concept the new run still supports.
5. Uploaded originals are kept from now on, so a later re-OCR needs no upload.

## Non-goals

- No change to the teaching-session extraction prompt, the auditor, the merger's identity rules, the 4,096-token budget or the per-source serial order.
- No "Re-run OCR" button (originals are kept so it can be added later).
- No re-extraction of the October notes imports that have no stored text.

## Owner decisions (2026-12-03)

- All four fixes; layout **once per document**; packing **fills to budget across headings**; **keep originals**; topics and connections must survive re-extraction.
- After review: a re-extraction from stored text replaces the old concepts whenever every piece succeeded (no share guard); Replace and the .nw rebuild keep it; a refused swap removes the run's own concepts and says why.

## Design

**1. Exercise and logistics rule** (`src/agent/subagents/extraction.ts`). One paragraph appended to the document and notes extractor instructions (not the session one): a task, its given data (a particular grammar, program, automaton, table), a worked or expected solution, and the result of applying a method to one instance are never findings, and the extractor never solves a task. What an exercise contributes is the general ideas a correct solution rests on (definitions, methods, results), stated in general form; the auditor matches them to existing concepts, so the exercise's section is linked to them. Course organisation (dates, deadlines, points, grading, bonus rules, contacts) is dropped.

**2. Packing** (`section-chunks.ts`). Consecutive sections are packed up to the budget regardless of heading level; an oversize section's split parts still ride alone. Each piece's header keeps naming its section span and citable ids. Today's documents: 375 → 67 pieces.

**3. Layout** (`extraction.ts`). The document and notes path no longer settles per piece: it settles once after the source's last piece, only if the run merged nodes or chains (also after a partial or aborted run that merged something). The chat path keeps per-batch settling but skips a batch that merged no nodes and no chains. The client already seeds positions for nodes the ledger does not know yet.

**4. Rejected key.** A provider answer of 401, or 403 with an authentication or permission error, becomes a typed `ProviderKeyRejectedError` naming the stage's provider. The document and chat loops stop at the first one (no further pieces), the run fails with "The Anthropic API key was rejected. Update it in Settings → API keys, then re-extract.", and the push carries that reason instead of "could not finish" (`PushEvent` extraction gains an optional `reason`).

**5. Re-extract any document** (`src/server/documents.ts`, `document-reader.tsx`, `rebuild` route). `rebuildPlan` offers every document: a `.nw` one as today (convert, then extract); any other one extracts its stored text under `nextSourceId`. Same `swapSource` safety: the old source is retired only after every piece succeeded, the new one holds at least a quarter of the old concepts, and the text is unchanged. The reader panel gets copy for the general case ("Re-extract concepts…": stored text, no upload or OCR, about N pieces, costs money, current concepts stay until it succeeds).

**5a. Connections survive** (`src/core/graph-deletion.ts`). `retireSource` (rebuild and replace only, not delete) keeps every chain the old source alone asserted whose premises and conclusion all survive, re-attributing it to the replacement source. Chains touching a removed concept die as today. Surviving concepts keep their ids, topic rows and learner evidence (unchanged behaviour), and `onRebuilt` already relinks answers and regenerates the library.

**6. Keep originals** (`DocumentStore` port + fs adapter, `documents.ts`). A PDF import stores the uploaded bytes as `original.pdf` beside `document.md`; Replace overwrites it, Delete removes it with the folder. No meta change (presence is the file). Golden fixtures hold no documents, so they are unaffected.

## Verification

- Unit tests, simplest form each: packing across top-level headings; no settle for a no-op chat batch and one settle per document; a 401 stops the loop after the first piece with the reason; a PDF document gets a rebuild offer; retire keeps a chain between surviving nodes and drops one touching a dead node; a PDF import writes `original.pdf`.
- Gates: typecheck, full tests, lint, `next build`.
- Production, after deploy: re-extract today's 19 documents through the rebuild route. Before/after report for those sources (concepts, chains, cross-topic chains, topic rows, exercise-solution concepts) and a check that nodes, chains and topic rows outside them are unchanged; wall time and layout runs from the logs.

## Release

One PR with the version bump (0.96.0), merged without waiting for CI (Actions are disabled), tagged and released, deployed with `learnharness-deploy@latest`. Deploying restarts the app and stops the current run, which is fine because the 19 documents are re-extracted afterwards.

## Builder's calls

Exact prompt wording, the 401/403 matcher, panel copy, test shapes, and where the per-document settle sits relative to the audit lock.
