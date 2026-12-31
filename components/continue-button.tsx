"use client";

import { useEffect, useState } from "react";
import { PlayIcon } from "lucide-react";
import { okJson } from "@/components/ok-json";
import { useSettingsSaved } from "@/components/settings-signal";
import type { SessionCreation } from "@/components/start-session";
import { useSettledBump } from "@/components/use-settled-bump";
import type { NextUnit } from "@/src/core";

type StartUnit = Extract<NextUnit, { kind: "start" }>;

/** What Continue would do now (GET /api/learner/next-unit), read again when a
 *  turn settles or the modules change. Null until the first answer; a failed
 *  read keeps the last one. */
export function useNextUnit(): NextUnit | null {
	const [unit, setUnit] = useState<NextUnit | null>(null);
	const settled = useSettledBump();
	const [saved, setSaved] = useState(0);
	useSettingsSaved((section) => { if (section === "learning") setSaved((n) => n + 1); });
	useEffect(() => {
		let cancelled = false;
		fetch("/api/learner/next-unit")
			.then((res) => okJson<NextUnit>(res))
			.then((next) => { if (!cancelled) setUnit(next); })
			.catch((err) => console.error("[next-unit] fetch failed:", err));
		return () => { cancelled = true; };
	}, [settled, saved]);
	return unit;
}

/** The practice session a new unit is. */
export function unitSession(unit: StartUnit): SessionCreation {
	return {
		title: `Continue with ${unit.module.name}`,
		kind: "practice",
		graphContext: { propositions: unit.concepts, unit: { module: unit.module.id, new: unit.new } },
	};
}

/** One click to the next unit, above the home composer. Without a unit it leads
 *  to Settings → Modules, so it never is a dead end. */
export function ContinueButton({ unit, busy, onStart, onResume, onModules }: {
	unit: NextUnit;
	busy: boolean;
	onStart: (unit: StartUnit) => void;
	onResume: (chatId: string) => void;
	onModules: () => void;
}) {
	const detail =
		unit.kind !== "none"
			? unit.concepts.map((c) => c.name).join(", ")
			: unit.activeModules
				? "Nothing new or due in your modules"
				: "Choose your modules first";
	const act = () => {
		if (unit.kind === "start") onStart(unit);
		else if (unit.kind === "resume") onResume(unit.chatId);
		else onModules();
	};
	return (
		<button
			type="button"
			data-testid="continue-unit"
			disabled={busy}
			onClick={act}
			className="mb-2 flex w-full items-center gap-3 rounded-2xl border bg-card px-3.5 py-2.5 text-left shadow-lg transition-colors hover:bg-accent disabled:opacity-40"
		>
			<PlayIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
			<span className="min-w-0 flex-1">
				<span className="block truncate text-sm text-foreground">
					Continue{unit.kind === "none" ? "" : ` with ${unit.module.name}`}
				</span>
				<span className="block truncate text-xs text-muted-foreground">{detail}</span>
			</span>
		</button>
	);
}
