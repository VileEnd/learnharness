/**
 * Canvas draft persistence (pure + a guarded localStorage mirror). The server
 * keeps the working scene per task call (`PUT drafts/<callId>`, revisioned);
 * every autosave is also mirrored to localStorage so going offline mid-task
 * loses nothing. On open the NEWER of the two wins.
 *
 * THE BOARD (notes): two writers (the learner here, the AI on the server) share one draft, so a stale-rev 409 is
 * not "the other device wins" but a three-way merge (`mergeBoardConflict`) that is then saved again. A 409 that
 * carries no draft means the stored board is unreadable (corrupt, or from a newer build): never PUT over it.
 */
import { mergeScenes, type DrawingScene } from "@/src/core";

export type ServerDraft = { scene: DrawingScene; rev: number };
/** The local mirror: `rev` is the server revision the scene was based on;
 *  `dirty` means edits not yet acknowledged by the server. */
export type LocalDraft = { scene: DrawingScene; rev: number; dirty: boolean };

export function localDraftKey(chatId: string, callId: string): string {
	return `lh:draft:${chatId}:${callId}`;
}

/** The newer of server and local. Unacknowledged local edits on top of the
 *  server's current revision (or a revision the server never reached) win;
 *  a server that moved on (another device) wins. */
export function pickDraft(server: ServerDraft | null, local: LocalDraft | null): { scene: DrawingScene; rev: number; from: "server" | "local" } | null {
	if (!server && !local) return null;
	if (!local) return { scene: server!.scene, rev: server!.rev, from: "server" };
	if (!server) return { scene: local.scene, rev: local.rev, from: "local" };
	if (local.dirty && local.rev >= server.rev) return { scene: local.scene, rev: server.rev, from: "local" };
	return { scene: server.scene, rev: server.rev, from: "server" };
}

/** A 409 body: the current draft (a stale revision), or "unreadable" when the server sent none. */
export function readConflict(body: unknown): ServerDraft | "unreadable" {
	const b = body as { scene?: DrawingScene; rev?: unknown } | null;
	return b?.scene && typeof b.rev === "number" ? { scene: b.scene, rev: b.rev } : "unreadable";
}

/** The board after the server moved on: mine (the learner's) merged onto the server's draft against the last draft
 *  both shared. `save` says the merge holds something the server does not have yet, so it goes up again. */
export function mergeBoardConflict(base: DrawingScene, mine: DrawingScene, server: ServerDraft): { scene: DrawingScene; rev: number; save: boolean } {
	const scene = mergeScenes(base, mine, server.scene);
	return { scene, rev: server.rev, save: !sameScene(scene, server.scene) };
}

function sameScene(a: DrawingScene, b: DrawingScene): boolean {
	if (a.objects.length !== b.objects.length) return false;
	const byId = new Map(b.objects.map((o) => [o.id, JSON.stringify(o)]));
	if (a.objects.some((o) => byId.get(o.id) !== JSON.stringify(o))) return false;
	return JSON.stringify([...(a.dismissed ?? [])].sort()) === JSON.stringify([...(b.dismissed ?? [])].sort());
}

export function readLocalDraft(chatId: string, callId: string): LocalDraft | null {
	try {
		const raw = window.localStorage.getItem(localDraftKey(chatId, callId));
		if (!raw) return null;
		const d = JSON.parse(raw) as Partial<LocalDraft>;
		if (!d || typeof d.rev !== "number" || typeof d.dirty !== "boolean" || !d.scene || d.scene.version !== 1 || !Array.isArray(d.scene.objects)) return null;
		return { scene: d.scene, rev: d.rev, dirty: d.dirty };
	} catch {
		return null;
	}
}

export function writeLocalDraft(chatId: string, callId: string, draft: LocalDraft): void {
	try {
		window.localStorage.setItem(localDraftKey(chatId, callId), JSON.stringify(draft));
	} catch {
		/* quota, private window: the server draft is the primary copy */
	}
}

export function clearLocalDraft(chatId: string, callId: string): void {
	try {
		window.localStorage.removeItem(localDraftKey(chatId, callId));
	} catch {
		/* nothing to clear */
	}
}
