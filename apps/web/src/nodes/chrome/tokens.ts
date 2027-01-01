import type { Theme } from "../../lib/theme";

/**
 * Workspace display name (`docs/specs/DESIGN_SYSTEM.md`). Its scoped chrome rules live in `workspace.css` under
 * `[data-workspace]`, sharing the unified palette tokens in `styles.css`.
 */
export const WORKSPACE = "Workspace";

/** The root element's attribute: everything inside it takes Workspace chrome overrides. */
export const WORKSPACE_ROOT = { "data-workspace": "" } as const;

/**
 * The tokens the terminal and Monaco take as literals, mirrored from `styles.css` (a test compares the two). Only
 * what a canvas or a Monaco theme needs is here; the page reads CSS variables.
 */
export const WORKSPACE_TOKENS = {
	light: { ground: "#fbf8f3", chrome: "#f5f1ea", line: "#e9e4da", ink: "#181816", subtle: "#67645e", accent: "#111110", focus: "#2563eb" },
	dark: { ground: "#1a1917", chrome: "#141312", line: "#2e2c28", ink: "#eeeeea", subtle: "#9d9b94", accent: "#fafafa", focus: "#60a5fa" },
} as const satisfies Record<Theme, Record<string, string>>;

/** The ground of selected text as a literal: `--selection` of `styles.css` over the page. */
export const selectionGround = (theme: Theme): string =>
	blend(WORKSPACE_TOKENS[theme].focus, WORKSPACE_TOKENS[theme].ground, theme === "dark" ? 0.22 : 0.14);

/** The ground of the other search hits as a literal: `--color-blue-soft` of `styles.css` over the page. */
export const searchGround = (theme: Theme): string =>
	blend(WORKSPACE_TOKENS[theme].focus, WORKSPACE_TOKENS[theme].ground, theme === "dark" ? 0.14 : 0.09);

/** `hex` over `base` at `alpha`, as `#rrggbb`: the terminal's search decorations accept no transparency. */
export function blend(hex: string, base: string, alpha: number): string {
	const channel = (value: string, at: number) => parseInt(value.slice(at, at + 2), 16);
	return `#${[1, 3, 5]
		.map((at) => Math.round(channel(hex, at) * alpha + channel(base, at) * (1 - alpha)))
		.map((value) => value.toString(16).padStart(2, "0"))
		.join("")}`;
}
