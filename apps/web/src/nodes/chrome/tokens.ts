import type { Theme } from "../../lib/theme";

/**
 * Workspace display name (`docs/specs/DESIGN.workspace.md`). Its scoped chrome rules live in `workspace.css` under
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
	light: { ground: "#ffffff", chrome: "#eeeeec", line: "#e6e5e1", ink: "#111110", ink2: "#575753", accent: "#111110" },
	dark: { ground: "#111110", chrome: "#0b0b0a", line: "#262624", ink: "#f2f2ee", ink2: "#9a9a94", accent: "#fafafa" },
} as const satisfies Record<Theme, Record<string, string>>;

/** `hex` over `base` at `alpha`, as `#rrggbb`: the terminal's search decorations accept no transparency. */
export function blend(hex: string, base: string, alpha: number): string {
	const channel = (value: string, at: number) => parseInt(value.slice(at, at + 2), 16);
	return `#${[1, 3, 5]
		.map((at) => Math.round(channel(hex, at) * alpha + channel(base, at) * (1 - alpha)))
		.map((value) => value.toString(16).padStart(2, "0"))
		.join("")}`;
}
