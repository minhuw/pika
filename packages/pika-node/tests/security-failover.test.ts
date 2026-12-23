/**
 * Security, unified allowlist, path-deny, checkout hardening, FffHost, and `pika-term/1` failover dedupe tests:
 * - Allowlisted clients (including legacy `"member"` SQLite rows) get unified owner privileges (`welcome.role === "admin"`,
 *   `models.status`, redacted `node.diagnostics({ includeLogs: true })`, etc.), while unlisted/revoked keys fail closed.
 * - `$PIKA_NODE_HOME` (except `$PIKA_NODE_HOME/uploads/`) and `~/.pi/agent` realpath deny (including symlinks!)
 * - `checkout.clone` adversarial URL rejection (`user:pass@`, leading `-`, `ext::`, `file://`) + hardened git env
 *   (`GIT_ALLOW_PROTOCOL=https:ssh`, `GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`)
 * - `pika-term/1` <-> Plane 1 single-writer `(writerEpoch, inSeq)` + `term.input_ack` at-most-once input dedupe
 * - `FffHost` shared sidecar IPC `"scanProgress"` wire method check
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isAgentModelProviderCatalog, isAgentModelsResult, type AgentModelProviderCatalog } from "@pika/protocol/protocol";
import { Checkouts, cloneGitEnv } from "../src/checkouts.ts";
import { FFF_ALLOWED_METHODS } from "../src/fff-host.ts";
import { ensureDirs } from "../src/paths.ts";
import { Allowlist, upsertClient, removeClient } from "../src/store.ts";
import { TerminalInputDeduper } from "../src/terminal.ts";
import { connectDaemonPeer, createDaemonTestEnv, tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function createDaemonPair() {
	const fakeUserHome = tempWorkspace();
	mkdirSync(join(fakeUserHome.dir, ".pi", "agent"), { recursive: true });
	writeFileSync(join(fakeUserHome.dir, ".pi", "agent", "auth.json"), '{"secret":"do-not-read"}\n');
	const env = createDaemonTestEnv({
		accountHome: fakeUserHome.dir,
		server: null,
		config: { desktop: "control" },
		fpChar: "b",
		beforeDaemon: (home) => {
			writeFileSync(home.identity, '{"secret":"node-key"}\n');
			mkdirSync(home.uploads, { recursive: true });
			writeFileSync(join(home.uploads, "ok.txt"), "allowed upload\n");
		},
	});
	cleanups.push(async () => {
		await env.cleanup();
		fakeUserHome.cleanup();
	});
	return {
		home: env.home,
		workspace: env.workspace,
		fakeUserHome,
		daemon: env.daemon,
		connect: (role: "admin" | "member", fp?: string) => env.connect(role, undefined, fp),
	};
}

describe("unified allowlisted privileges & path deny policy", () => {
	it("grants unified owner privileges to every allowlisted client (including legacy member rows) while failing closed on revoked/unlisted keys", async () => {
		const { home, connect } = createDaemonPair();
		const legacyFp = "a".repeat(64);
		const unknownFp = "c".repeat(64);
		upsertClient(home, {
			fingerprint: legacyFp,
			publicKey: "pub-legacy",
			label: "Legacy Browser",
			addedAt: Date.now(),
			role: "member",
		});

		const allowlist = new Allowlist(home);
		try {
			// Legacy `"member"` SQLite row is treated as full owner (`"admin"` on the wire) without DB migration.
			expect(allowlist.has(legacyFp)).toBe(true);
			expect(allowlist.isAdmin(legacyFp)).toBe(true);
			expect(allowlist.roleOf(legacyFp)).toBe("admin");
			// Unlisted key fails closed.
			expect(allowlist.has(unknownFp)).toBe(false);
			expect(allowlist.isAdmin(unknownFp)).toBe(false);
			// Revoked key immediately fails closed on forced reload.
			removeClient(home, legacyFp);
			allowlist.reload(true);
			expect(allowlist.has(legacyFp)).toBe(false);
			expect(allowlist.isAdmin(legacyFp)).toBe(false);
		} finally {
			allowlist.close();
		}

		// Connected allowlisted peer (even if constructed with legacy role "member") gets unified access and welcome.role="admin".
		const peer = connect("member");
		const welcome = peer.inbox.messages.find((m) => m.type === "welcome") as { role?: string } | undefined;
		expect(welcome?.role).toBe("admin");

		await peer.request("models.sync_magpie", { apiKey: "super-secret-magpie-key" });
		const models = await peer.request<{ providers: AgentModelProviderCatalog[] }>("agent.models");
		expect(isAgentModelsResult(models)).toBe(true);
		expect(Array.isArray(models.providers)).toBe(true);
		expect(models.providers.length).toBeGreaterThan(0);
		for (const p of models.providers) {
			expect(isAgentModelProviderCatalog(p)).toBe(true);
			expect(Object.keys(p).sort()).toEqual(["configured", "models", "name", "providerId"]);
		}
		expect(JSON.stringify(models)).not.toContain("super-secret-magpie-key");
		expect(JSON.stringify(models)).not.toContain("authTypes");

		// `models.status` and redacted `node.diagnostics({ includeLogs: true })` work for every allowlisted client.
		const status = await peer.request<{ providers: unknown[] }>("models.status");
		expect(Array.isArray(status.providers)).toBe(true);
		const diagWithLogs = await peer.request<{ os: string; logs?: { daemonLog: string } }>("node.diagnostics", { includeLogs: true });
		expect(diagWithLogs.os).toBeTruthy();
		expect(diagWithLogs.logs).toBeDefined();
	});

	it("denies fs.*/git.*/checkout.* inside $PIKA_NODE_HOME (except uploads/) and ~/.pi/agent including symlinks", async () => {
		const { home, workspace, fakeUserHome, connect } = createDaemonPair();
		const admin = connect("admin");

		// Direct paths inside $PIKA_NODE_HOME and ~/.pi/agent are denied
		expect((await admin.requestError("fs.read", { path: home.identity })).code).toBe("permission_denied");
		expect((await admin.requestError("fs.readDir", { path: home.home })).code).toBe("permission_denied");
		expect((await admin.requestError("fs.read", { path: join(fakeUserHome.dir, ".pi", "agent", "auth.json") })).code).toBe(
			"permission_denied",
		);
		expect((await admin.requestError("checkout.add", { path: home.agentDir })).code).toBe("permission_denied");
		expect((await admin.requestError("checkout.create", { targetPath: join(home.home, "sneaky") })).code).toBe("permission_denied");

		// Symlink inside workspace pointing into $PIKA_NODE_HOME or ~/.pi/agent is ALSO denied via realpath!
		const symNode = join(workspace.dir, "escape-node");
		const symPi = join(workspace.dir, "escape-pi");
		symlinkSync(home.identity, symNode);
		symlinkSync(join(fakeUserHome.dir, ".pi", "agent", "auth.json"), symPi);
		expect((await admin.requestError("fs.read", { path: symNode })).code).toBe("permission_denied");
		expect((await admin.requestError("fs.read", { path: symPi })).code).toBe("permission_denied");

		// `$PIKA_NODE_HOME/uploads/` IS explicitly allowed!
		const uploaded = await admin.request<{ data: string }>("fs.read", { path: join(home.uploads, "ok.txt") });
		expect(uploaded.data).toBe("allowed upload\n");
	});
});

describe("checkout.clone hardening & checkout.create (RFC-004 §3.3.3)", () => {
	it("rejects adversarial clone URLs and runs valid clones with hardened env and -- separator", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		let capturedArgs: string[] | undefined;
		let capturedEnv: NodeJS.ProcessEnv | undefined;

		let cfg = { version: 1 as const, roots: [ws.dir] };
		const checkouts = new Checkouts({
			config: () => cfg,
			save: (next) => {
				cfg = next as typeof cfg;
			},
			terminalCwds: () => [],
			scanned: () => {},
			log: () => {},
			nodeHome: home.home,
			uploadsDir: home.uploads,
			execClone: async (args, env) => {
				capturedArgs = args;
				capturedEnv = env;
				const target = args.at(-1)!;
				mkdirSync(target, { recursive: true });
				return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
			},
		});
		cleanups.push(() => checkouts.dispose());

		for (const badUrl of [
			"https://user:pass@github.com/org/repo.git",
			"-u./evil-payload",
			"ext::sh -c id",
			"file:///etc/passwd",
			"http://github.com/org/repo.git",
		]) {
			await expect(checkouts.clone({ url: badUrl, targetPath: join(ws.dir, "bad") })).rejects.toMatchObject({ code: "invalid" });
		}

		const env = cloneGitEnv();
		expect(env.GIT_ALLOW_PROTOCOL).toBe("https:ssh");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(env.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");

		const cloned = await checkouts.clone({
			url: "https://github.com/pika-ai/pika.git",
			targetPath: join(ws.dir, "pika-clone"),
			branch: "main",
		});
		expect(cloned.path).toBe(join(ws.dir, "pika-clone"));
		expect(capturedArgs).toEqual(["clone", "--branch", "main", "--", "https://github.com/pika-ai/pika.git", join(ws.dir, "pika-clone")]);
		expect(capturedEnv?.GIT_ALLOW_PROTOCOL).toBe("https:ssh");
		expect(capturedEnv?.GIT_TERMINAL_PROMPT).toBe("0");
		expect(capturedEnv?.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");

		// `checkout.create` creates folder/git repo under roots and rejects outside_roots
		const created = await checkouts.create({ targetPath: join(ws.dir, "brand-new"), name: "Brand New", initGit: true });
		expect(created.kind).toBe("git");
		expect(created.name).toBe("Brand New");
		await expect(checkouts.create({ targetPath: "/tmp/definitely-outside-roots-xyz" })).rejects.toMatchObject({ code: "outside_roots" });
	});
});

describe("pika-term/1 <-> Plane 1 input deduplication (RFC-005 §3.5.2) & FffHost wire methods", () => {
	it("deduplicates unacknowledged (writerEpoch, inSeq) keystrokes across transport failover with zero duplicate chars", async () => {
		// 1. Direct unit test of TerminalInputDeduper
		const deduper = new TerminalInputDeduper();
		const epoch1 = deduper.assignEpoch("client-fp-1");
		const epoch2 = deduper.assignEpoch("client-fp-1");
		expect(epoch2).toBe(epoch1 + 1);

		expect(deduper.accept("client-fp-1", epoch2, 1)).toEqual({ apply: true, upToInSeq: 1 });
		expect(deduper.accept("client-fp-1", epoch2, 2)).toEqual({ apply: true, upToInSeq: 2 });
		// Failover replay of inSeq=1 and inSeq=2 on Plane 1 -> MUST NOT re-apply!
		expect(deduper.accept("client-fp-1", epoch2, 1)).toEqual({ apply: false, upToInSeq: 2 });
		expect(deduper.accept("client-fp-1", epoch2, 2)).toEqual({ apply: false, upToInSeq: 2 });
		// New keystroke inSeq=3 -> applied once
		expect(deduper.accept("client-fp-1", epoch2, 3)).toEqual({ apply: true, upToInSeq: 3 });

		// 2. End-to-end through Daemon with a real PTY: replay same (writerEpoch, inSeq) -> echo runs ONCE
		const { workspace, connect } = createDaemonPair();
		const fp = "c".repeat(64);
		const rtcSide = connect("admin", fp);
		const plane1Side = connect("admin", fp);

		const { terminal } = await rtcSide.request<{ terminal: { terminalId: string } }>("term.create", {
			cols: 80,
			rows: 24,
			cwd: workspace.dir,
			argv: ["cat"],
		});
		const tid = terminal.terminalId;
		const attached = await rtcSide.request<{ writerEpoch: number }>("term.attach", { terminalId: tid });
		expect(attached.writerEpoch).toBeGreaterThanOrEqual(1);
		await plane1Side.request("term.attach", { terminalId: tid });

		// Send inSeq=1 ("ABC") over transport 1 -> receives term.input_ack(upToInSeq=1)
		rtcSide.send({ type: "term.input", terminalId: tid, data: "ABC", writerEpoch: attached.writerEpoch, inSeq: 1 });
		const ack1 = await rtcSide.inbox.waitFor((m) => m.type === "term.input_ack" && m.terminalId === tid && m.upToInSeq === 1);
		expect(ack1.writerEpoch).toBe(attached.writerEpoch);

		// Simulate failover to Plane 1 replaying unacked inSeq=1 ("ABC") + sending inSeq=2 ("DEF\r")
		plane1Side.send({ type: "term.input", terminalId: tid, data: "ABC", writerEpoch: attached.writerEpoch, inSeq: 1 });
		plane1Side.send({ type: "term.input", terminalId: tid, data: "DEF\n", writerEpoch: attached.writerEpoch, inSeq: 2 });
		await plane1Side.inbox.waitFor((m) => m.type === "term.input_ack" && m.terminalId === tid && m.upToInSeq === 2);

		// Output must contain "ABCDEF" (NOT "ABCABCDEF")!
		const out = await plane1Side.inbox.waitFor(
			(m) => m.type === "term.output" && m.terminalId === tid && String(m.data).includes("DEF"),
			5_000,
			"cat echoed DEF",
		);
		expect(out).toBeDefined();
		const combined = plane1Side.inbox.messages
			.filter((m) => m.type === "term.output" && m.terminalId === tid)
			.map((m) => String(m.data))
			.join("");
		expect(combined).toContain("ABCDEF");
		expect(combined).not.toContain("ABCABC");

		await rtcSide.request("term.kill", { terminalId: tid, signal: "SIGKILL" });
	});

	it("exposes exact wire method scanProgress on FffHost matching sidecar.mjs", () => {
		expect(FFF_ALLOWED_METHODS.has("scanProgress")).toBe(true);
		expect(FFF_ALLOWED_METHODS.has("ensure")).toBe(true);
		expect(FFF_ALLOWED_METHODS.has("grep")).toBe(true);
	});

	it("tracks live peer.closed on #asRtcPeer and detaches #rtcTermPeers from PTYs on removePeer and rtc.close", async () => {
		const helperSent: Record<string, unknown>[] = [];
		const msgListeners = new Set<(msg: Record<string, unknown>) => void>();
		const exitListeners = new Set<(code: number | null, signal: string | null) => void>();
		const env = createDaemonTestEnv({
			server: null,
			config: { desktop: "off" },
			rtcOptions: {
				spawnHelper: () => ({
					pid: 7777,
					send: (msg) => {
						helperSent.push(msg);
					},
					onMessage: (fn) => {
						msgListeners.add(fn);
						return () => msgListeners.delete(fn);
					},
					onExit: (fn) => {
						exitListeners.add(fn);
						return () => exitListeners.delete(fn);
					},
					kill() {},
				}),
			},
		});
		cleanups.push(() => env.cleanup());

		let sentAfterClose = 0;
		const { client } = connectDaemonPeer(env.daemon, {
			name: "rtc-peer",
			channelId: "ch-rtc-term-1",
			fingerprint: "d".repeat(64),
			role: "admin",
			validate: false,
			onClosedSend: () => {
				sentAfterClose++;
			},
		});

		const { terminal } = await client.request<{ terminal: { terminalId: string } }>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: ["cat"],
		});
		const tid = terminal.terminalId;

		const opened = await client.request<{ rtcId: string }>("rtc.open", {
			targets: [{ kind: "terminal", id: tid }],
		});

		// Attach PTY over pika-term/1 DataChannel
		const attachFrame = JSON.stringify({ type: "term.attach", id: "rt1", terminalId: tid });
		for (const fn of [...msgListeners]) {
			fn({ type: "channel.open", rtcId: opened.rtcId, channel: "pika-term/1" });
			fn({
				type: "channel.data",
				rtcId: opened.rtcId,
				channel: "pika-term/1",
				dataBase64: Buffer.from(attachFrame, "utf8").toString("base64"),
				binary: false,
			});
		}

		// Wait until reply for rt1 goes out on pika-term/1
		const termChannelFrames = () => helperSent.filter((m) => m.type === "channel.send" && m.channel === "pika-term/1");
		await until(() => termChannelFrames().length > 0, 1_000, "pika-term/1 reply");
		expect(termChannelFrames().length).toBeGreaterThan(0);

		// Close parent Plane 1 peer -> live `closed` getter prevents rtc.state send to closed peer AND detaches #rtcTermPeers
		client.close();
		expect(sentAfterClose).toBe(0);

		const sentCountAfterClose = termChannelFrames().length;
		// Write to PTY from another peer -> detached rtcTermPeer must NOT receive any more term.output frames
		const { client: obs } = connectDaemonPeer(env.daemon, {
			name: "observer",
			channelId: "ch-obs",
			fingerprint: "e".repeat(64),
			role: "admin",
			validate: false,
		});
		await obs.request("term.attach", { terminalId: tid });
		obs.send({ type: "term.input", terminalId: tid, data: "after-disconnect\n" });
		await obs.inbox.waitFor((m) => m.type === "term.output" && m.terminalId === tid && String(m.data).includes("after-disconnect"), 5_000);
		await new Promise((r) => setTimeout(r, 50));

		expect(termChannelFrames().length).toBe(sentCountAfterClose);

		await obs.request("term.kill", { terminalId: tid, signal: "SIGKILL" });
	});
});
