/**
 * THE NOTES TOOLS (notes sessions): the notes agent's registry - `canvas_write` (add blocks to the
 * learner's board), `annotate` (ink on a board snapshot), the library tools and `search_documents`.
 * The agent only ADDS: canvas_write appends new objects (by: "ai") and never edits or removes the
 * learner's. Non-terminating, sequential.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Static } from "typebox";
import { annotateToolsFor } from "./annotate.ts";
import { readToolFor } from "./read.ts";
import { lsToolFor } from "./ls.ts";
import { findToolFor } from "./find.ts";
import { grepToolFor } from "./grep.ts";
import { documentTools, type DocumentToolDeps } from "./documents.ts";
import { healToolRecord } from "./heal.ts";
import { invalidInputResult } from "../tool-execute.ts";
import type { DrawingScene } from "../../core/canvas-core.ts";
import type { DrawingStore } from "../../core/ports.ts";
import { canvasWriteInputSchema, canvasWriteProblems, NOTES_BOARD_ID, placeBlocks, type CanvasWriteInput } from "../../core/notes-canvas.ts";

export interface NotesToolContext {
	chatId: string;
	chatStore: { getChat(id: string): { messages: readonly unknown[] } | null };
	drawingStore: Pick<DrawingStore, "getScene" | "readDraft" | "writeDraft">;
	/** Called once after the agent's write lands (the server pushes the board to the client). */
	onBoardChanged: () => void;
	libraryRoot?: string;
	libraryBeforeAccess?: () => Promise<void>;
	documents?: DocumentToolDeps;
}

export const CANVAS_WRITE_DESCRIPTION =
	"Add blocks to the learner's board. Each block has a `type` (text, markdown, latex or table), a `source` " +
	"(or `cells`, rows of strings, for a table) and optionally `near` (`{\"object\":\"o2\"}` or `{\"stroke\":\"s4\"}`) with `side` " +
	"(right or below) to place it beside something already there. Without `near` it goes below everything. " +
	"It only adds: it never edits or removes what is on the board. Does not end your turn.";

const MAX_ATTEMPTS = 3;

export function canvasWriteTool(ctx: NotesToolContext): AgentTool<typeof canvasWriteInputSchema> {
	return {
		name: "canvas_write",
		label: "canvas_write",
		description: CANVAS_WRITE_DESCRIPTION,
		parameters: canvasWriteInputSchema,
		executionMode: "sequential",
		execute: async (toolCallId, input: Static<typeof canvasWriteInputSchema>) => {
			const blocks = (input as CanvasWriteInput).blocks;
			const suffix = toolCallId.replace(/[^A-Za-z0-9]/g, "").slice(-8);
			for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
				const draft = ctx.drawingStore.readDraft(ctx.chatId, NOTES_BOARD_ID);
				const scene: DrawingScene = draft?.scene ?? { version: 1, objects: [] };
				const problems = canvasWriteProblems({ blocks }, scene);
				if (problems.length > 0) return invalidInputResult("canvas_write", problems);
				// `ai_<call>_<n>`, skipping any id already on the board (a call id that repeats, or none at all).
				const used = new Set(scene.objects.map((o) => o.id));
				let n = 0;
				const newId = () => {
					while (used.has(`ai_${suffix}_${n}`)) n++;
					const id = `ai_${suffix}_${n}`;
					used.add(id);
					return id;
				};
				const added = placeBlocks(scene, blocks, newId);
				const next: DrawingScene = { ...scene, objects: [...scene.objects, ...added] };
				let w: ReturnType<NotesToolContext["drawingStore"]["writeDraft"]>;
				try {
					w = ctx.drawingStore.writeDraft(ctx.chatId, NOTES_BOARD_ID, next, draft?.rev ?? 0);
				} catch (e) {
					// The store refuses a board it could not read back (too many objects, say): nothing was written.
					return { content: [{ type: "text", text: `Nothing was written: ${e instanceof Error ? e.message : String(e)}.` }], isError: true, details: null };
				}
				if (!w.ok) {
					if (w.current === null) {
						return { content: [{ type: "text", text: "The canvas could not be read, so nothing was written." }], isError: true, details: null };
					}
					continue;
				}
				ctx.onBoardChanged();
				const ids = added.map((o) => o.id);
				return {
					content: [{ type: "text", text: `Wrote ${ids.length} block${ids.length === 1 ? "" : "s"}: ${ids.join(", ")}.` }],
					details: { ids },
				};
			}
			return {
				content: [{ type: "text", text: "The board kept changing underneath this write; nothing was added. Try again." }],
				isError: true,
				details: null,
			};
		},
	};
}

export function notesTools(ctx: NotesToolContext): Record<string, AgentTool<any>> {
	const lib: Record<string, AgentTool<any>> = ctx.libraryRoot
		? {
				read: readToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
				ls: lsToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
				find: findToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
				grep: grepToolFor(ctx.libraryRoot, { beforeAccess: ctx.libraryBeforeAccess }),
			}
		: {};
	return healToolRecord({
		canvas_write: canvasWriteTool(ctx),
		...lib,
		...(ctx.documents ? documentTools(ctx.documents) : {}),
		// A notes session always has a board, so `annotate` is always armed.
		...annotateToolsFor({ chatId: ctx.chatId, chatStore: ctx.chatStore, drawingStore: ctx.drawingStore, canvas: true }),
	});
}
