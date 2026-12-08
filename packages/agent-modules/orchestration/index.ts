/**
 * packages/agent-modules/orchestration/index.ts — Unified Pika-native orchestration extension.
 *
 * Replaces `subagents/`, `delegation/`, `herder/`, and `council/` with ONE cohesive kernel:
 * - Unified `WorkerRuntime` + `WorktreePool` (conflict-free auto-land + Herder ro/rw leases)
 * - 4 cohesive tools: `worker`, `board`, `herder`, and opt-in `council`
 * - Headless slash commands: `/agents`, `/swarm`, `/herder`, `/herder-improve`, `/herder-simplify`, opt-in `/council`
 * - Unified `OrchestrationHostBridge` (`Symbol.for("pi-pika.orchestration")`) + `activeDescendants` contributor
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getHostConfig } from "../runtime-registry.ts";
import { registerAgentsCommand } from "./src/commands.ts";
import { registerCouncil } from "./src/council/index.ts";
import { registerHerder } from "./src/herder/index.ts";
import { getOrchestrationKernel, type OrchestrationKernel } from "./src/kernel.ts";
import { registerSwarmBoard } from "./src/swarm/board.ts";
import { registerSwarmCoach } from "./src/swarm/coach.ts";
import { registerSwarmMode } from "./src/swarm/mode.ts";
import { registerWorkerTool } from "./src/worker-tool.ts";

function isCouncilEnabledByConfig(): boolean {
	const hostOptional = getHostConfig()?.optionalModules;
	if (Array.isArray(hostOptional) && hostOptional.some((m) => m.trim().toLowerCase() === "council")) {
		return true;
	}
	const envOptional = process.env.PIKA_OPTIONAL_MODULES;
	if (typeof envOptional === "string" && envOptional.trim()) {
		return envOptional
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.includes("council");
	}
	return false;
}

export function createOrchestrationExtension(kernelOverride?: OrchestrationKernel) {
	return function orchestrationExtension(pi: ExtensionAPI): void {
		const kernel = kernelOverride ?? getOrchestrationKernel();
		let activeSessionId: string | undefined;
		let detachChannel: (() => void) | undefined;

		const attachForContext = (ctx: ExtensionContext) => {
			const sid = ctx.sessionManager.getSessionId();
			if (activeSessionId === sid && detachChannel) return;
			detachChannel?.();
			activeSessionId = sid;
			kernel.ensureSession(sid);
			detachChannel = kernel.runtime.attachSessionChannel(sid, pi);
		};

		pi.on("session_start", (_event, ctx) => attachForContext(ctx));
		pi.on("session_tree", (_event, ctx) => attachForContext(ctx));
		pi.on("agent_start", (_event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			if (sid) kernel.runtime.onParentAgentStart(sid);
		});
		pi.on("turn_end", (event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			const stopReason = (event as { message?: { stopReason?: string } } | undefined)?.message?.stopReason;
			if (sid) kernel.runtime.onParentTurnEnd(sid, stopReason);
		});
		pi.on("agent_end", (_event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			if (sid) kernel.runtime.onParentAgentEnd(sid);
		});
		pi.on("session_shutdown", async (_event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			detachChannel?.();
			detachChannel = undefined;
			activeSessionId = undefined;
			if (sid) {
				await kernel.runtime.disposeSession(sid);
				kernel.removeSession(sid);
			}
		});

		const isSwarmOn = registerSwarmMode(pi, kernel);
		registerSwarmBoard(pi, kernel, isSwarmOn);
		registerSwarmCoach(pi, kernel, isSwarmOn);
		registerWorkerTool(pi, kernel, isSwarmOn);
		registerAgentsCommand(pi, kernel);
		registerHerder(pi, kernel);

		if (isCouncilEnabledByConfig()) {
			registerCouncil(pi, kernel);
		}
	};
}

export default createOrchestrationExtension();

export { getOrchestrationKernel, OrchestrationKernel } from "./src/kernel.ts";
export { CompletionOutbox } from "./src/outbox.ts";
export { loadRoles, resolveRole, setRoleModelOverride } from "./src/roles.ts";
export { WorkerRuntime } from "./src/runtime.ts";
export { openVcs } from "./src/vcs.ts";
export { acquireWorkerWorktree, finalizeWorkerWorktree } from "./src/worktree.ts";
