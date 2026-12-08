import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
	createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type CreateAgentSessionOptions, type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { getChildSessionHooks } from "../../../runtime-registry.ts";
import { SESSION_LINK_TYPE, STRUCTURED_OUTPUT_REJECTIONS, STRUCTURED_OUTPUT_TOOL, THINKING_LEVELS } from "../config.ts";
import { AgentError, type AgentRunner, type AgentRunRequest, type AgentRunResult, type OutputStore, type Usage } from "../types.ts";
import { raceTimeout } from "../utils.ts";
import { classifyMessage, toAgentError } from "./classify.ts";
import { allowedTools } from "./roles.ts";
import { checkSchema, createStructuredOutputTool, structuredReminder, type StructuredCapture } from "./structured.ts";

type Model = NonNullable<CreateAgentSessionOptions["model"]>;
type ThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;
type Settings = ReturnType<SettingsManager["getGlobalSettings"]>;

export interface PiRunnerOptions {
	modelRuntime?: ModelRuntime;
	inheritModel?: () => Model | undefined;
	inheritThinking?: () => ThinkingLevel | undefined;
	outputs?: OutputStore;
	agentDir?: string;
	settings?: (cwd: string, agentDir: string) => SettingsManager;
	abortGraceMs?: number;
	sessions?: { dir: string; runId: string; repo: string; parentSessionId?: string; parentSessionFile?: string };
}

const SHUTDOWN_TIMEOUT_MS = 3_000;
const STEP_SETTINGS: (keyof Settings)[] = [
	"defaultProvider", "defaultModel", "defaultThinkingLevel", "modelThinkingLevels", "thinkingBudgets", "transport", "retry", "compaction",
	"shellPath", "shellCommandPrefix", "images",
];

const childSessionHooks = (): InlineExtension[] => getChildSessionHooks().map((h) => ({ name: h.name, factory: h.extensionFactory }));

function stepSettings(cwd: string, agentDir: string): SettingsManager {
	const global = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings();
	return SettingsManager.inMemory(Object.fromEntries(STEP_SETTINGS.filter((k) => global[k] !== undefined).map((k) => [k, global[k]])), { projectTrusted: false });
}

export function modelRuntimeOf(registry: unknown): ModelRuntime | undefined {
	const runtime = (registry as { runtime?: { getModel?: unknown } } | undefined)?.runtime;
	return typeof runtime?.getModel === "function" ? (runtime as ModelRuntime) : undefined;
}

export function createPiAgentRunner(options: PiRunnerOptions = {}): AgentRunner {
	const agentDir = options.agentDir ?? getAgentDir();
	let runtime: Promise<ModelRuntime> | undefined = options.modelRuntime && Promise.resolve(options.modelRuntime);
	const modelRuntime = () => runtime ??= ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
	return { run: (request) => runAgent(request, { ...options, agentDir, modelRuntime }) };
}

interface RunContext extends Omit<PiRunnerOptions, "modelRuntime"> { agentDir: string; modelRuntime: () => Promise<ModelRuntime> }
type RunSessions = NonNullable<PiRunnerOptions["sessions"]>;

const settle = (work: Promise<unknown>, ms: number) => raceTimeout(work.catch(() => {}), ms, undefined, false).then(() => undefined);

async function runAgent(request: AgentRunRequest, context: RunContext): Promise<AgentRunResult> {
	if (request.signal.aborted) throw new AgentError("fatal", "aborted");
	const { role, schema } = request;
	const thinkingLevel = resolveThinking(request, context);
	if (schema) {
		const problems = checkSchema(schema);
		if (problems.length) throw new AgentError("fatal", `Invalid StructuredOutput schema: ${problems.join("; ")}`);
	}
	const capture: StructuredCapture | undefined = schema ? { accepted: false, rejections: 0 } : undefined;
	let turnRejected = false, session: AgentSession | undefined, unsubscribe: (() => void) | undefined;
	const watch = watchdog(request), hooks = childSessionHooks(), baseTools = allowedTools(role.write, role.tools);
	const sessionTools = [...baseTools, ...(baseTools.includes("find") ? ["fffind"] : []), ...(baseTools.includes("grep") ? ["ffgrep"] : []), ...(capture ? [STRUCTURED_OUTPUT_TOOL] : [])];
	try {
		session = await watch.race((async () => {
			const runtime = await context.modelRuntime(), model = resolveModel(role.model, runtime, context);
			const settingsManager = (context.settings ?? stepSettings)(request.cwd, context.agentDir);
			const loader = new DefaultResourceLoader({
				cwd: request.cwd, agentDir: context.agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
				extensionFactories: hooks,
				agentsFilesOverride: ({ agentsFiles }) => ({ agentsFiles: agentsFiles.filter((f) => within(f.path, [request.cwd, context.agentDir])) }),
				appendSystemPromptOverride: (base) => [...base, role.prompt],
			});
			await loader.reload();
			const created = await createAgentSession({
				cwd: request.cwd, agentDir: context.agentDir, modelRuntime: runtime, resourceLoader: loader, settingsManager,
				sessionManager: context.sessions
					? SessionManager.create(request.cwd, context.sessions.dir, context.sessions.parentSessionFile !== undefined ? { parentSession: context.sessions.parentSessionFile } : undefined)
					: SessionManager.inMemory(request.cwd),
				tools: sessionTools, customTools: schema && capture ? [createStructuredOutputTool(schema, capture)] : [],
				...(model && { model }), ...(thinkingLevel && { thinkingLevel }),
			});
			if (context.sessions) created.session.sessionManager.appendCustomEntry(SESSION_LINK_TYPE, sessionLink(request, context.sessions));
			return created.session;
		})(), (created) => void shutdown(created));
		const live = session;
		request.onSession?.({ id: live.sessionId, ...(live.sessionFile !== undefined && { file: live.sessionFile }) });
		if (hooks.length) {
			await watch.race(live.bindExtensions({}));
			const registered = new Set(live.getAllTools().map((t) => t.name));
			live.setActiveToolsByName(sessionTools.filter((name) => registered.has(name)));
		}
		unsubscribe = live.subscribe((event) => {
			watch.touch();
			request.onEvent?.(event.type);
			if (event.type === "turn_start") turnRejected = false;
			if (capture && event.type === "tool_execution_end" && event.toolName === STRUCTURED_OUTPUT_TOOL && event.isError) {
				capture.lastError = resultText(event.result);
				if (turnRejected) return;
				turnRejected = true;
				if (++capture.rejections >= STRUCTURED_OUTPUT_REJECTIONS) watch.fail(invalidOutput(capture));
			}
		});
		request.onLiveSession?.(live);
		await watch.race(converse(live, request, capture, watch));
		return result(live, capture, context.outputs);
	} catch (error) {
		if (session && watch.failed) await settle(session.abort(), context.abortGraceMs ?? 5_000);
		const failure = toAgentError(error);
		let transcriptRef: string | undefined;
		if (session && context.outputs) { try { transcriptRef = context.outputs.put(JSON.stringify(session.messages)); } catch {} }
		if (!transcriptRef) throw failure;
		throw new AgentError(failure.errorClass, failure.message, { ...(failure.cause !== undefined && { cause: failure.cause }), transcriptRef });
	} finally {
		watch.clear();
		unsubscribe?.();
		if (session) { await shutdown(session); request.onLiveSession?.(undefined); }
	}
}

function sessionLink(request: AgentRunRequest, run: RunSessions): object {
	const step = request.step;
	return {
		kind: "herder-step",
		...(run.parentSessionId !== undefined && { parentSessionId: run.parentSessionId }),
		...(run.parentSessionFile !== undefined && { parentSessionFile: run.parentSessionFile }),
		agentType: request.role.name, ...(step?.task !== undefined && { description: step.task }),
		herder: {
			runId: run.runId, stepKey: step?.key ?? request.role.name, stepId: step?.id ?? request.role.name,
			...(step?.task !== undefined && { task: step.task }), role: request.role.name, attempt: step?.attempt ?? 1,
			...(step?.launch !== undefined && { launch: step.launch }), repo: run.repo,
		},
	};
}

async function shutdown(session: AgentSession): Promise<void> {
	try {
		if (session.extensionRunner.hasHandlers("session_shutdown")) {
			await settle(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), SHUTDOWN_TIMEOUT_MS);
		}
	} catch {}
	session.dispose();
}

async function converse(session: AgentSession, request: AgentRunRequest, capture: StructuredCapture | undefined, watch: Watchdog): Promise<void> {
	let counted = capture?.rejections ?? 0;
	await session.prompt(request.prompt, { expandPromptTemplates: false });
	assertCompleted(session);
	while (capture && !capture.accepted) {
		if (capture.rejections === counted) capture.rejections++;
		if (capture.rejections >= STRUCTURED_OUTPUT_REJECTIONS) throw invalidOutput(capture);
		if (watch.failed) throw watch.failed;
		if (request.signal.aborted) throw new AgentError("fatal", "aborted");
		counted = capture.rejections;
		await session.prompt(structuredReminder(capture), { expandPromptTemplates: false });
		assertCompleted(session);
	}
}

const invalidOutput = (capture: StructuredCapture) =>
	new AgentError("invalid_output", `${STRUCTURED_OUTPUT_TOOL} rejected ${capture.rejections} times${capture.lastError ? `; last: ${capture.lastError}` : ""}`);

function assertCompleted(session: AgentSession): void {
	const last = session.messages.findLast((m) => m.role === "assistant");
	if (last?.role !== "assistant") return;
	if (last.stopReason === "error") {
		const message = last.errorMessage ?? "provider error";
		throw new AgentError(classifyMessage(message), message);
	}
	if (last.stopReason === "aborted") throw new AgentError("fatal", last.errorMessage ?? "aborted");
}

function result(session: AgentSession, capture: StructuredCapture | undefined, outputs: OutputStore | undefined): AgentRunResult {
	const usage: Usage = { input: 0, output: 0 };
	let cost: number | undefined;
	for (const m of session.messages) {
		if (m.role !== "assistant" || !m.usage) continue;
		usage.input += m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
		usage.output += m.usage.output;
		if (m.usage.cost) cost = (cost ?? 0) + m.usage.cost.total;
	}
	if (cost !== undefined) usage.cost = cost;
	return {
		text: session.getLastAssistantText() ?? "", usage,
		...(capture && { data: capture.data }),
		...(outputs && { transcriptRef: outputs.put(JSON.stringify(session.messages)) }),
	};
}

function resolveModel(spec: string, runtime: ModelRuntime, context: RunContext): Model | undefined {
	if (spec === "inherit") return context.inheritModel?.();
	const slash = spec.indexOf("/");
	const model = slash > 0 ? runtime.getModel(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
	if (!model) throw new AgentError("fatal", `Unknown model ${JSON.stringify(spec)}`);
	return model;
}

function resolveThinking(request: AgentRunRequest, context: RunContext): ThinkingLevel | undefined {
	const level = request.effort ?? request.role.thinking;
	if (level === "inherit") return context.inheritThinking?.();
	if (!(THINKING_LEVELS as readonly string[]).includes(level)) throw new AgentError("fatal", `Unknown thinking level ${JSON.stringify(level)}`);
	return level as ThinkingLevel;
}

function within(path: string, roots: string[]): boolean {
	const real = (v: string) => { try { return realpathSync(v); } catch { return resolve(v); } };
	return roots.some((root) => [resolve(root), real(root)].some((base) => [resolve(path), real(path)].some((cand) => {
		const rel = relative(base, cand);
		return !rel.startsWith("..") && !isAbsolute(rel);
	})));
}

const resultText = (res: unknown) =>
	((res as { content?: { type?: string; text?: string }[] } | undefined)?.content ?? [])
		.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n").trim();

type Watchdog = ReturnType<typeof watchdog>;
const timerMs = (ms: number) => Math.min(ms, 2 ** 31 - 1);

function watchdog(request: AgentRunRequest) {
	let reject!: (error: AgentError) => void, failed: AgentError | undefined;
	const failure = new Promise<never>((_, f) => { reject = f; });
	failure.catch(() => {});
	const fail = (error: AgentError) => { if (!failed) { failed = error; reject(error); } };
	const startStall = () => setTimeout(() => fail(new AgentError("stall", `no agent events for ${request.stallMs} ms`)), timerMs(request.stallMs));
	let stall = startStall();
	const timeout = setTimeout(() => fail(new AgentError("timeout", `attempt exceeded ${request.timeoutMs} ms`)), timerMs(request.timeoutMs));
	const onAbort = () => fail(new AgentError("fatal", "aborted"));
	request.signal.addEventListener("abort", onAbort, { once: true });
	return {
		get failed() { return failed; },
		fail,
		touch() { if (!failed) { clearTimeout(stall); stall = startStall(); } },
		race<T>(work: Promise<T>, orphan?: (value: T) => void): Promise<T> {
			work.then((value) => { if (failed) orphan?.(value); }, () => {});
			return Promise.race([work, failure]);
		},
		clear() { clearTimeout(stall); clearTimeout(timeout); request.signal.removeEventListener("abort", onAbort); },
	};
}
