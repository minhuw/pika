/**
 * Terminal lifecycle cleanup: a start that fails leaves no screen, log or lease behind; an exit whose cleanup
 * step throws still finishes every step, logs the error with the terminal id, and notifies once.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Snapshot, TerminalInfo } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Daemon } from "../src/daemon.ts";
import { PtyScreen } from "../src/ghostty.ts";
import { LogFile } from "../src/logfile.ts";
import { ensureDirs, type Paths } from "../src/paths.ts";
import { saveConfig } from "../src/store.ts";
import { connectDaemonPeer, MOCK_AGENT_WORKER, tempHome, tempWorkspace, until, type InnerClient } from "./support.ts";

type Created = { terminal: TerminalInfo };
type Attached = { terminal: TerminalInfo; snapshot: Snapshot };

interface TestEnv {
	home: Paths & { cleanup: () => void };
	workspace: { dir: string; cleanup: () => void };
	daemon: Daemon;
	client: InnerClient;
	logs: string[];
	cleanup(): Promise<void>;
}

const nodePty = createRequire(import.meta.url)("node-pty") as typeof import("node-pty");
const envs: TestEnv[] = [];

function makeEnv(options: { shell?: string } = {}): TestEnv {
	const home = tempHome();
	const workspace = tempWorkspace();
	ensureDirs(home);
	saveConfig(home, { version: 1, roots: [workspace.dir] });
	const logs: string[] = [];
	const daemon = new Daemon({
		paths: home,
		account: { home: workspace.dir, user: "tester", shell: options.shell ?? "/bin/sh" },
		agentOptions: { workerPath: MOCK_AGENT_WORKER },
		gcOptions: { disableAutoSweep: true },
		log: (line) => logs.push(line),
	});
	const { client } = connectDaemonPeer(daemon, { name: "peer", channelId: "ch-1", fingerprint: "1".repeat(64) });
	const env: TestEnv = {
		home,
		workspace,
		daemon,
		client,
		logs,
		async cleanup() {
			client.close();
			await daemon.shutdown();
			home.cleanup();
			workspace.cleanup();
		},
	};
	envs.push(env);
	return env;
}

afterEach(async () => {
	vi.restoreAllMocks();
	while (envs.length > 0) await envs.pop()!.cleanup();
});

const exits = (client: InnerClient, id: string) =>
	client.inbox.messages.filter((m) => m.type === "term.exit" && m.terminalId === id);

describe("terminal cleanup", () => {
	it("cleans the screen, log and lease when start fails", async () => {
		const env = makeEnv();
		vi.spyOn(nodePty, "spawn").mockImplementation(() => {
			throw new Error("node-pty failed");
		});
		const dispose = vi.spyOn(PtyScreen.prototype, "dispose");
		const remove = vi.spyOn(LogFile.prototype, "remove");
		const error = await env.client.requestError("term.create", { cols: 80, rows: 24, cwd: env.workspace.dir });
		expect(error.code).toBe("io");
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledTimes(1);
	});

	it("runs every start cleanup step when an earlier one throws and logs it with the terminal id", async () => {
		const env = makeEnv();
		vi.spyOn(nodePty, "spawn").mockImplementation(() => {
			throw new Error("node-pty failed");
		});
		vi.spyOn(PtyScreen.prototype, "dispose").mockImplementation(() => {
			throw new Error("screen dispose failed");
		});
		const remove = vi.spyOn(LogFile.prototype, "remove");
		await env.client.requestError("term.create", { cols: 80, rows: 24, cwd: env.workspace.dir });
		expect(remove).toHaveBeenCalledTimes(1);
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
		await until(() => env.logs.some((line) => /terminal t[0-9a-f]{16}: .*screen dispose failed/.test(line)), 2_000, "logged cleanup error");
	});

	it("removes the log and releases the lease when the screen cannot be created", () => {
		const env = makeEnv();
		const remove = vi.spyOn(LogFile.prototype, "remove");
		expect(() => env.daemon.create({ cols: 0, rows: 0, cwd: env.workspace.dir })).toThrow(/cannot be 0/);
		expect(remove).toHaveBeenCalledTimes(1);
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
	});

	it("releases the lease when the folder is gone before start", async () => {
		const env = makeEnv();
		const error = await env.client.requestError("term.create", {
			cols: 80,
			rows: 24,
			cwd: join(env.workspace.dir, "gone"),
		});
		expect(error.code).toBe("not_found");
		expect(env.daemon.directoryLease.hasActiveUse(join(env.workspace.dir, "gone"))).toBe(false);
	});

	it("finishes exit cleanup when closing the log throws", async () => {
		const env = makeEnv();
		vi.spyOn(LogFile.prototype, "close").mockImplementation(() => {
			throw new Error("log close failed");
		});
		const { terminal } = await env.client.request<Created>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: [process.execPath, "-e", "setTimeout(() => process.exit(0), 100)"],
		});
		const id = terminal.terminalId;
		await env.client.inbox.waitFor((m) => m.type === "term.exit" && m.terminalId === id, 5_000, "exit");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
		expect(exits(env.client, id)).toHaveLength(1);
		expect(env.logs.some((line) => line.includes(`terminal ${id}`) && line.includes("log close failed"))).toBe(true);
	});

	it("finishes exit cleanup when screen disposal throws", async () => {
		const env = makeEnv();
		vi.spyOn(PtyScreen.prototype, "dispose").mockImplementation(() => {
			throw new Error("screen dispose failed");
		});
		const { terminal } = await env.client.request<Created>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: [process.execPath, "-e", "setTimeout(() => process.exit(0), 100)"],
		});
		const id = terminal.terminalId;
		await env.client.inbox.waitFor((m) => m.type === "term.exit" && m.terminalId === id, 5_000, "exit");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
		expect(exits(env.client, id)).toHaveLength(1);
		expect(env.logs.some((line) => line.includes(`terminal ${id}`) && line.includes("screen dispose failed"))).toBe(true);
	});

	it("finishes exit cleanup when the final snapshot throws", async () => {
		const env = makeEnv();
		vi.spyOn(PtyScreen.prototype, "snapshot").mockImplementation(() => {
			throw new Error("snapshot failed");
		});
		const { terminal } = await env.client.request<Created>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: [process.execPath, "-e", "setTimeout(() => process.exit(0), 100)"],
		});
		const id = terminal.terminalId;
		await env.client.inbox.waitFor((m) => m.type === "term.exit" && m.terminalId === id, 5_000, "exit");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
		expect(exits(env.client, id)).toHaveLength(1);
		expect(env.logs.some((line) => line.includes(`terminal ${id}: final snapshot:`) && line.includes("snapshot failed") && line.includes("at "))).toBe(true);
	});

	it("finishes exit cleanup when the final flush throws", async () => {
		const env = makeEnv();
		const { terminal } = await env.client.request<Created>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: [process.execPath, "-e", "setTimeout(() => { process.stdout.write('pending'); process.exit(0); }, 200)"],
		});
		const id = terminal.terminalId;
		const append = LogFile.prototype.append;
		vi.spyOn(LogFile.prototype, "append").mockImplementation(function (this: LogFile, data: Buffer) {
			if (data.toString("utf8").includes("pending")) throw new Error("final flush failed");
			append.call(this, data);
		});
		await env.client.inbox.waitFor((m) => m.type === "term.exit" && m.terminalId === id, 5_000, "exit");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
		expect(exits(env.client, id)).toHaveLength(1);
		expect(env.logs.some((line) => line.includes(`terminal ${id}: flush output:`) && line.includes("final flush failed") && line.includes("at "))).toBe(true);
	});

	it("finishes cleanup when the owner closes a terminal while it starts", async () => {
		const env = makeEnv();
		vi.spyOn(LogFile.prototype, "close").mockImplementation(() => {
			throw new Error("log close failed");
		});
		const { terminal } = await env.client.request<Created>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: [process.execPath, "-e", "setTimeout(() => {}, 60_000)"],
		});
		const id = terminal.terminalId;
		await env.client.request("term.kill", { terminalId: id, signal: "SIGKILL" });
		await env.client.inbox.waitFor((m) => m.type === "term.exit" && m.terminalId === id, 5_000, "exit");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(env.daemon.directoryLease.hasActiveUse(env.workspace.dir)).toBe(false);
		expect(exits(env.client, id)).toHaveLength(1);
	});

	it("still attaches an exited terminal whose cleanup step failed", async () => {
		const env = makeEnv();
		vi.spyOn(LogFile.prototype, "close").mockImplementation(() => {
			throw new Error("log close failed");
		});
		const { terminal } = await env.client.request<Created>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: [process.execPath, "-e", "console.log('last words'); setTimeout(() => process.exit(0), 100)"],
		});
		const id = terminal.terminalId;
		await env.client.inbox.waitFor((m) => m.type === "term.exit" && m.terminalId === id, 5_000, "exit");
		const attached = await env.client.request<Attached>("term.attach", { terminalId: id });
		expect(attached.snapshot.data).toContain("last words");
	});
});
