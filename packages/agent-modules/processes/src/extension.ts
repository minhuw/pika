import { join } from "node:path";
import { getAgentDir, getShellConfig, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveHostAgentDir, type AgentHostContext } from "../../host-context.ts";
import { registerBash } from "./bash.ts";
import { SandboxProcessAdapter, bindSandboxExecutor, resolveLaunchGateForSession } from "./sandbox/adapter.ts";
import type { LaunchGate } from "../../sandbox-contract.ts";
import { registerPsCommand } from "./commands.ts";
import { announceChange, serveFooter } from "./footer.ts";
import { registerBashGuard } from "./guard.ts";
import { createNotifier } from "./notify.ts";
import { requireManager, sharedState, type SharedState } from "./state.ts";
import { registerTools } from "./tools.ts";
import type { ManagerOptions, ProcessManager } from "./types.ts";

export type CreateManager = (options: ManagerOptions) => ProcessManager;

function startManager(create: CreateManager, state: SharedState, host?: AgentHostContext): ProcessManager {
	const shell = getShellConfig();
	if (shell.commandTransport === "stdin") throw new Error(`processes: shell ${shell.shell} takes commands on stdin, which process_start does not support.`);
	const sandboxRequired = host?.config?.sandbox?.execFloor !== undefined && host.config.sandbox.execFloor !== "full";
	state.manager = create({
		stateDir: join(resolveHostAgentDir(host) ?? getAgentDir(), "processes"),
		shell: { shell: shell.shell, args: shell.args },
		...(sandboxRequired ? { sandboxRequired: true } : {}),
	});
	if (!state.exitHookInstalled) {
		state.exitHookInstalled = true;
		process.on("exit", () => state.manager?.killAllSync());
	}
	return state.manager;
}

export function registerProcesses(pi: ExtensionAPI, create: CreateManager, host?: AgentHostContext): void {
	const state = sharedState(host);
	const getManager = () => requireManager(state);
	const instance = Symbol("processes instance");
	let close: (() => void) | undefined;

	const sandboxAdapter = new SandboxProcessAdapter(() => state.manager);
	const sandboxRequired = host?.config?.sandbox?.execFloor !== undefined && host.config.sandbox.execFloor !== "full";
	const gateForSession = async (sessionObject: object): Promise<LaunchGate | undefined> =>
		resolveLaunchGateForSession(
			pi.events as unknown as Parameters<typeof resolveLaunchGateForSession>[0],
			sessionObject,
			sandboxAdapter,
			sandboxRequired,
		);
	// Child sessions keep their own sandbox authority pairing: register their session object and
	// gate resolver so controlling a child-owned process preserves that child's live policy.
	const childGateHook = host
		? {
				name: "processes",
				extensionFactory: (childPi: ExtensionAPI) => {
					const childGateForSession = async (sessionObject: object): Promise<LaunchGate | undefined> =>
						resolveLaunchGateForSession(
							childPi.events as unknown as Parameters<typeof resolveLaunchGateForSession>[0],
							sessionObject,
							sandboxAdapter,
							sandboxRequired,
						);
					childPi.on("session_start", (_event, childCtx) => {
						const sid = childCtx.sessionManager?.getSessionId?.();
						if (!sid) return;
						state.sessionObjects.set(sid, (childCtx as unknown as { sessionManager?: object }).sessionManager ?? childCtx);
						state.gateResolvers.set(sid, childGateForSession);
					});
					childPi.on("session_shutdown", (_event, childCtx) => {
						const sid = childCtx.sessionManager?.getSessionId?.();
						if (!sid) return;
						state.sessionObjects.delete(sid);
						state.gateResolvers.delete(sid);
					});
				},
			}
		: undefined;
	registerTools(pi, getManager, state, gateForSession);
	registerPsCommand(pi, getManager, state, gateForSession);
	// Every session but the root is a child (see SharedState.root).
	registerBash(pi, getManager, () => state.root !== instance, undefined, gateForSession);
	registerBashGuard(pi);

	pi.on("session_start", (event, ctx) => {
		if (!state.manager || (state.handoff && event.reason !== "startup")) {
			if (!state.manager) startManager(create, state, host);
			state.root = instance;
			state.handoff = false;
		}
		if (state.root === instance && host) host.childSessionHooks.sync("processes", childGateHook, true);
		close?.();
		const sessionId = ctx.sessionManager.getSessionId();
		const sessionObject = (ctx as unknown as { sessionManager?: object }).sessionManager ?? ctx;
		if (state.root === instance) {
			if (state.rootSessionId && state.rootSessionId !== sessionId) {
				state.sessionObjects.delete(state.rootSessionId);
				state.gateResolvers.delete(state.rootSessionId);
			}
			state.rootSessionId = sessionId;
		}
		state.sessionObjects.set(sessionId, sessionObject);
		state.gateResolvers.set(sessionId, gateForSession);
		const notifier = createNotifier(pi, ctx, sessionId, state);
		const unsub = state.manager!.subscribe((ev) => (ev.type === "changed" ? announceChange(pi.events) : notifier.handle(ev)));
		const stopFooter = serveFooter(pi.events, () => state.manager);
		// Single activeDescendants registration: live managed processes (services,
		// tasks, promoted foreground bash) count once toward idle hibernation.
		const disposeDescendants = host?.activeDescendants.register("processes", () => (state.manager ? state.manager.list().filter((p) => p.status === "starting" || p.status === "running" || p.status === "ready" || p.status === "stopping").length : 0));
		announceChange(pi.events);
		const unbindSandbox = bindSandboxExecutor(
			pi.events as unknown as Parameters<typeof bindSandboxExecutor>[0],
			sessionObject,
			sandboxAdapter,
		);
		close = () => { unsub(); stopFooter(); disposeDescendants?.(); unbindSandbox(); notifier.dispose(); };
	});

	pi.on("session_shutdown", async (event, ctx) => {
		close?.();
		close = undefined;
		const sessionId = ctx.sessionManager.getSessionId();
		state.sessionObjects.delete(sessionId);
		state.gateResolvers.delete(sessionId);
		if (state.root !== instance) {
			if (event.reason === "quit" && state.manager) {
				for (const [waitId, owner] of state.waits) {
					if (owner !== sessionId) continue;
					state.waits.delete(waitId);
					state.manager.cancelWait(waitId);
				}
			}
			return;
		}
		if (event.reason !== "quit") { state.handoff = true; return; }
		if (host) host.childSessionHooks.sync("processes", childGateHook, false);
		const manager = state.manager!;
		state.manager = undefined;
		state.root = undefined;
		state.rootSessionId = undefined;
		state.sessionObjects.clear();
		state.gateResolvers.clear();
		state.waits.clear();
		await manager.shutdown();
	});
}
