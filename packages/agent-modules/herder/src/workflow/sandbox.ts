import { Script } from "node:vm";
import { Worker, type ResourceLimits } from "node:worker_threads";
import { THINKING_LEVELS } from "../config.ts";
import { AGENT_OPTION_KEYS, INTEGRATE_OPTION_KEYS, type AgentOptions, type IntegrateOptions, type Limits, type StepResult, type WorkflowBridge } from "../types.ts";
import { errorMessage } from "../utils.ts";
import { SCRIPT_FILENAME, WORKER_SOURCE } from "./worker-source.ts";

interface ScriptException { name?: string; fatal: boolean }
export interface ScriptOutcome { status: "completed" | "failed" | "stopped"; value?: unknown; error?: string; line?: number; column?: number; exception?: ScriptException }
interface ScriptHandle { readonly done: Promise<ScriptOutcome>; stop(reason?: string): void }
interface ScriptOptions {
	source: string; args: unknown; bridge: WorkflowBridge; limits: Limits;
	writes(role: string | undefined, write: boolean | undefined): boolean;
	filename?: string; onSettle?(): void;
}
export interface ScriptProblem { message: string; line?: number; column?: number; severity: "error" | "warning" }
export interface CallSite { line: number; column: number }
export type SandboxCall =
	| { method: "agent"; prompt: string; opts: AgentOptions; site?: CallSite }
	| { method: "integrate"; source: StepResult | string; opts: IntegrateOptions; site?: CallSite };

interface SandboxHost {
	call(call: SandboxCall): Promise<unknown>;
	log(message: string): void;
	phase(title: string): void;
	problem?(problem: ScriptProblem): void;
}
interface SandboxOptions {
	source: string; args: unknown; limits: Limits; host: SandboxHost; filename?: string;
	collect?: boolean; onSettle?(): void; resourceLimits?: ResourceLimits;
}

const DEFAULT_RESOURCE_LIMITS: ResourceLimits = { maxOldGenerationSizeMb: 512 };
const AsyncFunction = (async () => {}).constructor as new (body: string) => unknown;

type WorkerMessage =
	| { type: "call"; callId: number; method: string; payload: Record<string, unknown>; site?: CallSite }
	| { type: "log"; message: string }
	| { type: "phase"; title: string }
	| { type: "problem"; message: string; line?: number; column?: number; severity?: string }
	| { type: "complete"; resultJson?: string }
	| { type: "error"; message: string; line?: number; column?: number; exception?: { name?: unknown; fatal?: unknown } };

export function syntaxProblem(source: string, filename = SCRIPT_FILENAME): ScriptProblem | undefined {
	try {
		new Script(`(async () => {\n${source}\n})()`, { filename, lineOffset: -1 });
	} catch (error) {
		const message = errorMessage(error);
		const stack = error instanceof Error && typeof error.stack === "string" ? error.stack.split("\n") : [];
		const header = /:(\d+)$/.exec(stack[0] ?? ""), line = header ? Number(header[1]) : undefined;
		const caret = stack[2]?.indexOf("^") ?? -1;
		const ended = line !== undefined && line > source.split("\n").length && message === "Unexpected token ')'";
		return { message: `SyntaxError: ${ended ? "Unexpected end of input" : message}`, severity: "error", ...within(source, line !== undefined && line >= 1 ? line : undefined, caret >= 0 ? caret + 1 : undefined) };
	}
	try {
		new AsyncFunction(source);
	} catch (error) {
		if (!(error instanceof SyntaxError)) return undefined;
		const message = error.message === "Single function literal required" ? "The script closes its own body; check for an unbalanced }." : error.message;
		return { message: `SyntaxError: ${message}`, severity: "error" };
	}
	return undefined;
}

function within(source: string, line: number | undefined, column: number | undefined): { line?: number; column?: number } {
	if (line === undefined) return {};
	const lines = source.split("\n");
	if (line > lines.length) return { line: lines.length, column: lines[lines.length - 1]!.length + 1 };
	return column === undefined ? { line } : { line, column };
}

const at = (line?: number, column?: number) => line === undefined ? "" : column === undefined ? ` (line ${line})` : ` (line ${line}:${column})`;

export function startSandbox(options: SandboxOptions): ScriptHandle {
	const { host } = options, filename = options.filename ?? SCRIPT_FILENAME;
	let resolveDone!: (outcome: ScriptOutcome) => void;
	const done = new Promise<ScriptOutcome>((resolve) => { resolveDone = resolve; });
	let settled = false, worker: Worker | undefined;

	const finish = (outcome: ScriptOutcome) => {
		if (settled) return;
		settled = true;
		try { options.onSettle?.(); } catch {}
		const settle = () => resolveDone(outcome);
		if (worker) void worker.terminate().then(settle, settle);
		else settle();
	};
	const failed = (message: string, line?: number, column?: number, exception?: ScriptException) => {
		const site = within(options.source, line, column);
		finish({ status: "failed", error: message + at(site.line, site.column), ...site, ...(exception ? { exception } : {}) });
	};

	const syntax = syntaxProblem(options.source, filename);
	if (syntax) { failed(syntax.message, syntax.line, syntax.column); return { done, stop() {} }; }
	let argsJson: string | undefined;
	try { argsJson = options.args === undefined ? undefined : JSON.stringify(options.args); }
	catch (error) { failed(`Script args are not JSON: ${errorMessage(error)}`); return { done, stop() {} }; }

	const respond = (callId: number, ok: boolean, value?: unknown, error?: string) => {
		if (settled || !worker) return;
		let valueJson: string | undefined;
		if (ok && value !== undefined) {
			try { valueJson = JSON.stringify(value); }
			catch { ok = false; error = "The host returned a value that is not JSON."; }
		}
		worker.postMessage({ type: "response", callId, ok, valueJson, error });
	};

	const dispatch = (msg: Extract<WorkerMessage, { type: "call" }>) => {
		const { callId, payload, site } = msg;
		const call: SandboxCall | undefined =
			msg.method === "agent" ? { method: "agent", prompt: payload.prompt as string, opts: payload.opts as AgentOptions, ...(site ? { site } : {}) }
			: msg.method === "integrate" ? { method: "integrate", source: payload.source as StepResult | string, opts: payload.opts as IntegrateOptions, ...(site ? { site } : {}) }
			: undefined;
		if (!call) return respond(callId, false, undefined, `Unknown host method "${msg.method}".`);
		Promise.resolve().then(() => host.call(call)).then(
			(value) => respond(callId, true, value),
			(error: unknown) => respond(callId, false, undefined, errorMessage(error)),
		);
	};

	const onMessage = (msg: WorkerMessage) => {
		if (settled || !msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "call": return dispatch(msg);
			case "log": return host.log(String(msg.message));
			case "phase": return host.phase(String(msg.title));
			case "problem":
				return host.problem?.({ message: String(msg.message), severity: msg.severity === "warning" ? "warning" : "error", ...(msg.line !== undefined ? { line: msg.line } : {}), ...(msg.column !== undefined ? { column: msg.column } : {}) });
			case "complete": {
				let value: unknown;
				try { value = msg.resultJson === undefined ? undefined : JSON.parse(msg.resultJson); }
				catch { return failed("The script result is not JSON."); }
				return finish({ status: "completed", ...(value !== undefined ? { value } : {}) });
			}
			case "error": {
				const t = msg.exception;
				const exception = t && typeof t === "object" ? { ...(typeof t.name === "string" ? { name: t.name } : {}), fatal: t.fatal === true } : undefined;
				return failed(String(msg.message), msg.line, msg.column, exception);
			}
		}
	};

	worker = new Worker(WORKER_SOURCE, {
		eval: true,
		resourceLimits: options.resourceLimits ?? DEFAULT_RESOURCE_LIMITS,
		workerData: {
			source: options.source, argsJson, filename, collect: options.collect === true,
			limits: { agentsPerLaunch: options.limits.agentsPerLaunch, itemsPerCall: options.limits.itemsPerCall },
			agentKeys: [...AGENT_OPTION_KEYS], integrateKeys: [...INTEGRATE_OPTION_KEYS], efforts: [...THINKING_LEVELS],
		},
	});
	worker.on("message", (msg: WorkerMessage) => { try { onMessage(msg); } catch {} });
	worker.on("error", (error) => failed(errorMessage(error)));
	worker.on("exit", () => failed("The script worker exited before completing."));
	return { done, stop(reason) { finish({ status: "stopped", error: reason ?? "Stopped." }); } };
}

export function runScript(options: ScriptOptions): ScriptHandle {
	const { bridge, limits } = options, slots = agentSlots(limits);
	return startSandbox({
		source: options.source, args: options.args, limits, ...(options.filename !== undefined ? { filename: options.filename } : {}),
		onSettle: () => { slots.close(); options.onSettle?.(); },
		host: {
			async call(call) {
				if (call.method === "integrate") return bridge.integrate(call.source, call.opts);
				const prepared = bridge.prepare?.(call.prompt, call.opts);
				const release = await slots.acquire(options.writes(call.opts.role, call.opts.write));
				try { return await bridge.agent(call.prompt, call.opts, prepared); } finally { release(); }
			},
			log: (message) => bridge.log(message),
			phase: (title) => bridge.phase(title),
		},
	});
}

function agentSlots(limits: Limits) {
	let agents = 0, writers = 0, closed = false;
	const waiting: { write: boolean; start(release: () => void): void; cancel(error: Error): void }[] = [];
	const fits = (write: boolean) => agents < limits.concurrentAgents && (!write || writers < limits.concurrentWriters);
	const take = (write: boolean) => {
		agents++; if (write) writers++;
		let released = false;
		return () => { if (released) return; released = true; agents--; if (write) writers--; pump(); };
	};
	const pump = () => {
		for (let i = 0; i < waiting.length && !closed; ) {
			const entry = waiting[i]!;
			if (!fits(entry.write)) { i++; continue; }
			waiting.splice(i, 1);
			entry.start(take(entry.write));
		}
	};
	return {
		acquire(write: boolean): Promise<() => void> {
			if (closed) return Promise.reject(new Error("The script has settled."));
			if (!waiting.length && fits(write)) return Promise.resolve(take(write));
			return new Promise((start, cancel) => { waiting.push({ write, start, cancel }); pump(); });
		},
		close() { closed = true; for (const entry of waiting.splice(0)) entry.cancel(new Error("The script has settled.")); },
	};
}
