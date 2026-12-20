import { type ExtensionAPI, type ExtensionContext, getAgentDir, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../../../host-context.ts";
import { checkDaemonAccess, loadMemorySettings, type MemorySettings } from "../../config.ts";
import { resolveRepository } from "../../repository.ts";
import { completeSubcommand, cwdOf, errorText, isChildLink, isConversation, isTopLevelMode, omitUndefined, plural, raceTimeout, unrefTimer } from "../../util.ts";
import { MemoryServerError } from "../client.ts";
import { DREAM_ENTRY, type DreamRecord } from "../entries.ts";
import type { MemoryView } from "../format.ts";
import { memoryLogItems, showMemoryLog } from "../log.ts";
import { scopeParamsFromRepo, where } from "../tools.ts";
import { READ_TOOLS, SESSION_LINK_TYPE, spawnDreamChild } from "./child.ts";
import { kickoffText } from "./prompt.ts";
import { daemonAccessChange, type DreamChild, type DreamMode, DreamRun, dreamLimits, type Grant, type SpawnOptions } from "./run.ts";
import { type LeaseServer, leaseServerFromHost, send } from "./server.ts";
import { dreamTools } from "./tools.ts";

export { dreamTools, kickoffText, READ_TOOLS, SESSION_LINK_TYPE, spawnDreamChild, DreamRun, dreamLimits };
export type { DreamChild, DreamMode, Grant, LeaseServer, SpawnOptions };

export const dreamRuntime: { spawn: (options: SpawnOptions) => Promise<DreamChild> } = { spawn: spawnDreamChild };

const INDEX_TIMEOUT_MS = 5_000;
const RELEASE_WAIT_MS = 5_000;
const STATUS_KEY = "pika-memory";
const USAGE = "Usage: /memory [status|dream|stop|log]";
const SUBCOMMANDS = ["status", "dream", "stop", "log"];
const CONVERSATION_NO_DREAM = "conversation sessions do not have project memory to dream over";
const NOT_DUE_REASON = new Map<unknown, string>([
	["cooldown", "the last dream finished less than 4 hours ago"],
	["quota", "3 automatic dreams ran today already"],
	["no_activity", "no session has new entries"],
]);

const DREAM_STATE_KEY = "pika.memory.dream";
interface Starting { owner: object; cancelled?: string }
interface Shared { running?: DreamRun; starting?: Starting; last?: DreamRun; released?: Promise<void> }
const fallbackShared: Shared = {};
const shared = (host?: AgentHostContext): Shared =>
	host ? host.getOrCreateState<Shared>(DREAM_STATE_KEY, () => ({})) : fallbackShared;

export const currentDream = (host?: AgentHostContext): DreamRun | undefined => {
	const s = shared(host);
	return s.running ?? s.last;
};
const isTopLevel = (ctx: ExtensionContext): boolean => isTopLevelMode(ctx) && !isChildLink(ctx);

function accessProblem(host: AgentHostContext, cwd: string): string | undefined {
	const c = checkDaemonAccess(host, cwd);
	if (c.ok) return undefined;
	return c.kind === "disabled" ? `pika is disabled: ${c.cause}`
		: c.kind === "unconfigured" ? "pika is not connected to a server"
		: `pika's exclude list covers ${cwd}`;
}

type Model = NonNullable<ExtensionContext["model"]>;
function pickModel(ctx: ExtensionContext, settings: MemorySettings): { model?: Model; note?: string } {
	if (settings.dreamModel) {
		const slash = settings.dreamModel.indexOf("/");
		const found = ctx.modelRegistry.find(settings.dreamModel.slice(0, slash), settings.dreamModel.slice(slash + 1));
		if (found) return { model: found };
	}
	const name = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
	return { model: ctx.model, note: `memory.dreamModel ${settings.dreamModel ? `${settings.dreamModel} was not found` : "is not set"}; dreams use this session's model, ${name}` };
}

function modelRuntimeOf(registry: unknown): ModelRuntime | undefined {
	const runtime = (registry as { runtime?: { getModel?: unknown } } | undefined)?.runtime;
	return typeof runtime?.getModel === "function" ? (runtime as ModelRuntime) : undefined;
}

function leaseRefusal(error: unknown): string {
	if (!(error instanceof MemoryServerError)) return errorText(error);
	const { status, body } = error;
	const details = body.details && typeof body.details === "object" && !Array.isArray(body.details)
		? (body.details as Record<string, unknown>)
		: undefined;
	const code = typeof body.error === "string" ? body.error : undefined;
	if (status === 409 && code === "dream_busy") return `another dream holds this project's lease${typeof details?.expiresAt === "string" ? ` until ${details.expiresAt}` : ""}`;
	if (status === 409 && code === "dream_not_due") return `${NOT_DUE_REASON.get(details?.reason) ?? "it is not due"}${typeof details?.retryAt === "string" ? `; next possible at ${details.retryAt}` : ""}`;
	if (status === 404) return "the pika server has no memory dream API (HTTP 404): it needs a newer pika";
	if (status === 400) {
		const reason = typeof body.message === "string" && body.message.trim() ? body.message.trim() : "bad request";
		return `the pika server refused the request: ${reason}`;
	}
	return error.message;
}

export default function dreamExtension(pi: ExtensionAPI, host: AgentHostContext = createAgentHostContext()): void {
	const self = {};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let waiting = false, uiDepth = 0, replaced = false;
	let settledCtx: ExtensionContext | undefined;
	let activeCwd: string | undefined;

	const cancelIdle = () => { clearTimeout(timer); timer = undefined; waiting = false; };

	function arm(ctx: ExtensionContext): void {
		cancelIdle();
		if (isConversation(host)) return;
		const settings = loadMemorySettings(host);
		if (!settings.autoDream) return;
		waiting = true;
		settledCtx = ctx;
		timer = unrefTimer(setTimeout(() => fire(ctx), settings.dreamIdleMinutes * 60_000));
	}

	const rearm = () => {
		if (waiting && uiDepth === 0 && settledCtx) { try { arm(settledCtx); } catch { waiting = false; } }
	};

	function fire(ctx: ExtensionContext): void {
		timer = undefined;
		if (!waiting) return;
		waiting = false;
		try {
			if (isConversation(host) || !ctx.isIdle() || ctx.hasPendingMessages() || uiDepth > 0) return;
			if (!isTopLevel(ctx) || !loadMemorySettings(host).autoDream || !ctx.sessionManager.getSessionFile() || accessProblem(host, cwdOf(ctx))) return;
		} catch { return; }
		void begin(ctx, "auto").catch(() => {});
	}

	function preempt(reason: string): void {
		const state = shared(host);
		if (state.starting?.owner === self) state.starting.cancelled ??= reason;
		if (state.running?.owner === self) state.running.stop("stopped", reason);
	}

	const unsubDaemonPreempt = host.daemon?.dream?.onPreempt((preemptCwd) => {
		if (!activeCwd || preemptCwd === activeCwd) {
			cancelIdle();
			preempt("another session became active in this project");
		}
	});

	function record(ctx: ExtensionContext, run: DreamRun): void {
		try {
			if (replaced || run.owner !== self || !isTopLevel(ctx) || ctx.sessionManager.getSessionId() !== run.options.parentSessionId) return;
			pi.appendEntry<DreamRecord>(DREAM_ENTRY, run.record());
		} catch { /* stale context after session switch */ }
	}

	async function begin(ctx: ExtensionContext, mode: DreamMode): Promise<{ run?: DreamRun; text: string }> {
		if (isConversation(host)) return { text: CONVERSATION_NO_DREAM };
		const state = shared(host);
		if (state.running?.ended) return { text: "the last dream is still waiting for its commit's answer" };
		if (state.running || state.starting) return { text: "a dream is already running in this pi process; /memory stop stops it" };
		const cwd = cwdOf(ctx);
		const problem = accessProblem(host, cwd);
		if (problem) return { text: problem };
		const server = leaseServerFromHost(host, cwd);
		if (!server) return { text: "pika is not connected to a server" };
		const { model } = pickModel(ctx, loadMemorySettings(host));
		if (!model) return { text: "this session has no model to dream with; select one, or set memory.dreamModel" };
		const starting: Starting = { owner: self };
		state.starting = starting;
		const cancelled = () => starting.cancelled ?? daemonAccessChange(host, server, cwd);
		try {
			await raceTimeout(state.released?.catch(() => {}), RELEASE_WAIT_MS, true);
			const repository = where(await resolveRepository(cwd));
			let why = cancelled();
			if (why) return { text: why };
			if (!repository.project && !repository.repository) return { text: `${cwd} is not in a git repository pika can name, so it has no project memory to dream over` };
			const scopeParams = scopeParamsFromRepo(repository, false);
			const parentSessionId = ctx.sessionManager.getSessionId();
			const parentSessionFile = ctx.sessionManager.getSessionFile();
			let grant: Grant;
			try {
				grant = await send<Grant>(server, "POST", "/memory/dream/lease", {
					body: omitUndefined({
						scopeKey: scopeParams.scopeKey,
						projectName: scopeParams.projectName,
						sessionId: parentSessionId,
						mode,
					}),
					resolveProjectScope: scopeParams.resolveProjectScope,
				});
			} catch (error) {
				return { text: leaseRefusal(error) };
			}
			if (!grant?.lease?.id) return { text: "the pika server sent no lease" };
			grant.sessions = Array.isArray(grant.sessions) ? grant.sessions : [];
			const release = (reason: string) => {
				state.released = send(server, "POST", `/memory/dream/${encodeURIComponent(grant.lease.id)}/release`, { body: { outcome: "aborted" } }).then(() => {}, () => {});
				return { text: reason };
			};
			if ((why = cancelled())) return release(why);
			const view = await send<MemoryView>(server, "GET", "/memory", {
				query: omitUndefined({ scopeKey: scopeParams.scopeKey, projectName: scopeParams.projectName }),
				resolveProjectScope: scopeParams.resolveProjectScope,
				timeoutMs: INDEX_TIMEOUT_MS,
			}).catch(() => undefined);
			const index = typeof view?.index === "string" ? view.index : null;
			const notes = Array.isArray(view?.notes) ? view.notes : [];
			if ((why = cancelled())) return release(why);
			const ui = ctx.hasUI ? { setStatus: (t: string | undefined) => ctx.ui.setStatus(STATUS_KEY, t), notify: (t: string, k: "info" | "warning" | "error") => ctx.ui.notify(t, k) } : undefined;
			const run = new DreamRun(omitUndefined({
				owner: self, host, mode, grant, server, cwd, parentSessionId, parentSessionFile: parentSessionFile || undefined,
				agentDir: host.config.agentDir ?? getAgentDir(), model, thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel() ?? undefined,
				modelRuntime: modelRuntimeOf(ctx.modelRegistry), ui,
				spawn: (options: SpawnOptions) => dreamRuntime.spawn(options),
				tools: (current: DreamRun) => dreamTools(current),
				kickoff: (current: DreamRun) => kickoffText(current, index, notes),
				onEnd: (ended: DreamRun) => {
					const now = shared(host);
					if (now.running === ended) now.running = undefined;
					now.last = ended;
					now.released = ended.released;
					record(ctx, ended);
				},
			}));
			state.running = run;
			void run.start().catch((error: unknown) => run.stop("failed", errorText(error)));
			return { run, text: `dreaming over ${plural(grant.sessions.length, "session")} of ${grant.lease.scope?.label ?? "this project"} on ${model.provider}/${model.id}` };
		} finally {
			if (state.starting === starting) state.starting = undefined;
		}
	}

	function statusText(ctx: ExtensionContext): string {
		const settings = loadMemorySettings(host);
		const { model, note } = pickModel(ctx, settings);
		const problem = isConversation(host) ? CONVERSATION_NO_DREAM : accessProblem(host, cwdOf(ctx));
		return [
			`Dreams: automatic dreams ${settings.autoDream ? "on" : "off"} (memory.autoDream), after ${plural(settings.dreamIdleMinutes, "idle minute")} (memory.dreamIdleMinutes).`,
			note ? `Dream model: ${note}.` : `Dream model: ${model ? `${model.provider}/${model.id}` : "none"} (memory.dreamModel).`,
			`Caps: stop past ${dreamLimits.abortTurns} turns, ${dreamLimits.maxTokens} budget tokens (cache reads count a tenth), or ${Math.round(dreamLimits.maxMs / 60_000)} minutes; `
				+ `wrap up at ${dreamLimits.wrapUpTurns} turns, ${Math.round(dreamLimits.wrapUpShare * 100)}% of the tokens or time, or a context past ${dreamLimits.wrapUpContext} tokens.`,
			...(problem ? [`This session cannot dream: ${problem}.`] : []),
			currentDream(host)?.describe() ?? "No dream has run in this pi process.",
		].join("\n");
	}

	pi.on("session_start", (_event, ctx) => {
		cancelIdle();
		uiDepth = 0;
		try { activeCwd = cwdOf(ctx); } catch { activeCwd = undefined; }
	});
	pi.on("agent_settled", (_event, ctx) => { try { if (isTopLevel(ctx)) arm(ctx); } catch { /* dreams never fail a turn */ } });
	pi.on("user_bash", () => { rearm(); return undefined; });
	pi.on("ui_prompt_start", () => { uiDepth++; clearTimeout(timer); timer = undefined; });
	pi.on("ui_prompt_end", () => { uiDepth = Math.max(0, uiDepth - 1); rearm(); });
	pi.on("input", (event, ctx) => {
		if (event.source !== "extension") {
			cancelIdle();
			preempt("the user sent a message");
			try { host.daemon?.dream?.notifyActivity(cwdOf(ctx)); } catch {}
		}
		return undefined;
	});
	pi.on("before_agent_start", (_event, ctx) => {
		cancelIdle();
		preempt("the session started a run");
		try { host.daemon?.dream?.notifyActivity(cwdOf(ctx)); } catch {}
		return undefined;
	});
	pi.on("session_shutdown", async (event) => {
		unsubDaemonPreempt?.();
		cancelIdle();
		settledCtx = undefined;
		activeCwd = undefined;
		if (event.reason !== "quit" && event.reason !== "reload") replaced = true;
		const run = shared(host).running;
		preempt("the session ended");
		if (run?.owner === self) await raceTimeout(run.done, dreamLimits.shutdownMs + 1_000);
	});

	pi.registerCommand("memory", {
		description: "Show memory dream status, start a dream now, stop the running one, or browse this branch's memory activity",
		getArgumentCompletions: (prefix) => completeSubcommand(SUBCOMMANDS, prefix),
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "memory", kind: "extension", extension: "pika" });
			const notify = (text: string, type: "info" | "warning" | "error" = "info") => ctx.ui.notify(text, type);
			const [command = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			if (rest.length) { notify(USAGE, "error"); return; }
			if (command === "status") notify(statusText(ctx));
			else if (command === "dream") {
				if (!ctx.isIdle()) { notify("pika memory: the agent is busy; run /memory dream once it is idle.", "warning"); return; }
				const { run, text } = await begin(ctx, "manual");
				notify(`pika memory: ${run ? text : `no dream: ${text}`}.`, run ? "info" : "warning");
			} else if (command === "stop") {
				const { running: run, starting } = shared(host);
				if (run && !run.ended) run.stop("stopped", "stopped with /memory stop");
				else if (starting) { starting.cancelled ??= "stopped with /memory stop"; notify("pika memory: the dream being requested will not start."); }
				else notify(run ? "pika memory: the dream is stopping; it waits for its commit's answer." : "pika memory: no dream is running.");
			} else if (command === "log") await showMemoryLog(ctx, memoryLogItems(ctx.sessionManager.getBranch()));
			else notify(USAGE, "error");
		},
	});
}
