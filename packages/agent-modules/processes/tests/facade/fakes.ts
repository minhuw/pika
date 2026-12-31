import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, vi } from "vitest";
import { createProcessManager } from "../../src/manager.ts";
import { createNotifier } from "../../src/notify.ts";
import { resetDefaultProcessesState, sharedState } from "../../src/state.ts";
import type { LaunchGate, LogQuery, ManagerOptions, ProcessEvent, ProcessInfo, ProcessManager, StartOptions, WaitOptions } from "../../src/types.ts";

export const NODE = JSON.stringify(process.execPath);
export const SH = { shell: "/bin/sh", args: ["-c"] };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(cond: () => boolean, ms = 2000, step = 25): Promise<boolean> {
	for (const dl = Date.now() + ms; !cond(); await sleep(step)) if (Date.now() > dl) return false;
	return true;
}
export async function withFakeTimers<T>(fn: () => Promise<T> | T): Promise<T> {
	vi.useFakeTimers();
	try { return await fn(); } finally { vi.useRealTimers(); }
}
export function useCleanups() {
	const list: Array<() => Promise<void> | void> = [];
	afterEach(async () => { for (const fn of list.splice(0).reverse()) await fn(); });
	const add = (fn: () => Promise<void> | void) => { list.push(fn); };
	const tempDir = (prefix = "processes-") => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
		add(() => fs.rmSync(dir, { recursive: true, force: true }));
		return dir;
	};
	const attach = (manager: ProcessManager, cwd: string) => {
		const after: Array<() => Promise<void> | void> = [];
		add(async () => { try { await manager.shutdown(); } finally { for (const fn of after.splice(0).reverse()) await fn(); } });
		const events: ProcessEvent[] = [];
		manager.subscribe((e) => events.push(e));
		const start = (command: string, extra: Partial<StartOptions> = {}) => manager.start({ command, cwd, owner: "test", ...extra });
		const task = async (command: string, extra: Partial<StartOptions> = {}) => (await start(command, { ready: false, ...extra })).process;
		async function next<T extends ProcessEvent["type"]>(type: T, ms = 5000, match: (e: Extract<ProcessEvent, { type: T }>) => boolean = () => true) {
			for (const dl = Date.now() + ms; ; await sleep(25)) {
				const found = events.find((e): e is Extract<ProcessEvent, { type: T }> => e.type === type && match(e as Extract<ProcessEvent, { type: T }>));
				if (found) return found;
				if (Date.now() > dl) throw new Error(`No "${type}" event within ${ms} ms; saw ${events.map((e) => e.type).join(", ")}`);
			}
		}
		return { manager, events, cwd, start, task, next, onAfterShutdown: (fn: () => Promise<void> | void) => after.push(fn) };
	};
	const realManager = (options: Partial<ManagerOptions> = {}, stateDir?: string, prefix = "processes-") => {
		const cwd = stateDir ?? tempDir(prefix);
		return attach(createProcessManager({ stateDir: stateDir ?? path.join(cwd, "state"), shell: SH, ...options }), cwd);
	};
	return { add, tempDir, attach, realManager };
}

export const info = (overrides: Partial<ProcessInfo> = {}): ProcessInfo => ({
	id: "p_1", name: "dev", command: "npm run dev", cwd: "/tmp", owner: "session-a", pid: 4242,
	status: "starting", startedAt: 1_000, urls: [], logPath: "/logs/p_1.log", logBytes: 0, restarts: 0, attached: false, kind: "service", ...overrides,
});

export class FakeManager implements ProcessManager {
	readonly sandboxVersion = 1 as const;
	readonly listeners = new Set<(event: ProcessEvent) => void>();
	readonly starts: StartOptions[] = [];
	readonly reads: { idOrName: string; query?: LogQuery }[] = [];
	readonly tailRequests: { idOrName: string; maxBytes: number }[] = [];
	tailText?: string;
	readonly waits: { idOrName: string; options: WaitOptions }[] = [];
	readonly cancelled: string[] = [];
	processes: ProcessInfo[] = [];
	shutdowns = 0;
	killed = 0;
	reused = false;
	private nextWait = 0;
	constructor(readonly options?: ManagerOptions) {}
	async start(o: StartOptions) {
		this.starts.push(o);
		const process = info({ name: o.name ?? "dev", command: o.command, cwd: o.cwd, owner: o.owner, status: o.ready === false ? "running" : "starting" });
		this.processes.push(process);
		return { process, reused: this.reused };
	}
	list = () => this.processes;
	get(q: string) { const f = this.processes.find((p) => p.id === q || p.name === q); if (!f) throw new Error(`Unknown process "${q}".`); return f; }
	async logs(idOrName: string, query?: LogQuery) {
		this.reads.push({ idOrName, query });
		return { lines: ["one", "two"], nextCursor: 8, truncated: false, more: true };
	}
	async tailLog(idOrName: string, maxBytes: number) {
		this.get(idOrName);
		this.tailRequests.push({ idOrName, maxBytes });
		const text = this.tailText ?? "one\ntwo";
		const totalBytes = Buffer.byteLength(text, "utf8");
		return { text, truncated: totalBytes > maxBytes, nextCursor: totalBytes, totalBytes };
	}
	async stop(q: string) {
		const p = this.get(q);
		const stopped = { ...p, status: "stopped" as const, signal: "SIGTERM", endedAt: p.startedAt + 5_000 };
		this.emit({ type: "exit", process: stopped, requested: true, tail: [] });
		return { process: stopped, outcome: "terminated" as const };
	}
	async restart(q: string, prepare?: () => Promise<void> | void, _launchGate?: LaunchGate | null) { if (prepare) await prepare(); const { process } = await this.stop(q); return { ...process, status: "starting" as const, restarts: process.restarts + 1 }; }
	wait(idOrName: string, options: WaitOptions) { this.waits.push({ idOrName, options }); return `w_${++this.nextWait}`; }
	detach(q: string) { const p = this.get(q); p.attached = false; return p; }
	discard(q: string) { const t = this.get(q); this.processes = this.processes.filter((p) => p !== t); }
	cancelWait(id: string) { this.cancelled.push(id); return true; }
	clear = () => 0;
	subscribe(l: (e: ProcessEvent) => void) { this.listeners.add(l); return () => this.listeners.delete(l); }
	killAllSync() { this.killed++; }
	async shutdown() { this.shutdowns++; }
	emit(e: ProcessEvent) { for (const l of this.listeners) l(e); }
}

type Handler = (event: any, ctx: any) => unknown;
export interface FakePi {
	api: ExtensionAPI;
	tools: Map<string, { name: string; description: string; parameters: any; prepareArguments?: (args: unknown) => any; execute: (...args: any[]) => Promise<any> }>;
	commands: Map<string, { handler: (args: string, ctx: any) => Promise<void> }>;
	handlers: Map<string, Handler[]>;
	sent: { message: any; options: any }[];
	busEmits: { channel: string; data: unknown }[];
	bus: { on(channel: string, h: (data: unknown) => void): () => void; emit(channel: string, data: unknown): void };
	fire(event: string, payload: unknown, ctx: unknown): Promise<unknown[]>;
}

export function createBus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	const emits: { channel: string; data: unknown }[] = [];
	return {
		emits,
		on(ch: string, h: (data: unknown) => void) { const set = handlers.get(ch) ?? new Set(); handlers.set(ch, set); set.add(h); return () => set.delete(h); },
		emit(ch: string, data: unknown) { emits.push({ channel: ch, data }); for (const h of handlers.get(ch) ?? []) h(data); },
	};
}

export function createPi(bus = createBus()): FakePi {
	const fake: FakePi = {
		tools: new Map(), commands: new Map(), handlers: new Map(), sent: [], busEmits: bus.emits, bus, api: undefined as unknown as ExtensionAPI,
		async fire(ev, payload, ctx) { const out = []; for (const h of fake.handlers.get(ev) ?? []) out.push(await h(payload, ctx)); return out; },
	};
	fake.api = {
		registerTool: (t: any) => fake.tools.set(t.name, t), registerCommand: (n: string, c: any) => fake.commands.set(n, c),
		appendEntry: vi.fn(), registerMessageRenderer: vi.fn(),
		on: (ev: string, h: Handler) => fake.handlers.set(ev, [...(fake.handlers.get(ev) ?? []), h]),
		sendMessage: (message: unknown, options: unknown) => fake.sent.push({ message, options }), events: bus,
	} as unknown as ExtensionAPI;
	return fake;
}

export const createCtx = (sid: string, overrides: Record<string, unknown> = {}) => ({
	cwd: process.cwd(), mode: "tui", hasUI: true, sessionManager: { getSessionId: () => sid, getSessionFile: () => undefined, getEntries: () => [] },
	ui: { notify: vi.fn(), select: vi.fn(), confirm: vi.fn(), custom: vi.fn() }, ...overrides,
});
export const resetShared = () => { resetDefaultProcessesState(); };
export function trackUserStops(m: FakeManager, pi: FakePi, ctx: ReturnType<typeof createCtx>, sid = "session-a", id = "p_1") {
	const notifier = createNotifier(pi.api, ctx as never, sid);
	const seen: Array<number | undefined> = [];
	m.subscribe((e) => { seen.push(sharedState().userStops.get(id)); notifier.handle(e); });
	return seen;
}
