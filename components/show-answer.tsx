"use client";

/**
 * A solution stays HELD until the learner's answer is right or the learner asks
 * for it here. Opening it is a view state of this card, never stored.
 */
export function ShowAnswerButton({ onShow }: { onShow: () => void }) {
	return (
		<button
			type="button"
			data-testid="show-answer"
			onClick={onShow}
			className="mt-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground pointer-coarse:min-h-11"
		>
			Show answer
		</button>
	);
}
