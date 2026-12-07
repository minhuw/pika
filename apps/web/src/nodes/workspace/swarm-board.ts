import { sanitize, type AgentAttachEntry } from "../contract";

export type WorkspaceSwarmCardStatus = "todo" | "doing" | "blocked" | "done" | "failed" | "dropped";

const VALID_STATUSES: ReadonlySet<string> = new Set(["todo", "doing", "blocked", "done", "failed", "dropped"]);

const STATUS_PRIORITY: Readonly<Record<WorkspaceSwarmCardStatus, number>> = {
	blocked: 0,
	doing: 1,
	todo: 2,
	failed: 3,
	done: 4,
	dropped: 5,
};

export interface WorkspaceSwarmCard {
	id: string;
	title: string;
	status: WorkspaceSwarmCardStatus;
	agentId?: string;
	agent?: string;
	note?: string;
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseTimestamp(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
	if (typeof value === "string" && value.trim().length > 0) {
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
		const id = typeof card.id === "string" && card.id.trim() ? sanitize(card.id).trim() : `c${i + 1}`;
		if (seen.has(id)) continue;
		seen.add(id);
		const title = typeof card.title === "string" ? sanitize(card.title).trim() : "";
		if (!title) continue;
		const rawStatus = typeof card.status === "string" ? card.status.trim().toLowerCase() : "todo";
		const status: WorkspaceSwarmCardStatus = VALID_STATUSES.has(rawStatus)
			? (rawStatus as WorkspaceSwarmCardStatus)
			: "todo";
		const agent = typeof card.agent === "string" && sanitize(card.agent).trim() ? sanitize(card.agent).trim() : undefined;
		const agentId = typeof card.agentId === "string" && sanitize(card.agentId).trim() ? sanitize(card.agentId).trim() : undefined;
		const note = typeof card.note === "string" && sanitize(card.note).trim() ? sanitize(card.note).trim() : undefined;
		const updatedAt = parseTimestamp(card.updatedAt);
		cards.push({
			id,
			title,
			status,
			...(agent ? { agent } : {}),
			...(agentId ? { agentId } : {}),
			...(note ? { note } : {}),
			...(updatedAt !== undefined ? { updatedAt } : {}),
		});
	}

	cards.sort((a, b) => {
		const priDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
		if (priDiff !== 0) return priDiff;
		const timeDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
		if (timeDiff !== 0) return timeDiff;
		return a.id.localeCompare(b.id);
	});

	const sessionId = typeof source.sessionId === "string" && source.sessionId.trim() ? sanitize(source.sessionId).trim() : undefined;
	const updatedAt = parseTimestamp(source.updatedAt);
	return {
		...(sessionId ? { sessionId } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		cards,
	};
}

/** Counts cards by status for compact ModeStatusPill chips, Inspector badges, and top-strip alert dots. */
export function summarizeSwarmBoard(raw: unknown): SwarmBoardSummary {
	const board = parseSwarmBoard(raw);
	let blocked = 0;
	let doing = 0;
	let todo = 0;
	let done = 0;
	let failed = 0;
	let dropped = 0;
	for (const card of board.cards) {
		switch (card.status) {
			case "blocked":
				blocked++;
				break;
			case "doing":
				doing++;
				break;
			case "todo":
				todo++;
				break;
			case "done":
				done++;
				break;
			case "failed":
				failed++;
				break;
			case "dropped":
				dropped++;
				break;
		}
	}
	return {
		total: board.cards.length,
		blocked,
		doing,
		todo,
		done,
		failed,
		dropped,
		active: blocked + doing + todo,
		settled: done + failed + dropped,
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
