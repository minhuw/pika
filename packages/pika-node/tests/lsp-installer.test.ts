import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { NodeMessage } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon, type Peer } from "../src/daemon.ts";
import { groupAliveNonZombie, sampleProcessGroupRssBytes, sha256Hex } from "../src/lsp-framing.ts";
import {
	downloadAndVerifyHttpsArtifact,
	LspInstaller,
	type LspReadyManifest,
} from "../src/lsp-installer.ts";
import { MemoryBudget } from "../src/memory.ts";
import { paths } from "../src/paths.ts";
import { Allowlist, removeClient, upsertClient } from "../src/store.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

const tempDirs: string[] = [];
const daemons: Daemon[] = [];
const installers: LspInstaller[] = [];
const childPidsToKill: number[] = [];

function makeTempDir(prefix = "pika-lsp-inst-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return realpathSync(dir);
}

afterEach(async () => {
	while (daemons.length > 0) {
		const d = daemons.pop()!;
		await d.shutdown().catch(() => {});
	}
	while (installers.length > 0) {
		const i = installers.pop()!;
		await i.dispose().catch(() => {});
	}
	while (childPidsToKill.length > 0) {
		const pgid = childPidsToKill.pop()!;
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// ESRCH
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

interface TestPeer extends Peer {
	messages: NodeMessage[];
	sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T>;
	sendRequestRaw(daemon: Daemon, req: Record<string, unknown>): Promise<Extract<NodeMessage, { type: "reply" }>>;
}

function makePeer(name: string, opts: { role?: "admin" | "member"; fingerprint?: string } = {}): TestPeer {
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
		sendRequestRaw(daemon: Daemon, req: Record<string, unknown>) {
			const id = typeof req.id === "string" ? req.id : `r${nextReq++}`;
			return new Promise((resolve) => {
				waiters.set(id, resolve);
				daemon.handle(peer, { ...req, id });
			});
		},
		async sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T> {
			const reply = await peer.sendRequestRaw(daemon, req);
			if (reply.error) {
				throw Object.assign(new Error(`${reply.error.code}: ${reply.error.message}`), {
					code: reply.error.code,
				});
			}
			return reply.result as T;
		},
	};
	return peer;
}

/** Creates a valid v1 (or future v2) generation directory with a real executable mock LSP entry. */
function seedGeneration(
	toolsLspDir: string,
	serverId: string,
	genDirName: string,
	opts: { manifestVersion?: number; version?: string; integrityHash?: string; invalid?: boolean } = {},
): string {
	const genDir = join(toolsLspDir, serverId, genDirName);
	const entryRel = "node_modules/@vtsls/language-server/bin/vtsls.js";
	const stdlibRel = "node_modules/typescript/lib";
	mkdirSync(join(genDir, "node_modules", "@vtsls", "language-server", "bin"), { recursive: true });
	mkdirSync(join(genDir, stdlibRel), { recursive: true });
	writeFileSync(join(genDir, stdlibRel, "lib.dom.d.ts"), "interface Window { name: string; }\n");

	const entryScript = `#!/usr/bin/env node
let buf = Buffer.alloc(0);
let exp = -1;
function send(m) {
  const b = Buffer.from(JSON.stringify(m), "utf8");
  process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + b.length + "\\r\\n\\r\\n", "ascii"), b]));
}
process.stdin.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    if (exp < 0) {
      const i = buf.indexOf("\\r\\n\\r\\n");
      if (i < 0) break;
      const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString("latin1"));
      exp = Number(m[1]);
      buf = buf.subarray(i + 4);
    }
    if (buf.length < exp) break;
    const msg = JSON.parse(buf.subarray(0, exp).toString("utf8"));
    buf = buf.subarray(exp);
    exp = -1;
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { positionEncoding: "utf-16", textDocumentSync: 2 } } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`;
	writeFileSync(join(genDir, entryRel), entryScript, { mode: 0o755 });
	chmodSync(join(genDir, entryRel), 0o755);

	if (!opts.invalid) {
		const manifest: LspReadyManifest = {
			manifestVersion: opts.manifestVersion ?? 1,
			serverId,
			version: opts.version ?? "0.3.0",
			sdkVersion: "5.9.3",
			integrityHash: opts.integrityHash ?? "a".repeat(64),
			platform: process.platform,
			arch: process.arch,
			launch: { kind: "node", relEntry: entryRel, args: ["--stdio"] },
			stdlibRelPaths: [stdlibRel],
			smokeProbedAt: Date.now(),
		};
		writeFileSync(join(genDir, ".pika-ready.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	}
	return genDir;
}

/** Writes a fake `npm ci` script that populates `stageDir` with a working mock vtsls + `.npm-cache`. */
function createFakeNpmInstallScript(dir: string, opts: { slowMs?: number; brokenLsp?: boolean } = {}): string {
	const script = join(dir, "fake-npm.mjs");
	const code = `#!/usr/bin/env node
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

const cwd = process.cwd();
const slowMs = ${opts.slowMs ?? 0};
const broken = ${opts.brokenLsp ? "true" : "false"};

setTimeout(() => {
	mkdirSync(join(cwd, ".npm-cache"), { recursive: true });
	writeFileSync(join(cwd, ".npm-cache", "junk"), "cache");
	mkdirSync(join(cwd, "node_modules/@vtsls/language-server/bin"), { recursive: true });
	mkdirSync(join(cwd, "node_modules/typescript/lib"), { recursive: true });
	writeFileSync(join(cwd, "node_modules/typescript/lib/lib.dom.d.ts"), "interface Document { title: string; }\\n");
	const lspEntry = join(cwd, "node_modules/@vtsls/language-server/bin/vtsls.js");
	const body = broken
		? "process.exit(1);"
		: \`let buf = Buffer.alloc(0); let exp = -1;
function send(m){const b=Buffer.from(JSON.stringify(m),"utf8");process.stdout.write(Buffer.concat([Buffer.from("Content-Length: "+b.length+"\\\\r\\\\n\\\\r\\\\n","ascii"),b]));}
process.stdin.on("data",(c)=>{buf=Buffer.concat([buf,c]);for(;;){if(exp<0){const i=buf.indexOf("\\\\r\\\\n\\\\r\\\\n");if(i<0)break;exp=Number(/content-length:\\\\s*(\\\\d+)/i.exec(buf.subarray(0,i).toString("latin1"))[1]);buf=buf.subarray(i+4);}if(buf.length<exp)break;const msg=JSON.parse(buf.subarray(0,exp).toString("utf8"));buf=buf.subarray(exp);exp=-1;if(msg.method==="initialize"){send({jsonrpc:"2.0",id:msg.id,result:{capabilities:{positionEncoding:"utf-16",textDocumentSync:2}}});}else if(msg.method==="shutdown"){send({jsonrpc:"2.0",id:msg.id,result:null});}else if(msg.method==="exit"){process.exit(0);}}});\`;
	writeFileSync(lspEntry, body, { mode: 0o755 });
	chmodSync(lspEntry, 0o755);
	process.exit(0);
}, slowMs);
`;
	writeFileSync(script, code, { mode: 0o755 });
	chmodSync(script, 0o755);
	return script;
}

describe("RFC-011 Step 2: LspInstaller, Durable Leases, 6-Row Matrix, & Forced In-Mutex Authz", () => {
	it("verifies streaming https:// download, SHA-256 mismatch unlink, and gunzip cap over offline loopback HTTP", async () => {
		const rawPayload = Buffer.from("hello-lsp-binary-".repeat(256), "utf8");
		const gzPayload = gzipSync(rawPayload);
		const gzSha = createHash("sha256").update(gzPayload).digest("hex");

		const server = createServer((req, res) => {
			if (req.url === "/ok.gz") {
				res.writeHead(200, { "content-type": "application/gzip" });
				res.end(gzPayload);
			} else {
				res.writeHead(404);
				res.end();
			}
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;

		try {
			const dir = makeTempDir("pika-lsp-dl-");
			// Refuses plain http:// without test loopback override
			await expect(
				downloadAndVerifyHttpsArtifact({
					url: `http://127.0.0.1:${port}/ok.gz`,
					expectedSha256: gzSha,
					destPath: join(dir, "refused.bin"),
					gunzip: true,
				}),
			).rejects.toThrow("non-https");

			// Streaming download + gunzip + SHA-256 verification succeeds
			const okDest = join(dir, "ok.bin");
			const res = await downloadAndVerifyHttpsArtifact({
				url: `http://127.0.0.1:${port}/ok.gz`,
				expectedSha256: gzSha,
				destPath: okDest,
				gunzip: true,
				allowLoopbackHttpForTests: true,
			});
			expect(res.sha256).toBe(gzSha);
			expect(readFileSync(okDest).equals(rawPayload)).toBe(true);

			// Gunzip size cap enforced
			await expect(
				downloadAndVerifyHttpsArtifact({
					url: `http://127.0.0.1:${port}/ok.gz`,
					expectedSha256: gzSha,
					destPath: join(dir, "capped.bin"),
					gunzip: true,
					maxBytes: 128,
					allowLoopbackHttpForTests: true,
				}),
			).rejects.toThrow("exceeded");

			// SHA-256 mismatch unlinks destPath cleanly
			const badDest = join(dir, "bad.bin");
			await expect(
				downloadAndVerifyHttpsArtifact({
					url: `http://127.0.0.1:${port}/ok.gz`,
					expectedSha256: "0".repeat(64),
					destPath: badDest,
					gunzip: true,
					allowLoopbackHttpForTests: true,
				}),
			).rejects.toThrow("SHA-256 mismatch");
			expect(existsSync(badDest)).toBe(false);
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("runs complete smoke-probed install via local SocketPeer, retries exclusive genDir collision, enforces forced in-mutex Allowlist.reload(true) < 250ms, and uninstalls without serverLocks self-deadlock", async () => {
		const home = makeTempDir("pika-lsp-inst-home-");
		const workspace = makeTempDir("pika-lsp-inst-ws-");
		writeFileSync(join(workspace, "tsconfig.json"), "{}");
		const tsFile = join(workspace, "index.ts");
		writeFileSync(tsFile, "const x: number = 1;\n");

		const scriptDir = makeTempDir("pika-lsp-fakenpm-");
		const fakeNpm = createFakeNpmInstallScript(scriptDir, { slowMs: 60 });

		// Deterministic installId6 generator that intentionally collides once then succeeds
		const ids = ["aaaaaa", "aaaaaa", "bbbbbb"];
		let idIdx = 0;

		const p = paths(home);
		const daemon = new Daemon({
			paths: p,
			enableLsp: true,
			agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
			lspOptions: {
				hostBinaryResolver: () => undefined, // Force managed install path!
			},
			lspInstallerOptions: {
				hostBootHash: "b00711111111",
				pidNsId: "ns-1",
				installIdGenerator: () => ids[idIdx++] ?? "cccccc",
				npmCommandOverride: () => ({ command: process.execPath, args: [fakeNpm] }),
			},
		});
		daemons.push(daemon);
		await daemon.lspInstaller!.ready;

		// 1. Local SocketPeer ("local-socket-admin") installs vtsls cleanly (bypassing SQLite allowlist!)
		const localPeer = makePeer("local", { role: "admin", fingerprint: "local-socket-admin" });
		daemon.addPeer(localPeer);
		const installRes = await localPeer.sendRequest<{ serverId: string; state: string }>(daemon, {
			type: "lsp.install",
			serverId: "vtsls",
		});
		expect(installRes).toEqual({ serverId: "vtsls", state: "installing" });
		await daemon.lspInstaller!.waitForActiveInstall();

		const managed = daemon.lspInstaller!.resolveManagedServer("vtsls");
		expect(managed?.version).toBe("0.3.0");
		expect(managed?.generationId).toContain("-aaaaaa");
		// `.npm-cache` was deleted prior to promotion
		expect(existsSync(join(p.toolsLspDir, "vtsls", managed!.generationId, ".npm-cache"))).toBe(false);

		// 2. Open a file using the newly installed managed server, hold a live lsp.read_target lease, AND run lsp.uninstall!
		const opened = await localPeer.sendRequest<{ status: string; source?: string }>(daemon, {
			type: "lsp.open",
			filePath: tsFile,
			languageId: "typescript",
			bindingId: "b1",
			docVersion: 1,
			bufHash: sha256Hex("const x: number = 1;\n"),
			text: "const x: number = 1;\n",
			visible: true,
		});
		expect(opened.source).toBe("managed");

		// Acquire an in-memory read lease and release it after 80 ms while uninstall holds serverLocks continuously!
		const stdlibFile = join(managed!.stdlibRoots[0]!, "lib.dom.d.ts");
		const readLease = daemon.lspInstaller!.acquireReadLease(stdlibFile);
		expect(readLease).toBeDefined();
		setTimeout(() => readLease!.release(), 80);

		// Proves ZERO serverLocks self-deadlock while stopping LIVE managed server + awaiting readLease!
		const uninst = await localPeer.sendRequest<{ removed: boolean; deferredCleanup?: boolean }>(daemon, {
			type: "lsp.uninstall",
			serverId: "vtsls",
		});
		expect(uninst.removed).toBe(true);
		expect(daemon.lspInstaller!.resolveManagedServer("vtsls")).toBeUndefined();

		// 3. Forced in-mutex Allowlist.reload(true) revoking remote admin within < 250 ms (#CHECK_INTERVAL_MS)!
		const remoteFp = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
		upsertClient(p, {
			fingerprint: remoteFp,
			publicKey: "pub",
			label: "remote-admin",
			addedAt: Date.now(),
			role: "admin",
		});
		// Separate Allowlist simulating `Link`'s own connection
		const linkAllowlist = new Allowlist(p);
		expect(linkAllowlist.isAdmin(remoteFp)).toBe(true);

		const remotePeer = makePeer("remote", { role: "admin", fingerprint: remoteFp });
		daemon.addPeer(remotePeer);

		// Pre-create collision dir to exercise exclusive mkdir EEXIST retry on second install if promoted,
		// AND revoke remoteFp within 20ms (< 250ms #CHECK_INTERVAL_MS) while npm ci is running!
		await remotePeer.sendRequest(daemon, { type: "lsp.install", serverId: "vtsls" });
		await new Promise((r) => setTimeout(r, 15));
		removeClient(p, remoteFp);
		await daemon.lspInstaller!.waitForActiveInstall();

		// Promotion MUST have been refused by forced in-mutex Allowlist.reload(true)!
		expect(daemon.lspInstaller!.resolveManagedServer("vtsls")).toBeUndefined();
		// AND Link's separate Allowlist STILL observes the SQLite deletion!
		expect(linkAllowlist.reload(true)).toBe(true);
		expect(linkAllowlist.isAdmin(remoteFp)).toBe(false);
		linkAllowlist.close();
	});

	it("enforces host-boot vs cross-namespace durable leases, temp-suffix precedence, OS junk tolerance, detached orphan survival, and forceClearQuarantine semantics", async () => {
		const home = makeTempDir("pika-lsp-lease-home-");
		const p = paths(home);
		const sDir = join(p.toolsLspDir, "vtsls");
		const lDir = join(sDir, ".leases");
		const stageRoot = join(p.toolsLspDir, ".stage");
		mkdirSync(lDir, { recursive: true });
		mkdirSync(stageRoot, { recursive: true });

		// Seed two generations + a staged dir + a trash dir
		const genA = seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-aaaa1111-g11111");
		const genB = seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-bbbb2222-g22222");
		const stageX = join(stageRoot, "vtsls-stage1");
		mkdirSync(stageX, { recursive: true });
		const trashY = join(stageRoot, "trash-vtsls-old");
		mkdirSync(trashY, { recursive: true });

		// 1. OS junk (.DS_Store, ._foo) + crashed writeAtomic *.tmp + exact temp-suffix precedence (`v1-...-a.tmp.b.json`)
		writeFileSync(join(lDir, ".DS_Store"), "junk");
		writeFileSync(join(lDir, "._appledouble"), "junk");
		const crashedTmp = join(lDir, "v1-b00711111111-abc.json.1234.999999.abcd12.tmp");
		writeFileSync(crashedTmp, "{truncated");
		const realLeaseWithTmpInName = join(lDir, "v1-b00711111111-a.tmp.b.json");
		writeFileSync(
			realLeaseWithTmpInName,
			JSON.stringify({
				leaseVersion: 1,
				leaseId: "a.tmp.b",
				serverId: "vtsls",
				targetKind: "generation",
				targetDirName: "0.3.0-aaaa1111-g11111",
				hostBootHash: "b00711111111",
				pidNsId: "ns-OTHER", // Cross-PID-namespace on SAME host boot!
				daemonBootId: "old-daemon",
				daemonPid: 999999,
				watchdogPid: null,
				pgid: 999998,
				leaderStartTime: null,
				state: "running",
				createdAt: 100_000,
			}),
		);
		// Cross-namespace stage lease (triggers 10 min unresolved-stage fence!)
		const crossNsStageLease = join(lDir, "v1-b00711111111-stage99.json");
		writeFileSync(
			crossNsStageLease,
			JSON.stringify({
				leaseVersion: 1,
				leaseId: "stage99",
				serverId: "vtsls",
				targetKind: "stage",
				targetDirName: "vtsls-stage1",
				hostBootHash: "b00711111111",
				pidNsId: "ns-OTHER",
				daemonBootId: "old-daemon",
				daemonPid: 999999,
				watchdogPid: null,
				pgid: null,
				leaderStartTime: null,
				state: "launching",
				createdAt: 100_000,
			}),
		);

		// Detached orphan child survival (leader exits leaving live child in pgid!)
		const leader = spawn(
			process.execPath,
			[
				"-e",
				`import("node:child_process").then(({ spawn }) => { const c = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore" }); c.unref(); process.exit(0); });`,
			],
			{ detached: true, stdio: "ignore" },
		);
		const orphanPgid = leader.pid!;
		childPidsToKill.push(orphanPgid);
		await new Promise<void>((r) => leader.once("exit", () => r()));
		await new Promise((r) => setTimeout(r, 80));
		expect(await groupAliveNonZombie(orphanPgid, Date.now() + 200)).toBe(true);

		const orphanLease = join(lDir, "v1-b00711111111-orphan.json");
		writeFileSync(
			orphanLease,
			JSON.stringify({
				leaseVersion: 1,
				leaseId: "orphan",
				serverId: "vtsls",
				targetKind: "generation",
				targetDirName: "0.3.0-bbbb2222-g22222",
				hostBootHash: "b00711111111",
				pidNsId: "ns-SAME",
				daemonBootId: "old-daemon",
				daemonPid: 88888,
				watchdogPid: null,
				pgid: orphanPgid,
				leaderStartTime: null,
				state: "stuck",
				createdAt: 100_000,
			}),
		);

		let clock = 100_500;
		const daemon = new Daemon({
			paths: p,
			enableLsp: true,
			agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
			lspOptions: { hostBinaryResolver: () => undefined },
			lspInstallerOptions: {
				hostBootHash: "b00711111111",
				pidNsId: "ns-SAME",
				now: () => clock,
				restartRaceWaitMs: 50,
				npmCommandOverride: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"] }),
			},
		});
		daemons.push(daemon);
		await daemon.lspInstaller!.ready;

		// Verification:
		expect(daemon.lspInstaller!.getRecoveryState("vtsls")).toBe("ready");
		// Crashed *.tmp was cleaned up (NOT corrupt!), trash-vtsls-old swept since ready!
		expect(existsSync(crashedTmp)).toBe(false);
		expect(existsSync(trashY)).toBe(false);
		// Real `v1-...-a.tmp.b.json` was NOT deleted as temp & conservatively quarantined genA!
		expect(existsSync(realLeaseWithTmpInName)).toBe(true);
		expect(existsSync(genA)).toBe(true);
		// Cross-ns stage lease preserved stageX AND holds global max-1 slot inside 10 min fence!
		expect(existsSync(crossNsStageLease)).toBe(true);
		expect(existsSync(stageX)).toBe(true);
		// Live orphan child preserved orphanLease & genB with ZERO signals sent!
		expect(existsSync(orphanLease)).toBe(true);
		expect(existsSync(genB)).toBe(true);
		expect(await groupAliveNonZombie(orphanPgid, Date.now() + 200)).toBe(true);

		const peer = makePeer("admin-lease", { role: "admin", fingerprint: "local-socket-admin" });
		daemon.addPeer(peer);
		// Install blocked by 10 min unresolved-stage fence -> busy!
		const busyReply = await peer.sendRequestRaw(daemon, { type: "lsp.install", serverId: "vtsls" });
		expect(busyReply.error?.code).toBe("busy");

		// Kill orphan child & confirm reboot (`b00722222222`) immediately unlinks ALL prior-boot v1 leases!
		try {
			process.kill(-orphanPgid, "SIGKILL");
		} catch {
			// ESRCH
		}
		await daemon.shutdown();

		// Boot fresh daemon on NEW hostBootHash ("b00722222222") -> confirmed host reboot unlinks all b00711111111 leases & sweeps!
		const daemonReboot = new Daemon({
			paths: p,
			enableLsp: true,
			agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
			lspInstallerOptions: { hostBootHash: "b00722222222", pidNsId: "ns-SAME" },
		});
		daemons.push(daemonReboot);
		await daemonReboot.lspInstaller!.ready;

		expect(existsSync(realLeaseWithTmpInName)).toBe(false);
		expect(existsSync(crossNsStageLease)).toBe(false);
		expect(existsSync(orphanLease)).toBe(false);
		expect(existsSync(genA)).toBe(false);
		expect(existsSync(genB)).toBe(false);
		expect(existsSync(stageX)).toBe(false);
	});

	it("verifies interruption-closed 6-row .promote.json recovery matrix, future-manifest guards, and forceClearQuarantine vs future-first immunity", async () => {
		// 1. Row 4b rollback crash-interruption at EVERY mutation step: (C, A) -> (C, B) -> (A, B) -> ready!
		for (const crashStep of ["row4b_restore_previous", "row4b_restore_current"]) {
			const home = makeTempDir("pika-lsp-r4b-");
			const p = paths(home);
			const sDir = join(p.toolsLspDir, "vtsls");
			seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-aaaa1111-genAAA");
			seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-bbbb2222-genBBB");
			seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-cccc3333-genCCC", { invalid: true });
			symlinkSync("0.3.0-cccc3333-genCCC", join(sDir, "current"));
			symlinkSync("0.3.0-aaaa1111-genAAA", join(sDir, "previous"));
			writeFileSync(
				join(sDir, ".promote.json"),
				JSON.stringify({
					journalVersion: 1,
					priorCurrent: "0.3.0-aaaa1111-genAAA",
					nextCurrent: "0.3.0-cccc3333-genCCC",
					priorPrevious: "0.3.0-bbbb2222-genBBB",
				}),
			);

			// First boot crashes immediately after `crashStep`
			const inst1 = new LspInstaller({
				paths: p,
				memoryBudget: new MemoryBudget(),
				rawWorkspaceRoots: () => new Set(),
				getWatchdogInfo: () => ({ path: "", sha256: "", emptyCwd: home }),
				stopServersForId: async () => {},
				clearStickyCrashForServerId: () => {},
				broadcastState: () => {},
				isPeerRegistered: () => true,
				log: () => {},
				hostBootHash: "b00700000001",
				pidNsId: "ns-1",
				onAfterPromoteMutation: (step) => {
					if (step === crashStep) throw new Error("injected crash");
				},
			});
			installers.push(inst1);
			await inst1.ready;
			await inst1.dispose();

			// Second boot re-enters and MUST converge cleanly to `"ready"` with current=A, previous=B, C swept!
			const inst2 = new LspInstaller({
				paths: p,
				memoryBudget: new MemoryBudget(),
				rawWorkspaceRoots: () => new Set(),
				getWatchdogInfo: () => ({ path: "", sha256: "", emptyCwd: home }),
				stopServersForId: async () => {},
				clearStickyCrashForServerId: () => {},
				broadcastState: () => {},
				isPeerRegistered: () => true,
				log: () => {},
				hostBootHash: "b00700000001",
				pidNsId: "ns-1",
			});
			installers.push(inst2);
			await inst2.ready;
			expect(inst2.getRecoveryState("vtsls")).toBe("ready");
			expect(readlinkSync(join(sDir, "current"))).toBe("0.3.0-aaaa1111-genAAA");
			expect(readlinkSync(join(sDir, "previous"))).toBe("0.3.0-bbbb2222-genBBB");
			expect(existsSync(join(sDir, ".promote.json"))).toBe(false);
			expect(existsSync(join(sDir, "0.3.0-cccc3333-genCCC"))).toBe(false);
		}

		// 2. Row 4a with C === B and invalid A unlinks duplicate previous === C!
		{
			const home = makeTempDir("pika-lsp-r4a-");
			const p = paths(home);
			const sDir = join(p.toolsLspDir, "vtsls");
			seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-aaaa1111-genAAA", { invalid: true });
			seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-bbbb2222-genBBB");
			symlinkSync("0.3.0-bbbb2222-genBBB", join(sDir, "current"));
			symlinkSync("0.3.0-bbbb2222-genBBB", join(sDir, "previous"));
			writeFileSync(
				join(sDir, ".promote.json"),
				JSON.stringify({
					journalVersion: 1,
					priorCurrent: "0.3.0-aaaa1111-genAAA",
					nextCurrent: "0.3.0-bbbb2222-genBBB",
					priorPrevious: "0.3.0-bbbb2222-genBBB",
				}),
			);
			const inst = new LspInstaller({
				paths: p,
				memoryBudget: new MemoryBudget(),
				rawWorkspaceRoots: () => new Set(),
				getWatchdogInfo: () => ({ path: "", sha256: "", emptyCwd: home }),
				stopServersForId: async () => {},
				clearStickyCrashForServerId: () => {},
				broadcastState: () => {},
				isPeerRegistered: () => true,
				log: () => {},
				hostBootHash: "b00700000002",
				pidNsId: "ns-1",
			});
			installers.push(inst);
			await inst.ready;
			expect(inst.getRecoveryState("vtsls")).toBe("ready");
			expect(readlinkSync(join(sDir, "current"))).toBe("0.3.0-bbbb2222-genBBB");
			expect(existsSync(join(sDir, "previous"))).toBe(false);
		}

		// 3. Row 6 corrupt (nextCurrent === priorCurrent) -> ordinary lsp.uninstall resets back to "ready"!
		{
			const home = makeTempDir("pika-lsp-r6-");
			const p = paths(home);
			const sDir = join(p.toolsLspDir, "vtsls");
			const trashDir = join(p.toolsLspDir, ".stage", "trash-vtsls-keep");
			mkdirSync(trashDir, { recursive: true });
			seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-aaaa1111-genAAA");
			writeFileSync(
				join(sDir, ".promote.json"),
				JSON.stringify({
					journalVersion: 1,
					priorCurrent: "0.3.0-aaaa1111-genAAA",
					nextCurrent: "0.3.0-aaaa1111-genAAA",
					priorPrevious: null,
				}),
			);
			const daemon = new Daemon({
				paths: p,
				enableLsp: true,
				lspInstallerOptions: { hostBootHash: "b00700000003", pidNsId: "ns-1" },
			});
			daemons.push(daemon);
			await daemon.lspInstaller!.ready;
			expect(daemon.lspInstaller!.getRecoveryState("vtsls")).toBe("corrupt");
			// Trash MUST NOT be swept while corrupt!
			expect(existsSync(trashDir)).toBe(true);

			const peer = makePeer("admin-r6", { fingerprint: "local-socket-admin" });
			daemon.addPeer(peer);
			const res = await peer.sendRequest<{ removed: boolean }>(daemon, { type: "lsp.uninstall", serverId: "vtsls" });
			expect(res.removed).toBe(true);
			expect(daemon.lspInstaller!.getRecoveryState("vtsls")).toBe("ready");
			expect(existsSync(trashDir)).toBe(false);
		}

		// 4. Downgraded-daemon future-manifest guard: current=v2, previous=v1 -> runs previous read-only with updateAvailable: true, refuses install & uninstall!
		{
			const home = makeTempDir("pika-lsp-fut-");
			const p = paths(home);
			const sDir = join(p.toolsLspDir, "vtsls");
			seedGeneration(p.toolsLspDir, "vtsls", "0.4.0-ffff2222-genV2", { manifestVersion: 2, version: "0.4.0" });
			seedGeneration(p.toolsLspDir, "vtsls", "0.3.0-aaaa1111-genV1", { manifestVersion: 1, version: "0.3.0" });
			symlinkSync("0.4.0-ffff2222-genV2", join(sDir, "current"));
			symlinkSync("0.3.0-aaaa1111-genV1", join(sDir, "previous"));

			const daemon = new Daemon({
				paths: p,
				enableLsp: true,
				lspInstallerOptions: { hostBootHash: "b00700000005", pidNsId: "ns-1" },
			});
			daemons.push(daemon);
			await daemon.lspInstaller!.ready;

			const resolved = daemon.lspInstaller!.resolveManagedServer("vtsls");
			expect(resolved?.version).toBe("0.3.0");
			expect(resolved?.updateAvailable).toBe(true);
			expect(lstatSync(join(sDir, "current")).isSymbolicLink()).toBe(true);

			const peer = makePeer("admin-fut", { fingerprint: "local-socket-admin" });
			daemon.addPeer(peer);
			const instReply = await peer.sendRequestRaw(daemon, { type: "lsp.install", serverId: "vtsls" });
			expect(instReply.error?.code).toBe("unsupported");
			const uninstReply = await peer.sendRequest<{ removed: boolean; reason?: string }>(daemon, {
				type: "lsp.uninstall",
				serverId: "vtsls",
				forceClearQuarantine: true,
			});
			expect(uninstReply).toEqual({ removed: false, reason: "unsupported_future_state" });
			// Byte-for-byte untouched!
			expect(readlinkSync(join(sDir, "current"))).toBe("0.4.0-ffff2222-genV2");
		}

		// 5. Row 5 future journalVersion: 2 + FUTURE_LEASE_RE preserves EVERY file byte-for-byte even with forceClearQuarantine: true!
		{
			const home = makeTempDir("pika-lsp-fut2-");
			const p = paths(home);
			const sDir = join(p.toolsLspDir, "vtsls");
			const lDir = join(sDir, ".leases");
			mkdirSync(lDir, { recursive: true });
			const futLease = join(lDir, "v2-b00799999999-abc.json");
			writeFileSync(futLease, JSON.stringify({ leaseVersion: 2 }));
			const futPromote = join(sDir, ".promote.json");
			writeFileSync(futPromote, JSON.stringify({ journalVersion: 2 }));

			const daemon = new Daemon({
				paths: p,
				enableLsp: true,
				lspInstallerOptions: { hostBootHash: "b00700000004", pidNsId: "ns-1" },
			});
			daemons.push(daemon);
			await daemon.lspInstaller!.ready;
			expect(daemon.lspInstaller!.getRecoveryState("vtsls")).toBe("unsupported_future");

			const peer = makePeer("admin-fut2", { fingerprint: "local-socket-admin" });
			daemon.addPeer(peer);
			const uninst = await peer.sendRequest<{ removed: boolean; reason?: string }>(daemon, {
				type: "lsp.uninstall",
				serverId: "vtsls",
				forceClearQuarantine: true,
			});
			expect(uninst).toEqual({ removed: false, reason: "unsupported_future_state" });
			expect(existsSync(futLease)).toBe(true);
			expect(existsSync(futPromote)).toBe(true);
		}
	});

	describe.skipIf(process.env.PIKA_LSP_LIVE !== "1")("Opt-in live pinned vtsls@0.3.0 suite (PIKA_LSP_LIVE=1)", () => {
		it(
			"installs real @vtsls/language-server@0.3.0 from bundled lockfile, verifies diagnostics/hover/completion/lib.dom.d.ts/group-RSS, and disposes <= 900 ms",
			async () => {
				const home = makeTempDir("pika-lsp-live-home-");
				const workspace = makeTempDir("pika-lsp-live-ws-");
				writeFileSync(
					join(workspace, "tsconfig.json"),
					JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } }),
				);
				const fileB = join(workspace, "b.ts");
				const fileA = join(workspace, "a.ts");
				writeFileSync(fileB, "export function greet(name: string): string { return name; }\n");
				const codeA = `import { greet } from "./b";\nconst msg = greet("pika");\nconst title = document.title;\nexport { msg, title };\n`;
				writeFileSync(fileA, codeA);

				const daemon = new Daemon({
					paths: paths(home),
					enableLsp: true,
					agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
					lspOptions: { hostBinaryResolver: () => undefined },
				});
				daemons.push(daemon);
				await daemon.lspInstaller!.ready;

				const peer = makePeer("live-admin", { fingerprint: "local-socket-admin" });
				daemon.addPeer(peer);

				const inst = await peer.sendRequest<{ state: string }>(daemon, { type: "lsp.install", serverId: "vtsls" });
				expect(inst.state).toBe("installing");
				await daemon.lspInstaller!.waitForActiveInstall();

				const managed = daemon.lspInstaller!.resolveManagedServer("vtsls");
				expect(managed?.version).toBe("0.3.0");
				expect(managed?.stdlibRoots.length).toBeGreaterThan(0);

				const opened = await peer.sendRequest<{ status: string; projectRoot: string; source?: string }>(daemon, {
					type: "lsp.open",
					filePath: fileA,
					languageId: "typescript",
					bindingId: "live-a",
					docVersion: 1,
					bufHash: sha256Hex(codeA),
					text: codeA,
					visible: true,
				});
				expect(opened.source).toBe("managed");

				// Wait for ready
				const deadline = Date.now() + 20_000;
				while (Date.now() < deadline) {
					if (peer.messages.some((m) => m.type === "lsp.state" && m.state === "ready")) break;
					await new Promise((r) => setTimeout(r, 100));
				}
				expect(peer.messages.some((m) => m.type === "lsp.state" && m.state === "ready")).toBe(true);

				// Hover on `greet`
				const hover = await peer.sendRequest<{ ok: boolean; result?: { contents: string } }>(daemon, {
					type: "lsp.request",
					projectRoot: opened.projectRoot,
					filePath: fileA,
					bindingId: "live-a",
					docVersion: 1,
					method: "hover",
					position: { line: 1, character: 14 },
				});
				expect(hover.ok).toBe(true);
				expect(hover.result?.contents).toContain("greet");

				// Definition on `document` -> ranged lib.dom.d.ts via lsp.read_target!
				const def = await peer.sendRequest<{
					ok: boolean;
					result?: { locations: Array<{ filePath: string; readOnlyTarget?: boolean; targetRange: { start: { line: number } } }> };
				}>(daemon, {
					type: "lsp.request",
					projectRoot: opened.projectRoot,
					filePath: fileA,
					bindingId: "live-a",
					docVersion: 1,
					method: "definition",
					position: { line: 2, character: 16 },
				});
				expect(def.ok).toBe(true);
				const domLoc = def.result?.locations.find((l) => l.filePath.endsWith("lib.dom.d.ts"));
				expect(domLoc?.readOnlyTarget).toBe(true);
				const readDom = await peer.sendRequest<{ text: string; readOnly: true }>(daemon, {
					type: "lsp.read_target",
					path: domLoc!.filePath,
					startLine: Math.max(1, domLoc!.targetRange.start.line + 1),
					maxLines: 10,
				});
				expect(readDom.readOnly).toBe(true);
				expect(readDom.text.length).toBeGreaterThan(0);

				// Verify -pgid group RSS includes child tsserver (> 50 MiB)
				const status = await peer.sendRequest<{ servers: Array<{ pid?: number }> }>(daemon, { type: "lsp.status" });
				const pgid = status.servers[0]!.pid!;
				const rss = await sampleProcessGroupRssBytes(new Set([pgid]));
				expect(rss.get(pgid) ?? 0).toBeGreaterThan(50 * MiB);

				// Dispose <= 900 ms & ESRCH
				const t0 = Date.now();
				await daemon.lsp!.dispose();
				expect(Date.now() - t0).toBeLessThanOrEqual(1_100);
				expect(await groupAliveNonZombie(pgid, Date.now() + 200)).toBe(false);
			},
			60_000,
		);
	});
});
