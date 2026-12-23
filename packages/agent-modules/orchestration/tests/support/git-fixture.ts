/**
 * tests/support/git-fixture.ts — Hermetic temporary git repo fixtures & mock Pi extension harness.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach } from "vitest";

export interface GitFixture {
	readonly dir: string;
	readonly commonDir: string;
	git(...args: string[]): string;
	write(relPath: string, content: string): void;
	read(relPath: string): string;
	commit(message: string, files?: Record<string, string>): string;
	head(): string;
	status(): string;
	worktreeCount(): number;
	cleanup(): void;
}

const GIT_ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
};

export function createGitFixture(files: Record<string, string> = { "README.md": "# fixture\n" }): GitFixture {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pika-orch-git-")));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
	const write = (relPath: string, content: string) => {
		mkdirSync(dirname(join(dir, relPath)), { recursive: true });
		writeFileSync(join(dir, relPath), content);
	};
	try {
		git("init", "-q", "-b", "main");
		for (const [k, v] of [
			["user.name", "Orchestration Test"],
			["user.email", "orch@example.test"],
			["commit.gpgsign", "false"],
			["core.hooksPath", "/dev/null"],
		]) {
			git("config", k, v);
		}
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}

	const fixture: GitFixture = {
		dir,
		commonDir: join(dir, ".git"),
		git,
		write,
		read: (relPath) => readFileSync(join(dir, relPath), "utf8"),
		commit(message, more = {}) {
			for (const [p, c] of Object.entries(more)) write(p, c);
			git("add", "-A");
			git("commit", "-q", "--allow-empty", "-m", message);
			return git("rev-parse", "HEAD");
		},
		head: () => git("rev-parse", "HEAD"),
		status: () => git("status", "--porcelain", "--ignored"),
		worktreeCount: () => (git("worktree", "list", "--porcelain").match(/^worktree /gm) ?? []).length,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
	fixture.commit("initial", files);
	return fixture;
}

export function useGitFixtures() {
	const created: GitFixture[] = [];
	afterEach(() => {
		for (const f of created.splice(0)) f.cleanup();
	});
	return {
		create(files?: Record<string, string>): GitFixture {
			const f = createGitFixture(files);
			created.push(f);
			return f;
		},
	};
}

export interface MockPiHarness {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	tools: Map<string, any>;
	commands: Map<string, any>;
	handlers: Map<string, Array<(...args: any[]) => any>>;
	events: Map<string, Array<(data: unknown) => void>>;
	emittedEvents: Array<{ name: string; data: unknown }>;
	entries: SessionEntry[];
	sentMessages: Array<{ message: any; options: any }>;
	notifications: Array<{ message: string; type?: string }>;
	statuses: Array<{ key: string; text: string | undefined }>;
	activeTools: string[];
	emitLifecycle(name: string, event?: any, ctxOverride?: ExtensionContext): Promise<any[]>;
}

export function createMockPiHarness(options: {
	sessionId?: string;
	cwd?: string;
	mode?: "rpc" | "tui" | "print";
	hasUI?: boolean;
	confirm?: (title: string, body: string) => Promise<boolean>;
	editor?: (title: string, initial: string) => Promise<string | undefined>;
	modelRegistry?: any;
	model?: { provider: string; id: string };
	thinkingLevel?: string;
	signal?: AbortSignal;
	entries?: SessionEntry[];
} = {}): MockPiHarness {
	const sessionId = options.sessionId ?? `sess-${Math.random().toString(36).slice(2, 8)}`;
	const cwd = options.cwd ?? tmpdir();
	const entries: SessionEntry[] = [...(options.entries ?? [])];
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const events = new Map<string, Array<(data: unknown) => void>>();
	const emittedEvents: Array<{ name: string; data: unknown }> = [];
	const sentMessages: Array<{ message: any; options: any }> = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	let activeTools: string[] = ["read", "bash", "edit", "write"];

	const ctx = {
		cwd,
		mode: options.mode ?? "rpc",
		hasUI: options.hasUI ?? true,
		modelRegistry: options.modelRegistry,
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		signal: options.signal,
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ percent: 10 }),
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			getEntries: () => [...entries],
			getBranch: () => [...entries],
			getHeader: () => ({ id: sessionId, cwd }),
		},
		ui: {
			notify: (message: string, type?: string) => notifications.push({ message, type }),
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
			confirm: options.confirm ?? (async () => true),
			editor: options.editor ?? (async (_t: string, initial: string) => initial),
			input: async () => undefined,
		},
	} as unknown as ExtensionContext;

	const pi = {
		on(name: string, fn: (...args: any[]) => any) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
			if (tool.defaultActive !== false && !activeTools.includes(tool.name)) {
				activeTools.push(tool.name);
			}
		},
		registerCommand(name: string, cmd: any) {
			commands.set(name, cmd);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", id: `e-${entries.length + 1}`, customType, data } as unknown as SessionEntry);
		},
		sendMessage(message: any, opts?: any) {
			sentMessages.push({ message, options: opts });
			entries.push({
				type: "custom_message",
				id: `m-${entries.length + 1}`,
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
			} as unknown as SessionEntry);
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => {
			activeTools = [...next];
		},
		getThinkingLevel: () => options.thinkingLevel,
		events: {
			on(name: string, fn: (data: unknown) => void) {
				const list = events.get(name) ?? [];
				list.push(fn);
				events.set(name, list);
				return () => {
					const cur = events.get(name);
					if (cur) events.set(name, cur.filter((item) => item !== fn));
				};
			},
			emit(name: string, data: unknown) {
				emittedEvents.push({ name, data });
				for (const fn of [...(events.get(name) ?? [])]) fn(data);
			},
		},
	} as unknown as ExtensionAPI;

	return {
		pi,
		ctx,
		tools,
		commands,
		handlers,
		events,
		emittedEvents,
		entries,
		sentMessages,
		notifications,
		statuses,
		get activeTools() {
			return activeTools;
		},
		async emitLifecycle(name: string, event: any = {}, ctxOverride?: ExtensionContext) {
			const results: any[] = [];
			for (const fn of handlers.get(name) ?? []) {
				results.push(await fn(event, ctxOverride ?? ctx));
			}
			return results;
		},
	};
}
