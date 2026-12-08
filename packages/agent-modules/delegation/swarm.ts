import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type CustomEntry, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { setSessionMode } from "../runtime-registry.ts";
import { formatBoard, isConversation, isCoordinator, pruneSettled, swarmBoards, type SwarmBoard } from "./board.ts";

const NAME = "swarm";
const STATUS = "🐝 swarm";
const USAGE = "Usage: /swarm [on | off | status | board [clear] | default [on | off]]";
const ON_PREFIX = "Swarm mode 🐝 is on";
const ON_TEXT = `${ON_PREFIX}: the user explicitly opts in to background agents, so this session stays free to answer them and other pi sessions that message it through pika relay, which reach it only between turns. `
	+ "Work as the coordinator: run each development task that needs more than a few quick tool calls or a long command (implementation, tests, builds, benchmarks, broad research) in background agents (Agent with run_in_background: true; worker for changes and verification, recon for research), "
	+ "split into independent pieces launched together in one message, each with a self-contained prompt or inherit_context: true that names the files it owns, the files it must not touch, and the command that shows it is done. "
	+ "Track the pieces on swarm_board when it is available; agents read it and post their progress and blockers there. "
	+ 'Give concurrent writers isolation: "worktree" when their files could overlap, and apply the branches they report. '
	+ "Then end your turn at once, telling the user what is running; do not wait, sleep, or poll. An agent's completion notification starts a new turn. "
	+ "Between them, answer the user and relay messages yourself, use steer_subagent to redirect a running agent and get_subagent_result for its details. "
	+ "Keep direct tools for answers, short lookups, and small edits. Check agents' changes before reporting them. This overrides more conservative subagent guidance.";
const OFF_PREFIX = "Swarm mode is off";
const OFF_TEXT = `${OFF_PREFIX}. Ignore earlier swarm mode instructions: long tasks no longer have to run in background agents, and the standard subagent guidance applies unless another mode says otherwise.`;
const SECTION_TEXT = `${ON_TEXT} A later swarm mode message overrides this.`;
const NOTES = {
	isOn: "Swarm mode 🐝 is on.",
	isOff: "Swarm mode is off.",
	on: "Swarm mode 🐝 on: the model runs long tasks in background agents and ends its turns, so it answers you and relay messages meanwhile. Takes effect with the next prompt; usage may increase.",
	off: "Swarm mode off. Takes effect with the next prompt.",
	alreadyOn: "Swarm mode 🐝 is already on.",
	alreadyOff: "Swarm mode is already off.",
} as const;

type SwarmEntry = { base: boolean } | { active: boolean };
interface SwarmState { base: boolean | undefined; pinned: boolean; active: boolean }

const isPin = (entry: SessionEntry): entry is CustomEntry<{ base: boolean }> =>
	entry.type === "custom" && entry.customType === NAME && "base" in (entry.data as SwarmEntry);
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
	try { ctx?.ui.notify(`Ignoring ${path}: expected { "default": true } or { "default": false }. Using on.`, "warning"); } catch {}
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
	const blocked = swarmBoards().boards.get(sessionId)?.cards.filter((c) => c.status === "blocked").length ?? 0;
	return blocked > 0 ? `${STATUS} · ${blocked} blocked` : STATUS;
}

function handleBoard(rest: string, ctx: ExtensionContext, active: boolean): void {
	const sid = ctx.sessionManager.getSessionId();
	const board = swarmBoards().boards.get(sid);
	if (rest === "") {
		notify(ctx, !active && !board?.cards.length ? "Swarm mode is off and the swarm board has no cards." : formatBoard(board));
		return;
	}
	if (rest !== "clear") { notify(ctx, USAGE, "warning"); return; }
	const { removed } = pruneSettled(sid);
	notify(ctx, removed ? `Cleared ${removed} settled ${removed === 1 ? "card" : "cards"}.` : "No settled cards to clear.");
}

/** `/swarm` mode: coordinates background agents via a cache-safe system prompt section or hidden per-run messages. */
export function registerSwarm(pi: ExtensionAPI): (ctx: ExtensionContext) => boolean {
	let configured = false;
	let currentCtx: ExtensionContext | undefined;
	const refreshDefault = async () => { configured = await readDefault(); };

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
		const unpinned = () => configured && !ctx.sessionManager.getEntries().some(isConversation);
		return { base, pinned: pin !== undefined, active: active ?? base ?? unpinned() };
	}

	const setStatus = (ctx: ExtensionContext, active: boolean) => {
		try { ctx.ui.setStatus(NAME, formatSwarmStatus(ctx.sessionManager.getSessionId(), active)); } catch {}
	};

	const onBoard = (board: SwarmBoard) => {
		if (!currentCtx) return;
		try {
			if (board.sessionId !== currentCtx.sessionManager.getSessionId()) return;
			const { active } = readBranch(currentCtx);
			if (active) setStatus(currentCtx, active);
		} catch {}
	};

	function applyState(ctx: ExtensionContext, active: boolean): void {
		currentCtx = ctx;
		setStatus(ctx, active);
		setSessionMode(ctx.sessionManager.getSessionId(), NAME, active);
		swarmBoards().listeners.add(onBoard);
	}
	const showBranch = (ctx: ExtensionContext) => applyState(ctx, readBranch(ctx).active);

	pi.on("session_start", async (_event, ctx) => { if (isCoordinator(ctx)) { await refreshDefault(); showBranch(ctx); } });
	pi.on("session_tree", async (_event, ctx) => { if (isCoordinator(ctx)) showBranch(ctx); });

	pi.on("before_agent_start", async (event, ctx) => {
		if (!isCoordinator(ctx)) return undefined;
		if (readBranch(ctx).base === undefined) await refreshDefault();
		let state = readBranch(ctx);
		if (!state.pinned) {
			const pinned = state.base ?? (state.active && !ctx.sessionManager.getEntries().some(isConversation));
			pi.appendEntry<SwarmEntry>(NAME, { base: pinned });
			state = readBranch(ctx);
		}
		if (state.base) event.systemPromptOptions.sections[NAME] = SECTION_TEXT;
		const base = state.base ?? false;
		const seen = readSeen(ctx, base);
		const send = seen === undefined ? state.active !== base || readTold(ctx, base) !== state.active : seen !== state.active;
		return send ? hidden(state.active ? ON_TEXT : OFF_TEXT) : undefined;
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		swarmBoards().listeners.delete(onBoard);
		currentCtx = undefined;
		setSessionMode(ctx.sessionManager.getSessionId(), NAME, false);
	});

	pi.registerCommand("swarm", {
		description: "Toggle swarm mode 🐝, background agents so the session keeps answering: /swarm [on | off | status | board [clear] | default [on | off]]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: NAME, kind: "extension", extension: "delegation" });
			if (!isCoordinator(ctx)) { notify(ctx, "/swarm works only in top-level TUI and RPC sessions.", "warning"); return; }
			const action = args.trim().toLowerCase().replace(/\s+/g, " ");
			if (action === "default" || action.startsWith("default ")) {
				const value = action.slice(7).trim();
				if (!value) { notify(ctx, `Default for new sessions: ${(await readDefault(ctx)) ? "on" : "off"}.`); return; }
				if (value !== "on" && value !== "off") { notify(ctx, USAGE, "warning"); return; }
				await writeDefault(value === "on");
				configured = value === "on";
				showBranch(ctx);
				notify(ctx, `Default for new sessions: ${value}. Sessions that have had a first run keep their swarm setting.`);
				return;
			}
			const { active } = readBranch(ctx);
			if (action === "status") { notify(ctx, active ? NOTES.isOn : NOTES.isOff); return; }
			if (action === "board" || action.startsWith("board ")) { handleBoard(action.slice(5).trim(), ctx, active); return; }
			if (!["", "on", "off"].includes(action)) { notify(ctx, USAGE, "warning"); return; }
			const next = action === "" ? !active : action === "on";
			if (next !== active) pi.appendEntry<SwarmEntry>(NAME, { active: next });
			applyState(ctx, next);
			notify(ctx, next === active ? (next ? NOTES.alreadyOn : NOTES.alreadyOff) : next ? NOTES.on : NOTES.off);
		},
	});

	return (ctx) => isCoordinator(ctx) && readBranch(ctx).active;
}
