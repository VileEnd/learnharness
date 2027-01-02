/**
 * `canvas_write`: the agent adds blocks to the learner's canvas, beside the work they belong to. The canvas is the
 * notes board, or the open canvas task of a teaching or practice session (a hint is written where he is stuck).
 * The agent only ADDS: it appends new objects (by: "ai") and never edits or removes the learner's.
 * Non-terminating, sequential.
 *
 * Also THE NOTES TOOLS, the notes agent's registry: `canvas_write`, `annotate` (ink on a board snapshot), the
 * library tools and `search_documents`.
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
import type { DrawingStore } from "../../core/ports.ts";
import { drawingIdsOfRecord, drawingRefOf, type DrawingScene } from "../../core/canvas-core.ts";
import { openCanvasTaskId, type LhMessage } from "../../core/native-messages.ts";
import { canvasWriteInputSchema, canvasWriteProblems, newestBoardSnapshotId, NOTES_BOARD_ID, placeBlocks, type CanvasWriteInput } from "../../core/notes-canvas.ts";

export type CanvasWriteStore = Pick<DrawingStore, "getScene" | "readDraft" | "writeDraft">;
type MessageSource = { getChat(id: string): { messages: readonly unknown[] } | null };

interface CanvasWriteContext {
	chatId: string;
	drawingStore: CanvasWriteStore;
	/** The canvas to write on: its draft id and the newest drawing of it the agent was shown; null = none is open. */
	canvas: () => { draftId: string; snapshotId: string | undefined } | null;
	/** Called once after the agent's write lands (the server pushes the canvas to the client). */
	onBoardChanged: () => void;
}

export interface NotesToolContext {
	chatId: string;
	chatStore: MessageSource;
	drawingStore: CanvasWriteStore;
	onBoardChanged: () => void;
	libraryRoot?: string;
	libraryBeforeAccess?: () => Promise<void>;
	documents?: DocumentToolDeps;
}

export const CANVAS_WRITE_DESCRIPTION =
	"Add blocks to the learner's canvas, beside the work they belong to. Each block has a `type` (text, markdown, latex or table), a `source` " +
	"(or `cells`, rows of strings, for a table) and optionally `near` with `side` (right or below). `near` is one of " +
	"`{\"object\":\"o2\"}`, `{\"stroke\":\"s4\"}`, `{\"cell\":\"C4\"}` or `{\"cells\":\"B2:D3\"}`, read on the newest drawing you were shown; cells are how you reach handwriting. " +
	"Without `near` it goes below everything. It only adds: it never edits or removes what is on the canvas. Does not end your turn.";

const MAX_ATTEMPTS = 3;

function canvasWriteTool(ctx: CanvasWriteContext): AgentTool<typeof canvasWriteInputSchema> {
	return {
		name: "canvas_write",
		label: "canvas_write",
		description: CANVAS_WRITE_DESCRIPTION,
		parameters: canvasWriteInputSchema,
		executionMode: "sequential",
		execute: async (toolCallId, input: Static<typeof canvasWriteInputSchema>) => {
			const blocks = (input as CanvasWriteInput).blocks;
			const canvas = ctx.canvas();
			if (!canvas) return invalidInputResult("canvas_write", ["there is no open canvas to write on; say it in the chat instead"]);
			const snapshot = canvas.snapshotId === undefined ? null : ctx.drawingStore.getScene(ctx.chatId, canvas.snapshotId);
			const suffix = toolCallId.replace(/[^A-Za-z0-9]/g, "").slice(-8);
			for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
				const draft = ctx.drawingStore.readDraft(ctx.chatId, canvas.draftId);
				const scene: DrawingScene = draft?.scene ?? { version: 1, objects: [] };
				const problems = canvasWriteProblems({ blocks }, scene, snapshot);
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
				const added = placeBlocks(scene, blocks, newId, snapshot);
				const next: DrawingScene = { ...scene, objects: [...scene.objects, ...added] };
				let w: ReturnType<CanvasWriteStore["writeDraft"]>;
				try {
					w = ctx.drawingStore.writeDraft(ctx.chatId, canvas.draftId, next, draft?.rev ?? 0);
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

/** The teaching and practice registries' entry: writes on the open canvas task, armed exactly like `annotate` (a
 *  canvas-capable turn, or a record that already holds a drawing). */
export function canvasWriteToolsFor(ctx: { chatId: string; chatStore: MessageSource; drawingStore?: CanvasWriteStore; canvas?: boolean; onBoardChanged?: () => void }): Record<string, AgentTool<any>> {
	const { drawingStore } = ctx;
	if (!drawingStore) return {};
	const messages = () => ctx.chatStore.getChat(ctx.chatId)?.messages ?? [];
	if (ctx.canvas !== true && drawingIdsOfRecord(messages()).length === 0) return {};
	return {
		canvas_write: canvasWriteTool({
			chatId: ctx.chatId,
			drawingStore,
			canvas: () => {
				const draftId = openCanvasTaskId(messages() as readonly LhMessage[]);
				if (draftId === null) return null;
				// Drawing ids repeat (an undo back to an earlier drawing), so the newest is the last one sent, not the last new one.
				return { draftId, snapshotId: messages().map(drawingRefOf).findLast((ref) => ref?.taskId === draftId)?.drawingId };
			},
			onBoardChanged: () => ctx.onBoardChanged?.(),
		}),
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
		canvas_write: canvasWriteTool({
			...ctx,
			canvas: () => ({ draftId: NOTES_BOARD_ID, snapshotId: newestBoardSnapshotId(ctx.chatStore.getChat(ctx.chatId)?.messages ?? []) }),
		}),
		...lib,
		...(ctx.documents ? documentTools(ctx.documents) : {}),
		// A notes session always has a board, so `annotate` is always armed.
		...annotateToolsFor({ chatId: ctx.chatId, chatStore: ctx.chatStore, drawingStore: ctx.drawingStore, canvas: true }),
	});
}
