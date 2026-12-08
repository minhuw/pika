import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import type { AgentManager } from "../../src/agent-manager.js";
import type { AgentConfig, AgentRecord } from "../../src/types.js";
import { type BootedPi, ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./boot-extension.js";

export { type BootedPi, ctx, flush, type Hermetic, hermeticDir, makePi, textOf };

export const MANAGER_SYMBOL = Symbol.for("pi-subagents:manager");
export const HOST_SYMBOL = Symbol.for("pi-subagents:host");

export const mockPi = {} as any;
export const mockCtx = { cwd: "/tmp" } as any;

export const flushTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function clearSubagentGlobals(): void {
	delete (globalThis as any)[MANAGER_SYMBOL];
	delete (globalThis as any)[HOST_SYMBOL];
}

export function mockSession(overrides: Record<string, unknown> = {}): any {
	return {
		dispose: vi.fn(),
		steer: vi.fn().mockResolvedValue(undefined),
		subscribe: vi.fn(() => () => {}),
		messages: [],
		getActiveToolNames: vi.fn(() => []),
		...overrides,
	};
}

export function makeRunResult(overrides: Record<string, unknown> = {}): any {
	return { responseText: "done", session: mockSession(), aborted: false, steered: false, ...overrides };
}

export function mockResolvedRun(runAgentFn: any, overrides: Record<string, unknown> = {}) {
	return vi.mocked(runAgentFn).mockResolvedValue(makeRunResult(overrides));
}

export interface ControllableRunsOptions {
	resumeAgentFn?: any;
	clear?: boolean;
	suffix?: string;
	onSessionCreated?: boolean;
}

export function setupControllableRuns(runAgentFn: any, opts: ControllableRunsOptions = {}) {
	const resolvers = new Map<string, (aborted?: boolean) => void>();
	const suffix = opts.suffix ?? "-result";
	if (opts.clear) vi.mocked(runAgentFn).mockClear();
	vi.mocked(runAgentFn).mockImplementation(
		(_c: any, _t: any, prompt: any, runOpts: any) =>
			new Promise<any>((resolve) => {
				const session = mockSession();
				if (opts.onSessionCreated) runOpts?.onSessionCreated?.(session);
				resolvers.set(prompt as string, (aborted = false) =>
					resolve({ responseText: `${prompt}${suffix}`, session, aborted, steered: false }),
				);
			}) as any,
	);
	if (opts.resumeAgentFn) {
		vi.mocked(opts.resumeAgentFn).mockImplementation(
			(_s: any, prompt: string) =>
				new Promise((resolve) => {
					resolvers.set(prompt, (aborted = false) => resolve({ text: `${prompt}${suffix}`, aborted, steered: false }));
				}),
		);
	}
	return { resolvers, settle: (prompt: string, aborted = false) => resolvers.get(prompt)?.(aborted) };
}

export interface BootExtensionOptions {
	settings?: Record<string, unknown>;
	agentFiles?: Record<string, string>;
	flags?: Record<string, boolean | string>;
	hermetic?: boolean;
	branch?: any[];
	trackEmitted?: boolean;
	trackEvents?: boolean;
}

export interface BootedExtension extends BootedPi {
	hermetic?: Hermetic;
	emitted: Array<{ event: string; payload: any }>;
	events: Map<string, any>;
	shutdown: () => Promise<void>;
}

export function bootExtension(extensionFn: (pi: any) => void, opts: BootExtensionOptions = {}): BootedExtension {
	const hermetic = opts.hermetic === false ? undefined : hermeticDir({ settings: opts.settings, agentFiles: opts.agentFiles });
	const booted = makePi(opts.flags);
	const emitted: Array<{ event: string; payload: any }> = [];
	const events = new Map<string, any>();
	if (opts.trackEmitted) {
		booted.pi.events.emit = vi.fn((event: string, payload: any) => emitted.push({ event, payload }));
	}
	if (opts.trackEvents) {
		booted.pi.events.on = vi.fn((event: string, handler: any) => {
			events.set(event, handler);
			return vi.fn();
		});
	}
	if (opts.branch) {
		const branch = opts.branch;
		booted.pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
	}
	extensionFn(booted.pi);
	return {
		...booted,
		hermetic,
		emitted,
		events,
		shutdown: async () => {
			await booted.lifecycle.get("session_shutdown")?.();
			clearSubagentGlobals();
			hermetic?.restore();
		},
	};
}

export function agentIdOf(result: any): string {
	const id = /Agent ID: (\S+)/.exec(textOf(result))?.[1];
	if (!id) throw new Error(`no agent id in result: ${JSON.stringify(result)}`);
	return id;
}

export function execAgent(
	tools: Map<string, any>,
	params: Record<string, unknown>,
	opts: { id?: string; signal?: AbortSignal; onUpdate?: any; context?: any } = {},
) {
	return tools.get("Agent").execute(opts.id ?? "tc-1", params, opts.signal, opts.onUpdate, opts.context ?? ctx());
}

export const fgSpawn = (manager: AgentManager, prompt: string, options: any = {}) =>
	manager.spawnAndWait(mockPi, mockCtx, "worker", prompt, { description: prompt, ...options });

export const bgSpawn = (manager: AgentManager, prompt: string, options: any = {}) =>
	manager.spawn(mockPi, mockCtx, "worker", prompt, { description: prompt, isBackground: true, ...options });

export const recordFor = (manager: AgentManager, description: string) => manager.listAgents().find((a) => a.description === description)!;

export function writeFiles(rootDir: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(rootDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
}

export function createTempEnv(prefix = "subagents-test-", opts: { chdir?: boolean; isolateHome?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const prevCwd = process.cwd();
	const prevHome = process.env.HOME;
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	if (opts.isolateHome) {
		process.env.HOME = dir;
		delete process.env.PI_CODING_AGENT_DIR;
	}
	if (opts.chdir) process.chdir(dir);
	const extraDirs: string[] = [];
	return {
		dir,
		makeExtraDir(subPrefix = prefix) {
			const extra = mkdtempSync(join(tmpdir(), subPrefix));
			extraDirs.push(extra);
			return extra;
		},
		writeFiles: (files: Record<string, string>) => writeFiles(dir, files),
		writeAgent(name: string, content: string, projectDir: ".pi" | ".agents" = ".pi") {
			writeFiles(dir, { [`${projectDir}/agents/${name}.md`]: content });
		},
		restore() {
			if (opts.chdir) process.chdir(prevCwd);
			if (opts.isolateHome) {
				if (prevHome == null) delete process.env.HOME;
				else process.env.HOME = prevHome;
				if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			}
			rmSync(dir, { recursive: true, force: true });
			for (const extra of extraDirs.splice(0)) rmSync(extra, { recursive: true, force: true });
		},
	};
}

export function makeModelRegistry<T extends { provider: string; id: string }>(
	models: T[],
	opts: { available?: T[]; caseInsensitive?: boolean } = {},
) {
	const norm = (s: string) => (opts.caseInsensitive ? s.toLowerCase() : s);
	return {
		find: vi.fn((provider: string, id: string) => models.find((m) => norm(m.provider) === norm(provider) && norm(m.id) === norm(id))),
		getAll: vi.fn(() => models),
		getAvailable: vi.fn(() => opts.available ?? models),
	};
}

export function makeAgentRecord(id: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
	return {
		id,
		type: "worker",
		description: "test",
		status: "completed",
		turnCount: 0,
		activeTools: [],
		responseText: "",
		toolUses: 0,
		startedAt: 0,
		lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
		ownUsage: { input: 0, output: 0, cacheWrite: 0 },
		compactionCount: 0,
		...overrides,
	};
}

export function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name: "test-agent",
		description: "Test agent",
		builtinToolNames: ["read", "grep"],
		extensions: false,
		skills: false,
		systemPrompt: "You are a test agent.",
		promptMode: "replace",
		inheritContext: false,
		runInBackground: false,
		isolated: false,
		...overrides,
	};
}
