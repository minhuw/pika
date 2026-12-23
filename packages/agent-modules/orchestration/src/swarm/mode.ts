/**
 * swarm/mode.ts — Mutually exclusive `/swarm` and `/foreman` modes on a prompt-cache-safe switch (`customType: "swarm"`).
 *
 * - Keeps `systemPromptOptions.sections.swarm` fixed after first run via `{ base: boolean }` pin.
 * - Sends all mid-session Swarm / Foreman / Arena / pool switches as hidden custom messages (`customType: "swarm"`).
 * - Persists remembered Foreman worker choices across sessions in `<agentDir>/foreman.json`.
 * - Publishes `"swarm"` / `"foreman"` via `kernel.host.sessionModes` and `ForemanPool` via `kernel.setForemanPool(...)`.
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
import { type ForemanPool, resolveHostAgentDir } from "../../../host-context.ts";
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
import {
	ARENA_USAGE,
	arenaConcurrency,
	CONCURRENCY,
	CONCURRENCY_USAGE,
	type ForemanEntry,
	type ForemanModelRegistry,
	FOREMAN_PREFIX,
	FOREMAN_USAGE,
	foremanPrompt,
	foremanStatus,
	isForemanPool,
	samePool,
	SETUP,
	verifyForemanPool,
	WorkerVerifierUnavailableError,
	withArena,
} from "./foreman.ts";

const NAME = "swarm";
const FOREMAN = "foreman";
const STATUS = "🐝 swarm";
const FOREMAN_STATUS = "👷 foreman";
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

export type DelegationMode = "off" | "swarm" | ForemanPool;

type SwarmEntry = { base: boolean } | { active: boolean };
interface SwarmState {
	base: boolean | undefined;
	pinned: boolean;
	active: DelegationMode;
	pool?: ForemanPool;
}

const isPin = (entry: SessionEntry): entry is CustomEntry<{ base: boolean }> =>
	entry.type === "custom" && entry.customType === NAME && typeof (entry.data as { base?: unknown } | undefined)?.base === "boolean";
const hidden = (content: string) => ({ message: { customType: NAME, content, display: false } });
const stateOf = (content: unknown): string | undefined =>
	typeof content !== "string"
		? undefined
		: content.startsWith(FOREMAN_PREFIX)
			? content
			: content.startsWith(ON_PREFIX)
				? ON_TEXT
				: content.startsWith(OFF_PREFIX)
					? OFF_TEXT
					: undefined;

const notify = (ctx: ExtensionContext, msg: string, type: "info" | "warning" = "info") => ctx.ui.notify(msg, type);

function readSeen(ctx: ExtensionContext, base: string): string | undefined {
	if (typeof ctx.sessionManager.buildSessionProjection !== "function") return undefined;
	let seen: string | undefined;
	for (const { sourceEntry, messages } of ctx.sessionManager.buildSessionProjection().entries) {
		if (sourceEntry.type !== "custom_message" || sourceEntry.customType !== NAME) continue;
		for (const m of messages) seen = stateOf("content" in m ? m.content : undefined) ?? seen;
	}
	return seen ?? base;
}

function readTold(ctx: ExtensionContext, base: string): string {
	let told: string | undefined;
	for (const e of ctx.sessionManager.getBranch()) {
		if (e.type === "custom_message" && e.customType === NAME) told = stateOf(e.content) ?? told;
	}
	return told ?? base;
}

async function readJsonFile<T>(
	path: string,
	parse: (raw: unknown) => T | undefined,
	fallback: T,
	onInvalid?: (path: string) => void,
): Promise<T> {
	try {
		const parsed = parse(JSON.parse(await readFile(path, "utf8")));
		if (parsed !== undefined) return parsed;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
	}
	onInvalid?.(path);
	return fallback;
}

async function writeJsonFile(agentDir: string, path: string, value: unknown): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	await mkdir(agentDir, { recursive: true });
	try {
		await writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

function formatModeStatus(sessionId: string, active: DelegationMode): string | undefined {
	if (active === "off") return undefined;
	const blocked = getBoard(sessionId)?.cards.filter((c) => c.status === "blocked").length ?? 0;
	const label = active === NAME ? STATUS : FOREMAN_STATUS;
	return blocked > 0 ? `${label} · ${blocked} blocked` : label;
}

function handleBoardSubcommand(
	rest: string,
	ctx: ExtensionContext,
	active: DelegationMode,
	command: typeof NAME | typeof FOREMAN,
): void {
	const sid = ctx.sessionManager.getSessionId();
	const board = getBoard(sid);
	if (rest === "") {
		notify(
			ctx,
			active === "off" && !board?.cards.length
				? `${command === NAME ? "Swarm" : "Foreman"} mode is off and the swarm board has no cards.`
				: formatBoard(board),
		);
		return;
	}
	if (rest !== "clear") {
		notify(ctx, command === NAME ? USAGE : FOREMAN_USAGE, "warning");
		return;
	}
	const { removed } = pruneSettled(sid);
	notify(ctx, removed ? `Cleared ${removed} settled ${removed === 1 ? "card" : "cards"}.` : "No settled cards to clear.");
}

/**
 * Registers mutually exclusive `/swarm` and `/foreman` commands.
 * Returns `isDelegationOn(ctx)` which is true while either Swarm or Foreman mode is active (used by Board and Coach).
 */
export function registerSwarmMode(
	pi: ExtensionAPI,
	kernel: OrchestrationKernel,
	arenaActivity?: (ctx: ExtensionContext) => string,
): (ctx: ExtensionContext) => boolean {
	let configured = true;
	let currentCtx: ExtensionContext | undefined;
	let cachedMode: { sessionId: string; coordinator: boolean; active: DelegationMode } | undefined;

	const agentDir = () => resolveHostAgentDir(kernel.host) ?? getAgentDir();
	const swarmConfigPath = () => join(agentDir(), "swarm.json");
	const foremanConfigPath = () => join(agentDir(), "foreman.json");

	const readDefault = async (ctx?: ExtensionContext): Promise<boolean> =>
		readJsonFile(
			swarmConfigPath(),
			(parsed) => {
				const v = (parsed as { default?: unknown } | null)?.default;
				return typeof v === "boolean" ? v : undefined;
			},
			true,
			(path) => {
				try {
					ctx?.ui.notify(`Ignoring ${path}: expected { "default": true } or { "default": false }. Using on.`, "warning");
				} catch {}
			},
		);

	const refreshDefault = async () => {
		configured = await readDefault();
	};
	const invalidateCache = (ctx?: ExtensionContext) => {
		cachedMode = undefined;
		invalidateCoordinatorCache(ctx);
	};
	const setCachedMode = (ctx: ExtensionContext, coordinator: boolean, active: DelegationMode) => {
		cachedMode = { sessionId: ctx.sessionManager.getSessionId(), coordinator, active };
	};

	function readBranch(ctx: ExtensionContext): SwarmState {
		let pin: boolean | undefined;
		let active: DelegationMode | undefined;
		let pool: ForemanPool | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === FOREMAN) {
				const data = entry.data as ForemanEntry | undefined;
				if (data?.active === false) {
					active = "off";
				} else {
					pool = data?.active === true && isForemanPool(data.pool) ? data.pool : undefined;
					active = pool ?? "off";
				}
			} else if (isPin(entry)) {
				pin = entry.data?.base;
			} else if (entry.customType === NAME) {
				const data = entry.data as { active?: unknown } | undefined;
				if (typeof data?.active === "boolean") active = data.active ? NAME : "off";
			}
		}
		const base = pin ?? ctx.sessionManager.getEntries().find(isPin)?.data?.base;
		const unpinned = () => configured && !ctx.sessionManager.getEntries().some(isConversationEntry);
		return { base, pinned: pin !== undefined, active: active ?? ((base ?? unpinned()) ? NAME : "off"), pool };
	}

	function arenaStatus(ctx: ExtensionContext): string {
		return `Arena is on. Concurrency limit: ${arenaConcurrency(ctx)}. ${arenaActivity?.(ctx) ?? ""}`.trimEnd();
	}

	const setStatus = (ctx: ExtensionContext, active: DelegationMode) => {
		try {
			const text = formatModeStatus(ctx.sessionManager.getSessionId(), active);
			ctx.ui.setStatus(NAME, active === NAME ? text : undefined);
			ctx.ui.setStatus(FOREMAN, typeof active === "object" ? text : undefined);
		} catch {}
	};

	const isOn = (ctx: ExtensionContext): boolean => {
		const sid = ctx.sessionManager.getSessionId();
		if (cachedMode && cachedMode.sessionId === sid) {
			return cachedMode.coordinator && cachedMode.active !== "off";
		}
		const coordinator = isCoordinator(ctx);
		const active: DelegationMode = coordinator ? readBranch(ctx).active : "off";
		cachedMode = { sessionId: sid, coordinator, active };
		return active !== "off";
	};

	const onBoard = (board: StoredBoard) => {
		if (!currentCtx) return;
		try {
			if (board.sessionId !== currentCtx.sessionManager.getSessionId()) return;
			const { active } = readBranch(currentCtx);
			if (active !== "off") setStatus(currentCtx, active);
		} catch {}
	};
	const unsubBoard = subscribeBoards(onBoard);

	function applyState(ctx: ExtensionContext, active: DelegationMode): void {
		currentCtx = ctx;
		setCachedMode(ctx, true, active);
		const sid = ctx.sessionManager.getSessionId();
		setStatus(ctx, active);
		const swarmOn = active === NAME;
		const foremanPool = typeof active === "object" ? active : undefined;
		kernel.host.sessionModes.set(sid, NAME, swarmOn);
		kernel.setForemanPool(sid, foremanPool);
		kernel.setSwarmActive(sid, swarmOn);
	}

	function setSwarmForCtx(ctx: ExtensionContext, next: boolean): boolean {
		const { active } = readBranch(ctx);
		const wasSwarm = active === NAME;
		if (next !== wasSwarm || typeof active === "object") {
			pi.appendEntry<SwarmEntry>(NAME, { active: next });
			applyState(ctx, next ? NAME : "off");
			return true;
		}
		applyState(ctx, active);
		return false;
	}

	function activateForeman(ctx: ExtensionContext, active: DelegationMode, next: ForemanPool): void {
		if (typeof active === "object" && samePool(active, next)) return;
		pi.appendEntry<ForemanEntry>(FOREMAN, { active: true, pool: next });
		applyState(ctx, next);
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
			setCachedMode(ctx, false, "off");
		}
	});
	pi.on("session_tree", async (_event, ctx) => {
		invalidateCache(ctx);
		if (isCoordinator(ctx)) showBranch(ctx);
		else setCachedMode(ctx, false, "off");
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!isCoordinator(ctx)) return undefined;
		if (readBranch(ctx).base === undefined) await refreshDefault();
		let state = readBranch(ctx);
		if (!state.pinned) {
			const pinned = state.base ?? (state.active === NAME && !ctx.sessionManager.getEntries().some(isConversationEntry));
			pi.appendEntry<SwarmEntry>(NAME, { base: pinned });
			state = readBranch(ctx);
			applyState(ctx, state.active);
		}
		setCachedMode(ctx, true, state.active);
		if (state.base) event.systemPromptOptions.sections[NAME] = SECTION_TEXT;
		const base = state.base ? ON_TEXT : OFF_TEXT;
		const next =
			state.active === NAME ? ON_TEXT : state.active === "off" ? OFF_TEXT : foremanPrompt(state.active, arenaConcurrency(ctx));
		const seen = readSeen(ctx, base);
		const told = seen ?? readTold(ctx, base);
		if (told === next && (seen !== undefined || next === base)) return undefined;
		if (told.startsWith(FOREMAN_PREFIX) && typeof state.active !== "object") {
			return hidden(`${next} Foreman mode is off. Ignore earlier Foreman instructions and worker slots.`);
		}
		return hidden(next);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		unsubBoard();
		invalidateCache(ctx);
		currentCtx = undefined;
		const sid = ctx.sessionManager.getSessionId();
		kernel.host.sessionModes.set(sid, NAME, false);
		kernel.setForemanPool(sid, undefined);
		kernel.setSwarmActive(sid, false);
	});

	function canRun(command: string, ctx: ExtensionContext): boolean {
		pi.appendEntry("pi-extensions.command", { command, kind: "extension", extension: "orchestration" });
		if (isCoordinator(ctx)) return true;
		notify(ctx, `/${command} works only in top-level TUI and RPC sessions.`, "warning");
		return false;
	}

	pi.registerCommand(NAME, {
		description:
			"Toggle swarm mode 🐝, background workers so the session keeps answering: /swarm [on | off | status | board [clear] | default [on | off]]",
		handler: async (args, ctx) => {
			if (!canRun(NAME, ctx)) return;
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
				await writeJsonFile(agentDir(), swarmConfigPath(), { default: value === "on" });
				configured = value === "on";
				showBranch(ctx);
				notify(ctx, `Default for new sessions: ${value}. Sessions that have had a first run keep their swarm setting.`);
				return;
			}
			const { active } = readBranch(ctx);
			const swarmOn = active === NAME;
			if (action === "status") {
				notify(ctx, swarmOn ? NOTES.isOn : NOTES.isOff);
				if (typeof active === "object") notify(ctx, foremanStatus(true, active, arenaStatus(ctx)));
				return;
			}
			if (action === "board" || action.startsWith("board ")) {
				handleBoardSubcommand(action.slice(5).trim(), ctx, active, NAME);
				return;
			}
			if (!["", "on", "off"].includes(action)) {
				notify(ctx, USAGE, "warning");
				return;
			}
			const next = action === "" ? !swarmOn : action === "on";
			if (next === swarmOn && typeof active !== "object") {
				notify(ctx, next ? NOTES.alreadyOn : NOTES.alreadyOff);
				return;
			}
			setSwarmForCtx(ctx, next);
			notify(ctx, next ? NOTES.on : NOTES.off);
		},
	});

	pi.registerCommand(FOREMAN, {
		description: `Coordinate approved background workers with Blind Arena and personal review: ${FOREMAN_USAGE}`,
		handler: async (args, ctx) => {
			if (!canRun(FOREMAN, ctx)) return;
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const [first = "", ...rest] = tokens;
			const keyword = first.toLowerCase();
			const { active, pool } = readBranch(ctx);
			const on = typeof active === "object";

			if (keyword === "board") {
				handleBoardSubcommand(rest.join(" ").toLowerCase(), ctx, active, FOREMAN);
				return;
			}

			if (keyword === "concurrency") {
				const current = arenaConcurrency(ctx);
				const value = rest.length === 0 ? current : Number(rest[0]);
				if (rest.length > 1 || (rest.length === 1 && !/^[1-9]\d*$/.test(rest[0]!)) || !Number.isSafeInteger(value)) {
					notify(ctx, `Usage: ${CONCURRENCY_USAGE}`, "warning");
					return;
				}
				if (value !== current) pi.appendEntry(CONCURRENCY, value);
				notify(ctx, `Arena concurrency limit: ${value}. Matches count until the verdict.`);
				return;
			}

			if (keyword === "arena") {
				const action = rest[0]?.toLowerCase() ?? "status";
				if (rest.length > 1 || !["on", "off", "status"].includes(action)) {
					notify(ctx, `Usage: ${ARENA_USAGE}`, "warning");
					return;
				}
				if (!on && action === "on") {
					notify(ctx, `Activate Foreman with a worker pool before turning on Arena. Use ${pool ? "/foreman on" : SETUP}.`, "warning");
					return;
				}
				const enabled = on && active.arena === true;
				if (!on || action === "status" || enabled === (action === "on")) {
					notify(ctx, enabled ? `Foreman ${arenaStatus(ctx)}` : "Foreman Arena is off.");
					return;
				}
				activateForeman(ctx, active, withArena(active, action === "on"));
				notify(
					ctx,
					action === "on"
						? "Foreman Arena is on. Each match runs two workers and may increase usage. Takes effect with the next prompt."
						: "Foreman Arena is off. Takes effect with the next prompt.",
				);
				return;
			}

			if (rest.length === 0 && (keyword === "status" || (keyword === "on" && on))) {
				notify(ctx, foremanStatus(on, pool, arenaStatus(ctx)));
				return;
			}

			if (rest.length === 0 && (keyword === "off" || (keyword === "" && on))) {
				if (on) {
					pi.appendEntry<ForemanEntry>(FOREMAN, { active: false });
					applyState(ctx, "off");
				}
				notify(ctx, on ? "Foreman mode off. Takes effect with the next prompt." : "Foreman mode is already off.");
				return;
			}

			if (keyword === "models" && rest.length === 0) {
				notify(ctx, `Choose or edit Foreman workers headlessly with ${SETUP}.`, "info");
				return;
			}

			const resume = rest.length === 0 && (keyword === "" || keyword === "on");
			const sid = ctx.sessionManager.getSessionId();
			const branchCtx = currentCtx;
			const isCurrent = () => branchCtx === currentCtx && ctx.sessionManager.getSessionId() === sid;
			const path = foremanConfigPath();

			let saved = pool;
			if (!saved && resume) {
				saved = await readJsonFile<ForemanPool | undefined>(
					path,
					(value) => (isForemanPool(value) ? value : undefined),
					undefined,
					() => {
						if (isCurrent()) notify(ctx, `Ignoring invalid worker choices in ${path}.`, "warning");
					},
				);
				if (!isCurrent()) return;
			}

			let next: ForemanPool;
			let reused = false;
			try {
				const registry = ctx.modelRegistry as ForemanModelRegistry | undefined;
				if (!resume) {
					next = verifyForemanPool(registry, tokens);
				} else if (saved) {
					next = verifyForemanPool(registry, [], saved);
					reused = true;
				} else {
					notify(ctx, `Choose workers first. Use ${SETUP}.`, "warning");
					return;
				}
			} catch (error) {
				if (!isCurrent()) return;
				if (error instanceof WorkerVerifierUnavailableError) {
					const mode = active === NAME ? "Swarm remains on." : on ? "Foreman remains on." : "Swarm and Foreman remain off.";
					notify(ctx, `${error.message}\n${mode}`, "warning");
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				notify(ctx, `${message}\nUse ${SETUP}.`, "warning");
				return;
			}

			// Each fresh activation enables Arena by default. Pool edits while already in Foreman preserve the Arena setting.
			next = withArena(next, !on || active.arena === true);
			activateForeman(ctx, active, next);
			notify(ctx, foremanStatus(true, next, arenaStatus(ctx)));

			// Re-enabling a remembered/branch pool does not overwrite the saved file.
			if (reused) return;
			try {
				await writeJsonFile(agentDir(), path, {
					workers: next.workers,
					...(next.thinking !== undefined ? { thinking: next.thinking } : {}),
				});
			} catch (error) {
				if (currentCtx?.sessionManager.getSessionId() === sid) {
					notify(ctx, `Could not save worker choices to ${path}. ${error}`, "warning");
				}
			}
		},
	});

	return isOn;
}
