import { constants } from "node:os";
import { createBashToolDefinition, type BashOperations, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assertTimerLimit } from "./core/timeout.ts";
import type { ProcessInfo, ProcessManager } from "./types.ts";

export interface BashTiming { promoteAfterMs: number; urlSettleMs: number; inputMinRunMs: number }
export const DEFAULT_TIMING: BashTiming = { promoteAfterMs: 120_000, urlSettleMs: 2_000, inputMinRunMs: 3_000 };
const STOP_GRACE_MS = 1_000;

interface Foreground { startedAt: number; promote(reason: string): void }
interface Promotion { process: ProcessInfo; reason: string }

function exitCode(process: ProcessInfo): number | null {
	if (process.exitCode !== undefined && process.exitCode !== null) return process.exitCode;
	const signal = process.signal as keyof typeof constants.signals | null | undefined;
	return signal ? 128 + constants.signals[signal] : null;
}

const isUnknownProcessError = (error: unknown, id: string): boolean => error instanceof Error && error.message === `Unknown process "${id}".`;

function ignoreUnknown<T>(id: string, fn: () => T): T | undefined {
	try {
		return fn();
	} catch (error) {
		if (isUnknownProcessError(error, id)) return undefined;
		throw error;
	}
}

function operations(manager: () => ProcessManager, ctx: ExtensionContext, child: boolean, timing: BashTiming, calls: Set<Foreground>, call: { promoted?: Promotion }): BashOperations {
	return {
		exec: (command, cwd, { onData, signal, timeout, env }) =>
			new Promise((resolve, reject) => {
				if (timeout !== undefined) assertTimerLimit(timeout, "timeout");
				const processes = manager();
				const timers: NodeJS.Timeout[] = [];
				const exits = new Map<string, ProcessInfo>();
				const earlyUrls = new Map<string, string>();
				let id: string | undefined;
				let settled = false;
				let urlScheduled = false;

				const cleanup = () => {
					settled = true;
					unsubscribe();
					for (const timer of timers) clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					calls.delete(foreground);
				};
				const finished = (process: ProcessInfo) => {
					if (settled) return;
					cleanup();
					try { ignoreUnknown(process.id, () => processes.discard(process.id)); resolve({ exitCode: exitCode(process) }); }
					catch (error) { reject(error); }
				};
				const stopWith = (error: Error) => {
					if (settled || id === undefined) return;
					cleanup();
					const target = id;
					void (async () => {
						try {
							const result = await processes.stop(target, STOP_GRACE_MS);
							if (result.outcome === "stuck") throw new Error(`${error.message}; process group ${result.process.pid} survived SIGKILL`);
							ignoreUnknown(target, () => processes.discard(target));
							reject(error);
						} catch (stopError) {
							reject(isUnknownProcessError(stopError, target) ? error : stopError);
						}
					})();
				};
				const foreground: Foreground = {
					startedAt: Date.now(),
					promote(reason) {
						if (settled || id === undefined) return;
						let process: ProcessInfo | undefined;
						try { process = ignoreUnknown(id, () => processes.detach(id!)); }
						catch (error) { cleanup(); return reject(error); }
						if (!process || settled) return;
						cleanup();
						call.promoted = { process, reason };
						resolve({ exitCode: 0 });
					},
				};
				const onAbort = () => stopWith(new Error("aborted"));
				const scheduleUrlPromote = (url: string | undefined) => {
					if (!url || urlScheduled || settled || id === undefined) return;
					urlScheduled = true;
					timers.push(setTimeout(() => foreground.promote(`it printed ${url} and kept running`), timing.urlSettleMs));
				};
				const checkUrlFromManager = () => {
					if (urlScheduled || settled || id === undefined) return;
					scheduleUrlPromote(ignoreUnknown(id, () => processes.get(id!))?.urls[0]);
				};
				const unsubscribe = processes.subscribe((event) => {
					if (event.type === "changed") {
						const url = event.process.urls[0];
						if (!url) return;
						if (event.process.id === id) scheduleUrlPromote(url);
						else if (id === undefined && !earlyUrls.has(event.process.id)) earlyUrls.set(event.process.id, url);
						return;
					}
					if (event.type !== "exit") return;
					if (event.process.id === id) finished(event.process);
					else if (id === undefined) exits.set(event.process.id, event.process);
				});

				processes
					.start({
						command, cwd, ready: false, reuse: false, attached: true,
						env: Object.fromEntries(Object.entries(env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)),
						owner: ctx.sessionManager.getSessionId(),
						onOutput(chunk) {
							onData(chunk);
							if (!urlScheduled && !settled && id !== undefined && chunk.includes("://")) checkUrlFromManager();
						},
					})
					.then(({ process }) => {
						id = process.id;
						const early = exits.get(process.id);
						if (early) return finished(early);
						calls.add(foreground);
						if (signal?.aborted) return onAbort();
						signal?.addEventListener("abort", onAbort, { once: true });
						scheduleUrlPromote(process.urls[0] ?? earlyUrls.get(process.id));
						if (timeout !== undefined && timeout > 0) timers.push(setTimeout(() => stopWith(new Error(`timeout:${timeout}`)), timeout * 1000));
						else if (!child && !/^\s*sleep\b/.test(command)) timers.push(setTimeout(() => foreground.promote(`it was still running after ${Math.round(timing.promoteAfterMs / 1000)}s`), timing.promoteAfterMs));
					})
					.catch((error) => { cleanup(); reject(error); });
			}),
	};
}

function backgroundNotice({ process, reason }: Promotion): string {
	const urls = process.urls.length > 0 ? ` URLs: ${process.urls.join(" ")}.` : "";
	return `Command still running; moved to the background as process ${process.name} (${process.id}) because ${reason}.${urls} You will be notified when it exits. Use process_logs to read its output and process_stop to end it.`;
}

export function registerBash(pi: ExtensionAPI, manager: () => ProcessManager, isChild: () => boolean, timing: BashTiming = DEFAULT_TIMING): void {
	const calls = new Set<Foreground>();
	const base = createBashToolDefinition(".");

	pi.registerTool({
		...base,
		description: `${base.description} A command that keeps running (the user sends a message, it prints a local URL and stays up, or, in a top-level session, it passes ${Math.round(timing.promoteAfterMs / 1000)}s without a timeout) moves to the background as a managed process; the result says so and you are notified when it exits. An explicit timeout still kills the command. In a child session (a subagent), elapsed time never moves a command: set \`timeout\` for one that could hang.`,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const call: { promoted?: Promotion } = {};
			const result = await createBashToolDefinition(ctx.cwd, { operations: operations(manager, ctx, isChild(), timing, calls, call) }).execute(toolCallId, params, signal, onUpdate, ctx);
			if (!call.promoted) return result;
			const first = result.content[0];
			const output = first?.type === "text" && first.text !== "(no output)" ? first.text : "";
			const { exit_code: _exitCode, ...structured } = (result.structuredContent ?? {}) as Record<string, unknown>;
			return {
				...result,
				content: [{ type: "text", text: `${output ? `${output}\n\n` : ""}${backgroundNotice(call.promoted)}` }],
				structuredContent: { ...structured, process_id: call.promoted.process.id, process_name: call.promoted.process.name, background_reason: call.promoted.reason },
				isError: false,
			};
		},
	});

	pi.on("input", (event) => {
		if (event.streamingBehavior === undefined || event.source === "extension") return { action: "continue" as const };
		const now = Date.now();
		for (const call of calls) {
			const wait = call.startedAt + timing.inputMinRunMs - now;
			if (wait <= 0) call.promote("the user sent a new message");
			else setTimeout(() => call.promote("the user sent a new message"), wait).unref();
		}
		return { action: "continue" as const };
	});
}
