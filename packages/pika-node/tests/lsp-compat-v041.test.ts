/**
 * RFC-011 §5 & §6 #4 — Historical `v0.4.1` (`5461896`) Compatibility & Rollback Gates.
 *
 * 100% offline, deterministic verification using `git archive 5461896` extracted into an isolated
 * temp directory (skipped cleanly only in shallow clones that lack commit `5461896`):
 * - Gate (1): Published `v0.4.1` (`5461896`) `loadConfig` -> modify -> `saveConfig` (and CLI
 *   `config set`) preserves unknown top-level `config.lsp` fields intact.
 * - Gate (2a): Real `upgrade-supervisor.mjs` activation-failure rollback restoring a live
 *   `v0.4.1` (`5461896`) daemon cleanly when a staged candidate exits pre-welcome OR reports a
 *   mismatched `buildNumber` (standalone rollback + managed `launchd`/`systemd` rollback).
 * - Gate (2b): Live enabled-candidate daemon (`enableLsp: true` on isolated `PIKA_NODE_HOME`) ->
 *   live `lsp.open` on a managed mock stdio LSP binary -> asserts active `lsp.status` `pid` AND
 *   active `tools/lsp/<serverId>/.leases/v1-*` on disk -> drives BOTH graceful `SIGTERM` AND
 *   forced `SIGKILL` teardown -> asserts `ESRCH` for every LSP process group (incl. grandchild)
 *   & watchdog PID -> immediately validates `v0.4.1` (`5461896`) `config.lsp` round-trip AND
 *   boots the real `v0.4.1` daemon against the exact same `PIKA_NODE_HOME` (with `tools/lsp/`
 *   and `config.lsp` present).
 * - Gate (3): New `NodeLspClient` against a real `v0.4.1` (`5461896`) `welcome` (lacks `"lsp"` ->
 *   completely dormant, zero `lsp.*` RPCs/notices sent) AND a `v0.4.1`-style peer against an
 *   enabled-candidate daemon (tolerant-reader `welcome` parsing via real `v0.4.1`
 *   `parseNodeMessage`, zero unprompted `lsp.*` events emitted outside `interactedPeers`).
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { NodeEvent, NodeMessage, Welcome } from "@pika/protocol/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Daemon, type Peer } from "../src/daemon.ts";
import { groupAliveNonZombie, sha256Hex } from "../src/lsp-framing.ts";
import type { LspReadyManifest } from "../src/lsp-installer.ts";
import { MemoryBudget } from "../src/memory.ts";
import { type Paths, paths } from "../src/paths.ts";
import { effectiveLspConfig, loadConfig, saveConfig } from "../src/store.ts";
import { readPendingUpgrade } from "../src/upgrade.ts";
import { probeDaemonSocketWelcome, runSupervisedActivation } from "../src/upgrade-supervisor.mjs";

const V041_COMMIT = "5461896";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

function hasGitCommit(sha: string): boolean {
	try {
		execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: REPO_ROOT, stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const HAS_V041_COMMIT = hasGitCommit(V041_COMMIT);

const suiteTempDirs: string[] = [];
const perTestTempDirs: string[] = [];
const perTestDaemons: Daemon[] = [];
const perTestPids = new Set<number>();
const perTestPgids = new Set<number>();
const perTestSockets = new Set<Socket>();

function makeTempDir(prefix = "p41-", suiteScoped = false): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	(suiteScoped ? suiteTempDirs : perTestTempDirs).push(dir);
	return dir;
}

function isPidEsrch(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return true;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function isProcessGroupEsrch(pgid: number): boolean {
	if (!Number.isSafeInteger(pgid) || pgid <= 0) return true;
	try {
		process.kill(-pgid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

async function sleep(ms: number): Promise<void> {
	await new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 6_000, intervalMs = 30): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await fn();
		if (value !== undefined) return value;
		await sleep(intervalMs);
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function waitForExit(child: ChildProcess, timeoutMs = 5_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return { code: child.exitCode, signal: child.signalCode };
	}
	return await new Promise((resolveExit, rejectExit) => {
		const timer = setTimeout(() => {
			child.removeListener("exit", onExit);
			rejectExit(new Error(`child pid ${child.pid ?? "?"} did not exit within ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref();
		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			clearTimeout(timer);
			resolveExit({ code, signal });
		};
		child.once("exit", onExit);
	});
}

async function stopPidCleanly(pid: number | undefined, timeoutMs = 3_000): Promise<void> {
	if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || isPidEsrch(pid)) return;
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return;
	}
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline && !isPidEsrch(pid)) {
		await sleep(40);
	}
	if (!isPidEsrch(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// ESRCH
		}
		const killDeadline = Date.now() + 1_500;
		while (Date.now() < killDeadline && !isPidEsrch(pid)) {
			await sleep(30);
		}
	}
}

function readPidFileSafe(pidPath: string): number | undefined {
	if (!existsSync(pidPath)) return undefined;
	try {
		const pid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Symlinks runtime `node_modules` for an extracted `git archive 5461896` package so that:
 * - `@pika/protocol` and `@pika/agent-modules` resolve strictly to the archived `v0.4.1` sources
 * - Third-party deps resolve via `realpathSync` into the workspace's pnpm store (100% offline).
 */
function linkArchivedNodeModules(srcNodeModules: string, destNodeModules: string, pikaOverrides: Record<string, string>): void {
	mkdirSync(destNodeModules, { recursive: true });
	for (const entry of readdirSync(srcNodeModules)) {
		if (entry.startsWith(".")) continue;
		const srcEntry = join(srcNodeModules, entry);
		if (entry === "@pika") {
			const pikaDir = join(destNodeModules, "@pika");
			mkdirSync(pikaDir, { recursive: true });
			for (const [pkg, target] of Object.entries(pikaOverrides)) {
				symlinkSync(target, join(pikaDir, pkg));
			}
			continue;
		}
		if (entry.startsWith("@")) {
			const scopeDir = join(destNodeModules, entry);
			mkdirSync(scopeDir, { recursive: true });
			for (const scopedPkg of readdirSync(srcEntry)) {
				if (scopedPkg.startsWith(".")) continue;
				const realTarget = realpathSync(join(srcEntry, scopedPkg));
				symlinkSync(realTarget, join(scopeDir, scopedPkg));
			}
			continue;
		}
		const stat = lstatSync(srcEntry);
		if (stat.isSymbolicLink() || stat.isDirectory()) {
			symlinkSync(realpathSync(srcEntry), join(destNodeModules, entry));
		}
	}
}

/** Extracts `v0.4.1` (`5461896`) into an isolated runnable directory via `git archive`. */
function extractV041Archive(): string {
	const root = makeTempDir("p41-src-", true);
	const tarBytes = execFileSync(
		"git",
		["archive", "--format=tar", V041_COMMIT, "packages/pika-node", "packages/protocol", "packages/agent-modules"],
		{ cwd: REPO_ROOT, maxBuffer: 64 * MiB },
	);
	execFileSync("tar", ["-xf", "-", "-C", root], { input: tarBytes });

	const v041Protocol = join(root, "packages", "protocol");
	const v041AgentModules = join(root, "packages", "agent-modules");
	linkArchivedNodeModules(join(REPO_ROOT, "packages", "pika-node", "node_modules"), join(root, "packages", "pika-node", "node_modules"), {
		protocol: v041Protocol,
		"agent-modules": v041AgentModules,
	});
	linkArchivedNodeModules(
		join(REPO_ROOT, "packages", "agent-modules", "node_modules"),
		join(root, "packages", "agent-modules", "node_modules"),
		{ protocol: v041Protocol },
	);
	return root;
}

/** Local NDJSON client for a live daemon's `run/daemon.sock`. */
interface DaemonSocketClient {
	welcome: Welcome;
	events: NodeMessage[];
	request<T = Record<string, unknown>>(req: Record<string, unknown>, timeoutMs?: number): Promise<T>;
	close(): void;
}

async function connectDaemonSocket(socketPath: string, timeoutMs = 4_000): Promise<DaemonSocketClient> {
	return await new Promise<DaemonSocketClient>((resolveClient, rejectClient) => {
		const socket = connect(socketPath);
		perTestSockets.add(socket);
		socket.setEncoding("utf8");

		let settled = false;
		let buffer = "";
		let nextId = 1;
		const events: NodeMessage[] = [];
		const waiters = new Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();

		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				socket.destroy();
				rejectClient(new Error(`timed out waiting for welcome on ${socketPath}`));
			}
		}, timeoutMs);
		timer.unref();

		const rejectAll = (err: Error) => {
			for (const w of waiters.values()) w.reject(err);
			waiters.clear();
		};

		socket.on("error", (err) => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				rejectClient(err);
			}
			rejectAll(err);
		});

		socket.on("close", () => {
			perTestSockets.delete(socket);
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				rejectClient(new Error(`socket ${socketPath} closed before welcome`));
			}
			rejectAll(new Error(`socket ${socketPath} closed`));
		});

		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: "compat-test", protocolVersion: 1 })}\n`);
		});

		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const nl = buffer.indexOf("\n");
				if (nl < 0) break;
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				const msg = JSON.parse(line) as NodeMessage;
				if (!settled && msg.type === "welcome") {
					settled = true;
					clearTimeout(timer);
					resolveClient({
						welcome: msg,
						events,
						request<T = Record<string, unknown>>(req: Record<string, unknown>, reqTimeoutMs = 5_000): Promise<T> {
							const id = typeof req.id === "string" ? req.id : `c${nextId++}`;
							return new Promise<T>((res, rej) => {
								const reqTimer = setTimeout(() => {
									waiters.delete(id);
									rej(new Error(`request ${String(req.type)} (${id}) timed out after ${reqTimeoutMs}ms`));
								}, reqTimeoutMs);
								reqTimer.unref();
								waiters.set(id, {
									resolve: (val) => {
										clearTimeout(reqTimer);
										res(val as T);
									},
									reject: (err) => {
										clearTimeout(reqTimer);
										rej(err);
									},
								});
								socket.write(`${JSON.stringify({ ...req, id })}\n`);
							});
						},
						close() {
							socket.destroy();
						},
					});
					continue;
				}
				events.push(msg);
				if (msg.type === "reply") {
					const w = waiters.get(msg.id);
					if (w) {
						waiters.delete(msg.id);
						if (msg.error) {
							w.reject(Object.assign(new Error(`${msg.error.code}: ${msg.error.message}`), { code: msg.error.code }));
						} else {
							w.resolve(msg.result);
						}
					}
				}
			}
		});
	});
}

/** Seeds a managed v1 `vtsls` generation with a real mock stdio LSP that also spawns a grandchild in its process group. */
function seedManagedMockLsp(toolsLspDir: string, genDirName = "0.3.0-aaaa1111-compat1"): string {
	const serverDir = join(toolsLspDir, "vtsls");
	const genDir = join(serverDir, genDirName);
	const entryRel = "node_modules/@vtsls/language-server/bin/vtsls.js";
	const stdlibRel = "node_modules/typescript/lib";
	mkdirSync(join(genDir, "node_modules", "@vtsls", "language-server", "bin"), { recursive: true });
	mkdirSync(join(genDir, stdlibRel), { recursive: true });
	writeFileSync(join(genDir, stdlibRel, "lib.dom.d.ts"), "interface Window { readonly name: string; }\n");

	const script = `#!/usr/bin/env node
import { spawn } from "node:child_process";

// Spawn a grandchild worker in the same process group (-pgid) to prove full group teardown!
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
grandchild.unref();

let buf = Buffer.alloc(0);
let exp = -1;
function send(m) {
	const b = Buffer.from(JSON.stringify(m), "utf8");
	process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + b.length + "\\r\\n\\r\\n", "ascii"), b]));
}

process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	for (;;) {
		if (exp < 0) {
			const i = buf.indexOf("\\r\\n\\r\\n");
			if (i < 0) break;
			const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString("latin1"));
			if (!m) process.exit(2);
			exp = Number(m[1]);
			buf = buf.subarray(i + 4);
		}
		if (buf.length < exp) break;
		const msg = JSON.parse(buf.subarray(0, exp).toString("utf8"));
		buf = buf.subarray(exp);
		exp = -1;
		if (msg.method === "initialize") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					serverInfo: { name: "mock-vtsls", version: "0.3.0" },
					capabilities: {
						positionEncoding: "utf-16",
						textDocumentSync: { openClose: true, change: 2, save: { includeText: false } },
						hoverProvider: true,
					},
				},
			});
		} else if (msg.method === "textDocument/didOpen") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: msg.params.textDocument.uri,
					version: msg.params.textDocument.version,
					diagnostics: [
						{
							range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
							severity: 2,
							source: "ts",
							message: "compat-diag-v" + msg.params.textDocument.version,
						},
					],
				},
			});
		} else if (msg.method === "textDocument/didChange") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: msg.params.textDocument.uri,
					version: msg.params.textDocument.version,
					diagnostics: [
						{
							range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
							severity: 2,
							source: "ts",
							message: "compat-diag-v" + msg.params.textDocument.version,
						},
					],
				},
			});
		} else if (msg.method === "textDocument/hover") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { contents: { kind: "markdown", value: "mock-hover-ok" } },
			});
		} else if (msg.method === "shutdown") {
			send({ jsonrpc: "2.0", id: msg.id, result: null });
		} else if (msg.method === "exit") {
			process.exit(0);
		}
	}
});
`;
	const entryPath = join(genDir, entryRel);
	writeFileSync(entryPath, script, { mode: 0o755 });
	chmodSync(entryPath, 0o755);

	const manifest: LspReadyManifest = {
		manifestVersion: 1,
		serverId: "vtsls",
		version: "0.3.0",
		sdkVersion: "5.9.3",
		integrityHash: "a".repeat(64),
		platform: process.platform,
		arch: process.arch,
		launch: { kind: "node", relEntry: entryRel, args: ["--stdio"] },
		stdlibRelPaths: [stdlibRel],
		smokeProbedAt: Date.now(),
	};
	writeFileSync(join(genDir, ".pika-ready.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	symlinkSync(genDirName, join(serverDir, "current"));
	return genDir;
}

/** Runs `v0.4.1` (`5461896`) `loadConfig` -> mutate -> `saveConfig` in a genuine Node subprocess (zero Vitest alias leakage). */
function runV041ConfigRoundTrip(v041Root: string, home: string, mutations: Record<string, unknown>): Record<string, unknown> {
	const storeUrl = pathToFileURL(join(v041Root, "packages", "pika-node", "src", "store.ts")).href;
	const pathsUrl = pathToFileURL(join(v041Root, "packages", "pika-node", "src", "paths.ts")).href;
	const out = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
import { paths } from ${JSON.stringify(pathsUrl)};
import { loadConfig, saveConfig } from ${JSON.stringify(storeUrl)};
const p = paths(process.env.PIKA_NODE_HOME);
const cfg = loadConfig(p);
Object.assign(cfg, JSON.parse(process.env.PIKA_TEST_MUTATIONS));
saveConfig(p, cfg);
const reloaded = loadConfig(p);
process.stdout.write(JSON.stringify(reloaded));
`,
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				PIKA_NODE_HOME: home,
				PIKA_TEST_MUTATIONS: JSON.stringify(mutations),
			},
			timeout: 15_000,
		},
	);
	return JSON.parse(out.trim()) as Record<string, unknown>;
}

/** Parses candidate daemon messages through the genuine `v0.4.1` (`5461896`) `parseNodeMessage` in a Node subprocess. */
function runV041ParseMessages(v041Root: string, messages: unknown[]): Array<{ ok: boolean; reason?: string; type?: string }> {
	const protocolUrl = pathToFileURL(join(v041Root, "packages", "protocol", "src", "protocol.ts")).href;
	const out = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
import { parseNodeMessage } from ${JSON.stringify(protocolUrl)};
const list = JSON.parse(process.env.PIKA_TEST_MESSAGES);
const results = list.map((msg) => {
	const r = parseNodeMessage(msg);
	return r.ok ? { ok: true, type: r.message.type } : { ok: false, reason: r.reason, type: r.type };
});
process.stdout.write(JSON.stringify(results));
`,
		],
		{
			encoding: "utf8",
			env: { ...process.env, PIKA_TEST_MESSAGES: JSON.stringify(messages) },
			timeout: 15_000,
		},
	);
	return JSON.parse(out.trim()) as Array<{ ok: boolean; reason?: string; type?: string }>;
}

/** Creates an executable candidate daemon runner invoking HEAD `runDaemon` with `enableLsp: true`. */
function writeEnabledCandidateRunner(scriptPath: string, opts: { forceManagedOnly?: boolean } = {}): void {
	const runUrl = pathToFileURL(join(REPO_ROOT, "packages", "pika-node", "src", "run.ts")).href;
	const pathsUrl = pathToFileURL(join(REPO_ROOT, "packages", "pika-node", "src", "paths.ts")).href;
	const memUrl = pathToFileURL(join(REPO_ROOT, "packages", "pika-node", "src", "memory.ts")).href;
	const code = `
import { runDaemon } from ${JSON.stringify(runUrl)};
import { paths } from ${JSON.stringify(pathsUrl)};
import { MemoryBudget } from ${JSON.stringify(memUrl)};

const GiB = 1024 * 1024 * 1024;
const p = paths(process.env.PIKA_NODE_HOME);
const running = await runDaemon(p, {
	exitOnStop: true,
	daemonOptions: {
		enableLsp: true,
		agentOptions: {
			memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }),
		},
		${opts.forceManagedOnly ? "lspOptions: { hostBinaryResolver: () => undefined }," : ""}
	},
});
if (!running) process.exit(1);
`;
	mkdirSync(dirname(scriptPath), { recursive: true });
	writeFileSync(scriptPath, code, { mode: 0o755 });
}

interface TestPeer extends Peer {
	messages: NodeMessage[];
	sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T>;
}

function makeInProcessPeer(name: string, opts: { role?: "admin" | "member"; fingerprint?: string } = {}): TestPeer {
	let nextReq = 1;
	const waiters = new Map<string, (msg: Extract<NodeMessage, { type: "reply" }>) => void>();
	const messages: NodeMessage[] = [];
	const peer: TestPeer = {
		name,
		clientFingerprint: opts.fingerprint ?? `fp-${name}`,
		role: opts.role ?? "admin",
		closed: false,
		messages,
		send(message: NodeMessage) {
			messages.push(message);
			if (message.type === "reply") {
				const w = waiters.get(message.id);
				if (w) {
					waiters.delete(message.id);
					w(message);
				}
			}
		},
		buffered() {
			return 0;
		},
		async sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T> {
			const id = typeof req.id === "string" ? req.id : `r${nextReq++}`;
			const reply = await new Promise<Extract<NodeMessage, { type: "reply" }>>((resolveReply) => {
				waiters.set(id, resolveReply);
				daemon.handle(peer, { ...req, id });
			});
			if (reply.error) {
				throw Object.assign(new Error(`${reply.error.code}: ${reply.error.message}`), { code: reply.error.code });
			}
			return reply.result as T;
		},
	};
	return peer;
}

/** Structural interface for `apps/web/src/nodes/client/lsp.ts` `NodeLspClient` (avoids cross-package `nodenext` tsc crawl). */
interface WebLspClientChannelLike {
	readonly state: { kind: string; welcome?: { capabilities?: readonly string[] } };
	requestCancelable(
		type: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
	): { requestId: string; promise: Promise<unknown>; sendPromise: Promise<void> };
	notify(notice: Record<string, unknown>): Promise<void>;
	onEvent(listener: (event: NodeEvent) => void): () => void;
	onState?(listener: (state: { kind: string }) => void): () => void;
}

interface WebNodeLspClientInstance {
	readonly supported: boolean;
	readonly connected: boolean;
	getSnapshot(): { supported: boolean; connected: boolean };
	status(rootPath?: string): Promise<unknown>;
	open(params: Record<string, unknown>): Promise<unknown>;
	change(params: Record<string, unknown>): Promise<unknown>;
	save(params: Record<string, unknown>): Promise<unknown>;
	close(params: Record<string, unknown>): Promise<unknown>;
	request(params: Record<string, unknown>): Promise<unknown>;
	readTarget(params: Record<string, unknown>): Promise<unknown>;
	restart(params: Record<string, unknown>): Promise<unknown>;
	trustRoot(params: Record<string, unknown>): Promise<unknown>;
	configSet(params: Record<string, unknown>): Promise<unknown>;
	install(serverId: string): Promise<unknown>;
	installCancel(serverId: string): Promise<unknown>;
	uninstall(serverId: string): Promise<unknown>;
	focus(params: { bindingId: string; visible: boolean }): void;
	cancel(requestId: string): void;
	dispose(): void;
}

type WebNodeLspClientCtor = new (nodeId: string, channel?: WebLspClientChannelLike) => WebNodeLspClientInstance;

afterEach(async () => {
	for (const sock of [...perTestSockets]) {
		sock.destroy();
		perTestSockets.delete(sock);
	}
	while (perTestDaemons.length > 0) {
		const d = perTestDaemons.pop()!;
		await d.shutdown().catch(() => {});
	}
	for (const pgid of [...perTestPgids]) {
		perTestPgids.delete(pgid);
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// ESRCH
		}
	}
	for (const pid of [...perTestPids]) {
		perTestPids.delete(pid);
		await stopPidCleanly(pid, 1_500);
	}
	while (perTestTempDirs.length > 0) {
		const dir = perTestTempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe.skipIf(!HAS_V041_COMMIT || process.platform === "win32")(
	"RFC-011 Historical v0.4.1 (5461896) Compatibility & Rollback Gates",
	() => {
		let v041Root = "";
		let v041Cli = "";

		beforeAll(() => {
			v041Root = extractV041Archive();
			v041Cli = join(v041Root, "packages", "pika-node", "src", "cli.ts");
			expect(existsSync(v041Cli)).toBe(true);
			const infoRaw = execFileSync(process.execPath, [v041Cli, "--build-info"], { encoding: "utf8", timeout: 10_000 });
			expect(JSON.parse(infoRaw.trim())).toEqual({ version: "0.4.1", buildNumber: 5 });
		}, 30_000);

		afterAll(() => {
			while (suiteTempDirs.length > 0) {
				const dir = suiteTempDirs.pop()!;
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("Gate (1): published v0.4.1 (5461896) loadConfig -> modify -> saveConfig and CLI preserve unknown config.lsp intact", () => {
			const home = makeTempDir("p41-g1-");
			const workspace = makeTempDir("p41-ws-");
			const p = paths(home);

			const richLspConfig = {
				installPolicy: "auto",
				idleMinutes: 25,
				maxServers: 4,
				disabledServers: ["rust-analyzer"],
				trustedRoots: [
					{
						projectRoot: workspace,
						serverId: "rust-analyzer",
						trustedAt: 1_700_000_000_000,
						rootDev: "16777234",
						rootIno: "9876543210123456789",
					},
				],
				futureLspExtension: { canary: true, nested: [1, "two"] },
			};

			saveConfig(p, {
				version: 1,
				buildNumber: 5,
				desktop: "off",
				lsp: richLspConfig,
			});

			// 1. Direct v0.4.1 (5461896) `loadConfig` -> modify known fields -> `saveConfig`
			const afterDirect = runV041ConfigRoundTrip(v041Root, home, {
				desktop: "view",
				dreamIdleMinutes: 30,
				roots: [workspace],
			});
			expect(afterDirect.version).toBe(1);
			expect(afterDirect.desktop).toBe("view");
			expect(afterDirect.dreamIdleMinutes).toBe(30);
			expect(afterDirect.roots).toEqual([workspace]);
			expect(afterDirect.lsp).toEqual(richLspConfig);

			// 2. Real v0.4.1 CLI `config set desktop control`
			execFileSync(process.execPath, [v041Cli, "config", "set", "desktop", "control"], {
				encoding: "utf8",
				env: { ...process.env, PIKA_NODE_HOME: home },
				timeout: 15_000,
			});

			// 3. Raw JSON on disk & HEAD `loadConfig` / `effectiveLspConfig` observe intact `config.lsp`
			const rawOnDisk = JSON.parse(readFileSync(p.config, "utf8")) as Record<string, unknown>;
			expect(rawOnDisk.version).toBe(1);
			expect(rawOnDisk.buildNumber).toBe(5);
			expect(rawOnDisk.desktop).toBe("control");
			expect(rawOnDisk.dreamIdleMinutes).toBe(30);
			expect(rawOnDisk.roots).toEqual([workspace]);
			expect(rawOnDisk.lsp).toEqual(richLspConfig);

			const headLoaded = loadConfig(p);
			expect(headLoaded.lsp).toEqual(richLspConfig);
			const eff = effectiveLspConfig(headLoaded);
			expect(eff.installPolicy).toBe("auto");
			expect(eff.idleMinutes).toBe(25);
			expect(eff.maxServers).toBe(4);
			expect(eff.disabledServers).toEqual(["rust-analyzer"]);
			expect(eff.trustedRoots).toEqual(richLspConfig.trustedRoots);
		});

		it("Gate (2a): real upgrade-supervisor.mjs rolls back to v0.4.1 (5461896) on pre-welcome exit, mismatched buildNumber, and managed launchd/systemd failures", async () => {
			// --- Part A: Real standalone supervisor rollback against live v0.4.1 (5461896) daemon ---
			const home = makeTempDir("p41-g2a-");
			const p: Paths = paths(home);
			const preservedLsp = { installPolicy: "prompt", idleMinutes: 12, customFlag: "keep" };
			saveConfig(p, { version: 1, buildNumber: 5, lsp: preservedLsp });

			mkdirSync(join(home, "runtime"), { recursive: true });
			symlinkSync(v041Root, p.runtimeLink);

			// Staged candidate 1: exits non-zero before binding daemon.sock
			const crashDir = join(home, "runtime", "releases", "b6-0.5.0-crash");
			mkdirSync(join(crashDir, "packages", "pika-node", "src"), { recursive: true });
			writeFileSync(
				join(crashDir, "packages", "pika-node", "src", "cli.ts"),
				'process.stderr.write("staged candidate pre-welcome crash\\n"); process.exit(1);\n',
				{ mode: 0o755 },
			);

			// Staged candidate 2: real HEAD enabled-candidate daemon (`enableLsp: true`) answering with buildNumber 5 != expected 6
			const mismatchDir = join(home, "runtime", "releases", "b6-0.5.0-mismatch");
			writeEnabledCandidateRunner(join(mismatchDir, "packages", "pika-node", "src", "cli.ts"));

			let initialV041Proc: ChildProcess | undefined;
			try {
				// Boot real v0.4.1 (5461896) daemon first so rollback restores a genuine live daemon
				initialV041Proc = spawn(process.execPath, [v041Cli, "run"], {
					env: { ...process.env, PIKA_NODE_HOME: home },
					stdio: "ignore",
				});
				if (initialV041Proc.pid) perTestPids.add(initialV041Proc.pid);

				const initialWelcome = await waitFor(async () => {
					const probe = await probeDaemonSocketWelcome(p.socket, 300);
					return probe.reachable ? probe : undefined;
				}, 10_000);
				expect(initialWelcome).toMatchObject({ reachable: true, version: "0.4.1", buildNumber: 5 });

				// 1. Pre-welcome exit -> supervisor restores runtime/current -> v041Root & restarts real v0.4.1 daemon!
				await expect(
					runSupervisedActivation({
						home,
						targetDir: crashDir,
						targetVersion: "0.5.0",
						targetBuildNumber: 6,
						disableServiceIntegration: true,
						readyTimeoutMs: 5_000,
						restoreTimeoutMs: 10_000,
						log: () => {},
					}),
				).rejects.toThrow(/exited before socket readiness/i);

				const restoredPid1 = readPidFileSafe(p.pid);
				if (restoredPid1) perTestPids.add(restoredPid1);
				expect(readlinkSync(p.runtimeLink)).toBe(v041Root);
				expect(readPendingUpgrade(p)).toBeUndefined();
				expect(loadConfig(p).buildNumber).toBe(5);
				expect(loadConfig(p).lsp).toEqual(preservedLsp);
				const result1 = JSON.parse(readFileSync(p.upgradeResult, "utf8")) as {
					status: string;
					restoredPrevious: boolean;
				};
				expect(result1).toMatchObject({ status: "rolled_back", restoredPrevious: true });

				const afterCrashClient = await connectDaemonSocket(p.socket);
				try {
					expect(afterCrashClient.welcome.version).toBe("0.4.1");
					expect(afterCrashClient.welcome.buildNumber).toBe(5);
					expect(afterCrashClient.welcome.capabilities).not.toContain("lsp");
				} finally {
					afterCrashClient.close();
				}

				// 2. Live enabled-candidate daemon reporting mismatched buildNumber (10 != 99) -> killed, rolled back, v0.4.1 restarted!
				await expect(
					runSupervisedActivation({
						home,
						targetDir: mismatchDir,
						targetVersion: "0.9.0",
						targetBuildNumber: 99,
						disableServiceIntegration: true,
						readyTimeoutMs: 8_000,
						restoreTimeoutMs: 10_000,
						log: () => {},
					}),
				).rejects.toThrow(/expected exact v0\.9\.0 build 99/i);

				const restoredPid2 = readPidFileSafe(p.pid);
				if (restoredPid2) perTestPids.add(restoredPid2);
				expect(readlinkSync(p.runtimeLink)).toBe(v041Root);
				expect(readPendingUpgrade(p)).toBeUndefined();
				expect(loadConfig(p).buildNumber).toBe(5);
				expect(loadConfig(p).lsp).toEqual(preservedLsp);
				const result2 = JSON.parse(readFileSync(p.upgradeResult, "utf8")) as {
					status: string;
					restoredPrevious: boolean;
				};
				expect(result2).toMatchObject({ status: "rolled_back", restoredPrevious: true });

				const afterMismatchClient = await connectDaemonSocket(p.socket);
				try {
					expect(afterMismatchClient.welcome.version).toBe("0.4.1");
					expect(afterMismatchClient.welcome.buildNumber).toBe(5);
					expect(afterMismatchClient.welcome.capabilities).not.toContain("lsp");
				} finally {
					afterMismatchClient.close();
				}
			} finally {
				await stopPidCleanly(readPidFileSafe(p.pid));
				await stopPidCleanly(initialV041Proc?.pid);
			}

			// --- Part B: Managed launchd service rollback restoring v0.4.1 symlink, plist, buildNumber, & config.lsp ---
			const svcHome = makeTempDir("p41-svc-");
			const svcPaths = paths(svcHome);
			saveConfig(svcPaths, { version: 1, buildNumber: 5, lsp: preservedLsp });
			mkdirSync(join(svcHome, "runtime"), { recursive: true });
			symlinkSync(v041Root, svcPaths.runtimeLink);

			const fakeUserHome = makeTempDir("p41-uh-");
			const plistPath = join(fakeUserHome, "Library", "LaunchAgents", "com.pika.node.plist");
			mkdirSync(dirname(plistPath), { recursive: true });
			const originalPlist = [
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<plist version="1.0"><dict>',
				"\t<key>Label</key><string>com.pika.node</string>",
				"\t<key>ProgramArguments</key><array>",
				`\t\t<string>${process.execPath}</string>`,
				`\t\t<string>${v041Cli}</string>`,
				"\t\t<string>run</string>",
				"\t</array>",
				"\t<key>EnvironmentVariables</key><dict>",
				"\t\t<key>PIKA_NODE_HOME</key>",
				`\t\t<string>${svcHome}</string>`,
				"\t</dict>",
				"</dict></plist>",
			].join("\n");
			writeFileSync(plistPath, originalPlist, "utf8");

			const svcBadDir = join(svcHome, "runtime", "releases", "b6-0.5.0-svc");
			mkdirSync(join(svcBadDir, "packages", "pika-node", "src"), { recursive: true });
			writeFileSync(join(svcBadDir, "packages", "pika-node", "src", "cli.ts"), "process.exit(1);\n");

			const launchctlCalls: string[][] = [];
			await expect(
				runSupervisedActivation({
					home: svcHome,
					targetDir: svcBadDir,
					targetVersion: "0.5.0",
					targetBuildNumber: 6,
					platform: "darwin",
					homeDir: fakeUserHome,
					uid: 501,
					readyTimeoutMs: 350,
					restoreTimeoutMs: 150,
					log: () => {},
					execFn: (cmd, args) => {
						if (cmd === "launchctl") {
							launchctlCalls.push(args);
							return "state = running\n";
						}
						return "";
					},
				}),
			).rejects.toThrow(/did not answer/i);

			expect(readlinkSync(svcPaths.runtimeLink)).toBe(v041Root);
			expect(readFileSync(plistPath, "utf8")).toBe(originalPlist);
			expect(readPendingUpgrade(svcPaths)).toBeUndefined();
			expect(loadConfig(svcPaths).buildNumber).toBe(5);
			expect(loadConfig(svcPaths).lsp).toEqual(preservedLsp);
			expect(launchctlCalls.filter((a) => a[0] === "bootout").length).toBe(2);
			expect(launchctlCalls.filter((a) => a[0] === "bootstrap").length).toBe(2);

			// --- Part C: Managed systemd user-service rollback restoring v0.4.1 symlink, unit file, buildNumber, & config.lsp ---
			const sdHome = makeTempDir("p41-sd-");
			const sdPaths = paths(sdHome);
			saveConfig(sdPaths, { version: 1, buildNumber: 5, lsp: preservedLsp });
			mkdirSync(join(sdHome, "runtime"), { recursive: true });
			symlinkSync(v041Root, sdPaths.runtimeLink);

			const fakeLinuxHome = makeTempDir("p41-lh-");
			const unitPath = join(fakeLinuxHome, ".config", "systemd", "user", "pika-node.service");
			mkdirSync(dirname(unitPath), { recursive: true });
			const originalUnit = [
				"[Unit]",
				"Description=Pika Node Daemon",
				"",
				"[Service]",
				`Environment="PIKA_NODE_HOME=${sdHome}"`,
				`ExecStart=${process.execPath} ${v041Cli} run`,
				"Restart=always",
				"",
			].join("\n");
			writeFileSync(unitPath, originalUnit, "utf8");

			const sdBadDir = join(sdHome, "runtime", "releases", "b6-0.5.0-sd");
			mkdirSync(join(sdBadDir, "packages", "pika-node", "src"), { recursive: true });
			writeFileSync(join(sdBadDir, "packages", "pika-node", "src", "cli.ts"), "process.exit(1);\n");

			const systemctlCalls: string[][] = [];
			let sawUpdatedUnit = false;
			let sawCandidateLink = false;
			await expect(
				runSupervisedActivation({
					home: sdHome,
					targetDir: sdBadDir,
					targetVersion: "0.5.0",
					targetBuildNumber: 6,
					platform: "linux",
					homeDir: fakeLinuxHome,
					readyTimeoutMs: 350,
					restoreTimeoutMs: 150,
					log: () => {},
					execFn: (cmd, args) => {
						if (cmd === "systemctl") {
							systemctlCalls.push(args);
							if (args[1] === "is-active") return "active\n";
							if (args[1] === "daemon-reload" && !sawUpdatedUnit) {
								sawUpdatedUnit = readFileSync(unitPath, "utf8").includes(
									join(sdPaths.runtimeLink, "packages", "pika-node", "src", "cli.ts"),
								);
								sawCandidateLink = readlinkSync(sdPaths.runtimeLink) === sdBadDir;
								// Simulate premature buildNumber write before candidate dies: rollback MUST restore it while preserving config.lsp.
								saveConfig(sdPaths, { version: 1, buildNumber: 6, lsp: preservedLsp });
							}
							return "";
						}
						return "";
					},
				}),
			).rejects.toThrow(/did not answer/i);

			expect(sawUpdatedUnit).toBe(true);
			expect(sawCandidateLink).toBe(true);
			expect(readlinkSync(sdPaths.runtimeLink)).toBe(v041Root);
			expect(readFileSync(unitPath, "utf8")).toBe(originalUnit);
			expect(readPendingUpgrade(sdPaths)).toBeUndefined();
			expect(loadConfig(sdPaths).buildNumber).toBe(5);
			expect(loadConfig(sdPaths).lsp).toEqual(preservedLsp);
			expect(systemctlCalls.filter((a) => a[1] === "daemon-reload").length).toBe(2);
			expect(systemctlCalls.filter((a) => a[1] === "restart").length).toBe(2);
		}, 45_000);

		it("Gate (2b): live enabled-candidate LSP teardown (SIGTERM & SIGKILL -> ESRCH for LSP pgid + watchdog) followed by immediate v0.4.1 (5461896) boot on same PIKA_NODE_HOME", async () => {
			const home = makeTempDir("p41-g2b-");
			const workspace = makeTempDir("p41-ws2-");
			const runnerDir = makeTempDir("p41-run-");
			const p = paths(home);

			writeFileSync(join(workspace, "tsconfig.json"), "{}\n");
			const tsFile = join(workspace, "index.ts");
			const tsContent = 'export const greeting: string = "hello pika";\n';
			writeFileSync(tsFile, tsContent);

			// Seed managed v1 mock LSP generation so live lsp.open acquires a durable `<serverId>/.leases/v1-*` on disk!
			seedManagedMockLsp(p.toolsLspDir);
			const leasesDir = join(p.toolsLspDir, "vtsls", ".leases");

			const candidateRunner = join(runnerDir, "candidate-daemon.mjs");
			writeEnabledCandidateRunner(candidateRunner, { forceManagedOnly: true });

			const runCandidateCycle = async (signal: "SIGTERM" | "SIGKILL", bindingId: string, writeLspConfig: boolean): Promise<void> => {
				const child = spawn(process.execPath, [candidateRunner], {
					env: { ...process.env, PIKA_NODE_HOME: home },
					stdio: "ignore",
				});
				if (child.pid) perTestPids.add(child.pid);

				let client: DaemonSocketClient | undefined;
				let lspPgid: number | undefined;
				let watchdogPid: number | undefined;
				try {
					await waitFor(async () => ((await probeDaemonSocketWelcome(p.socket, 250)).reachable ? true : undefined), 10_000);
					client = await connectDaemonSocket(p.socket);
					expect(client.welcome.capabilities).toContain("lsp");

					// Wait for post-bind LspInstaller.recoverAndSweep() to finish marking vtsls "ready"
					await waitFor(async () => {
						const st = await client!.request<{ catalog: Array<{ serverId: string; installedVersion?: string }> }>({
							type: "lsp.status",
						});
						return st.catalog.find((c) => c.serverId === "vtsls")?.installedVersion ? true : undefined;
					}, 6_000);

					if (writeLspConfig) {
						await client.request({ type: "lsp.config_set", idleMinutes: 18, maxServers: 4 });
						await client.request({
							type: "lsp.trust_root",
							projectRoot: workspace,
							serverId: "rust-analyzer",
							trusted: true,
						});
					}

					const openRes = await client.request<{ status: string; source?: string; projectRoot: string }>({
						type: "lsp.open",
						filePath: tsFile,
						languageId: "typescript",
						bindingId,
						docVersion: 1,
						bufHash: sha256Hex(tsContent),
						text: tsContent,
						visible: true,
					});
					expect(["starting", "opened"]).toContain(openRes.status);
					expect(openRes.source).toBe("managed");

					// Wait until server transitions to "ready"
					await waitFor(async () => {
						const st = await client!.request<{ servers: Array<{ serverId: string; state: string; pid?: number }> }>({
							type: "lsp.status",
						});
						const srv = st.servers.find((s) => s.serverId === "vtsls" && s.state === "ready" && (s.pid ?? 0) > 0);
						return srv ? srv : undefined;
					}, 8_000);

					// Assert active lsp.status pid AND active `<serverId>/.leases/v1-*` on disk!
					const status = await client.request<{
						servers: Array<{ serverId: string; state: string; source?: string; pid?: number }>;
					}>({ type: "lsp.status" });
					const vtsls = status.servers.find((s) => s.serverId === "vtsls");
					expect(vtsls?.state).toBe("ready");
					expect(vtsls?.source).toBe("managed");
					expect(vtsls?.pid).toBeGreaterThan(0);
					lspPgid = vtsls!.pid!;
					perTestPgids.add(lspPgid);

					const activeLeases = await waitFor(() => {
						if (!existsSync(leasesDir)) return undefined;
						const files = readdirSync(leasesDir).filter((f) => f.startsWith("v1-") && f.endsWith(".json"));
						if (files.length === 0) return undefined;
						const parsed = JSON.parse(readFileSync(join(leasesDir, files[0]!), "utf8")) as {
							leaseVersion: number;
							serverId: string;
							state: string;
							pgid: number | null;
							watchdogPid: number | null;
						};
						return parsed.state === "running" && parsed.pgid === lspPgid && parsed.watchdogPid ? { file: files[0]!, parsed } : undefined;
					}, 3_000);

					expect(activeLeases.parsed.leaseVersion).toBe(1);
					expect(activeLeases.parsed.serverId).toBe("vtsls");
					expect(activeLeases.parsed.pgid).toBe(lspPgid);
					watchdogPid = activeLeases.parsed.watchdogPid!;
					perTestPids.add(watchdogPid);

					// Confirm both LSP process group and watchdog are live right before teardown
					expect(isProcessGroupEsrch(lspPgid)).toBe(false);
					expect(isPidEsrch(watchdogPid)).toBe(false);

					// Drive teardown with SIGTERM or forced SIGKILL!
					client.close();
					client = undefined;
					child.kill(signal);
					const exitInfo = await waitForExit(child, 5_000);
					if (signal === "SIGTERM") {
						expect(exitInfo.code).toBe(0);
					} else {
						expect(exitInfo.signal).toBe("SIGKILL");
					}

					// Assert ESRCH for BOTH the entire LSP process group (-pgid incl. grandchild) AND the watchdog PID!
					await waitFor(() => (isProcessGroupEsrch(lspPgid!) ? true : undefined), 3_000, 40);
					await waitFor(() => (isPidEsrch(watchdogPid!) ? true : undefined), 3_000, 40);
					expect(isProcessGroupEsrch(lspPgid)).toBe(true);
					expect(isPidEsrch(watchdogPid)).toBe(true);
					expect(await groupAliveNonZombie(lspPgid, Date.now() + 200)).toBe(false);

					// Lease file cleaned up cleanly by daemon dispose (SIGTERM) or autonomous fd-3 watchdog (SIGKILL)
					await waitFor(
						() => {
							const remaining = existsSync(leasesDir)
								? readdirSync(leasesDir).filter((f) => f.startsWith("v1-") && f.endsWith(".json"))
								: [];
							return remaining.length === 0 ? true : undefined;
						},
						2_000,
						40,
					);

					perTestPgids.delete(lspPgid);
					perTestPids.delete(watchdogPid);
					if (child.pid) perTestPids.delete(child.pid);
				} finally {
					client?.close();
					if (lspPgid && !isProcessGroupEsrch(lspPgid)) {
						try {
							process.kill(-lspPgid, "SIGKILL");
						} catch {
							// ESRCH
						}
					}
					if (watchdogPid) await stopPidCleanly(watchdogPid, 1_000);
					await stopPidCleanly(child.pid, 1_500);
				}
			};

			// 1. Graceful SIGTERM teardown cycle (also persists real config.lsp via lsp.config_set + lsp.trust_root)
			await runCandidateCycle("SIGTERM", "b-term", true);
			const configAfterTerm = loadConfig(p);
			expect(effectiveLspConfig(configAfterTerm).idleMinutes).toBe(18);
			expect(effectiveLspConfig(configAfterTerm).maxServers).toBe(4);
			expect(effectiveLspConfig(configAfterTerm).trustedRoots.some((r) => r.projectRoot === workspace)).toBe(true);

			// 2. Forced SIGKILL teardown cycle (fd-3 lsp-watchdog.mjs autonomous teardown, leaving stale daemon.sock/pid + tools/lsp/)
			await runCandidateCycle("SIGKILL", "b-kill", false);
			expect(existsSync(p.toolsLspDir)).toBe(true);

			// 3. Immediately validate v0.4.1 (5461896) config round-trip on the EXACT SAME PIKA_NODE_HOME
			const v041ConfigSnapshot = runV041ConfigRoundTrip(v041Root, home, { desktop: "view" });
			expect(v041ConfigSnapshot.desktop).toBe("view");
			expect(v041ConfigSnapshot.lsp).toEqual(configAfterTerm.lsp);

			// 4. Immediately boot real v0.4.1 (5461896) daemon on the EXACT SAME PIKA_NODE_HOME (with tools/lsp/, config.lsp, stale sock!)
			const v041Proc = spawn(process.execPath, [v041Cli, "run"], {
				env: { ...process.env, PIKA_NODE_HOME: home },
				stdio: "ignore",
			});
			if (v041Proc.pid) perTestPids.add(v041Proc.pid);
			let v041Client: DaemonSocketClient | undefined;
			try {
				await waitFor(async () => {
					const probe = await probeDaemonSocketWelcome(p.socket, 300);
					return probe.reachable ? probe : undefined;
				}, 10_000);

				v041Client = await connectDaemonSocket(p.socket);
				expect(v041Client.welcome.version).toBe("0.4.1");
				expect(v041Client.welcome.buildNumber).toBe(5);
				expect(v041Client.welcome.capabilities).not.toContain("lsp");

				// Verify v0.4.1 daemon handles ordinary requests cleanly without crashing on tools/lsp/ or config.lsp
				const readRes = await v041Client.request<{ encoding?: string; data?: string }>({ type: "fs.read", path: tsFile });
				expect(readRes.encoding).toBe("utf8");
				expect(readRes.data).toBe(tsContent);

				v041Client.close();
				v041Client = undefined;

				v041Proc.kill("SIGTERM");
				const v041Exit = await waitForExit(v041Proc, 5_000);
				expect(v041Exit.code).toBe(0);
				if (v041Proc.pid) perTestPids.delete(v041Proc.pid);

				// config.lsp remains 100% intact after v0.4.1 boot & graceful stop
				expect(loadConfig(p).lsp).toEqual(configAfterTerm.lsp);
			} finally {
				v041Client?.close();
				await stopPidCleanly(v041Proc.pid, 2_000);
			}
		}, 45_000);

		it("Gate (3): new NodeLspClient stays dormant on v0.4.1 welcome, and enabled-candidate daemon emits zero unprompted lsp.* events to v0.4.1-style peer", async () => {
			// --- Half 3a: New NodeLspClient against genuine live v0.4.1 (5461896) welcome ---
			const v041Home = makeTempDir("p41-g3a-");
			const v041Paths = paths(v041Home);
			const v041Proc = spawn(process.execPath, [v041Cli, "run"], {
				env: { ...process.env, PIKA_NODE_HOME: v041Home },
				stdio: "ignore",
			});
			if (v041Proc.pid) perTestPids.add(v041Proc.pid);

			let v041Welcome: Welcome;
			let v041SockClient: DaemonSocketClient | undefined;
			try {
				await waitFor(async () => ((await probeDaemonSocketWelcome(v041Paths.socket, 300)).reachable ? true : undefined), 10_000);
				v041SockClient = await connectDaemonSocket(v041Paths.socket);
				v041Welcome = v041SockClient.welcome;
				expect(v041Welcome.version).toBe("0.4.1");
				expect(v041Welcome.buildNumber).toBe(5);
				expect(v041Welcome.capabilities).not.toContain("lsp");
			} finally {
				v041SockClient?.close();
				await stopPidCleanly(v041Proc.pid, 2_000);
			}

			// Dynamically import the real Step 3 `NodeLspClient` from `apps/web/src/nodes/client/lsp.ts`
			const webLspClientPath = join(REPO_ROOT, "apps", "web", "src", "nodes", "client", "lsp.ts");
			const { NodeLspClient } = (await import(webLspClientPath)) as { NodeLspClient: WebNodeLspClientCtor };

			const outboundRequests: Array<{ type: string; params: Record<string, unknown> }> = [];
			const outboundNotices: Array<Record<string, unknown>> = [];
			const spyChannel: WebLspClientChannelLike = {
				state: { kind: "ready", welcome: v041Welcome },
				requestCancelable(type, params) {
					outboundRequests.push({ type, params });
					return {
						requestId: "unexpected",
						promise: Promise.reject(new Error("unexpected RPC to v0.4.1 node")),
						sendPromise: Promise.resolve(),
					};
				},
				async notify(notice) {
					outboundNotices.push(notice);
				},
				onEvent() {
					return () => {};
				},
				onState() {
					return () => {};
				},
			};

			const lspClient = new NodeLspClient("v041-node", spyChannel);
			try {
				expect(lspClient.connected).toBe(true);
				expect(lspClient.supported).toBe(false);
				expect(lspClient.getSnapshot().supported).toBe(false);

				const dummyHash = sha256Hex("const x = 1;\n");
				const rpcCalls: Array<() => Promise<unknown>> = [
					() => lspClient.status(),
					() =>
						lspClient.open({
							filePath: "/tmp/a.ts",
							languageId: "typescript",
							bindingId: "b1",
							docVersion: 1,
							bufHash: dummyHash,
							text: "const x = 1;\n",
							visible: true,
						}),
					() =>
						lspClient.change({
							projectRoot: "/tmp",
							filePath: "/tmp/a.ts",
							bindingId: "b1",
							docVersion: 2,
							resultHash: dummyHash,
							text: "const x = 1;\n",
						}),
					() =>
						lspClient.save({
							projectRoot: "/tmp",
							filePath: "/tmp/a.ts",
							bindingId: "b1",
							savedDocVersion: 1,
							savedBufHash: dummyHash,
						}),
					() => lspClient.close({ bindingId: "b1" }),
					() =>
						lspClient.request({
							projectRoot: "/tmp",
							filePath: "/tmp/a.ts",
							bindingId: "b1",
							docVersion: 1,
							method: "hover",
							position: { line: 0, character: 0 },
						}),
					() => lspClient.readTarget({ path: "/tmp/a.ts", startLine: 1, maxLines: 10 }),
					() => lspClient.restart({ projectRoot: "/tmp", serverId: "vtsls" }),
					() => lspClient.trustRoot({ projectRoot: "/tmp", serverId: "rust-analyzer", trusted: true }),
					() => lspClient.configSet({ idleMinutes: 10 }),
					() => lspClient.install("vtsls"),
					() => lspClient.installCancel("vtsls"),
					() => lspClient.uninstall("vtsls"),
				];

				for (const call of rpcCalls) {
					await expect(call()).rejects.toMatchObject({ code: "unsupported" });
				}

				// Notices (`lsp.focus`, `lsp.cancel`) must also be completely suppressed (including microtask flush!)
				lspClient.focus({ bindingId: "b1", visible: true });
				lspClient.cancel("r1");
				await Promise.resolve();
				await sleep(20);

				expect(outboundRequests).toEqual([]);
				expect(outboundNotices).toEqual([]);
			} finally {
				lspClient.dispose();
			}

			// --- Half 3b: v0.4.1-style peer against enabled-candidate daemon (zero unprompted lsp.* events) ---
			const candHome = makeTempDir("p41-g3b-");
			const workspace = makeTempDir("p41-ws3-");
			const candPaths = paths(candHome);
			writeFileSync(join(workspace, "tsconfig.json"), "{}\n");
			const tsFile = join(workspace, "app.ts");
			const text1 = "export const v = 1;\n";
			const text2 = "export const v = 2;\n";
			writeFileSync(tsFile, text1);
			seedManagedMockLsp(candPaths.toolsLspDir);

			const daemon = new Daemon({
				paths: candPaths,
				enableLsp: true,
				agentOptions: {
					memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }),
				},
				lspOptions: {
					hostBinaryResolver: () => undefined,
				},
			});
			perTestDaemons.push(daemon);
			await daemon.lspInstaller!.ready;

			const v041Peer = makeInProcessPeer("v041-web-peer", { role: "admin" });
			const lspPeer = makeInProcessPeer("step3-web-peer", { role: "admin" });
			daemon.addPeer(v041Peer);
			daemon.addPeer(lspPeer);

			// 1. v0.4.1 peer's welcome includes `"lsp"`, and real v0.4.1 `parseNodeMessage` accepts it cleanly (tolerant reader!)
			const v041PeerWelcome = v041Peer.messages[0];
			expect(v041PeerWelcome?.type).toBe("welcome");
			if (v041PeerWelcome?.type === "welcome") {
				expect(v041PeerWelcome.capabilities).toContain("lsp");
			}

			// v0.4.1 peer executes normal non-LSP requests only (never joins `interactedPeers`)
			const v041Read = await v041Peer.sendRequest<{ encoding?: string; data?: string }>(daemon, {
				type: "fs.read",
				path: tsFile,
			});
			expect(v041Read.encoding).toBe("utf8");
			expect(v041Read.data).toBe(text1);

			// 2. Sibling Step 3/4 peer exercises full LSP lifecycle (generating lsp.state, lsp.diagnostics, lsp.doc_state!)
			const opened = await lspPeer.sendRequest<{ projectRoot: string }>(daemon, {
				type: "lsp.open",
				filePath: tsFile,
				languageId: "typescript",
				bindingId: "b1",
				docVersion: 1,
				bufHash: sha256Hex(text1),
				text: text1,
				visible: true,
			});
			await waitFor(() => lspPeer.messages.find((m) => m.type === "lsp.state" && m.state === "ready"));
			await waitFor(() => lspPeer.messages.find((m) => m.type === "lsp.diagnostics" && m.filePath === tsFile));

			await lspPeer.sendRequest(daemon, {
				type: "lsp.change",
				projectRoot: opened.projectRoot,
				filePath: tsFile,
				bindingId: "b1",
				docVersion: 2,
				resultHash: sha256Hex(text2),
				text: text2,
			});
			await lspPeer.sendRequest(daemon, {
				type: "lsp.request",
				projectRoot: opened.projectRoot,
				filePath: tsFile,
				bindingId: "b1",
				docVersion: 2,
				method: "hover",
				position: { line: 0, character: 10 },
			});
			await lspPeer.sendRequest(daemon, { type: "lsp.config_set", idleMinutes: 15 });
			await lspPeer.sendRequest(daemon, { type: "lsp.restart", projectRoot: opened.projectRoot, serverId: "vtsls" });
			await lspPeer.sendRequest(daemon, { type: "lsp.close", bindingId: "b1" });

			// Verify lspPeer DID receive live LSP broadcasts (proving broadcasts fired!)
			expect(lspPeer.messages.some((m) => m.type === "lsp.state")).toBe(true);
			expect(lspPeer.messages.some((m) => m.type === "lsp.diagnostics")).toBe(true);
			expect(lspPeer.messages.some((m) => m.type === "lsp.doc_state")).toBe(true);

			// 3. Assert v0.4.1-style peer received ZERO `lsp.*` events!
			const leakedLspMessages = v041Peer.messages.filter((m) => m.type.startsWith("lsp."));
			expect(leakedLspMessages).toEqual([]);

			// 4. Verify EVERY message delivered to v041Peer parses cleanly under real v0.4.1 `parseNodeMessage`,
			//    AND sample `lsp.*` events parse as `{ ok: false, reason: "unknown" }` (never `"invalid"` -> v0.4.1 ignores safely!).
			const sampleState = lspPeer.messages.find((m) => m.type === "lsp.state")!;
			const sampleDiag = lspPeer.messages.find((m) => m.type === "lsp.diagnostics")!;
			const sampleDocState = lspPeer.messages.find((m) => m.type === "lsp.doc_state")!;
			const parsedResults = runV041ParseMessages(v041Root, [...v041Peer.messages, sampleState, sampleDiag, sampleDocState]);
			const peerParsed = parsedResults.slice(0, v041Peer.messages.length);
			expect(peerParsed.every((r) => r.ok)).toBe(true);

			const unknownLspParsed = parsedResults.slice(v041Peer.messages.length);
			expect(unknownLspParsed).toEqual([
				{ ok: false, reason: "unknown", type: "lsp.state" },
				{ ok: false, reason: "unknown", type: "lsp.diagnostics" },
				{ ok: false, reason: "unknown", type: "lsp.doc_state" },
			]);
		}, 30_000);
	},
);
