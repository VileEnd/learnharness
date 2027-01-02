"use client";

/**
 * THE NOTES PAGE (Task 7): a notes session is the board with the chat beside it.
 *
 * - `useNotesBoard`: every send from the page (the composer, Check it and Hint) takes the board as the engine holds it
 *   at send time (the workspace's `onSceneRef` handle, not the last autosave), uploads it through the workspace's
 *   own Submit path (POST /drawings) and only then posts the message, the snapshot attached as
 *   `{ kind: "drawing", id, board: true }` (core/attachments.ts). An empty board attaches nothing. A failed upload
 *   sends nothing and says why. The drawing id is a content hash, so an unchanged board uploads to the same id
 *   (and its cached transcript). Nothing is ever sent on mount: the AI stays quiet until asked.
 * - `NotesLayout`: the board is the main pane, the chat a collapsible ~420 px panel on the right (the choice in
 *   localStorage `lh.notes.chatCollapsed`). Below 768 px the two are tabs, Canvas | Chat, both kept mounted; after
 *   a turn that wrote to the canvas the Chat tab offers "Show on canvas".
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { MessageSquareIcon, PanelRightCloseIcon, XIcon } from "lucide-react";
import { boardHintText, type AttachmentRef, type ChatInput, type DrawingScene } from "@/src/core";
import { cn } from "@/lib/utils";

export const NOTES_CHAT_COLLAPSED_KEY = "lh.notes.chatCollapsed";
/** Below 768 px the board and the chat are tabs. */
export const NOTES_NARROW_QUERY = "(max-width: 767px)";

/** Check it's message: the whole board, or only the selected object. */
export function checkItText(selectedId: string | null): string {
	return selectedId ? `Check this. Only the selected part: ${selectedId}.` : "Check this.";
}

/** Did the latest turn (everything after the last user message) write to the canvas: a canvas_write call whose
 *  result is not an error? */
export function lastTurnWroteCanvas(messages: readonly unknown[]): boolean {
	let start = messages.length;
	while (start > 0 && (messages[start - 1] as { role?: string } | null)?.role !== "user") start--;
	const turn = messages.slice(start) as Array<{ role?: string; content?: unknown; toolCallId?: string; isError?: boolean } | null>;
	const calls = new Set<string>();
	for (const m of turn) {
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const c of m.content as Array<{ type?: string; name?: string; id?: string }>) if (c?.type === "toolCall" && c.name === "canvas_write" && c.id) calls.add(c.id);
	}
	return turn.some((m) => m?.role === "toolResult" && typeof m.toolCallId === "string" && calls.has(m.toolCallId) && m.isError !== true);
}

/** "blocked": another send from this page is still uploading its snapshot, so this one did nothing. */
export type NotesSendResult = "sent" | "refused" | "upload-failed" | "blocked";
type TextInput = { text: string; attachments?: readonly AttachmentRef[] };

/** The board's side of a notes page: the props the workspace takes, and the send that carries the snapshot. */
export function useNotesBoard(send: (input: ChatInput) => Promise<boolean>) {
	const sceneRef = useRef<(() => DrawingScene) | null>(null);
	const snapshotRef = useRef<(() => Promise<string | undefined>) | null>(null);
	const [refreshKey, setRefreshKey] = useState(0);
	const [error, setError] = useState<string | null>(null);
	// One send at a time through the upload window: a second Check it, or a composer send while a snapshot is
	// still uploading, does nothing (the ref answers synchronously; the state disables the page's controls). It
	// clears once the message is handed to the session, whose own busy state takes over from there.
	const sendingRef = useRef(false);
	const [sending, setSending] = useState(false);
	const setSendingBoth = (v: boolean) => {
		sendingRef.current = v;
		setSending(v);
	};

	const sendWithBoard = useCallback(
		async ({ text, attachments = [] }: TextInput): Promise<NotesSendResult> => {
			if (sendingRef.current) return "blocked";
			setSendingBoth(true);
			let posted: Promise<boolean>;
			try {
				setError(null);
				const refs = [...attachments];
				const scene = sceneRef.current?.();
				if (scene && scene.objects.length > 0 && snapshotRef.current) {
					try {
						const id = await snapshotRef.current();
						if (id) refs.push({ kind: "drawing", id, board: true });
					} catch (e) {
						setError(e instanceof Error ? e.message : "The board snapshot could not be uploaded.");
						return "upload-failed";
					}
				}
				posted = send({ type: "text", text, ...(refs.length > 0 ? { attachments: refs } : {}) });
			} finally {
				setSendingBoth(false);
			}
			return (await posted) ? "sent" : "refused";
		},
		[send],
	);

	const onSceneRef = useCallback((get: () => DrawingScene, snapshot: () => Promise<string | undefined>) => {
		sceneRef.current = get;
		snapshotRef.current = snapshot;
	}, []);
	const onCheck = useCallback((selectedId: string | null) => void sendWithBoard({ text: checkItText(selectedId) }), [sendWithBoard]);
	const onAskHint = useCallback((selectedId: string | null) => void sendWithBoard({ text: boardHintText(selectedId) }), [sendWithBoard]);
	const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);
	const clearError = useCallback(() => setError(null), []);

	return { sendWithBoard, sending, boardProps: { onSceneRef, onCheck, onAskHint }, refreshKey, refresh, error, clearError };
}

function subscribeNarrow(onChange: () => void): () => void {
	const mq = window.matchMedia(NOTES_NARROW_QUERY);
	mq.addEventListener("change", onChange);
	return () => mq.removeEventListener("change", onChange);
}
/** A phone-width viewport. The server snapshot is wide, so SSR and the first client render agree. */
function useNarrow(): boolean {
	return useSyncExternalStore(subscribeNarrow, () => window.matchMedia(NOTES_NARROW_QUERY).matches, () => false);
}

function useChatCollapsed(): [boolean, (next: boolean) => void] {
	const [collapsed, setCollapsed] = useState(false);
	useEffect(() => {
		setCollapsed(localStorage.getItem(NOTES_CHAT_COLLAPSED_KEY) === "1");
	}, []);
	const set = useCallback((next: boolean) => {
		localStorage.setItem(NOTES_CHAT_COLLAPSED_KEY, next ? "1" : "0");
		setCollapsed(next);
	}, []);
	return [collapsed, set];
}

export function NotesLayout({ board, chat, wroteCanvas, error, onDismissError }: {
	/** The board pane (the embedded workspace). */
	board: ReactNode;
	/** The chat panel's content (transcript and composer). */
	chat: ReactNode;
	/** The latest turn wrote to the canvas: the Chat tab offers "Show on canvas". */
	wroteCanvas: boolean;
	/** A send that could not upload the board snapshot. */
	error: string | null;
	onDismissError: () => void;
}) {
	const narrow = useNarrow();
	const [collapsed, setCollapsed] = useChatCollapsed();
	const [tab, setTab] = useState<"canvas" | "chat">("canvas");
	const boardHidden = narrow && tab !== "canvas";
	const chatHidden = narrow ? tab !== "chat" : collapsed;

	const tabButton = (id: "canvas" | "chat", label: string) => (
		<button
			type="button"
			role="tab"
			data-testid={`notes-tab-${id}`}
			aria-selected={tab === id}
			onClick={() => setTab(id)}
			className={cn(
				// The active tab's underline sits over the tablist's own line (-mb-px), 3 px and in full ink.
				"-mb-px flex-1 cursor-pointer border-b-[3px] py-2 font-ui text-sm transition-colors",
				tab === id ? "border-b-foreground font-semibold text-foreground" : "border-b-transparent text-muted-foreground hover:text-foreground",
			)}
		>
			{label}
		</button>
	);

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{narrow && (
				<div role="tablist" aria-label="Notes" data-testid="notes-tabs" className="flex shrink-0 border-b border-border">
					{tabButton("canvas", "Canvas")}
					{tabButton("chat", "Chat")}
				</div>
			)}
			{error && (
				<div role="alert" data-testid="notes-error" className="flex shrink-0 items-center gap-2 border-b border-border bg-destructive/10 px-4 py-2 text-sm text-destructive">
					<span className="min-w-0 flex-1">{error}</span>
					<button type="button" aria-label="Dismiss" onClick={onDismissError} className="cursor-pointer rounded-sm p-1 hover:bg-accent">
						<XIcon className="size-4" />
					</button>
				</div>
			)}
			<div className="flex min-h-0 flex-1">
				<section data-testid="notes-board" aria-label="Canvas" hidden={boardHidden} className="relative min-h-0 min-w-0 flex-1">
					{board}
				</section>
				{!narrow && collapsed && (
					<div className="flex shrink-0 flex-col items-center border-l border-border px-1 py-2">
						<button
							type="button"
							data-testid="notes-chat-expand"
							aria-label="Show the chat"
							title="Show the chat"
							onClick={() => setCollapsed(false)}
							className="cursor-pointer rounded-md p-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<MessageSquareIcon className="size-4" />
						</button>
					</div>
				)}
				<section
					data-testid="notes-chat"
					aria-label="Chat"
					hidden={chatHidden}
					className={cn("relative flex min-h-0 flex-col", narrow ? "min-w-0 flex-1" : "w-[420px] shrink-0 border-l border-border")}
				>
					{!narrow && (
						<button
							type="button"
							data-testid="notes-chat-collapse"
							aria-label="Hide the chat"
							title="Hide the chat"
							onClick={() => setCollapsed(true)}
							className="absolute right-2 top-2 z-10 cursor-pointer rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<PanelRightCloseIcon className="size-4" />
						</button>
					)}
					{narrow && wroteCanvas && (
						<div className="flex shrink-0 justify-center border-b border-border py-1.5">
							<button
								type="button"
								data-testid="notes-show-on-canvas"
								onClick={() => setTab("canvas")}
								className="cursor-pointer rounded-full border border-border px-3 py-1 font-ui text-xs text-foreground transition-colors hover:bg-accent"
							>
								Show on canvas
							</button>
						</div>
					)}
					<div className="relative flex min-h-0 flex-1">{chat}</div>
				</section>
			</div>
		</div>
	);
}
