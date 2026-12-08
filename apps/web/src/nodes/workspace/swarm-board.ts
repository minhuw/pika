import { sanitize, type AgentAttachEntry } from "../contract";

export type WorkspaceSwarmCardStatus = "todo" | "doing" | "blocked" | "done" | "failed" | "dropped";

const STATUS_PRIORITY: Readonly<Record<WorkspaceSwarmCardStatus, number>> = { blocked: 0, doing: 1, todo: 2, failed: 3, done: 4, dropped: 5 };

export interface WorkspaceSwarmCard {
	id: string;
	title: string;
	status: WorkspaceSwarmCardStatus;
	workerId?: string;
	agentId?: string;
	agent?: string;
	note?: string;
	createdBy?: string;
	updatedBy?: string;
	createdAt?: number;
	updatedAt?: number;
}

export interface WorkspaceSwarmBoard {
	sessionId?: string;
	updatedAt?: number;
	cards: WorkspaceSwarmCard[];
}

export interface SwarmBoardSummary {
	total: number;
	blocked: number;
	doing: number;
	todo: number;
	done: number;
	failed: number;
	dropped: number;
	active: number;
	settled: number;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const cleanSanitized = (value: unknown): string | undefined => {
	const cleaned = typeof value === "string" ? sanitize(value).trim() : "";
	return cleaned || undefined;
};

function parseTimestamp(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
	}
	return undefined;
}

/** Normalizes a raw `swarm-board` JSONL payload or live `swarm_board` event into sorted cards. */
export function parseSwarmBoard(raw: unknown): WorkspaceSwarmBoard {
	const rec = asRecord(raw);
	if (!rec) return { cards: [] };
	const source = asRecord(rec.board) ?? rec;
	const rawCards = Array.isArray(source.cards) ? source.cards : [];
	const cards: WorkspaceSwarmCard[] = [];
	const seen = new Set<string>();

	for (let i = 0; i < rawCards.length; i++) {
		const card = asRecord(rawCards[i]);
		if (!card) continue;
		const id = (typeof card.id === "string" && card.id.trim() ? sanitize(card.id).trim() : undefined) ?? `c${i + 1}`;
		if (seen.has(id)) continue;
		seen.add(id);
		const title = cleanSanitized(card.title);
		if (!title) continue;
		const rawStatus = typeof card.status === "string" ? card.status.trim().toLowerCase() : "todo";
		const status: WorkspaceSwarmCardStatus = rawStatus in STATUS_PRIORITY ? (rawStatus as WorkspaceSwarmCardStatus) : "todo";
		const agent = cleanSanitized(card.agent);
		const workerId = cleanSanitized(card.workerId) ?? cleanSanitized(card.agentId);
		const agentId = cleanSanitized(card.agentId);
		const note = cleanSanitized(card.note);
		const createdBy = cleanSanitized(card.createdBy);
		const updatedBy = cleanSanitized(card.updatedBy);
		const createdAt = parseTimestamp(card.createdAt);
		const updatedAt = parseTimestamp(card.updatedAt);
		cards.push({
			id,
			title,
			status,
			...(workerId ? { workerId } : {}),
			...(agent ? { agent } : {}),
			...(agentId ? { agentId } : {}),
			...(note ? { note } : {}),
			...(createdBy ? { createdBy } : {}),
			...(updatedBy ? { updatedBy } : {}),
			...(createdAt !== undefined ? { createdAt } : {}),
			...(updatedAt !== undefined ? { updatedAt } : {}),
		});
	}

	cards.sort((a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
	const sessionId = typeof source.sessionId === "string" && source.sessionId.trim() ? sanitize(source.sessionId).trim() : undefined;
	const updatedAt = parseTimestamp(source.updatedAt);
	return { ...(sessionId ? { sessionId } : {}), ...(updatedAt !== undefined ? { updatedAt } : {}), cards };
}

/** Counts cards by status for compact ModeStatusPill chips, Inspector badges, and top-strip alert dots. */
export function summarizeSwarmBoard(raw: unknown): SwarmBoardSummary {
	const { cards } = parseSwarmBoard(raw);
	const counts: Record<WorkspaceSwarmCardStatus, number> = { blocked: 0, doing: 0, todo: 0, done: 0, failed: 0, dropped: 0 };
	for (const card of cards) counts[card.status]++;
	return {
		total: cards.length,
		...counts,
		active: counts.blocked + counts.doing + counts.todo,
		settled: counts.done + counts.failed + counts.dropped,
	};
}

/** Extracts the latest persisted `customType: "swarm-board"` snapshot from session entries. */
export function latestSwarmBoardFromEntries(entries: readonly AgentAttachEntry[]): Record<string, unknown> | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = asRecord(entries[i]);
		if (item?.type === "custom" && item.customType === "swarm-board") {
			const data = asRecord(item.data);
			if (data) return data;
		}
	}
	return undefined;
}

/**
 * Reads persisted branch swarm mode (`customType: "swarm"`), matching `delegation/swarm.ts` `active ?? base`.
 * Returns `undefined` when no persisted `swarm` custom entry exists in `entries`.
 */
export function persistedSwarmActiveFromEntries(entries: readonly AgentAttachEntry[]): boolean | undefined {
	let pin: boolean | undefined;
	let active: boolean | undefined;
	let found = false;
	for (const entry of entries) {
		const item = asRecord(entry);
		if (item?.type !== "custom" || item.customType !== "swarm") continue;
		const data = asRecord(item.data);
		if (!data) continue;
		found = true;
		if (typeof data.base === "boolean") pin = data.base;
		else if (typeof data.active === "boolean") active = data.active;
	}
	return found ? (active ?? pin) === true : undefined;
}
