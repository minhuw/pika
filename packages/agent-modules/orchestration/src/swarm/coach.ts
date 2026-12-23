/**
 * swarm/coach.ts — Lightweight Swarm coach (context nudges, stalled worker reminders, blocked-card alerts).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OrchestrationKernel } from "../kernel.ts";
import type { OrchestrationWorker } from "../types.ts";
import { getBoard, type StoredBoard, subscribeBoards } from "./board.ts";

export const COACH = {
	contextShare: 50,
	stallMs: 10 * 60_000,
	activeToolStallMs: 25 * 60_000,
	checkMs: 60_000,
} as const;

const ENTRY = "swarm-coach";
const COORDINATOR = "coordinator";

export const contextText = (percent: number, foreman = false) =>
	foreman
		? `Foreman mode: your context is ${percent}% full. Give background workers small tasks with explicit file boundaries and acceptance checks. Review each diff and run the relevant checks yourself before marking the card done on board. Allow one targeted retry, then take over.`
		: `Swarm mode: your context is ${percent}% full. Delegate the remaining investigation and implementation to background workers and keep only their summaries.`;

interface StalledWorker {
	workerId: string;
	role: string;
	description?: string;
	idleMs: number;
	activeTool?: string;
}

interface BlockedCard {
	id: string;
	title: string;
	agent?: string;
	workerId?: string;
	note?: string;
}

interface TrackedWorker {
	worker: OrchestrationWorker;
	lastActivityAt: number;
	reported: boolean;
}

export interface CoachOptions {
	stallMs?: number;
	activeToolStallMs?: number;
	checkMs?: number;
	now?: () => number;
}

export const stallText = (workers: readonly StalledWorker[], foreman = false) => {
	const hasTool = (w: StalledWorker) => Boolean(w.activeTool);
	const anyActive = workers.some(hasTool);
	const allActive = workers.every(hasTool);
	const list = workers
		.map(({ workerId, role, description, idleMs, activeTool }) => {
			const mins = Math.floor(idleMs / 60_000);
			const detail = activeTool ? `running ${activeTool} for ${mins} min` : `idle ${mins} min`;
			return `${workerId} (${role}${description ? `, "${description}"` : ""}, ${detail})`;
		})
		.join("; ");
	const subject = workers.length === 1 ? "a background worker has" : `${workers.length} background workers have`;
	const reason = !anyActive
		? "run no tool and reported nothing for a while"
		: allActive
			? "been stuck in a tool call with no activity for a while"
			: "stalled with no activity for a while";
	const action = foreman
		? 'Inspect progress with `worker` (action "status", verbose: true). Review partial changes yourself. Use action "steer" for one targeted retry. If the worker stalls again, drop its card on `board` to stop it and take over.'
		: 'Inspect with `worker` (action "status", verbose: true), redirect with action "steer", or drop its card on `board` to stop and relaunch it.';
	return `${foreman ? "Foreman" : "Swarm"} mode: ${subject} ${reason}: ${list}. ${action}`;
};

export const blockedText = (cards: readonly BlockedCard[], foreman = false) => {
	const list = cards
		.map(({ id, title, agent, workerId, note }) => {
			const who = [agent, workerId].filter(Boolean).join(" ");
			return `${id} (${who ? `${who}, ` : ""}"${title}")${note ? `: ${note}` : ""}`;
		})
		.join("; ");
	const action = foreman
		? "Inspect the blocker yourself. Allow one targeted retry with a clear acceptance check, then take over if still blocked. Review the changes before marking the card done."
		: 'Inspect the blocker, steer the worker with `worker` (action "steer"), or take over the card.';
	return `${foreman ? "Foreman" : "Swarm"} mode: ${cards.length === 1 ? "a worker marked a board card" : `${cards.length} board cards were marked`} blocked: ${list}. ${action}`;
};

export function registerSwarmCoach(
	pi: ExtensionAPI,
	kernel: OrchestrationKernel,
	isOn: (ctx: ExtensionContext) => boolean,
	options: CoachOptions = {},
): void {
	const {
		stallMs = COACH.stallMs,
		activeToolStallMs = COACH.activeToolStallMs,
		checkMs = COACH.checkMs,
		now = Date.now,
	} = options;

	let nudged = false;
	let current: ExtensionContext | undefined;
	const tracked = new Map<string, TrackedWorker>();
	const reportedBlocked = new Map<string, string>();
	let timer: ReturnType<typeof setInterval> | undefined;

	const sessionIdOf = (ctx: ExtensionContext): string | undefined => {
		try {
			return ctx.sessionManager.getSessionId();
		} catch {
			return undefined;
		}
	};
	const isForeman = (ctx: ExtensionContext): boolean => {
		const sid = sessionIdOf(ctx);
		return sid !== undefined && kernel.host.sessionModes.has(sid, "foreman");
	};
	const isActive = (ctx: ExtensionContext): boolean => {
		try {
			return isOn(ctx);
		} catch {
			return false;
		}
	};
	const stopTimer = () => {
		if (timer !== undefined) clearInterval(timer);
		timer = undefined;
	};
	const sendSteer = (content: string, triggerTurn?: boolean): boolean => {
		try {
			pi.sendMessage(
				{ customType: ENTRY, content, display: false },
				triggerTurn ? { deliverAs: "steer", triggerTurn: true } : { deliverAs: "steer" },
			);
			return true;
		} catch {
			return false;
		}
	};

	function seedBlocked(ctx: ExtensionContext): void {
		reportedBlocked.clear();
		const sid = sessionIdOf(ctx);
		const board = sid ? getBoard(sid) : undefined;
		for (const c of board?.cards ?? []) {
			if (c.status === "blocked") reportedBlocked.set(c.id, c.note ?? "");
		}
	}

	function onBoard(board: StoredBoard): void {
		const ctx = current;
		if (!ctx || board.sessionId !== sessionIdOf(ctx)) return;
		const blockedIds = new Set(board.cards.filter((c) => c.status === "blocked").map((c) => c.id));
		for (const id of reportedBlocked.keys()) {
			if (!blockedIds.has(id)) reportedBlocked.delete(id);
		}
		if (!isActive(ctx)) return;
		const newlyBlocked = board.cards.filter(
			(c) => c.status === "blocked" && c.updatedBy !== COORDINATOR && reportedBlocked.get(c.id) !== (c.note ?? ""),
		);
		if (newlyBlocked.length > 0 && sendSteer(blockedText(newlyBlocked, isForeman(ctx)), true)) {
			for (const c of newlyBlocked) reportedBlocked.set(c.id, c.note ?? "");
		}
	}
	const unsubBoard = subscribeBoards(onBoard);

	function checkStalls(): void {
		const ctx = current;
		if (!ctx || !isActive(ctx)) return;
		const at = now();
		const marked = [...tracked.values()].filter(
			({ worker, lastActivityAt, reported }) =>
				!reported && worker.status === "running" && at - lastActivityAt >= (worker.activeTool ? activeToolStallMs : stallMs),
		);
		const stalled: StalledWorker[] = marked.map(({ worker, lastActivityAt }) => ({
			workerId: worker.id,
			role: worker.role,
			description: worker.description,
			idleMs: at - lastActivityAt,
			...(worker.activeTool ? { activeTool: worker.activeTool } : {}),
		}));
		if (stalled.length > 0 && sendSteer(stallText(stalled, isForeman(ctx)), true)) {
			for (const item of marked) item.reported = true;
		}
	}

	const unsubRuntime = kernel.runtime.subscribe((event) => {
		const ctx = current;
		if (!ctx) return;
		const sid = sessionIdOf(ctx);
		if (!sid || event.ownerSessionId !== sid) return;
		const worker = event.worker;
		if (worker.parentId !== undefined || worker.kind === "herder" || worker.kind === "council") return;
		if (event.type === "settled") {
			tracked.delete(worker.id);
		} else {
			tracked.set(worker.id, { worker, lastActivityAt: now(), reported: false });
		}
		if (tracked.size === 0) stopTimer();
		else if (timer === undefined) {
			timer = setInterval(checkStalls, checkMs);
			timer.unref?.();
		}
	});

	const resetContext = (ctx: ExtensionContext) => {
		nudged = false;
		current = ctx;
		seedBlocked(ctx);
	};

	pi.on("session_start", (_event, ctx) => {
		tracked.clear();
		stopTimer();
		resetContext(ctx);
	});
	pi.on("session_tree", (_event, ctx) => resetContext(ctx));
	pi.on("session_compact", () => {
		nudged = false;
	});
	pi.on("session_shutdown", () => {
		unsubBoard();
		unsubRuntime();
		current = undefined;
		tracked.clear();
		reportedBlocked.clear();
		stopTimer();
	});

	pi.on("turn_end", (event, ctx) => {
		if (nudged || event.toolResults.length === 0 || ctx.isIdle()) return;
		const percent = ctx.getContextUsage()?.percent;
		if (percent == null || percent < COACH.contextShare || !isOn(ctx)) return;
		nudged = true;
		sendSteer(contextText(Math.floor(percent), isForeman(ctx)));
	});
}
