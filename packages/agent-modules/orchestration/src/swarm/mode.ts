/**
 * swarm/mode.ts — `/swarm` mode toggle on a prompt-cache-safe switch (`customType: "swarm"`).
 *
 * - Keeps `systemPromptOptions.sections.swarm` fixed after first run via `{ base: boolean }` pin.
 * - Sends mid-session switches as hidden custom messages (`customType: "swarm"`).
 * - Publishes `"swarm"` via `kernel.host.sessionModes.set(...)` (used by `pika/relay`) and `OrchestrationKernel`.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type CustomEntry,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { OrchestrationKernel } from "../kernel.ts";
import {
	formatBoard,
	getBoard,
	invalidateCoordinatorCache,
	isConversationEntry,
	isCoordinator,
	pruneSettled,
	type StoredBoard,
	subscribeBoards,
} from "./board.ts";

const NAME = "swarm";
const STATUS = "🐝 swarm";
const USAGE = "Usage: /swarm [on | off | status | board [clear] | default [on | off]]";
const ON_PREFIX = "Swarm mode 🐝 is on";
const ON_TEXT =
	`${ON_PREFIX}: the user explicitly opts in to background workers, so this session stays free to answer them and other pi sessions that message it through pika relay, which reach it only between turns. ` +
	'Work as the coordinator: run each development task that needs more than a few quick tool calls or a long command (implementation, tests, builds, benchmarks, broad research) in background workers (`worker` with action "spawn", background: true; role "worker" for changes/verification, "explorer" for research), ' +
	"split into independent pieces launched together in one message, each with a self-contained prompt that names the files it owns, the files it must not touch, and the command that shows it is done. " +
	"Track the pieces on `board` when it is available; workers read it and post their progress and blockers there. " +
	'Give concurrent writers `isolation: "worktree"` when their files could overlap — conflict-free edits auto-land cleanly and conflicts preserve the branch for inspection. ' +
	"Then end your turn at once, telling the user what is running; do not wait, sleep, or poll. A worker's completion notification starts a new turn. " +
	'Between them, answer the user and relay messages yourself, use `worker` action "steer" to redirect a running worker and action "status" for details. ' +
	"Keep direct tools for answers, short lookups, and small edits. Check workers' changes before reporting them.";
const OFF_PREFIX = "Swarm mode is off";
const OFF_TEXT = `${OFF_PREFIX}. Ignore earlier swarm mode instructions: long tasks no longer have to run in background workers, and standard delegation guidance applies unless another mode says otherwise.`;
const SECTION_TEXT = `${ON_TEXT} A later swarm mode message overrides this.`;
const NOTES = {
	isOn: "Swarm mode 🐝 is on.",
	isOff: "Swarm mode is off.",
	on: "Swarm mode 🐝 on: long tasks run in background workers so the session keeps answering. Takes effect with the next prompt.",
	off: "Swarm mode off. Takes effect with the next prompt.",
	alreadyOn: "Swarm mode 🐝 is already on.",
	alreadyOff: "Swarm mode is already off.",
} as const;

type SwarmEntry = { base: boolean } | { active: boolean };
interface SwarmState {
	base: boolean | undefined;
	pinned: boolean;
	active: boolean;
}

const isPin = (entry: SessionEntry): entry is CustomEntry<{ base: boolean }> =>
	entry.type === "custom" && entry.customType === NAME && "base" in ((entry.data ?? {}) as SwarmEntry);
const hidden = (content: string) => ({ message: { customType: NAME, content, display: false } });
const stateOf = (content: unknown) =>
	typeof content !== "string" ? undefined : content.startsWith(ON_PREFIX) ? true : content.startsWith(OFF_PREFIX) ? false : undefined;
const configPath = () => join(getAgentDir(), "swarm.json");
const notify = (ctx: ExtensionContext, msg: string, type: "info" | "warning" = "info") => ctx.ui.notify(msg, type);

function readSeen(ctx: ExtensionContext, base: boolean): boolean | undefined {
	if (typeof ctx.sessionManager.buildSessionProjection !== "function") return undefined;
	let seen: boolean | undefined;
	for (const { sourceEntry, messages } of ctx.sessionManager.buildSessionProjection().entries) {
		if (sourceEntry.type !== "custom_message" || sourceEntry.customType !== NAME) continue;
		for (const m of messages) seen = stateOf("content" in m ? m.content : undefined) ?? seen;
	}
	return seen ?? base;
}

function readTold(ctx: ExtensionContext, base: boolean): boolean {
	let told: boolean | undefined;
	for (const e of ctx.sessionManager.getBranch()) {
		if (e.type === "custom_message" && e.customType === NAME) told = stateOf(e.content) ?? told;
	}
	return told ?? base;
}

async function readDefault(ctx?: ExtensionContext): Promise<boolean> {
	const path = configPath();
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as { default?: unknown } | null;
		if (typeof parsed?.default === "boolean") return parsed.default;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
	}
	try {
		ctx?.ui.notify(`Ignoring ${path}: expected { "default": true } or { "default": false }. Using on.`, "warning");
	} catch {}
	return true;
}

async function writeDefault(enabled: boolean): Promise<void> {
	const path = configPath();
	const temporary = `${path}.${randomUUID()}.tmp`;
	await mkdir(getAgentDir(), { recursive: true });
	try {
		await writeFile(temporary, `${JSON.stringify({ default: enabled })}\n`, { flag: "wx", mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

function formatSwarmStatus(sessionId: string, active: boolean): string | undefined {
	if (!active) return undefined;
	const blocked = getBoard(sessionId)?.cards.filter((c) => c.status === "blocked").length ?? 0;
	return blocked > 0 ? `${STATUS} · ${blocked} blocked` : STATUS;
}

function handleBoardSubcommand(rest: string, ctx: ExtensionContext, active: boolean): void {
	const sid = ctx.sessionManager.getSessionId();
	const board = getBoard(sid);
	if (rest === "") {
		notify(ctx, !active && !board?.cards.length ? "Swarm mode is off and the swarm board has no cards." : formatBoard(board));
		return;
	}
	if (rest !== "clear") {
		notify(ctx, USAGE, "warning");
		return;
	}
	const { removed } = pruneSettled(sid);
	notify(ctx, removed ? `Cleared ${removed} settled ${removed === 1 ? "card" : "cards"}.` : "No settled cards to clear.");
}

export function registerSwarmMode(pi: ExtensionAPI, kernel: OrchestrationKernel): (ctx: ExtensionContext) => boolean {
	let configured = true;
	let currentCtx: ExtensionContext | undefined;
	let cachedSwarm: { sessionId: string; coordinator: boolean; active: boolean } | undefined;
	const refreshDefault = async () => {
		configured = await readDefault();
	};
	const invalidateCache = (ctx?: ExtensionContext) => {
		cachedSwarm = undefined;
		invalidateCoordinatorCache(ctx);
	};
	const setCachedSwarm = (ctx: ExtensionContext, coordinator: boolean, active: boolean) => {
		cachedSwarm = { sessionId: ctx.sessionManager.getSessionId(), coordinator, active };
	};

	function readBranch(ctx: ExtensionContext): SwarmState {
		let pin: boolean | undefined;
		let active: boolean | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== NAME) continue;
			const data = entry.data as SwarmEntry;
			if ("base" in data) pin = data.base;
			else active = data.active;
		}
		const base = pin ?? ctx.sessionManager.getEntries().find(isPin)?.data?.base;
		const unpinned = () => configured && !ctx.sessionManager.getEntries().some(isConversationEntry);
		return { base, pinned: pin !== undefined, active: active ?? base ?? unpinned() };
	}

	const setStatus = (ctx: ExtensionContext, active: boolean) => {
		try {
			ctx.ui.setStatus(NAME, formatSwarmStatus(ctx.sessionManager.getSessionId(), active));
		} catch {}
	};

	const isOn = (ctx: ExtensionContext): boolean => {
		const sid = ctx.sessionManager.getSessionId();
		if (cachedSwarm && cachedSwarm.sessionId === sid) {
			return cachedSwarm.coordinator && cachedSwarm.active;
		}
		const coordinator = isCoordinator(ctx);
		const active = coordinator && readBranch(ctx).active;
		cachedSwarm = { sessionId: sid, coordinator, active };
		return active;
	};

	const onBoard = (board: StoredBoard) => {
		if (!currentCtx) return;
		try {
			if (board.sessionId !== currentCtx.sessionManager.getSessionId()) return;
			if (isOn(currentCtx)) setStatus(currentCtx, true);
		} catch {}
	};
	const unsubBoard = subscribeBoards(onBoard);

	function applyState(ctx: ExtensionContext, active: boolean): void {
		currentCtx = ctx;
		setCachedSwarm(ctx, true, active);
		const sid = ctx.sessionManager.getSessionId();
		setStatus(ctx, active);
		kernel.host.sessionModes.set(sid, NAME, active);
		kernel.setSwarmActive(sid, active);
	}

	function setSwarmForCtx(ctx: ExtensionContext, next: boolean): boolean {
		const { active } = readBranch(ctx);
		if (next !== active) pi.appendEntry<SwarmEntry>(NAME, { active: next });
		applyState(ctx, next);
		return next !== active;
	}

	const showBranch = (ctx: ExtensionContext) => {
		const sid = ctx.sessionManager.getSessionId();
		kernel.registerSessionHandlers(sid, {
			setSwarm: (enabled) => {
				setSwarmForCtx(ctx, enabled);
			},
		});
		applyState(ctx, readBranch(ctx).active);
	};

	pi.on("session_start", async (_event, ctx) => {
		invalidateCache(ctx);
		if (isCoordinator(ctx)) {
			await refreshDefault();
			showBranch(ctx);
		} else {
			setCachedSwarm(ctx, false, false);
		}
	});
	pi.on("session_tree", async (_event, ctx) => {
		invalidateCache(ctx);
		if (isCoordinator(ctx)) showBranch(ctx);
		else setCachedSwarm(ctx, false, false);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!isCoordinator(ctx)) return undefined;
		if (readBranch(ctx).base === undefined) await refreshDefault();
		let state = readBranch(ctx);
		if (!state.pinned) {
			const pinned = state.base ?? (state.active && !ctx.sessionManager.getEntries().some(isConversationEntry));
			pi.appendEntry<SwarmEntry>(NAME, { base: pinned });
			state = readBranch(ctx);
		}
		setCachedSwarm(ctx, true, state.active);
		if (state.base) event.systemPromptOptions.sections[NAME] = SECTION_TEXT;
		const base = state.base ?? false;
		const seen = readSeen(ctx, base);
		const send = seen === undefined ? state.active !== base || readTold(ctx, base) !== state.active : seen !== state.active;
		return send ? hidden(state.active ? ON_TEXT : OFF_TEXT) : undefined;
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		unsubBoard();
		invalidateCache(ctx);
		currentCtx = undefined;
		const sid = ctx.sessionManager.getSessionId();
		kernel.host.sessionModes.set(sid, NAME, false);
		kernel.setSwarmActive(sid, false);
	});

	pi.registerCommand("swarm", {
		description:
			"Toggle swarm mode 🐝, background workers so the session keeps answering: /swarm [on | off | status | board [clear] | default [on | off]]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: NAME, kind: "extension", extension: "orchestration" });
			if (!isCoordinator(ctx)) {
				notify(ctx, "/swarm works only in top-level TUI and RPC sessions.", "warning");
				return;
			}
			const action = args.trim().toLowerCase().replace(/\s+/g, " ");
			if (action === "default" || action.startsWith("default ")) {
				const value = action.slice(7).trim();
				if (!value) {
					notify(ctx, `Default for new sessions: ${(await readDefault(ctx)) ? "on" : "off"}.`);
					return;
				}
				if (value !== "on" && value !== "off") {
					notify(ctx, USAGE, "warning");
					return;
				}
				await writeDefault(value === "on");
				configured = value === "on";
				showBranch(ctx);
				notify(ctx, `Default for new sessions: ${value}. Sessions that have had a first run keep their swarm setting.`);
				return;
			}
			const { active } = readBranch(ctx);
			if (action === "status") {
				notify(ctx, active ? NOTES.isOn : NOTES.isOff);
				return;
			}
			if (action === "board" || action.startsWith("board ")) {
				handleBoardSubcommand(action.slice(5).trim(), ctx, active);
				return;
			}
			if (!["", "on", "off"].includes(action)) {
				notify(ctx, USAGE, "warning");
				return;
			}
			const next = action === "" ? !active : action === "on";
			const changed = setSwarmForCtx(ctx, next);
			notify(ctx, !changed ? (next ? NOTES.alreadyOn : NOTES.alreadyOff) : next ? NOTES.on : NOTES.off);
		},
	});

	return isOn;
}
