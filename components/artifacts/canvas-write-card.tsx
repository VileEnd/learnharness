"use client";

import { ChevronRightIcon } from "lucide-react";
import { canvasWriteText, type ArtifactPartProps } from "@/src/core";
import { ToolContentResponse } from "@/components/ai-elements/message";

/**
 * The quiet record of a `canvas_write` call: one line that opens to what was written, so a block he deleted from
 * the canvas can be read again. Only a call that went through is on the canvas; anything else renders nothing.
 */
export function CanvasWriteCard({ part }: ArtifactPartProps) {
	const text = part.state === "output-available" ? canvasWriteText(part.input) : undefined;
	if (!text) return null;
	return (
		<details data-testid="canvas-write-card" className="group my-1 rounded-lg border bg-card px-3 py-2 text-sm">
			<summary className="flex cursor-pointer select-none list-none items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground [&::-webkit-details-marker]:hidden">
				<ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />
				Written on your canvas
			</summary>
			<div className="mt-2">
				<ToolContentResponse>{text}</ToolContentResponse>
			</div>
		</details>
	);
}
