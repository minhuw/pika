import { fuzzyScore } from "../fuzzy";

/** One indexed row of the global Command Palette: a jump target or a quick action. */
export interface CommandPaletteItem {
	/** Stable row id (`agent:<key>`, `theme:dark`, …). */
	id: string;
	/** Section heading the row groups under, in display order. */
	group: string;
	/** Primary line: the thing's own name. */
	title: string;
	/** Quiet context line: node, project, role, or status words. */
	subtitle?: string;
	/** Right-aligned hint (a shortcut chord or a one-word category). */
	hint?: string;
	/** Status tone for the leading dot; absent means no dot. */
	tone?: "neutral" | "blue" | "green" | "yellow" | "red";
	/** Accessible status words for the dot (colour never stands alone). */
	statusLabel?: string;
	/** Performs the jump or action. */
	run: () => void;
}

export const GROUP_ACTIONS = "Actions";
export const GROUP_AGENTS = "Agents";
export const GROUP_CONVERSATIONS = "Conversations";
export const GROUP_BOTS = "Bots";
export const GROUP_DOCUMENTS = "Documents";
export const GROUP_ROOMS = "Chatrooms";
export const GROUP_NODES = "Fleet Nodes";
export const GROUP_SETTINGS = "Settings";

/** Display order of the sections; an empty query shows them in this order. */
export const GROUP_ORDER: readonly string[] = [
	GROUP_ACTIONS,
	GROUP_AGENTS,
	GROUP_CONVERSATIONS,
	GROUP_BOTS,
	GROUP_DOCUMENTS,
	GROUP_ROOMS,
	GROUP_NODES,
	GROUP_SETTINGS,
];

const GROUP_RANK = new Map(GROUP_ORDER.map((group, index) => [group, index]));

/** Lower score ranks first: a title-prefix hit beats a title hit beats a subtitle hit. */
function matchScore(query: string, item: CommandPaletteItem): number | undefined {
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return 0;
	const title = item.title.toLowerCase();
	const haystack = `${title} ${item.subtitle ?? ""} ${item.hint ?? ""}`.toLowerCase();
	let score = 0;
	for (const token of tokens) {
		if (title.startsWith(token)) {
			score -= 30;
			continue;
		}
		const fuzzy = fuzzyScore(token, title);
		if (fuzzy !== undefined) {
			score += fuzzy;
			continue;
		}
		if (!haystack.includes(token)) return undefined;
		score += 40;
	}
	return score;
}

/**
 * Filters `items` by a case-insensitive multi-token query (Chinese included: a token matches as a
 * substring of the title or subtitle, or fuzzily against the title), ranks title matches above
 * subtitle matches, groups by section in `GROUP_ORDER`, and caps each section's rows so one large
 * section cannot bury the rest. An empty query returns every item grouped, in input order.
 */
export function filterCommandPaletteItems(
	items: readonly CommandPaletteItem[],
	query: string,
	limitPerGroup = 8,
): Array<{ group: string; items: CommandPaletteItem[] }> {
	const scored: Array<{ item: CommandPaletteItem; score: number; order: number }> = [];
	for (const [order, item] of items.entries()) {
		const score = matchScore(query, item);
		if (score !== undefined) scored.push({ item, score, order });
	}
	scored.sort(
		(a, b) =>
			(GROUP_RANK.get(a.item.group) ?? GROUP_ORDER.length) - (GROUP_RANK.get(b.item.group) ?? GROUP_ORDER.length) ||
			a.score - b.score ||
			a.order - b.order,
	);
	const groups = new Map<string, CommandPaletteItem[]>();
	for (const { item } of scored) {
		const list = groups.get(item.group) ?? [];
		if (list.length < limitPerGroup) list.push(item);
		groups.set(item.group, list);
	}
	return GROUP_ORDER.filter((group) => groups.has(group)).map((group) => ({
		group,
		items: groups.get(group) as CommandPaletteItem[],
	}));
}
