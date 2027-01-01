"use client";

import { useState } from "react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { ShowAnswerButton } from "@/components/show-answer";
import { healGradeArguments, type ArtifactPartProps } from "@/src/core";

/**
 * The quiet chip for a recorded free-recall grade ("counted as: partly"):
 * the learner sees how his answer counted. It renders from the grade call's
 * INPUT; a refused call (output-error) or a malformed input renders nothing,
 * since only a recorded grade counts. The agent's one-line note may say what
 * was missed, so it rides the hover title only when the answer was right. A
 * grade that closes a canvas task (work/sketch) also carries the committed
 * `correctAnswer` (joined onto the part by projectView): shown when the work
 * was right, else held behind "Show answer".
 */
const LABEL: Record<string, string> = {
	correct: "correct",
	partly: "partly",
	wrong: "wrong",
	dontKnow: "don't know",
};

export function GradeChip({ part }: ArtifactPartProps) {
	const [asked, setAsked] = useState(false);
	if (part.state === "output-error") return null;
	const input = healGradeArguments(part.input) as { grade?: unknown; note?: unknown } | undefined;
	const label = typeof input?.grade === "string" ? LABEL[input.grade] : undefined;
	if (!label) return null;
	const note = typeof input?.note === "string" && input.note.length > 0 ? input.note : undefined;
	const reveal = typeof part.reveal === "string" && part.reveal.trim().length > 0 ? part.reveal : undefined;
	const held = input?.grade !== "correct" && !asked;
	return (
		<div data-testid="grade-chip" className="my-1 select-none">
			<span
				title={held ? undefined : note}
				className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
			>
				counted as: {label}
			</span>
			{reveal && held && (
				<div>
					<ShowAnswerButton onShow={() => setAsked(true)} />
				</div>
			)}
			{reveal && !held && (
				<div data-testid="grade-reveal" className="mt-2 select-text rounded-xl border bg-card p-3">
					<div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">A good solution</div>
					<div className="lh-prose text-[15px]">
						<ToolContentResponse>{reveal}</ToolContentResponse>
					</div>
				</div>
			)}
		</div>
	);
}
