import { type ChildProcess, execFileSync, fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Result } from "@ff-labs/fff-node";
import { expect } from "vitest";
import type { AgentHostContext } from "../../../host-context.ts";
import { type FffBackend, type SidecarBackendOptions, SidecarFffBackend } from "../../client.ts";
import { createFffExtension } from "../../index.ts";

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000, intervalMs = 10): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (await predicate()) return true;
		await sleep(intervalMs);
	}
	return await predicate();
}

export const waitForPidExit = (pid: number, timeoutMs = 2_000, intervalMs = 10): Promise<boolean> =>
	waitForCondition(() => !isPidAlive(pid), timeoutMs, intervalMs);

export function expectOk<T>(res: Result<T>): T {
	expect(res.ok).toBe(true);
	if (!res.ok) throw new Error(res.error);
	return res.value;
}

export function writeFiles(dir: string, files: Record<string, string>): void {
	fs.mkdirSync(dir, { recursive: true });
	for (const [relPath, content] of Object.entries(files)) {
		const fullPath = path.join(dir, relPath);
		fs.mkdirSync(path.dirname(fullPath), { recursive: true });
		fs.writeFileSync(fullPath, content, "utf8");
	}
}

export function createTempDirTracker(defaultPrefix = "pi-fff-test-") {
	const dirs: string[] = [];
	return {
		make(prefix = defaultPrefix, options?: { realpath?: boolean }): string {
			const created = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
			const dir = options?.realpath ? fs.realpathSync(created) : created;
			dirs.push(dir);
			return dir;
		},
		cleanup(): void {
			for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function createBackendTracker() {
	const backends: SidecarFffBackend[] = [];
	const pids = new Set<number>();
	return {
		make(options?: SidecarBackendOptions): SidecarFffBackend {
			const backend = new SidecarFffBackend(options);
			backends.push(backend);
			return backend;
		},
		trackPid(pid: number | undefined): number {
			expect(typeof pid).toBe("number");
			expect(pid).toBeGreaterThan(0);
			pids.add(pid!);
			return pid!;
		},
		async cleanup(assertExit = false): Promise<void> {
			for (const backend of backends.splice(0)) {
				const pid = backend.getPid();
				if (pid !== undefined) pids.add(pid);
				await backend.dispose().catch(() => {});
			}
			for (const pid of pids) {
				if (isPidAlive(pid)) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
				const exited = await waitForPidExit(pid, assertExit ? 3_000 : 2_000, assertExit ? 15 : 10);
				if (assertExit) expect(exited).toBe(true);
			}
			pids.clear();
		},
	};
}

export function createEnvSnapshot(keys: readonly string[]) {
	const saved = new Map<string, string | undefined>();
	return {
		capture(clear = false): void {
			saved.clear();
			for (const key of keys) {
				saved.set(key, process.env[key]);
				if (clear) delete process.env[key];
			}
		},
		restore(): void {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		},
	};
}

export async function withGlobalOverrides(overrides: Record<symbol, unknown>, fn: () => Promise<void> | void): Promise<void> {
	const store = globalThis as unknown as Record<symbol, unknown>;
	const syms = Object.getOwnPropertySymbols(overrides);
	const prev = new Map<symbol, unknown>(syms.map((sym) => [sym, store[sym]]));
	for (const sym of syms) {
		if (overrides[sym] === undefined) delete store[sym];
		else store[sym] = overrides[sym];
	}
	try {
		await fn();
	} finally {
		for (const [sym, value] of prev) {
			if (value === undefined) delete store[sym];
			else store[sym] = value;
		}
	}
}

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		env: {
			...process.env,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "FFF Test",
			GIT_AUTHOR_EMAIL: "fff@test.local",
			GIT_COMMITTER_NAME: "FFF Test",
			GIT_COMMITTER_EMAIL: "fff@test.local",
		},
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

export function initGitRepo(dir: string, files: Record<string, string>, options?: { commitMessage?: string }): void {
	writeFiles(dir, files);
	git(dir, "init", "-q");
	git(dir, "add", ".");
	git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", options?.commitMessage ?? "initial commit");
}

export interface SessionEntryRecord {
	type: string;
	customType?: string;
	data?: unknown;
}

export interface HarnessOptions {
	backend: FffBackend;
	agentDir: string;
	cwd: string;
	host?: AgentHostContext;
	mode?: ExtensionContext["mode"];
	flags?: Record<string, boolean | string>;
	entries?: SessionEntryRecord[];
	initialActiveTools?: string[];
	extensionSetup?: ((pi: ExtensionAPI) => void) | false;
	events?: { emit: (channel: string, data: unknown) => void; on: (channel: string, handler: (data: unknown) => void) => () => void };
}

export function createSessionHarness(options: HarnessOptions) {
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, RegisteredCommand>();
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
	const flagValues = new Map<string, boolean | string>(Object.entries(options.flags ?? {}));
	const entries: SessionEntryRecord[] = [...(options.entries ?? [])];
	const notifications: { message: string; type?: "info" | "warning" | "error" }[] = [];
	let registerToolCalls = 0;
	let autocompleteRegistrations = 0;

	for (const name of ["read", "bash", "grep", "find"]) {
		tools.set(name, {
			name,
			label: name,
			description: `Built-in ${name}`,
			parameters: {} as never,
			execute: async () => ({ content: [{ type: "text", text: `builtin:${name}` }], details: { builtin: true } }),
		} as ToolDefinition);
	}

	let activeTools = options.initialActiveTools ? [...options.initialActiveTools] : ["read", "bash", "grep", "find"];
	const mode = options.mode ?? "tui";

	const ctx = {
		ui: {
			notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
			setStatus: () => {},
			addAutocompleteProvider: () => {
				autocompleteRegistrations += 1;
			},
		} as unknown as ExtensionUIContext,
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		cwd: options.cwd,
		sessionManager: { getEntries: () => entries },
	} as unknown as ExtensionCommandContext & ExtensionToolContext;

	const pi = {
		on(event: string, handler: (ev: unknown, context: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(definition: ToolDefinition) {
			registerToolCalls += 1;
			tools.set(definition.name, definition);
			if (!activeTools.includes(definition.name)) activeTools.push(definition.name);
		},
		registerCommand: (name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) =>
			commands.set(name, { ...(command as RegisteredCommand), name }),
		registerFlag(name: string, opts: { default?: boolean | string }) {
			if (opts.default !== undefined && !flagValues.has(name)) flagValues.set(name, opts.default);
		},
		getFlag: (name: string) => flagValues.get(name),
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools = [...names];
		},
		appendEntry: (customType: string, data?: unknown) => entries.push({ type: "custom", customType, data }),
		...(options.events ? { events: options.events } : {}),
	} as unknown as ExtensionAPI;

	if (options.extensionSetup !== false) {
		(options.extensionSetup ?? createFffExtension({ backend: options.backend, agentDir: options.agentDir, host: options.host }))(pi);
	}

	return {
		pi,
		ctx,
		tools,
		entries,
		notifications,
		getActiveTools: () => [...activeTools],
		getRegisterToolCalls: () => registerToolCalls,
		getHandlerCount: (eventName: string) => handlers.get(eventName)?.length ?? 0,
		getAutocompleteRegistrations: () => autocompleteRegistrations,
		async emit(eventName: string, eventPayload: unknown = {}): Promise<void> {
			for (const handler of handlers.get(eventName) ?? []) await handler(eventPayload, ctx);
		},
		async callTool<TParams extends Record<string, unknown>>(
			name: string,
			params: TParams,
			signal?: AbortSignal,
			ctxOverride?: ExtensionCommandContext & ExtensionToolContext,
		): Promise<{ text: string; result: AgentToolResult<unknown> }> {
			const tool = tools.get(name);
			if (!tool) throw new Error(`Tool "${name}" is not registered (have: ${[...tools.keys()].join(", ")})`);
			const result = await tool.execute("call-test", params as never, signal, undefined, ctxOverride ?? ctx);
			return { text: result.content.map((item) => (item.type === "text" ? item.text : "")).join(""), result };
		},
		async runCommand(name: string, args = ""): Promise<void> {
			const command = commands.get(name);
			if (!command) throw new Error(`Command "/${name}" is not registered`);
			await command.handler(args, ctx);
		},
	};
}

export function createStubBackend(overrides: Partial<FffBackend> = {}): FffBackend {
	const emptyGrep = {
		ok: true as const,
		value: { items: [], totalMatched: 0, totalFilesSearched: 1, totalFiles: 1, filteredFileCount: 1, nextCursor: null },
	};
	return {
		ensureRoot: async (opts) => ({ root: fs.realpathSync(opts.basePath), created: true }),
		getScanProgress: async () => ({
			ok: true,
			value: { isScanning: false, scannedFilesCount: 1, isWatcherReady: true, isWarmupComplete: true },
		}),
		grep: async () => emptyGrep,
		multiGrep: async () => emptyGrep,
		fileSearch: async () => ({ ok: true, value: { items: [], scores: [], totalMatched: 0, totalFiles: 1 } }),
		mixedSearch: async () => ({ ok: true, value: { items: [], scores: [], totalMatched: 0, totalFiles: 1, totalDirs: 0 } }),
		healthCheck: async () => ({ ok: false, error: "unused" }),
		scanFiles: async () => ({ ok: true, value: true }),
		getPid: () => 99999,
		dispose: async () => {},
		...overrides,
	};
}

export function gatePauseCode(gateDir: string): string {
	return `async function waitGate(name) {
	fs.writeFileSync(path.join(${JSON.stringify(gateDir)}, \`\${name}-started\`), "1");
	const rel = path.join(${JSON.stringify(gateDir)}, \`\${name}-release\`);
	for (const deadline = Date.now() + 5_000; !fs.existsSync(rel) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 5));
}`;
}

export function spawnMockedSidecar(options: {
	baseDir: string;
	fakeModuleCode: string;
	env?: NodeJS.ProcessEnv;
	trackPid: (pid: number | undefined) => number;
}) {
	const fakeFffNodePath = path.join(options.baseDir, "fake-fff-node.mjs");
	const hooksPath = path.join(options.baseDir, "hooks.mjs");
	const registerPath = path.join(options.baseDir, "register.mjs");
	const gateDir = path.join(options.baseDir, "gates");
	fs.mkdirSync(gateDir, { recursive: true });

	writeFiles(options.baseDir, {
		"fake-fff-node.mjs": options.fakeModuleCode,
		"hooks.mjs": `const targetUrl = ${JSON.stringify(pathToFileURL(fakeFffNodePath).href)};\nexport async function resolve(s, c, next) { return s === "@ff-labs/fff-node" ? { url: targetUrl, shortCircuit: true } : next(s, c); }\n`,
		"register.mjs": `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(hooksPath).href)});\n`,
	});

	const proc: ChildProcess = fork(fileURLToPath(new URL("../../sidecar.mjs", import.meta.url)), [], {
		execArgv: ["--import", pathToFileURL(registerPath).href],
		stdio: ["ignore", "ignore", "ignore", "ipc"],
		env: { ...process.env, ...options.env },
	});
	const pid = options.trackPid(proc.pid);

	let nextId = 1;
	const rpc = (method: string, params: Record<string, unknown>) =>
		new Promise<{ ok: boolean; value?: unknown; error?: string }>((resolve, reject) => {
			const id = nextId++;
			const onMsg = (msg: unknown) => {
				if (!msg || typeof msg !== "object" || (msg as { id?: number }).id !== id) return;
				proc.off("message", onMsg);
				proc.off("exit", onExit);
				resolve(msg as { ok: boolean; value?: unknown; error?: string });
			};
			const onExit = () => {
				proc.off("message", onMsg);
				reject(new Error("sidecar exited before replying"));
			};
			proc.on("message", onMsg);
			proc.once("exit", onExit);
			proc.send({ id, method, params });
		});

	const rpcOk = async <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => {
		const res = await rpc(method, params);
		expect(res.ok).toBe(true);
		return res.value as T;
	};

	const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		proc.once("exit", (code, signal) => resolve({ code, signal }));
	});

	return {
		pid,
		rpc,
		rpcOk,
		exitPromise,
		waitForGate: async (name: string) => {
			expect(await waitForCondition(() => fs.existsSync(path.join(gateDir, `${name}-started`)), 2_000, 5)).toBe(true);
		},
		releaseGate: (name: string) => fs.writeFileSync(path.join(gateDir, `${name}-release`), "1"),
		kill: () => {
			if (isPidAlive(pid)) proc.kill("SIGKILL");
		},
	};
}
