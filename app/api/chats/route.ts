import { chainsForSelection, formatChainLine } from "@/src/core";
import { newGraphContextMessage, type GraphContextPick, type UnitMark } from "@/src/core";
import { assertWithinCap, claudeCodeNewChatDefault, compactionInFlight, createChat, isTurnRunning, listChats, readSettingsRecord, stores, titleFromPrompt, withTenant } from "@/src/server";
import { isPolicyRefusal, type ChatListItem } from "@/src/core";

/** The session picker's list: record-derived summaries (phase, pending
 *  question) + live liveness — a running turn marks the session busy
 *  (contracts.ts ChatListItem; the store can't see liveness, the route is
 *  the merge point). Owner, minimal-color round: background jobs NO LONGER
 *  count — the sidebar's Background agents section is their channel now
 *  (a running spinner per row would double-signal them), so busy means
 *  exactly "a teach turn is in flight". */
export const GET = withTenant(async () => {
	const chats: ChatListItem[] = listChats().map((c) => ({
		...c,
		busy: isTurnRunning(c.id),
		compacting: compactionInFlight(c.id),
	}));
	return Response.json({ chats });
});

export const POST = withTenant(async (req: Request) => {
	// An over-cap user is refused BEFORE the record exists (no orphan chats);
	// the same 403 envelope the turn route answers.
	try {
		assertWithinCap();
	} catch (err) {
		if (isPolicyRefusal(err)) return Response.json(err.envelope, { status: 403 });
		throw err;
	}
	const body = (await req.json().catch(() => ({}))) as { title?: unknown; kind?: unknown; graphContext?: unknown; canvas?: unknown };
	const title = typeof body.title === "string" ? body.title : "";
	// Practice sessions (owner, 2026-10-04): kind "practice" marks the
	// record — the practice agent + its tools from turn 1, no extraction.
	const kind = body.kind === "practice" || body.kind === "notes" ? body.kind : undefined;
	const chat = createChat(titleFromPrompt(title || "Untitled session"), kind);
	// PER-SESSION MODELS (owner, 2026-09-28): a session owns its model +
	// thinking level from birth — stamped verbatim from the STRONG slot,
	// the new-session default. From here the strong slot never reaches
	// this session again: in-session picks write the session's own record
	// (PUT /api/chats/:id/settings). No strong slot configured (fresh BYOK
	// boot) → no stamp; the turn gate's 503 models_not_configured envelope
	// refuses honestly until the setup flow fills the slot. An admin can
	// let their new sessions start on Claude Code instead.
	const strong = claudeCodeNewChatDefault() ?? readSettingsRecord()?.models?.strong;
	const canvas = body.canvas === true ? true : undefined;
	if (strong?.model || canvas) {
		stores.chatStore.saveSettings(chat.id, {
			...(strong?.model ? { model: { provider: strong.model.provider, id: strong.model.id }, thinkingLevel: strong.thinkingLevel } : {}),
			...(canvas ? { canvas } : {}),
		});
	}
	// The session's map context (owner, 2026-10-04): the picked
	// propositions ride the CREATION — message[0] is a graph-context
	// marker (a separate custom message BEFORE the learner's first user
	// message), carrying the picks plus the reasoning chains among them.
	// The picks carry their own name/statement (what the learner saw at
	// pick time); the chains derive from the CURRENT graph snapshot.
	const rawPicks = (body.graphContext as { propositions?: unknown } | undefined)?.propositions;
	const picks: GraphContextPick[] = Array.isArray(rawPicks)
		? rawPicks
				.filter(
						(p): p is GraphContextPick =>
							typeof p === "object" &&
							p !== null &&
							typeof (p as GraphContextPick).id === "string" &&
							typeof (p as GraphContextPick).name === "string" &&
							typeof (p as GraphContextPick).statement === "string",
					)
					.slice(0, 64)
			: [];
	if (picks.length > 0) {
		const byId = new Map(stores.graphStore.readNodes().map((n) => [n.id, n]));
		const pickedNodes = picks.map((p) => byId.get(p.id)).filter((n) => n !== undefined);
		const chainLines = chainsForSelection(pickedNodes, stores.graphStore.readChains()).map((c) =>
			formatChainLine(c, Object.fromEntries(byId)),
		);
		// The Continue button's session is a unit: its module and new concepts ride the marker.
		const rawUnit = (body.graphContext as { unit?: Partial<UnitMark> }).unit;
		const unit: UnitMark | undefined =
			kind === "practice" && typeof rawUnit?.module === "string" && Array.isArray(rawUnit.new)
				? { module: rawUnit.module, new: picks.map((p) => p.id).filter((id) => rawUnit.new!.includes(id)) }
				: undefined;
		stores.chatStore.saveMessages(chat.id, [newGraphContextMessage(picks, chainLines, unit)]);
	}
	return Response.json({ id: chat.id, title: chat.title });
});
