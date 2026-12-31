/**
 * swarm/board.ts — Shared Swarm Kanban board (`board` tool) directly integrated with WorkerRuntime.
 *
 * - Top-level Agent (solo or Swarm/Foreman coordinator): `list | add | update | drop | prune` on its own session board;
 *   automatic worker-card creation runs only while Swarm/Foreman is active; `drop` stops the linked worker via `WorkerRuntime.stop`.
 * - Child worker: restricted `board` tool registered via `syncNamedChildSessionHook("swarm-board", ...)` ONLY when
 *   parent Swarm mode or board is active; allows `list`, `add` (todo only), and `update` (own card, doing/blocked + note).
 * - Persists `customType: "swarm-board"` for hibernated replay and publishes canonical board snapshots through
 *   `OrchestrationKernel` (`OrchestrationHostBridge`) for host UI and relay board sync.
 */
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentHostContext } from "../../../host-context.ts";
import type { OrchestrationKernel } from "../kernel.ts";
import { omitBlankOptionals } from "../optional-args.ts";
import {
	clip,
	collapseSpace,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
	type OrchestrationBoardCardStatus,
	SESSION_LINK_TYPE,
} from "../types.ts";

const ENTRY_TYPE = "swarm-board";
const SECTION_ENTRY_TYPE = "swarm-board-section";
const SECTION = "swarm-board";
const TOOL = "board";
const HOOK_NAME = "swarm-board";
const PERSIST_DELAY_MS = 100;
const COORDINATOR = "coordinator";
export const FOREMAN_REVIEW_NOTE = "Foreman worker awaiting coordinator review.";

export const MAX_TITLE_CHARS = 240;
export const MAX_NOTE_CHARS = 500;
export const MAX_CARDS = 200;
export const MAX_BYTES = 60 * 1024;

const STATUSES: readonly OrchestrationBoardCardStatus[] = ["doing", "blocked", "todo", "done", "failed", "dropped"];
const OPEN: readonly OrchestrationBoardCardStatus[] = ["doing", "blocked", "todo"];
const TERMINAL: readonly OrchestrationBoardCardStatus[] = ["done", "failed", "dropped"];

export interface StoredBoard extends OrchestrationBoard {
	sessionId: string;
	updatedAt: number;
	nextId: number;
}

interface SessionLink {
	kind?: string;
	parentSessionId?: string;
	agentId?: string;
	agentType?: string;
	description?: string;
	foremanArena?: boolean;
}

interface ChildRole {
	boardId: string;
	workerId: string;
	link: SessionLink;
}

interface BoardParams {
	action: string;
	id?: string;
	title?: string;
	status?: string;
	note?: string;
	workerId?: string;
	includeSettled?: boolean;
}

interface SwarmCoordinatorInstance {
	isActive(): boolean;
}

const boards = new Map<string, StoredBoard>();
const boardListeners = new Set<(board: StoredBoard) => void>();
const members = new Map<string, string>();
const coordinators = new Set<SwarmCoordinatorInstance>();
let coordinatorCache = new WeakMap<object, { sessionId: string; mode: string; value: boolean }>();
let boundKernel: OrchestrationKernel | undefined;
let boundHost: AgentHostContext | undefined;

function normalizeRestoredCards(rawCards: unknown, fallbackNow: number): OrchestrationBoardCard[] {
	if (!Array.isArray(rawCards)) return [];
	const out: OrchestrationBoardCard[] = [];
	for (const raw of rawCards) {
		if (!raw || typeof raw !== "object") continue;
		const r = raw as Record<string, unknown>;
		const id = typeof r.id === "string" ? r.id.trim() : "";
		const title = typeof r.title === "string" ? r.title.trim() : "";
		const status = typeof r.status === "string" && (STATUSES as readonly string[]).includes(r.status)
			? (r.status as OrchestrationBoardCardStatus)
			: "todo";
		if (!id || !title) continue;
		const workerId = typeof r.workerId === "string" && r.workerId.trim() ? r.workerId.trim() : undefined;
		out.push({
			id,
			title,
			status,
			...(workerId ? { workerId } : {}),
			...(typeof r.agent === "string" && r.agent ? { agent: r.agent } : {}),
			...(typeof r.note === "string" && r.note ? { note: r.note } : {}),
			createdBy: typeof r.createdBy === "string" ? r.createdBy : COORDINATOR,
			updatedBy: typeof r.updatedBy === "string" ? r.updatedBy : COORDINATOR,
			createdAt: typeof r.createdAt === "number" ? r.createdAt : fallbackNow,
			updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : fallbackNow,
		});
	}
	return out;
}

export function getBoard(sessionId: string): StoredBoard | undefined {
	return boards.get(sessionId);
}

export function subscribeBoards(listener: (board: StoredBoard) => void): () => void {
	boardListeners.add(listener);
	return () => {
		boardListeners.delete(listener);
	};
}

function publish(board: StoredBoard): void {
	boards.set(board.sessionId, board);
	boundKernel?.setBoard(board.sessionId, board);
	syncChildHook();
	for (const listener of [...boardListeners]) {
		try {
			listener(board);
		} catch {
			// Listener errors never break board mutations.
		}
	}
}

const nextTime = (board: StoredBoard | undefined) => Math.max(Date.now(), (board?.updatedAt ?? 0) + 1);
const maxCardNum = (cards: readonly OrchestrationBoardCard[]) =>
	Math.max(0, ...cards.map((c) => Number(/^c(\d+)$/.exec(c.id)?.[1] ?? 0)));
const initialNextId = (board: { nextId?: number; cards?: readonly OrchestrationBoardCard[] } | undefined) =>
	Math.max(board?.nextId ?? 1, maxCardNum(board?.cards ?? []) + 1);
const formatTitle = (text: string) => clip(collapseSpace(text), MAX_TITLE_CHARS);
const formatNote = (text?: string): string | undefined => {
	const t = text?.trim();
	return t ? clip(t, MAX_NOTE_CHARS) : undefined;
};
const hasReviewNote = (note?: string): boolean => note === FOREMAN_REVIEW_NOTE || note?.startsWith(`${FOREMAN_REVIEW_NOTE} `) === true;
const awaitingReview = (card: OrchestrationBoardCard): boolean => card.status === "todo" && Boolean(card.workerId) && hasReviewNote(card.note);

function withReviewNote(note?: string): string {
	if (!note) return FOREMAN_REVIEW_NOTE;
	return clip(hasReviewNote(note) ? note : `${FOREMAN_REVIEW_NOTE} ${note}`, MAX_NOTE_CHARS);
}

function clearReview(card: OrchestrationBoardCard): void {
	if (!awaitingReview(card)) return;
	const progress = card.note!.slice(FOREMAN_REVIEW_NOTE.length).trim();
	if (progress) card.note = progress;
	else delete card.note;
}
const serializedBytes = (sessionId: string, updatedAt: number, cards: OrchestrationBoardCard[]) =>
	Buffer.byteLength(JSON.stringify({ version: 1, sessionId, updatedAt, cards }), "utf8");

function trimBoard(sessionId: string, now: number, cards: OrchestrationBoardCard[]): void {
	while (cards.length > MAX_CARDS || serializedBytes(sessionId, now, cards) > MAX_BYTES) {
		let oldest = -1;
		for (let i = 0; i < cards.length; i++) {
			const updatedAt = cards[i]!.updatedAt ?? 0;
			const oldestAt = oldest >= 0 ? (cards[oldest]!.updatedAt ?? 0) : Infinity;
			if (TERMINAL.includes(cards[i]!.status) && (oldest < 0 || updatedAt < oldestAt)) oldest = i;
		}
		if (oldest < 0) break;
		cards.splice(oldest, 1);
	}
}

function mutate(
	sessionId: string,
	change: (cards: OrchestrationBoardCard[], now: number, allocateId: () => string) => void,
): StoredBoard {
	const current = boards.get(sessionId);
	const now = nextTime(current);
	const cards = (current?.cards ?? []).map((card) => ({ ...card }));
	let nextId = initialNextId(current);
	const allocateId = () => {
		const id = Math.max(nextId, maxCardNum(cards) + 1);
		nextId = id + 1;
		return `c${id}`;
	};
	change(cards, now, allocateId);
	nextId = Math.max(nextId, maxCardNum(cards) + 1);
	trimBoard(sessionId, now, cards);
	const board: StoredBoard = { version: 1, sessionId, updatedAt: now, cards, nextId };
	publish(board);
	return board;
}

function newCard(
	cards: OrchestrationBoardCard[],
	now: number,
	allocateId: () => string,
	fields: { title: string; status: OrchestrationBoardCardStatus; workerId?: string; agent?: string; note?: string; createdBy: string },
): OrchestrationBoardCard {
	const note = formatNote(fields.note);
	const card: OrchestrationBoardCard = {
		id: allocateId(),
		title: formatTitle(fields.title),
		status: fields.status,
		...(fields.workerId ? { workerId: fields.workerId } : {}),
		...(fields.agent ? { agent: fields.agent } : {}),
		...(note ? { note } : {}),
		createdBy: fields.createdBy,
		updatedBy: fields.createdBy,
		createdAt: now,
		updatedAt: now,
	};
	cards.push(card);
	return card;
}

function findCard(cards: OrchestrationBoardCard[], id: string): OrchestrationBoardCard {
	const card = cards.find((c) => c.id === id);
	if (!card) throw new Error(`No card ${id} on the swarm board.`);
	return card;
}

const cardLine = (card: OrchestrationBoardCard) => {
	const who = card.agent || card.workerId ? ` [${[card.agent, card.workerId].filter(Boolean).join(" ")}]` : "";
	return `- ${card.id}${who} ${card.title}${card.note ? ` — ${card.note}` : ""}`;
};

const formatGroups = (cards: readonly OrchestrationBoardCard[], statuses: readonly OrchestrationBoardCardStatus[]) =>
	statuses.flatMap((status) => {
		const group = cards.filter((c) => c.status === status);
		return group.length ? [`${status}:\n${group.map(cardLine).join("\n")}`] : [];
	});

export function formatBoard(board: OrchestrationBoard | undefined, statuses: readonly OrchestrationBoardCardStatus[] = STATUSES): string {
	const groups = formatGroups(board?.cards ?? [], statuses);
	return groups.length ? groups.join("\n") : "The swarm board has no cards.";
}

export function formatBoardCompact(board: OrchestrationBoard | undefined): string {
	const cards = board?.cards ?? [];
	if (!cards.length) return "The swarm board has no cards.";
	const open = formatGroups(cards, OPEN);
	const settled = TERMINAL.flatMap((s) => {
		const n = cards.filter((c) => c.status === s).length;
		return n ? [`${n} ${s}`] : [];
	});
	const tail = settled.length ? `settled: ${settled.join(", ")}` : "";
	if (!open.length) return tail ? `No open cards.\n${tail}` : "The swarm board has no cards.";
	return tail ? `${open.join("\n")}\n${tail}` : open.join("\n");
}

export function pruneSettled(sessionId: string): { removed: number; board: StoredBoard | undefined } {
	const current = boards.get(sessionId);
	if (!current) return { removed: 0, board: undefined };
	const removed = current.cards.filter((c) => TERMINAL.includes(c.status)).length;
	if (!removed) return { removed: 0, board: current };
	const board = mutate(sessionId, (cards) => {
		for (let i = cards.length - 1; i >= 0; i--) {
			if (TERMINAL.includes(cards[i]!.status)) cards.splice(i, 1);
		}
	});
	return { removed, board };
}

function lastCustomEntry(entries: readonly SessionEntry[], customType: string) {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type === "custom" && entry.customType === customType) return entry;
	}
	return undefined;
}

const sessionLink = (ctx: ExtensionContext): SessionLink | undefined => {
	const entry = lastCustomEntry(ctx.sessionManager.getEntries(), SESSION_LINK_TYPE);
	return entry ? ((entry.data ?? {}) as SessionLink) : undefined;
};

export function invalidateCoordinatorCache(ctx?: ExtensionContext): void {
	if (!ctx) {
		coordinatorCache = new WeakMap();
		return;
	}
	const sm = ctx.sessionManager as object | undefined;
	if (sm) coordinatorCache.delete(sm);
}

export const isCoordinator = (ctx: ExtensionContext): boolean => {
	const sm = ctx.sessionManager as object | undefined;
	if (!sm) return false;
	const sid = typeof ctx.sessionManager.getSessionId === "function" ? ctx.sessionManager.getSessionId() : "";
	const mode = ctx.mode;
	const cached = coordinatorCache.get(sm);
	if (cached && cached.sessionId === sid && cached.mode === mode) {
		return cached.value;
	}
	const value = (mode === "tui" || mode === "rpc") && sessionLink(ctx) === undefined;
	coordinatorCache.set(sm, { sessionId: sid, mode, value });
	return value;
};

export const isConversationEntry = (entry: SessionEntry): boolean =>
	entry.type === "message"
		? entry.message.role !== "system"
		: entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary";

function childRole(ctx: ExtensionContext): ChildRole | undefined {
	const link = sessionLink(ctx);
	if (link?.kind !== "subagent" || !link.agentId || !link.parentSessionId) return undefined;
	// Keep Foreman Arena candidates (and their descendants) completely isolated from the shared board.
	if (link.foremanArena === true || link.agentType === "foreman-arena") return undefined;
	const sessionId = ctx.sessionManager.getSessionId();
	const parent = link.parentSessionId;
	const boardId = members.get(sessionId) ?? (boards.has(parent) ? parent : members.get(parent));
	if (!boardId || !boards.has(boardId)) return undefined;
	members.set(sessionId, boardId);
	return { boardId, workerId: link.agentId, link };
}

const isStatus = (value: string): value is OrchestrationBoardCardStatus => (STATUSES as readonly string[]).includes(value);
const trimOpt = (value?: string) => value?.trim() || undefined;
const ownCard = (boardId: string, workerId: string) => boards.get(boardId)?.cards.find((c) => c.workerId === workerId);
const result = (text: string, board: StoredBoard | undefined) => ({ content: [{ type: "text" as const, text }], details: { board } });
const listText = (board: StoredBoard | undefined, includeSettled?: boolean) => (includeSettled ? formatBoard(board) : formatBoardCompact(board));
const compactResult = (line: string, board: StoredBoard | undefined) => result(`${line}\n${formatBoardCompact(board)}`, board);

function linkWorkerToCard(
	cards: OrchestrationBoardCard[],
	card: OrchestrationBoardCard,
	workerId: string,
	explicitStatus: boolean,
): void {
	const other = cards.find((c) => c.workerId === workerId && c.id !== card.id);
	if (other) {
		const review = other.status === "todo" && other.note === FOREMAN_REVIEW_NOTE;
		const auto =
			other.createdBy === COORDINATOR &&
			other.updatedBy === COORDINATOR &&
			(review || (!other.note && (other.status === "doing" || other.status === "done" || other.status === "failed")));
		if (!auto) throw new Error(`Worker ${workerId} is already on card ${other.id}.`);
		cards.splice(cards.indexOf(other), 1);
		if (!card.agent && other.agent) card.agent = other.agent;
		if (!explicitStatus && (card.status === "todo" || (review && card.status === "doing"))) card.status = other.status;
		if (review && card.status === "todo") card.note = withReviewNote(card.note);
	}
	card.workerId = workerId;
}

function coordinatorAction(kernel: OrchestrationKernel, sessionId: string, params: BoardParams) {
	switch (params.action) {
		case "list": {
			const board = boards.get(sessionId);
			return result(listText(board, params.includeSettled), board);
		}
		case "add": {
			const title = formatTitle(params.title ?? "");
			if (!title) throw new Error("board add requires a title.");
			const rawStatus = trimOpt(params.status);
			const status = rawStatus ?? "todo";
			if (!isStatus(status)) throw new Error(`Unknown status "${status}".`);
			const note = formatNote(params.note);
			const workerId = trimOpt(params.workerId);
			let id = "";
			const board = mutate(sessionId, (cards, now, allocateId) => {
				const card = newCard(cards, now, allocateId, { title, status, note, createdBy: COORDINATOR });
				if (workerId) linkWorkerToCard(cards, card, workerId, rawStatus !== undefined);
				id = card.id;
			});
			return compactResult(`Added ${id}.`, board);
		}
		case "update":
		case "drop": {
			const id = trimOpt(params.id);
			if (!id) throw new Error(`board ${params.action} requires a card id.`);
			const status = params.action === "drop" ? "dropped" : trimOpt(params.status);
			if (status !== undefined && !isStatus(status)) throw new Error(`Unknown status "${status}".`);
			const workerId = trimOpt(params.workerId);
			let droppedWorkerId: string | undefined;
			const board = mutate(sessionId, (cards, now) => {
				const card = findCard(cards, id);
				if ((status && status !== "todo") || (workerId && workerId !== card.workerId)) clearReview(card);
				if (status) card.status = status;
				if (workerId) linkWorkerToCard(cards, card, workerId, status !== undefined);
				if (params.action === "update" && params.title !== undefined) {
					const title = formatTitle(params.title);
					if (!title) throw new Error("A card's title cannot be empty.");
					card.title = title;
				}
				if (params.note !== undefined) {
					const note = formatNote(params.note);
					if (awaitingReview(card)) card.note = withReviewNote(note);
					else if (note) card.note = note;
					else delete card.note;
				}
				card.updatedBy = COORDINATOR;
				card.updatedAt = now;
				if (params.action === "drop") droppedWorkerId = card.workerId;
			});
			if (params.action === "drop" && droppedWorkerId) {
				const shared = board.cards.some((c) => c.id !== id && c.workerId === droppedWorkerId && OPEN.includes(c.status));
				if (!shared) {
					const stopped = kernel.runtime.stop(droppedWorkerId, `Card ${id} dropped on swarm board`);
					if (stopped.length > 0) {
						return compactResult(`Dropped ${id} (stopped worker ${droppedWorkerId}).`, board);
					}
				}
			}
			return compactResult(`${params.action === "drop" ? "Dropped" : "Updated"} ${id}.`, board);
		}
		case "prune": {
			const { removed, board } = pruneSettled(sessionId);
			return compactResult(removed ? `Pruned ${removed} settled card(s).` : "No settled cards to prune.", board);
		}
		default:
			throw new Error(`Unknown board action "${params.action}": use list, add, update, drop, or prune.`);
	}
}

function childAction({ boardId, workerId, link }: ChildRole, params: BoardParams) {
	switch (params.action) {
		case "list": {
			const board = boards.get(boardId);
			return result(`Your card: ${ownCard(boardId, workerId)?.id ?? "none yet"}.\n${listText(board, params.includeSettled)}`, board);
		}
		case "update": {
			const targetId = trimOpt(params.id);
			const status = trimOpt(params.status);
			if (status !== undefined && status !== "doing" && status !== "blocked") {
				throw new Error("A child worker can only set its own card status to doing or blocked; the coordinator settles cards.");
			}
			const note = formatNote(params.note);
			if (!note && !status) throw new Error("Child board update requires status (doing|blocked) and/or a note.");
			let updatedId = "";
			let finalStatus = "doing" as OrchestrationBoardCardStatus;
			const board = mutate(boardId, (cards, now, allocateId) => {
				let card = cards.find((c) => c.workerId === workerId);
				if (targetId && card && card.id !== targetId) {
					throw new Error(`Child worker ${workerId} can only update its own card (${card.id}), not ${targetId}.`);
				}
				if (targetId && !card) {
					const target = cards.find((c) => c.id === targetId);
					if (!target) throw new Error(`No card ${targetId} on the swarm board.`);
					if (target.workerId && target.workerId !== workerId) {
						throw new Error(`Card ${targetId} belongs to another worker (${target.workerId}).`);
					}
					throw new Error(`Card ${targetId} is not assigned to worker ${workerId}; only the coordinator can assign cards.`);
				}
				if (card?.status === "dropped") {
					throw new Error(`The coordinator dropped your card ${card.id}; stop and report back.`);
				}
				card ??= newCard(cards, now, allocateId, {
					title: formatTitle(link.description || link.agentType || workerId),
					status: "doing",
					workerId,
					agent: link.agentType,
					createdBy: workerId,
				});
				finalStatus = status ?? (TERMINAL.includes(card.status) || card.status === "todo" ? "doing" : card.status);
				card.status = finalStatus;
				if (note) card.note = note;
				card.updatedBy = workerId;
				card.updatedAt = now;
				updatedId = card.id;
			});
			boundKernel?.runtime.setWorkerBlocked(workerId, finalStatus === "blocked");
			return compactResult(`Updated ${updatedId}.`, board);
		}
		case "add": {
			const title = formatTitle(params.title ?? "");
			if (!title) throw new Error("board add requires a title.");
			const status = trimOpt(params.status);
			if (status !== undefined && status !== "todo") {
				throw new Error("A child worker can only add todo cards.");
			}
			const note = formatNote(params.note);
			let id = "";
			const board = mutate(boardId, (cards, now, allocateId) => {
				id = newCard(cards, now, allocateId, { title, status: "todo", note, createdBy: workerId }).id;
			});
			return compactResult(`Added ${id}.`, board);
		}
		default:
			throw new Error(`A child worker can only list, add todo cards, or update its own card; "${params.action}" is coordinator-only.`);
	}
}

const optStr = (description: string) => Type.Optional(Type.String({ description }));
const litUnion = <T extends string>(values: readonly T[]) => Type.Union(values.map((v) => Type.Literal(v)));
const includeSettledParam = Type.Optional(Type.Boolean({ description: "For list: include done, failed, and dropped cards." }));

const coordinatorBoardParameters = Type.Object({
	action: litUnion(["list", "add", "update", "drop", "prune"] as const),
	id: optStr("Card id (e.g. c1) for update or drop."),
	title: optStr("Card title."),
	status: Type.Optional(litUnion(STATUSES)),
	note: optStr("Progress or blocker note; empty string clears it."),
	workerId: optStr("Worker id to link to this card."),
	includeSettled: includeSettledParam,
});

const coordinatorBoardTool = (kernel: OrchestrationKernel) => ({
	name: TOOL,
	label: "Board",
	description:
		"Session Kanban board available to every top-level Agent (solo or Swarm/Foreman coordinator); in Swarm or Foreman mode, workers get cards linked directly by workerId. list shows open cards and settled summary; add creates a card (defaults to todo); update edits title/status/note/workerId; drop cancels a card and stops any linked worker; prune removes settled cards.",
	parameters: coordinatorBoardParameters,
	prepareArguments: (raw: unknown) => omitBlankOptionals(coordinatorBoardParameters, raw, { keepKeys: ["note"] }),
	execute: async (_id: string, params: BoardParams, _signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) => {
		const role = childRole(ctx);
		if (role) return childAction(role, params);
		if (isCoordinator(ctx)) return coordinatorAction(kernel, ctx.sessionManager.getSessionId(), params);
		throw new Error("This session has no swarm board.");
	},
});

const childBoardParameters = Type.Object({
	action: litUnion(["list", "add", "update"] as const),
	id: optStr("Optional own card id for update."),
	title: optStr("For add: follow-up card title."),
	status: Type.Optional(litUnion(["doing", "blocked"] as const)),
	note: optStr("Progress or blocker reason."),
	includeSettled: includeSettledParam,
});

const childBoardTool = {
	name: TOOL,
	label: "Swarm Board",
	description:
		"Swarm Kanban board shared with your coordinator and peer workers. list shows open cards; update posts progress or marks your own card doing/blocked with a note; add creates a todo card for follow-up work.",
	parameters: childBoardParameters,
	prepareArguments: (raw: unknown) => omitBlankOptionals(childBoardParameters, raw, { keepKeys: ["note"] }),
	execute: async (_id: string, params: BoardParams, _signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) => {
		const role = childRole(ctx);
		if (!role) throw new Error("This child session has no swarm board.");
		return childAction(role, params);
	},
};

const CHILD_SECTION =
	'You are one of several workers sharing a swarm board with your coordinator. Call `board` with action "list" before editing files another card may own; update your own card with progress or status "blocked" + note when you need the coordinator, and add "todo" cards for follow-up work instead of expanding scope.';

const childExtension: ExtensionFactory = (pi) => {
	let section: string | undefined;
	pi.on("session_start", async (_event, ctx) => {
		section = undefined;
		if (!childRole(ctx)) return;
		pi.registerTool(childBoardTool);
		const entries = ctx.sessionManager.getEntries();
		const fixed = entries.find((e) => e.type === "custom" && e.customType === SECTION_ENTRY_TYPE);
		if (fixed?.type === "custom") section = (fixed.data as { section?: string } | undefined)?.section;
		else if (!entries.some(isConversationEntry)) section = CHILD_SECTION;
	});
	pi.on("before_agent_start", async (event, ctx) => {
		if (section === undefined || !pi.getActiveTools().includes(TOOL)) return undefined;
		if (!ctx.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === SECTION_ENTRY_TYPE)) {
			pi.appendEntry(SECTION_ENTRY_TYPE, { section });
		}
		event.systemPromptOptions.sections[SECTION] = section;
		return undefined;
	});
};

const childHookEntry = { name: HOOK_NAME, extensionFactory: childExtension };

function syncChildHook(host: AgentHostContext | undefined = boundHost): void {
	const active = boards.size > 0 || [...coordinators].some((instance) => instance.isActive());
	host?.childSessionHooks.sync(HOOK_NAME, childHookEntry, active);
}

function resumeCard(card: OrchestrationBoardCard, now: number): void {
	clearReview(card);
	if (card.status === "blocked") delete card.note;
	card.status = "doing";
	card.updatedBy = COORDINATOR;
	card.updatedAt = now;
}

export function clearSwarmBoardsForTests(host?: AgentHostContext): void {
	boards.clear();
	boardListeners.clear();
	members.clear();
	coordinators.clear();
	coordinatorCache = new WeakMap();
	syncChildHook(host ?? boundHost);
}

export function registerSwarmBoard(
	pi: ExtensionAPI,
	kernel: OrchestrationKernel,
	isOn: (ctx: ExtensionContext) => boolean,
): void {
	boundKernel = kernel;
	boundHost = kernel.host;
	kernel.runtime.setBlockedChecker((workerId) => {
		for (const board of boards.values()) {
			if (board.cards.some((c) => c.workerId === workerId && c.status === "blocked")) return true;
		}
		return false;
	});

	pi.registerTool(coordinatorBoardTool(kernel));

	let current: ExtensionContext | undefined;
	let sessionId: string | undefined;
	let persisted: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let unsubModes: (() => void) | undefined;
	/** Keep the review requirement through a mode switch for the lifetime of each Foreman worker run. */
	const foremanWorkers = new Set<string>();

	const instance: SwarmCoordinatorInstance = {
		isActive: () => {
			if (!current) return false;
			try {
				return isOn(current);
			} catch {
				return false;
			}
		},
	};
	const onModeChange = () => syncChildHook(kernel.host);
	const clearTimer = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};
	const detachCoordinator = () => {
		coordinators.delete(instance);
		unsubModes?.();
		unsubModes = undefined;
	};

	function flush(): void {
		clearTimer();
		const board = sessionId === undefined ? undefined : boards.get(sessionId);
		if (!board || board.updatedAt === persisted) return;
		try {
			pi.appendEntry<StoredBoard>(ENTRY_TYPE, board);
			persisted = board.updatedAt;
		} catch {
			// Ignore persistence error during teardown.
		}
	}

	const onBoardChanged = (board: StoredBoard) => {
		if (board.sessionId !== sessionId || board.updatedAt === persisted || timer) return;
		timer = setTimeout(flush, PERSIST_DELAY_MS);
		timer.unref?.();
	};
	const unsubBoard = subscribeBoards(onBoardChanged);

	// Direct WorkerRuntime integration (zero EventBus RPC!).
	const unsubRuntime = kernel.runtime.subscribe((event) => {
		if (event.type !== "started" && event.type !== "steered" && event.type !== "settled") return;
		const worker = event.worker;
		if (worker.kind === "herder" || worker.kind === "council") return;
		const ctx = current;
		if (!ctx || sessionId === undefined || event.ownerSessionId !== sessionId) return;
		// Switching off stops new tracking, but a worker already assigned in Foreman still owes coordinator review.
		if (!isOn(ctx) && !(event.type === "settled" && foremanWorkers.has(worker.id))) return;

		const isForemanWorker = worker.role === "worker" && kernel.host.sessionModes.has(sessionId, "foreman");

		if (event.type === "started") {
			const existingCard = ownCard(sessionId, worker.id) ?? (worker.cardId ? boards.get(sessionId)?.cards.find((c) => c.id === worker.cardId) : undefined);
			if (existingCard?.status === "dropped") return;
			if (isForemanWorker || (existingCard && awaitingReview(existingCard))) {
				foremanWorkers.add(worker.id);
			}
			mutate(sessionId, (cards, now, allocateId) => {
				if (worker.cardId) {
					const explicit = cards.find((c) => c.id === worker.cardId);
					if (explicit) {
						linkWorkerToCard(cards, explicit, worker.id, false);
						explicit.agent = worker.role;
						resumeCard(explicit, now);
						return;
					}
				}
				const existing = cards.find((c) => c.workerId === worker.id);
				if (existing) {
					if (existing.status !== "doing" && existing.status !== "dropped") resumeCard(existing, now);
					return;
				}
				newCard(cards, now, allocateId, {
					title: formatTitle(worker.description || worker.role),
					status: "doing",
					workerId: worker.id,
					agent: worker.role,
					createdBy: COORDINATOR,
				});
			});
			return;
		}

		if (event.type === "steered") {
			const blocked = boards.get(sessionId)?.cards.find((c) => c.workerId === worker.id && c.status === "blocked");
			if (!blocked) return;
			mutate(sessionId, (cards, now) => {
				const target = cards.find((c) => c.id === blocked.id && c.status === "blocked");
				if (target) resumeCard(target, now);
			});
			return;
		}

		if (event.type === "settled") {
			const needsReview = foremanWorkers.delete(worker.id) || isForemanWorker;
			const card = boards.get(sessionId)?.cards.find((c) => c.workerId === worker.id);
			if (!card || TERMINAL.includes(card.status)) return;
			if (event.result.status === "blocked" || card.status === "blocked") {
				if (card.status !== "blocked") {
					mutate(sessionId, (cards, now) => {
						const target = findCard(cards, card.id);
						target.status = "blocked";
						target.updatedBy = COORDINATOR;
						target.updatedAt = now;
					});
				}
				return;
			}
			const ok = event.result.status === "done";
			if (ok && awaitingReview(card)) return;
			mutate(sessionId, (cards, now) => {
				const target = findCard(cards, card.id);
				const status: OrchestrationBoardCardStatus = !ok ? "failed" : needsReview ? "todo" : "done";
				if (status === "todo") target.note = withReviewNote(target.note);
				else clearReview(target);
				target.status = status;
				target.updatedBy = COORDINATOR;
				target.updatedAt = now;
			});
		}
	});

	function restore(_event: unknown, ctx: ExtensionContext): void {
		clearTimer();
		invalidateCoordinatorCache(ctx);
		current = undefined;
		if (!isCoordinator(ctx)) {
			detachCoordinator();
			syncChildHook();
			return;
		}
		current = ctx;
		const id = ctx.sessionManager.getSessionId();
		if (sessionId !== undefined && sessionId !== id) {
			boards.delete(sessionId);
			foremanWorkers.clear();
		}
		sessionId = id;
		kernel.ensureSession(id);
		kernel.registerSessionHandlers(id, {
			clearBoard: () => {
				pruneSettled(id);
				flush();
			},
		});
		coordinators.add(instance);
		unsubModes?.();
		unsubModes = kernel.host.sessionModes.subscribe(onModeChange);
		const savedEntry = lastCustomEntry(ctx.sessionManager.getBranch(), ENTRY_TYPE);
		const saved = savedEntry?.data as { cards?: unknown; nextId?: number } | undefined;
		const live = boards.get(id);
		if (!saved && !live) {
			syncChildHook();
			return;
		}
		const now = nextTime(live);
		const cards = saved ? normalizeRestoredCards(saved.cards, now) : (live?.cards ?? []);
		const board: StoredBoard = {
			version: 1,
			sessionId: id,
			updatedAt: now,
			cards,
			nextId: initialNextId({ nextId: saved?.nextId, cards }),
		};
		persisted = board.updatedAt;
		publish(board);
	}

	pi.on("session_start", async (event, ctx) => {
		if (childRole(ctx)) pi.registerTool(childBoardTool);
		restore(event, ctx);
	});
	pi.on("session_tree", async (event, ctx) => restore(event, ctx));
	pi.on("before_agent_start", async (_event, ctx) => {
		if (!isCoordinator(ctx)) return undefined;
		syncChildHook();
		if (!isOn(ctx)) return undefined;
		const id = ctx.sessionManager.getSessionId();
		if (!boards.has(id)) {
			const board: StoredBoard = { version: 1, sessionId: id, updatedAt: nextTime(undefined), cards: [], nextId: 1 };
			persisted = board.updatedAt;
			publish(board);
		}
		return undefined;
	});
	pi.on("tool_execution_end", async (event) => {
		if (event.toolName === TOOL) flush();
	});
	pi.on("session_shutdown", async () => {
		unsubBoard();
		unsubRuntime();
		if (sessionId !== undefined) {
			flush();
			boards.delete(sessionId);
			for (const [child, boardId] of members) {
				if (boardId === sessionId) members.delete(child);
			}
		}
		detachCoordinator();
		invalidateCoordinatorCache(current);
		current = undefined;
		sessionId = undefined;
		foremanWorkers.clear();
		syncChildHook();
	});
}
