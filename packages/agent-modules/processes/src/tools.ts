import { realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { systemTemporaryRoots } from "../../shared/sandbox/temp-roots.ts";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { exitDescription, processTable } from "./format.ts";
import { readyKey } from "./notify.ts";
import { sharedState, type SharedState } from "./state.ts";
import type { LaunchGate } from "../../sandbox-contract.ts";
import type { ProcessInfo, ProcessManager, StartOptions } from "./types.ts";

const NOTIFIED = "You will be notified when it becomes ready, prints errors, or exits. Do not sleep or poll; continue other work or end your turn (in a child session, only once your work is done).";
const NAME_PROP = Type.String({ minLength: 1, description: "Process name or id." });

export const StartParameters = Type.Object({
	command: Type.String({ minLength: 1, description: "Shell command line." }),
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Unique name; defaults to the command's first word." })),
	cwd: Type.Optional(Type.String({ description: "Directory relative to the session cwd (inside it or the system temp dir)." })),
	kind: Type.Optional(Type.Union([Type.Literal("service"), Type.Literal("task")], { description: '"service" (default) keeps running; "task" is a one-shot job such as a build.' })),
	ready: Type.Optional(
		Type.Object(
			{
				pattern: Type.Optional(Type.String({ description: "Regex matched against output lines." })),
				port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "127.0.0.1 port that must accept TCP." })),
				url: Type.Optional(Type.String({ description: "URL that must answer below HTTP 500." })),
				timeoutSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Default 120." })),
			},
			{ description: "Service readiness; all given criteria must hold. Default: the first local URL it prints accepts TCP." },
		),
	),
	errorPattern: Type.Optional(Type.String({ description: "Regex for output lines reported to you as errors." })),
});
export const NameParameters = Type.Object({ name: NAME_PROP });
export const LogsParameters = Type.Object({
	name: NAME_PROP,
	cursor: Type.Optional(Type.Integer({ minimum: 0, description: "nextCursor of an earlier read: return only newer output." })),
	tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Lines from the end when no cursor is given (default 50)." })),
	filter: Type.Optional(Type.String({ description: "Regex; only matching lines." })),
});
export const WaitParameters = Type.Object({
	name: NAME_PROP,
	until: Type.Union([Type.Literal("ready"), Type.Literal("exit"), Type.Literal("match")]),
	pattern: Type.Optional(Type.String({ description: 'Regex for "match", tested against new output only.' })),
	timeoutSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Default 600." })),
});

/**
 * A copy of a call's raw arguments without the optional fields that are blank, or 0 where `zeros` names the field.
 * It runs as prepareArguments: validation would reject such a field, or turn a blank number into 0.
 */
function omitBlank<T extends TSchema & { required?: readonly string[] }>(schema: T, args: unknown, zeros: readonly string[] = []): Static<T> {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args as Static<T>;
	const omitted = ([key, value]: [string, unknown]) =>
		!schema.required?.includes(key) && ((typeof value === "string" && !value.trim()) || (value === 0 && zeros.includes(key)));
	return Object.fromEntries(Object.entries(args).filter((field) => !omitted(field))) as Static<T>;
}

/** `ready` is cleaned like the top level and goes entirely when nothing is left in it. */
function prepareStart(args: unknown): Static<typeof StartParameters> {
	const start = omitBlank(StartParameters, args);
	if (!start?.ready || typeof start.ready !== "object") return start;
	const { ready: raw, ...rest } = start;
	const ready = omitBlank(StartParameters.properties.ready, raw, ["port", "timeoutSeconds"]);
	return Object.keys(ready).length > 0 ? { ...rest, ready } : rest;
}

export interface ResolveProcessCwdOptions {
	/** Restricted (execFloor != "full"): session temp instead of validated system temp. */
	sessionTmpDir?: string;
	restricted?: boolean;
}

/**
 * Resolves a process_start cwd: inside the session directory, inside validated
 * system temp (`temporaryRoots()`), or inside the restricted session temp dir.
 * Never trusts unvalidated `os.tmpdir()` spellings.
 */
export function resolveProcessCwd(cwd: string, raw: string | undefined, options: ResolveProcessCwdOptions = {}): string {
	const target = resolve(cwd, (raw ?? ".").replace(/^@/, ""));
	let real: string;
	try {
		real = realpathSync.native(target);
	} catch (error) {
		throw new Error(`cwd ${target} does not exist: ${(error as Error).message}`);
	}
	const inside = (root: string) => {
		try {
			const rel = relative(realpathSync.native(root), real);
			return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
		} catch {
			return false;
		}
	};
	const roots = [cwd, ...(options.restricted && options.sessionTmpDir ? [options.sessionTmpDir] : []), ...temporaryRootsForResolve(options)];
	if (!roots.some((root) => inside(root))) throw new Error(`cwd ${real} is outside the session directory ${cwd} and the system temp dir.`);
	if (!statSync(real).isDirectory()) throw new Error(`cwd ${real} is not a directory.`);
	return real;
}

function temporaryRootsForResolve(options: ResolveProcessCwdOptions): string[] {
	if (options.restricted) return options.sessionTmpDir ? [options.sessionTmpDir] : [];
	try {
		return systemTemporaryRoots();
	} catch {
		return [tmpdir()];
	}
}

const text = (value: string) => [{ type: "text" as const, text: value }];
function describe(p: ProcessInfo): string {
	const exit = exitDescription(p);
	return [`${p.name} (${p.id}) pid ${p.pid ?? "-"}, ${p.status}`, p.urls.length ? `URLs: ${p.urls.join(" ")}` : "", exit ? `Exit: ${exit}` : "", `Log: ${p.logPath}`]
		.filter(Boolean)
		.join("\n");
}

export function registerTools(pi: ExtensionAPI, manager: () => ProcessManager, state: SharedState = sharedState(), gateForSession?: (sessionObject: object) => Promise<LaunchGate | undefined>): void {
	const reported = (process: ProcessInfo): ProcessInfo => {
		if (process.status === "ready") state.reportedReady.add(readyKey(process));
		return process;
	};
	const session = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();

	pi.registerTool({
		name: "process_start", label: "Process Start", parameters: StartParameters, prepareArguments: prepareStart,
		description: 'Start a long-running command (dev server, watcher) or a one-shot background job (kind "task", e.g. a build) in its own process group, with output logged. Returns at once; you are notified when it becomes ready, prints errors, or exits. Starting the same name, command, and cwd again reuses the live process. In a child session (a subagent), use it only for services you need while you work: run a build, test, or other one-shot command in bash with `timeout` set, and report after it has ended.',
		promptSnippet: "Start dev servers, watchers, and long builds in the background with notifications (process_*).",
		promptGuidelines: [
			"Use process_start instead of bash for anything long-running or backgrounded; do not use `&`, nohup, or setsid in bash. In a child session (a subagent), use it only for services you need while you work: run a build, test, or other one-shot command in bash with `timeout` set, and report after it has ended.",
			"After process_start or process_wait, do not sleep or poll process_logs; continue other work or end your turn until notified. In a child session, ending your turn is reporting: do it only once your work is done.",
		],
		async execute(_id, params, _sig, _upd, ctx) {
			const kind = params.kind ?? "service";
			const { pattern, port, url } = params.ready ?? {};
			// A timeout alone asks for no readiness check, so a task ignores it.
			if (kind === "task" && (pattern ?? port ?? url) !== undefined) throw new Error('ready applies only to kind "service".');
			const gate = gateForSession ? await gateForSession((ctx as unknown as { sessionManager?: object }).sessionManager ?? ctx) : undefined;
			const options: StartOptions = {
				command: params.command, cwd: resolveProcessCwd(ctx.cwd, params.cwd), kind, owner: session(ctx),
				...(gate ? { launchGate: gate } : {}),
				...(params.name ? { name: params.name } : {}),
				...(params.errorPattern ? { errorPattern: params.errorPattern } : {}),
				...(kind === "task" ? { ready: false as const } : params.ready ? { ready: params.ready } : {}),
			};
			const { process, reused } = await manager().start(options);
			if (!reused) reported(process);
			const lead = reused ? `${process.name} was already running; reused it.` : `Started ${process.name}.`;
			return { content: text(`${lead}\n${describe(process)}\n${NOTIFIED}`), details: { process, reused } };
		},
	});

	pi.registerTool({
		name: "process_list", label: "Process List", parameters: Type.Object({}),
		description: "List managed processes with status, pid, uptime, URLs, and exit code.",
		async execute() {
			const processes = manager().list().filter((process) => !process.attached);
			return { content: text(processTable(processes)), details: { processes } };
		},
	});

	pi.registerTool({
		name: "process_logs", label: "Process Logs", parameters: LogsParameters,
		prepareArguments: (args) => omitBlank(LogsParameters, args, ["tail"]),
		description: "Read a managed process's output: the tail, or with cursor only output newer than an earlier read. Optional regex filter.",
		async execute(_id, params) {
			const read = await manager().logs(params.name, {
				...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
				...(params.tail !== undefined ? { tail: params.tail } : {}),
				...(params.filter ? { filter: params.filter } : {}),
			});
			const notes = [
				`nextCursor: ${read.nextCursor}`,
				read.truncated ? "Older output since the cursor was rotated away." : "",
				read.more ? "More output follows; read again with nextCursor." : "",
			].filter(Boolean);
			return { content: text(`${read.lines.join("\n") || "(no output)"}\n\n${notes.join("\n")}`), details: read };
		},
	});

	pi.registerTool({
		name: "process_stop", label: "Process Stop", parameters: NameParameters,
		description: "Stop a managed process: SIGTERM to its process group, then SIGKILL after a grace period.",
		async execute(_id, params) {
			const target = manager().get(params.name);
			const result = await manager().stop(target.id);
			if (result.outcome === "stuck") throw new Error(`${target.name} (${target.id}) survived SIGKILL; its process group is still alive.`);
			const how = { terminated: "stopped", killed: "killed after the grace period", already: "was not running" }[result.outcome];
			return { content: text(`${result.process.name} ${how}.\n${describe(result.process)}`), details: result };
		},
	});

	pi.registerTool({
		name: "process_restart", label: "Process Restart", parameters: NameParameters,
		description: "Stop a managed process and start it again with the same command, cwd, and options.",
		async execute(_id, params, _sig, _upd, ctx) {
			// Resolve THIS session's current gate on every restart: the sandbox
			// switch may have toggled since the process was started. `null` explicitly
			// marks a resolved unsandboxed policy so stale start gates are not reused.
			const gate = gateForSession ? ((await gateForSession((ctx as unknown as { sessionManager?: object }).sessionManager ?? ctx)) ?? null) : undefined;
			const process = reported(await manager().restart(manager().get(params.name).id, undefined, gate));
			return { content: text(`Restarted ${process.name}.\n${describe(process)}\n${NOTIFIED}`), details: { process } };
		},
	});

	pi.registerTool({
		name: "process_wait", label: "Process Wait", parameters: WaitParameters,
		prepareArguments: (args) => omitBlank(WaitParameters, args, ["timeoutSeconds"]),
		description: 'Ask to be notified once a managed process is ready, has exited, or prints a line matching pattern ("match"). Returns immediately; the notification arrives as a message.',
		async execute(_id, params, _sig, _upd, ctx) {
			if (params.until === "match" && !params.pattern) throw new Error('until "match" requires pattern.');
			if (params.until !== "match" && params.pattern) throw new Error('pattern applies only to until "match".');
			const target = manager().get(params.name);
			const waitId = manager().wait(target.id, {
				until: params.until,
				...(params.pattern ? { pattern: params.pattern } : {}),
				...(params.timeoutSeconds !== undefined ? { timeoutSeconds: params.timeoutSeconds } : {}),
			});
			state.waits.set(waitId, session(ctx));
			return {
				content: text(`Waiting for ${target.name} (${params.until}) as ${waitId}. You will be notified when it is done; end your turn if you have nothing else to do (in a child session, only once your work is done).`),
				details: { waitId, process: target, until: params.until },
			};
		},
	});
}
