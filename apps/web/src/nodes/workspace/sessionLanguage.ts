import { normalizeAgentLanguage, type SessionEntryRecord } from "../contract";

export const COMPOSER_LANGUAGE_PRESETS = ["简体中文", "繁體中文", "English", "日本語", "한국어"] as const;

export interface SessionLanguageState {
	/** Session's pinned default response language (`undefined` if unpinned or pinned to Auto/none). */
	base?: string;
	/** Currently active response language (`undefined` = Auto / follow prompt). */
	active?: string;
	/** Whether the branch has already written a language pin entry. */
	pinned: boolean;
	/** Whether `active` overrides the session's pinned `base` (case-insensitively). */
	switched: boolean;
}

const sameLanguage = (a: string | undefined, b: string | undefined): boolean =>
	a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * Derives the current branch's language state from persisted `customType: "language"` session entries,
 * mirroring `readBranch` in `packages/agent-modules/language/index.ts`.
 */
export function resolveSessionLanguage(
	entries: readonly SessionEntryRecord[] | undefined,
	fallbackDefault?: string,
): SessionLanguageState {
	let pinned = false;
	let base: string | undefined;
	let latestActive: string | null | undefined;

	if (entries) {
		for (const entry of entries) {
			if (!entry || entry.type !== "custom" || entry.customType !== "language") continue;
			const raw = entry.data;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const data = raw as Record<string, unknown>;
			if ("base" in data) {
				pinned = true;
				base = normalizeAgentLanguage(data.base) ?? normalizeAgentLanguage(data.fallback);
			} else if ("active" in data) {
				latestActive = data.active === null ? null : normalizeAgentLanguage(data.active);
			}
		}
	}

	const fallback = normalizeAgentLanguage(fallbackDefault);
	const active =
		latestActive !== undefined
			? (latestActive ?? (pinned ? base : fallback))
			: pinned
				? base
				: fallback;

	const effectiveBase = pinned ? base : fallback;
	const switched = active !== undefined && !sameLanguage(active, effectiveBase);

	return {
		...(base ? { base } : {}),
		...(active ? { active } : {}),
		pinned,
		switched,
	};
}

/** Builds the `/language ...` slash command for switching a live session's response language. */
export function buildLanguageSwitchCommand(
	target: string | undefined,
	current: Pick<SessionLanguageState, "base" | "active" | "pinned" | "switched">,
): string | undefined {
	const normalized = normalizeAgentLanguage(target);
	if (!normalized) {
		// Reset to session default (or Auto if session default is none).
		return current.switched ? "/language reset" : undefined;
	}
	if (sameLanguage(normalized, current.active)) return undefined;
	if (current.pinned && sameLanguage(normalized, current.base)) {
		return current.switched ? "/language reset" : undefined;
	}
	return `/language ${normalized}`;
}
