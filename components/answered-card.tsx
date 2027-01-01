"use client";

import { useState } from "react";
import { SentAttachments } from "@/components/attachments";
import { ConfidenceRail } from "@/components/confidence-rail";
import { GlyphMark } from "@/components/ui/glyph-mark";
import { ThinkingBlock } from "@/components/thinking-block";
import { useDisclosure } from "@/components/disclosure-store";
import { ShowAnswerButton } from "@/components/show-answer";
import { cn } from "@/lib/utils";
import { ToolContentResponse } from "@/components/ai-elements/message";
import type { QuestionAnswerData } from "@/src/core";
import { ExerciseWidget } from "@/components/exercise/exercise-widget";
import { emptyResponse } from "@/components/exercise/attempt-state";
import { answerForPresentation, parseAskInput, parseExerciseInput, parseQuizInput, readAttachmentRefs } from "@/src/core";

/**
 * Static rendering of an answered question (tool part in `output-available`).
 *
 * Quiz answers are GRADED: ✓/✗ marks, the correct answers, and the
 * explanation. Ask answers are NOT graded — a plain record of what was said.
 * (The v1 bug this pins: ask answers must never get quiz grading UI.)
 * Explain answers are graded by the MODEL in its next reply, not by the
 * client — the card carries NO verdict chips (owner ruling 2026-09-27).
 *
 * THE HELD SOLUTION (owner ruling 2027-01-02: the learner does the work): the
 * right option, the key, the committed answer and the reason stay behind "Show
 * answer" until the answer is right. An explain is right once a `grade` says
 * so (`solved`, joined by projectView); giving up an exercise asks for the key.
 */
const FILLED_IN_TABLE = /^\s*(?:\*\*)?Filled in:?(?:\*\*)?\s*\n+(?:\s*\|.*(?:\n|$))+\s*/i;

export function AnsweredCard({ answer: savedAnswer, input, solved = false }: { answer: QuestionAnswerData; input?: unknown; solved?: boolean }) {
	const answer = answerForPresentation(savedAnswer, input);
	const [whyOpen, setWhyOpen] = useDisclosure("why"); // the tucked explanation (predictions, owner 2026-10-03)
	const [asked, setAsked] = useState(false); // the learner opened a held solution
	if (answer.dismissed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				<span className="font-medium">{answer.questionText}</span> — skipped
			</div>
		);
	}

	const isQuiz = answer.kind === "quiz";
	const isExplain = answer.kind === "explain";
	const isExercise = answer.kind === "exercise";
	const right = isExplain ? solved : isExercise ? answer.correct === true || answer.gaveUp === true : answer.correct === true;
	const held = (isQuiz || isExplain || isExercise) && !right && !asked;
	// The exercise's spec rides the original call; without it (a foreign or
	// malformed record) the card degrades to the verdict summary.
	const exParsed = isExercise ? parseExerciseInput(input) : undefined;
	const exInput = exParsed?.ok ? exParsed.input : undefined;
	const exFormat = answer.format ?? exInput?.format;
	const exWidget = exInput && exFormat === exInput.format ? exInput : undefined;
	const exOutcome = answer.verdict?.outcome;
	// A table review already shows the graded grid; drop an explanation's own
	// leading "Filled in:" + table so it is not repeated under "Why".
	const exExplanation = (() => {
		const raw = exInput?.explanation ?? answer.explanation;
		if (typeof raw !== "string") return raw;
		return exFormat === "table" ? raw.replace(FILLED_IN_TABLE, "") : raw;
	})();
	const selectedIdx = new Set(answer.answers.map((a) => a.index));
	const correctIdx = new Set(answer.correctIndices ?? []);
	// The question's own context rides the ORIGINAL CALL, not the answer
	// snapshot (owner, 2026-10-12): the details line — and, for ask
	// questions, option descriptions — re-render from the persisted
	// arguments, so every existing transcript shows them too. The lean
	// snapshot (what the model sees, compactAnswerForModel) is untouched;
	// any parse failure or absent input renders exactly the older card.
	const askInput = answer.kind === "ask" ? parseAskInput(input) : undefined;
	const parsedDetails = askInput?.details ?? (answer.kind === "quiz" ? parseQuizInput(input)?.details : undefined);
	const descByIndex = new Map((askInput?.options ?? []).map((o, i) => [i + 1, o.description]));

	return (
		<>
		{/* The reading channel LIFTED (owner round, 2026-10-05): thoughts
		    captured while reading are chronologically PRIOR to the question —
		    rendered as its own user-side block ABOVE the card, the unified
		    ThinkingBlock, instead of an inset inside the answer. Same muted
		    rail as before; the label is now plain "Your thinking". */}
		{answer.readingThinking && (
			<ThinkingBlock testId="reading-thinking-block" label="YOUR THINKING" text={answer.readingThinking} />
		)}
		<SentAttachments refs={readAttachmentRefs(answer.readingAttachments)} className="mb-1" />
		{/* [&>*:last-child]:mb-0 (owner round, 2026-10-07): on ask cards the
		    thinking row is the last child — its my-3 stacked with the card's
		    p-4 into a 28px void below (12px above); the card's own padding is
		    the bottom rhythm when a row ends the card. */}
		<div
			className="rounded-xl border bg-card p-4 text-card-foreground [&>*:last-child]:mb-0"
			data-testid="answered-card"
		>
			<div className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				{/* The tool's OWN name first (owner 2026-10-09): probe-phase
			    cards label Probe/Recall — the phase boundary visible in the
			    transcript. No `tool` on old records: kind labels as before. */}
				{answer.tool === "probe"
					? "Probe"
					: answer.tool === "recall"
						? "Recall"
						: isExercise
							? "Exercise"
							: isQuiz
								? answer.questionType === "predict"
									? "Prediction"
									: "Check"
									: isExplain
										? "Explain"
											: "Question"}
				{isExercise &&
					(answer.dontKnow ? (
						<span className="rounded bg-muted px-1.5 py-0.5">didn't know</span>
					) : answer.gaveUp ? (
						<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">gave up</span>
					) : exOutcome === "correct" ? (
						<span className="rounded bg-success/15 px-1.5 py-0.5 text-success">correct</span>
					) : exOutcome === "partly" ? (
						<span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning">partly correct</span>
					) : exOutcome === "wrong" ? (
						<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">incorrect</span>
					) : null)}
				{isQuiz &&
					(answer.dontKnow ? (
						<span className="rounded bg-muted px-1.5 py-0.5">didn't know</span>
					) : answer.correct ? (
						<span className="rounded bg-success/15 px-1.5 py-0.5 text-success">correct</span>
					) : (
						<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">incorrect</span>
					))}
			</div>
			<div className="mb-3 font-medium">
				<ToolContentResponse>{answer.questionText}</ToolContentResponse>
			</div>
			{parsedDetails && (
				// The details line, same paint as the pending dock (owner,
				// 2026-10-12): full markdown, LaTeX included.
				<div className="mb-3 text-sm text-muted-foreground">
					<ToolContentResponse>{parsedDetails}</ToolContentResponse>
				</div>
			)}

			{isExercise && (
				<div data-testid="answered-exercise">
					{exWidget && (
						<ExerciseWidget
							format={exWidget.format}
							spec={exWidget.spec}
							toolCallId="answered"
							value={answer.response ?? emptyResponse(exWidget.format, exWidget.spec)}
							onChange={() => {}}
							review={answer.verdict}
							marksOnly={held}
							readOnly
						/>
					)}
					<div className="mt-1 text-xs text-muted-foreground" data-testid="exercise-summary">
						{[
							answer.verdict?.summary,
							answer.attempts ? `${answer.attempts} ${answer.attempts === 1 ? "attempt" : "attempts"}` : undefined,
							answer.hintsUsed ? `${answer.hintsUsed} ${answer.hintsUsed === 1 ? "hint" : "hints"}` : undefined,
						]
							.filter(Boolean)
							.join(" · ")}
					</div>
					{exExplanation && !held && (
						<div className="mt-2 rounded-lg bg-muted py-2 text-sm text-muted-foreground" data-testid="exercise-explanation">
							<span className="font-medium text-foreground">Why: </span>
							<ToolContentResponse className="inline [&>p:first-child]:inline [&>p:first-child]:m-0">
								{exExplanation as string}
							</ToolContentResponse>
						</div>
					)}
				</div>
			)}

			{((answer.options?.length ?? 0) > 0 || answer.other) && (
				<div className="flex flex-col gap-1.5 text-sm">
					{answer.options?.map((opt) => {
						const sel = selectedIdx.has(opt.index);
						const key = isQuiz && correctIdx.has(opt.index) && (sel || !held);
						return (
							<div
								key={opt.index}
								className={cn(
									"flex items-center gap-2 rounded-lg border px-3 py-1.5",
									sel && key && "border-success/60 bg-success/10",
									sel && !key && isQuiz && "border-error/60 bg-error/10",
									sel && !isQuiz && "border-primary bg-accent",
									!sel && key && "border-success/40",
								)}
							>
								{isQuiz && (
									// Zapf-Dingbats-derived SVG outlines — the exact LaTeX \ding{51}/
									// \ding{55} hand-drawn shapes (owner, round 6); see ui/glyph-mark.
									<span
										aria-hidden
										data-mark={sel && key ? "check" : sel && !key ? "x" : !sel && key ? "check" : undefined}
										className={cn(
											"flex shrink-0 items-center",
											sel && key && "text-success",
											sel && !key && "text-error",
											!sel && key && "text-success",
										)}
									>
										{/* Owner round 8: a touch smaller than the text (size-4→size-3.5,
											   ≈14px vs the 16px row) while centered. */}
										{(key || sel) && <GlyphMark kind={key ? "check" : "x"} className="size-3.5" />}
									</span>
								)}
								<span className={cn(!sel && "text-muted-foreground")}>
									<ToolContentResponse>{opt.label}</ToolContentResponse>
									{descByIndex.get(opt.index) && (
										// Ask-option subtext (owner, 2026-10-12): same markdown path
										// as the pending dock — LaTeX included. Quiz options carry
										// none (owner ruling 2026-09-26); the map stays empty for them.
										<ToolContentResponse className="lh-prose block text-xs text-muted-foreground">
											{descByIndex.get(opt.index)}
										</ToolContentResponse>
									)}
								</span>
							</div>
						);
					})}
					{/* The learner's own typed option is an OPTION — same container,
					    same selected styling as its siblings, not a loose quote
					    floating outside the list. Quotes keep the learner's words. */}
					{answer.other && (
						<div
							data-testid="answered-other"
							className="flex items-center gap-2 rounded-lg border border-primary bg-accent px-3 py-1.5"
						>
							<span>“{answer.other}”</span>
						</div>
					)}
				</div>
			)}

			{answer.text && <div className="lh-prose mt-2 whitespace-pre-wrap">“{answer.text}”</div>}

			{/* The confidence record (owner round 6): the slider's rail, disc
			    removed — the missing handle itself says "this is a record, not a
			    control". Same paint, same ticks, same ramp, same % read-out as the
			    live dock. Quiz answers only, and only when a confidence exists:
			    "I don't know" sent none (its slider was grayed out), explain and
			    ask never had one, and records from before the feature carry no
			    field — nothing to show, nothing rendered. */}
			{(isQuiz || isExercise) && answer.confidence != null && (
				<div className="mt-3 flex items-center gap-3" data-testid="answered-confidence">
					<ConfidenceRail value={answer.confidence} className="min-w-0 flex-1" />
					<span className="w-9 shrink-0 text-right font-mono text-sm tabular-nums text-muted-foreground">
						{answer.confidence}%
					</span>
				</div>
			)}
			{answer.dontKnow && (isQuiz || isExercise) && (
				<div className="mt-2 text-sm text-muted-foreground">Answered “I don't know”.</div>
			)}

			{(answer.thinking ?? answer.note) && (
				/* The SAME unified row (owner round, 2026-10-05): the quiz answer's
				    thinking is the identical collapsible ThinkingBlock — one
				    geometry, but NO band on the card (owner round five, 2026-10-07:
				    the accent lift read too light); rail only, heights identical. */
				<ThinkingBlock
					testId="your-thinking"
					label="YOUR THINKING"
					text={answer.thinking ?? answer.note ?? ""}
					inCard
				/>
			)}
			<SentAttachments refs={readAttachmentRefs(answer.attachments)} className="mb-2" />

			{/* px-3→removed: card p-4 + box px-3 double-inset sat the "Why" label deeper
			    than the option box edges (owner, round 3). Sides flush with everything
			    else; py-2 stays for vertical air. */}
			{isQuiz && answer.explanation && !held && (
				/* The TUCKED explanation — ALL questions (owner, 2026-10-07): the
				   verdict shows, the explanation sits behind the Why toggle —
				   viewable, never center stage, unless Appearance → Start
				   expanded opens it; Mod+Y opens or closes every Why. Identical
				   to the prediction pattern it generalizes (owner, 2026-10-03). */
				<div className="mt-2" data-testid="tucked-explanation">
					<button
						type="button"
						onClick={() => setWhyOpen((v) => !v)}
						className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					>
						{whyOpen ? "Hide why" : "Why"}
					</button>
					{whyOpen && (
						<div className="mt-1.5 rounded-lg bg-muted py-2 text-sm text-foreground-50">
							<span className="font-medium text-muted-foreground">Why: </span>
							{/* Keep the first paragraph beside the label, not every paragraph:
							   later paragraphs must retain their recovered document structure. */}
							<ToolContentResponse className="inline [&>p:first-child]:inline [&>p:first-child]:m-0">{answer.explanation}</ToolContentResponse>
						</div>
					)}
				</div>
			)}

			{/* The explain reveal: the committed answer, one field with its
			    reasoning inside; no verdict, the model's next reply IS the grading. */}
			{isExplain && answer.committed && !held && (
				<div className="mt-3 rounded-lg bg-muted py-2 text-sm text-muted-foreground">
					<span className="font-medium text-foreground">The answer: </span>
					<ToolContentResponse className="inline [&>p:first-child]:inline [&>p:first-child]:m-0">{answer.committed}</ToolContentResponse>
				</div>
			)}
			{held && (
				<ShowAnswerButton
					onShow={() => {
						setAsked(true);
						setWhyOpen(true);
					}}
				/>
			)}
		</div>
		</>
	);
}
