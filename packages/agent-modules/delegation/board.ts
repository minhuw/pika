import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	getOrCreateSessionModesRegistry, getOrCreateSwarmBoardsRegistry, getSessionModesRegistry, syncNamedChildSessionHook,
	type SessionModesRegistry, type SwarmBoard, type SwarmBoardsRegistry, type SwarmCard, type SwarmCardStatus, type SwarmCoordinatorInstance,
} from "../runtime-registry.ts";

const SESSION_LINK_TYPE = "pi-extensions.session-link";
const ENTRY_TYPE = "swarm-board";
const SECTION_ENTRY_TYPE = "swarm-board-section";
const SECTION = "swarm-board";
const TOOL = "swarm_board";
const HOOK_NAME = "swarm-board";
const PERSIST_DELAY_MS = 100;
const COORDINATOR = "coordinator";

export const MAX_TITLE_CHARS = 240;
export const MAX_NOTE_CHARS = 500;
export const MAX_CARDS = 200;
export const MAX_BYTES = 60 * 1024;

type CardStatus = SwarmCardStatus;
export type SwarmBoards = SwarmBoardsRegistry;
export type { SessionModesRegistry, SwarmBoard, SwarmCard };

const STATUSES: readonly CardStatus[] = ["doing", "blocked", "todo", "done", "failed", "dropped"];
const OPEN: readonly CardStatus[] = ["doing", "blocked", "todo"];
const TERMINAL: readonly CardStatus[] = ["done", "failed", "dropped"];

export const swarmBoards = (): SwarmBoards => getOrCreateSwarmBoardsRegistry();
export const sessionModes = (): SessionModesRegistry => getOrCreateSessionModesRegistry();

const members = () => (swarmBoards().members ??= new Map());
const coordinators = () => (swarmBoards().coordinators ??= new Set());

function publish(board: SwarmBoard): void {
	const registry = swarmBoards();
	registry.boards.set(board.sessionId, board);
	syncChildHook();
	for (const listener of [...registry.listeners]) {
		try {
			const res: unknown = listener(board);
			if (res instanceof Promise) res.catch((err: unknown) => console.error("swarm board listener failed:", err));
		} catch (err) {
			console.error("swarm board listener failed:", err);
		}
	}
}

const nextTime = (board: SwarmBoard | undefined) => Math.max(Date.now(), (board?.updatedAt ?? 0) + 1);
const maxCardNum = (cards: readonly SwarmCard[]) => Math.max(0, ...cards.map((c) => Number(/^c(\d+)$/.exec(c.id)?.[1] ?? 0)));
const initialNextId = (board: SwarmBoard | undefined) => Math.max(board?.nextId ?? 1, maxCardNum(board?.cards ?? []) + 1);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const truncate = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const formatTitle = (text: string) => truncate(oneLine(text), MAX_TITLE_CHARS);
const formatNote = (text?: string): string | undefined => { const t = text?.trim(); return t ? truncate(t, MAX_NOTE_CHARS) : undefined; };
const serializedBytes = (sessionId: string, updatedAt: number, cards: SwarmCard[]) =>
	Buffer.byteLength(JSON.stringify({ version: 1, sessionId, updatedAt, cards }), "utf8");

/** Evict oldest settled cards when card count or serialized size exceeds bounds; never silently delete open cards. */
function trimBoard(sessionId: string, now: number, cards: SwarmCard[]): void {
	while (cards.length > MAX_CARDS || serializedBytes(sessionId, now, cards) > MAX_BYTES) {
		let oldest = -1;
		for (let i = 0; i < cards.length; i++) {
			if (TERMINAL.includes(cards[i]!.status) && (oldest < 0 || cards[i]!.updatedAt < cards[oldest]!.updatedAt)) oldest = i;
		}
		if (oldest < 0) break;
		cards.splice(oldest, 1);
	}
}

function mutate(sessionId: string, change: (cards: SwarmCard[], now: number, allocateId: () => string) => void): SwarmBoard {
	const current = swarmBoards().boards.get(sessionId);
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
	const board: SwarmBoard = { version: 1, sessionId, updatedAt: now, cards, nextId };
	publish(board);
	return board;
}

function newCard(cards: SwarmCard[], now: number, allocateId: () => string, fields: Omit<SwarmCard, "id" | "createdAt" | "updatedAt" | "updatedBy">): SwarmCard {
	const note = formatNote(fields.note);
	const { note: _ignoredNote, ...rest } = fields;
	const card: SwarmCard = { id: allocateId(), ...rest, title: formatTitle(fields.title), ...(note ? { note } : {}), updatedBy: fields.createdBy, createdAt: now, updatedAt: now };
	cards.push(card);
	return card;
}

function findCard(cards: SwarmCard[], id: string): SwarmCard {
	const card = cards.find((c) => c.id === id);
	if (!card) throw new Error(`No card ${id} on the swarm board.`);
	return card;
}

const cardLine = (card: SwarmCard) => {
	const agent = card.agent || card.agentId ? ` [${[card.agent, card.agentId].filter(Boolean).join(" ")}]` : "";
	return `- ${card.id}${agent} ${card.title}${card.note ? ` — ${card.note}` : ""}`;
};

const formatGroups = (cards: readonly SwarmCard[], statuses: readonly CardStatus[]) =>
	statuses.flatMap((status) => {
		const group = cards.filter((c) => c.status === status);
		return group.length ? [`${status}:\n${group.map(cardLine).join("\n")}`] : [];
	});

/** The board grouped by status, open work first. */
export function formatBoard(board: SwarmBoard | undefined, statuses: readonly CardStatus[] = STATUSES): string {
	const groups = formatGroups(board?.cards ?? [], statuses);
	return groups.length ? groups.join("\n") : "The swarm board has no cards.";
}

/** Open cards grouped by status, with a one-line count of settled cards when any exist. */
export function formatBoardCompact(board: SwarmBoard | undefined): string {
	const cards = board?.cards ?? [];
	if (!cards.length) return "The swarm board has no cards.";
	const open = formatGroups(cards, OPEN);
	const settled = TERMINAL.flatMap((s) => { const n = cards.filter((c) => c.status === s).length; return n ? [`${n} ${s}`] : []; });
	const tail = settled.length ? `settled: ${settled.join(", ")}` : "";
	if (!open.length) return tail ? `No open cards.\n${tail}` : "The swarm board has no cards.";
	return tail ? `${open.join("\n")}\n${tail}` : open.join("\n");
}

/** Remove all settled (done, failed, dropped) cards from a coordinator's board without publishing when none are removed. */
export function pruneSettled(sessionId: string): { removed: number; board: SwarmBoard | undefined } {
	const current = swarmBoards().boards.get(sessionId);
	if (!current) return { removed: 0, board: undefined };
	const removed = current.cards.filter((c) => TERMINAL.includes(c.status)).length;
	if (!removed) return { removed: 0, board: current };
	const board = mutate(sessionId, (cards) => {
		for (let i = cards.length - 1; i >= 0; i--) if (TERMINAL.includes(cards[i]!.status)) cards.splice(i, 1);
	});
	return { removed, board };
}

interface SessionLink { kind?: string; parentSessionId?: string; agentId?: string; agentType?: string; description?: string }
interface ChildRole { boardId: string; agentId: string; link: SessionLink }
interface BoardParams { action: string; id?: string; title?: string; status?: string; note?: string; agentId?: string; includeSettled?: boolean }
interface Telemetry { phase: string; agentId: string; status: string; type: string; description: string; parentSessionId?: string }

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

const readBranch = (ctx: ExtensionContext): SwarmBoard | undefined =>
	lastCustomEntry(ctx.sessionManager.getBranch(), ENTRY_TYPE)?.data as SwarmBoard | undefined;

/** Top-level TUI and RPC sessions without a child session link (`parentSession` is also set on forks). */
export const isCoordinator = (ctx: ExtensionContext): boolean =>
	(ctx.mode === "tui" || ctx.mode === "rpc") && sessionLink(ctx) === undefined;

function childRole(ctx: ExtensionContext): ChildRole | undefined {
	const link = sessionLink(ctx);
	if (link?.kind !== "subagent" || !link.agentId || !link.parentSessionId) return undefined;
	const registry = swarmBoards();
	const sessionId = ctx.sessionManager.getSessionId();
	const parent = link.parentSessionId;
	const boardId = members().get(sessionId) ?? (registry.boards.has(parent) ? parent : members().get(parent));
	if (!boardId || !registry.boards.has(boardId)) return undefined;
	members().set(sessionId, boardId);
	return { boardId, agentId: link.agentId, link };
}

const result = (text: string, board: SwarmBoard | undefined) => ({ content: [{ type: "text" as const, text }], details: { board } });
const listText = (board: SwarmBoard | undefined, includeSettled?: boolean) => (includeSettled ? formatBoard(board) : formatBoardCompact(board));
const compactResult = (line: string, board: SwarmBoard | undefined) => result(`${line}\n${formatBoardCompact(board)}`, board);
const isStatus = (value: string): value is CardStatus => (STATUSES as readonly string[]).includes(value);
const trimOpt = (value?: string) => value?.trim() || undefined;
const ownCard = (boardId: string, agentId: string) => swarmBoards().boards.get(boardId)?.cards.find((c) => c.agentId === agentId);

/** Attach `agentId` to `card`, absorbing an unmodified auto-created card for that agent instead of clashing. */
function linkAgent(cards: SwarmCard[], card: SwarmCard, agentId: string, explicitStatus: boolean): void {
	const other = cards.find((c) => c.agentId === agentId && c.id !== card.id);
	if (other) {
		const auto = other.createdBy === COORDINATOR && other.updatedBy === COORDINATOR && !other.note
			&& (other.status === "doing" || other.status === "done" || other.status === "failed");
		if (!auto) throw new Error(`Agent ${agentId} is already on card ${other.id}.`);
		cards.splice(cards.indexOf(other), 1);
		if (!card.agent && other.agent) card.agent = other.agent;
		if (card.status === "todo" && !explicitStatus) card.status = other.status;
	}
	card.agentId = agentId;
}

async function stopLinkedAgent(pi: ExtensionAPI, agentId: string): Promise<boolean> {
	const requestId = randomUUID();
	let reply: { success?: boolean; error?: string } | undefined;
	const unsub = pi.events.on(`subagents:rpc:stop:reply:${requestId}`, (data) => { reply = data as { success?: boolean; error?: string }; });
	try {
		pi.events.emit("subagents:rpc:stop", { requestId, agentId });
		// Subagents' handleRpc is async, so yield microtasks if needed.
		if (reply === undefined) await Promise.resolve();
		if (reply === undefined) await Promise.resolve();
	} finally {
		unsub();
	}
	return reply?.success === true;
}

async function coordinatorAction(pi: ExtensionAPI, sessionId: string, params: BoardParams) {
	switch (params.action) {
		case "list": {
			const board = swarmBoards().boards.get(sessionId);
			return result(listText(board, params.includeSettled), board);
		}
		case "add": {
			const title = formatTitle(params.title ?? "");
			if (!title) throw new Error("add needs a title.");
			const rawStatus = trimOpt(params.status);
			const status = rawStatus ?? "todo";
			if (!isStatus(status)) throw new Error(`Unknown status ${status}.`);
			const note = formatNote(params.note);
			const agentId = trimOpt(params.agentId);
			let id = "";
			const board = mutate(sessionId, (cards, now, allocateId) => {
				const card = newCard(cards, now, allocateId, { title, status, ...(note ? { note } : {}), createdBy: COORDINATOR });
				if (agentId) linkAgent(cards, card, agentId, rawStatus !== undefined);
				id = card.id;
			});
			return compactResult(`Added ${id}.`, board);
		}
		case "update": case "drop": {
			const id = trimOpt(params.id);
			if (!id) throw new Error(`${params.action} needs a card id.`);
			const status = params.action === "drop" ? "dropped" : trimOpt(params.status);
			if (status !== undefined && !isStatus(status)) throw new Error(`Unknown status ${status}.`);
			const agentId = trimOpt(params.agentId);
			let droppedAgentId: string | undefined;
			const board = mutate(sessionId, (cards, now) => {
				const card = findCard(cards, id);
				if (agentId) linkAgent(cards, card, agentId, status !== undefined);
				if (params.action === "update" && params.title !== undefined) {
					const title = formatTitle(params.title);
					if (!title) throw new Error("A card's title cannot be empty.");
					card.title = title;
				}
				if (status) card.status = status;
				if (params.note !== undefined) {
					const note = formatNote(params.note);
					if (note) card.note = note;
					else delete card.note;
				}
				Object.assign(card, { updatedBy: COORDINATOR, updatedAt: now });
				if (params.action === "drop") droppedAgentId = card.agentId;
			});
			if (params.action === "drop" && droppedAgentId) {
				const shared = board.cards.some((c) => c.id !== id && c.agentId === droppedAgentId && OPEN.includes(c.status));
				if (!shared && await stopLinkedAgent(pi, droppedAgentId)) return compactResult(`Dropped ${id} (stopped agent ${droppedAgentId}).`, board);
			}
			return compactResult(`${params.action === "drop" ? "Dropped" : "Updated"} ${id}.`, board);
		}
		case "prune": {
			const { removed, board } = pruneSettled(sessionId);
			return compactResult(removed ? `Pruned ${removed} settled card(s).` : "No settled cards to prune.", board);
		}
		default: throw new Error(`Unknown action ${params.action}: use list, add, update, drop, or prune.`);
	}
}

function childAction({ boardId, agentId, link }: ChildRole, params: BoardParams) {
	switch (params.action) {
		case "list": {
			const board = swarmBoards().boards.get(boardId);
			return result(`Your card: ${ownCard(boardId, agentId)?.id ?? "none yet"}.\n${listText(board, params.includeSettled)}`, board);
		}
		case "note": {
			const note = formatNote(params.note);
			if (!note) throw new Error("note needs a note.");
			const status = trimOpt(params.status);
			if (status !== undefined && status !== "doing" && status !== "blocked") throw new Error("A subagent can set its own card only to doing or blocked; the coordinator settles cards.");
			let id = "";
			const board = mutate(boardId, (cards, now, allocateId) => {
				let card = cards.find((c) => c.agentId === agentId);
				if (card?.status === "dropped") throw new Error(`The coordinator dropped your card ${card.id}; stop and report back.`);
				card ??= newCard(cards, now, allocateId, { title: formatTitle(link.description || link.agentType || agentId), status: "doing", agentId, ...(link.agentType ? { agent: link.agentType } : {}), createdBy: agentId });
				Object.assign(card, { status: status ?? (TERMINAL.includes(card.status) || card.status === "todo" ? "doing" : card.status), note, updatedBy: agentId, updatedAt: now });
				id = card.id;
			});
			return compactResult(`Noted on ${id}.`, board);
		}
		case "add": {
			const title = formatTitle(params.title ?? "");
			if (!title) throw new Error("add needs a title.");
			const status = trimOpt(params.status);
			if (status !== undefined && status !== "todo") throw new Error("A subagent can add only todo cards.");
			const note = formatNote(params.note);
			let id = "";
			const board = mutate(boardId, (cards, now, allocateId) => {
				id = newCard(cards, now, allocateId, { title, status: "todo", ...(note ? { note } : {}), createdBy: agentId }).id;
			});
			return compactResult(`Added ${id}.`, board);
		}
		default: throw new Error(`A subagent can only list, note on its own card, and add todo cards; ${params.action} is for the coordinator.`);
	}
}

async function execute(pi: ExtensionAPI | undefined, isOn: ((ctx: ExtensionContext) => boolean) | undefined, params: BoardParams, ctx: ExtensionContext) {
	const role = childRole(ctx);
	if (role) return childAction(role, params);
	if (pi && isOn && isCoordinator(ctx)) {
		if (!isOn(ctx)) throw new Error("Swarm mode is off in this session, so the swarm board is closed. The user turns it on with /swarm.");
		return coordinatorAction(pi, ctx.sessionManager.getSessionId(), params);
	}
	throw new Error("This session has no swarm board.");
}

const optionalText = (description: string) => Type.Optional(Type.String({ description }));
const litUnion = <T extends string>(values: readonly T[]) => Type.Union(values.map((v) => Type.Literal(v)));
const includeSettled = Type.Optional(Type.Boolean({ description: "For list: include done, failed, and dropped cards." }));

const coordinatorTool = (pi: ExtensionAPI, isOn: (ctx: ExtensionContext) => boolean) => ({
	name: TOOL, label: "Swarm Board",
	description: "Kanban board you and your subagents share; agents you launch get cards automatically. list shows open cards and a settled summary (pass includeSettled: true for all); add a card (status defaults to todo); update id with title, status, note, or agentId (links a card to a launched agent); drop id cancels the card and stops any running linked agent; prune removes settled cards.",
	parameters: Type.Object({
		action: litUnion(["list", "add", "update", "drop", "prune"]),
		id: optionalText("Card id, as c3, for update and drop."),
		title: optionalText("Card title."),
		status: Type.Optional(litUnion(STATUSES)),
		note: optionalText("Short progress or blocker note; empty clears it."),
		agentId: optionalText("Agent id to link the card to."),
		includeSettled,
	}),
	execute: (_id: string, params: BoardParams, _signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) => execute(pi, isOn, params, ctx),
});

const childTool = {
	name: TOOL, label: "Swarm Board",
	description: "Kanban board shared with your coordinator and the other agents. list shows open cards and a settled summary (pass includeSettled: true for all); note posts progress on your own card (status doing, or blocked with the reason when you need the coordinator); add creates a todo card for follow-up work.",
	parameters: Type.Object({
		action: litUnion(["list", "note", "add"]),
		note: optionalText("For note: progress or the blocker. For add: optional detail."),
		status: Type.Optional(litUnion(["doing", "blocked"])),
		title: optionalText("For add: the follow-up's title."),
		includeSettled,
	}),
	execute: (_id: string, params: BoardParams, _signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) => execute(undefined, undefined, params, ctx),
};

const CHILD_SECTION = 'You are one of several agents sharing a swarm board with your coordinator. Call swarm_board with action "list" before editing files another card may own; post progress with note, set blocked with the reason when you need the coordinator, and add todo cards for follow-up work you find instead of doing it.';

export const isConversation = (entry: SessionEntry) => entry.type === "message"
	? entry.message.role !== "system"
	: entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary";

const childExtension: ExtensionFactory = (pi) => {
	let section: string | undefined;
	pi.on("session_start", async (_event, ctx) => {
		section = undefined;
		if (!childRole(ctx)) return;
		pi.registerTool(childTool);
		const entries = ctx.sessionManager.getEntries();
		const fixed = entries.find((e) => e.type === "custom" && e.customType === SECTION_ENTRY_TYPE);
		if (fixed?.type === "custom") section = (fixed.data as { section?: string } | undefined)?.section;
		else if (!entries.some(isConversation)) section = CHILD_SECTION;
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

function syncChildHook(): void {
	const active = swarmBoards().boards.size > 0 || [...coordinators()].some((instance) => instance.isActive());
	syncNamedChildSessionHook(HOOK_NAME, childHookEntry, active);
}

const resumeCard = (card: SwarmCard, now: number) => {
	if (card.status === "blocked") delete card.note;
	Object.assign(card, { status: "doing", updatedBy: COORDINATOR, updatedAt: now });
};

/** Register `swarm_board`, session persistence, telemetry tracking, and the child-session hook. */
export function registerBoard(pi: ExtensionAPI, isOn: (ctx: ExtensionContext) => boolean): void {
	pi.registerTool(coordinatorTool(pi, isOn));

	let current: ExtensionContext | undefined;
	let sessionId: string | undefined;
	let persisted: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const instance: SwarmCoordinatorInstance = {
		isActive: () => { if (!current) return false; try { return isOn(current); } catch { return false; } },
	};
	const onModeChange = () => syncChildHook();
	const clearTimer = () => { if (timer) clearTimeout(timer); timer = undefined; };
	const detachCoordinator = () => { coordinators().delete(instance); getSessionModesRegistry()?.listeners.delete(onModeChange); };

	function flush(): void {
		clearTimer();
		const board = sessionId === undefined ? undefined : swarmBoards().boards.get(sessionId);
		if (!board || board.updatedAt === persisted) return;
		try {
			pi.appendEntry<SwarmBoard>(ENTRY_TYPE, board);
			persisted = board.updatedAt;
		} catch (error) {
			console.error("swarm board: could not persist:", error);
		}
	}

	const listener = (board: SwarmBoard) => {
		if (board.sessionId !== sessionId || board.updatedAt === persisted || timer) return;
		timer = setTimeout(flush, PERSIST_DELAY_MS);
	};

	function restore(_event: unknown, ctx: ExtensionContext): void {
		clearTimer();
		current = undefined;
		if (!isCoordinator(ctx)) {
			detachCoordinator();
			syncChildHook();
			return;
		}
		current = ctx;
		const id = ctx.sessionManager.getSessionId();
		if (sessionId !== undefined && sessionId !== id) swarmBoards().boards.delete(sessionId);
		sessionId = id;
		swarmBoards().listeners.add(listener);
		coordinators().add(instance);
		sessionModes().listeners.add(onModeChange);
		const saved = readBranch(ctx);
		const live = swarmBoards().boards.get(id);
		if (!saved && !live) { syncChildHook(); return; }
		const board: SwarmBoard = { version: 1, sessionId: id, updatedAt: nextTime(live), cards: saved?.cards ?? [], nextId: initialNextId(saved) };
		persisted = board.updatedAt;
		publish(board);
	}

	pi.on("session_start", async (event, ctx) => { if (childRole(ctx)) pi.registerTool(childTool); restore(event, ctx); });
	pi.on("session_tree", async (event, ctx) => restore(event, ctx));
	pi.on("before_agent_start", async (_event, ctx) => {
		if (!isCoordinator(ctx)) return undefined;
		syncChildHook();
		if (!isOn(ctx)) return undefined;
		const id = ctx.sessionManager.getSessionId();
		if (!swarmBoards().boards.has(id)) {
			const board: SwarmBoard = { version: 1, sessionId: id, updatedAt: nextTime(undefined), cards: [], nextId: 1 };
			persisted = board.updatedAt;
			publish(board);
		}
		return undefined;
	});
	pi.on("tool_execution_end", async (event) => { if (event.toolName === TOOL) flush(); });
	pi.on("session_shutdown", async () => {
		if (sessionId !== undefined) {
			flush();
			swarmBoards().listeners.delete(listener);
			swarmBoards().boards.delete(sessionId);
			for (const [child, board] of members()) if (board === sessionId) members().delete(child);
		}
		detachCoordinator();
		current = undefined;
		sessionId = undefined;
		syncChildHook();
	});

	pi.events.on("subagents:telemetry", (data) => {
		const ctx = current;
		const telemetry = data as Telemetry;
		if (!ctx || sessionId === undefined || (telemetry.phase !== "started" && telemetry.phase !== "completed") || !isOn(ctx)) return;
		const parent = telemetry.parentSessionId;
		if (!parent || (parent !== sessionId && members().get(parent) !== sessionId)) return;
		trackAgent(sessionId, telemetry);
	});

	pi.events.on("subagents:steered", (data) => {
		const ctx = current;
		const id = (data as { id?: unknown } | null | undefined)?.id;
		if (!ctx || sessionId === undefined || !isOn(ctx) || typeof id !== "string" || !id) return;
		const card = swarmBoards().boards.get(sessionId)?.cards.find((c) => c.agentId === id && c.status === "blocked");
		if (!card) return;
		mutate(sessionId, (cards, now) => {
			const target = cards.find((c) => c.id === card.id && c.status === "blocked");
			if (target) resumeCard(target, now);
		});
	});
}

function trackAgent(sessionId: string, telemetry: Telemetry): void {
	const card = swarmBoards().boards.get(sessionId)?.cards.find((c) => c.agentId === telemetry.agentId);
	if (telemetry.phase === "started") {
		if (card && (card.status === "doing" || card.status === "dropped")) return;
		mutate(sessionId, (cards, now, allocateId) => {
			const linked = cards.find((c) => c.agentId === telemetry.agentId);
			if (linked) resumeCard(linked, now);
			else newCard(cards, now, allocateId, { title: formatTitle(telemetry.description || telemetry.type), status: "doing", agentId: telemetry.agentId, agent: telemetry.type, createdBy: COORDINATOR });
		});
		return;
	}
	if (!card || TERMINAL.includes(card.status)) return;
	const ok = telemetry.status === "completed" || telemetry.status === "steered";
	if (ok && card.status === "blocked") return;
	mutate(sessionId, (cards, now) => {
		Object.assign(findCard(cards, card.id), { status: ok ? "done" : "failed", updatedBy: COORDINATOR, updatedAt: now });
	});
}
