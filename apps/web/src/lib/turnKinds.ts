import type { GlyphName } from "../components/glyphs";

/** The categorical palette: every family has a `--color-k-<family>` theme token. */
export type Family = "user" | "llm" | "shell" | "read" | "write" | "other" | "agent" | "compaction";

export const FAMILIES: Family[] = ["user", "llm", "shell", "read", "write", "other", "agent", "compaction"];

export const FAMILY_LABELS: Record<Family, string> = {
	user: "Prompt",
	llm: "Model call",
	shell: "Shell",
	read: "Read & search",
	write: "Write",
	other: "Other tool",
	agent: "Subagent",
	compaction: "Compaction",
};

/** The glyph in each family's round bullet, as on a subway route sign; records may show a more specific one. */
export const FAMILY_GLYPHS: Record<Family, GlyphName> = {
	user: "prompt",
	llm: "model",
	shell: "shell",
	read: "read",
	write: "edit",
	other: "tool",
	agent: "agent",
	compaction: "compaction",
};

/** A kind's line colour as a CSS value, for drawing it where no utility class fits: tints, gradients, rules. */
export function familyColor(family: Family | "error"): string {
	return `var(--color-k-${family})`;
}

/** A kind's line colour mixed into the page, `percent` of it: the tint that fills tags and stations. */
export function familyTint(family: Family | "error", percent: number): string {
	return `color-mix(in srgb, ${familyColor(family)} ${percent}%, var(--color-page))`;
}

/**
 * Utility classes per family; written out in full so Tailwind sees them. `badge` is the bullet: the line colour with
 * its letter colour. `text` stays neutral, since several line colours are too light to set text in.
 */
export const FAMILY_CLASSES: Record<Family, { text: string; badge: string; bar: string; rail: string; dot: string }> = {
	user: { text: "text-muted", badge: "bg-k-user text-k-user-ink", bar: "bg-k-user", rail: "before:bg-k-user", dot: "bg-k-user" },
	llm: { text: "text-muted", badge: "bg-k-llm text-k-llm-ink", bar: "bg-k-llm", rail: "before:bg-k-llm", dot: "bg-k-llm" },
	shell: { text: "text-muted", badge: "bg-k-shell text-k-shell-ink", bar: "bg-k-shell", rail: "before:bg-k-shell", dot: "bg-k-shell" },
	read: { text: "text-muted", badge: "bg-k-read text-k-read-ink", bar: "bg-k-read", rail: "before:bg-k-read", dot: "bg-k-read" },
	write: { text: "text-muted", badge: "bg-k-write text-k-write-ink", bar: "bg-k-write", rail: "before:bg-k-write", dot: "bg-k-write" },
	other: { text: "text-muted", badge: "bg-k-other text-k-other-ink", bar: "bg-k-other", rail: "before:bg-k-other", dot: "bg-k-other" },
	agent: { text: "text-muted", badge: "bg-k-agent text-k-agent-ink", bar: "bg-k-agent", rail: "before:bg-k-agent", dot: "bg-k-agent" },
	compaction: {
		text: "text-muted",
		badge: "bg-k-compaction text-k-compaction-ink",
		bar: "bg-k-compaction",
		rail: "before:bg-k-compaction",
		dot: "bg-k-compaction",
	},
};
