// Color helpers for the canvas views (canvas wants hex, not oklch).

/** Resolve a CSS variable's colour (oklch in this app) to #rrggbb via the canvas. */
export function cssColorToHex(css: string): string {
	const canvas = document.createElement("canvas");
	canvas.width = 1;
	canvas.height = 1;
	const ctx = canvas.getContext("2d");
	if (!ctx) return "#888888";
	ctx.fillStyle = css;
	ctx.fillRect(0, 0, 1, 1);
	const { data } = ctx.getImageData(0, 0, 1, 1);
	return `#${[data[0]!, data[1]!, data[2]!]
		.map((v) => v.toString(16).padStart(2, "0"))
		.join("")}`;
}

/** A cached token resolver: each CSS variable is converted once per theme
 *  (the canvas round trip is the slow part, and the graph asks for the same
 *  few tokens once per node). The theme is the variable's own value: a theme
 *  change changes the value, which misses the cache and converts afresh.
 *  Exported for tests; the app uses `tokenHex`. */
export function createTokenHex(
	readVar: (cssVar: string) => string,
	toHex: (css: string) => string,
): (cssVar: string) => string {
	const cache = new Map<string, { value: string; hex: string }>();
	return (cssVar) => {
		const value = readVar(cssVar).trim();
		if (!value) return "#888888";
		const hit = cache.get(cssVar);
		if (hit && hit.value === value) return hit.hex;
		const hex = toHex(value);
		cache.set(cssVar, { value, hex });
		return hex;
	};
}

/** The theme token `--name` as #rrggbb. */
export const tokenHex = createTokenHex(
	(cssVar) => getComputedStyle(document.documentElement).getPropertyValue(cssVar),
	cssColorToHex,
);
