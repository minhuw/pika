/**
 * Security, privilege boundary, checkout hardening, FffHost, and `pika-term/1` failover dedupe tests:
 * - `"member"` receives `forbidden` on `clients.allow`, `clients.remove`, `models.*`, `checkout.clone`,
 *   `checkout.create`, `agent.delete`, `node.upgrade`, `node.diagnostics({ includeLogs: true })`, and
 *   `DesktopTab` `rtc.control({ mode: "interactive" })`
 * - `$PIKA_NODE_HOME` (except `$PIKA_NODE_HOME/uploads/`) and `~/.pi/agent` realpath deny (including symlinks!)
 * - `checkout.clone` adversarial URL rejection (`user:pass@`, leading `-`, `ext::`, `file://`) + hardened git env
 *   (`GIT_ALLOW_PROTOCOL=https:ssh`, `GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`)
 * - `pika-term/1` <-> Plane 1 single-writer `(writerEpoch, inSeq)` + `term.input_ack` at-most-once input dedupe
 * - `FffHost` shared sidecar IPC `"scanProgress"` wire method check
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isAgentModelProviderCatalog, isAgentModelsResult, parseNodeMessage, type AgentModelProviderCatalog, type NodeMessage } from "@pika/protocol/protocol";
import { Checkouts, cloneGitEnv } from "../src/checkouts.ts";
import { Daemon, type Peer } from "../src/daemon.ts";
import { FFF_ALLOWED_METHODS } from "../src/fff-host.ts";
import { ensureDirs } from "../src/paths.ts";
import { saveConfig } from "../src/store.ts";
import { TerminalInputDeduper } from "../src/terminal.ts";
import { Inbox, innerClient, ROOT, tempHome, tempWorkspace, type InnerClient } from "./support.ts";

const MOCK_WORKER = join(ROOT, "tests", "fixtures", "mock-agent-host.mjs");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function createDaemonPair() {
	const home = tempHome();
	const workspace = tempWorkspace();
	const fakeUserHome = tempWorkspace();
	ensureDirs(home);
	mkdirSync(join(fakeUserHome.dir, ".pi", "agent"), { recursive: true });
	writeFileSync(join(fakeUserHome.dir, ".pi", "agent", "auth.json"), '{"secret":"do-not-read"}\n');
	writeFileSync(home.identity, '{"secret":"node-key"}\n');
	mkdirSync(home.uploads, { recursive: true });
	writeFileSync(join(home.uploads, "ok.txt"), "allowed upload\n");
	saveConfig(home, { version: 1, roots: [workspace.dir], desktop: "control" });

	const daemon = new Daemon({
		paths: home,
		account: { home: fakeUserHome.dir, user: "tester", shell: "/bin/sh" },
		agentOptions: { workerPath: MOCK_WORKER },
	});

	let seq = 0;
	const connect = (role: "admin" | "member", fp?: string): InnerClient => {
		const inbox = new Inbox();
		let closed = false;
		const id = ++seq;
		const peer: Peer = {
			name: `${role}-${id}`,
			channelId: `ch-${id}`,
			clientFingerprint: fp ?? `${id}`.padStart(64, "b"),
			role,
			get closed() {
				return closed;
			},
			send(message: NodeMessage) {
				if (closed) return;
				const parsed = parseNodeMessage(message);
				if (!parsed.ok) throw new Error(`invalid daemon message ${message.type}: ${JSON.stringify(message)}`);
				inbox.push(message as NodeMessage & Record<string, unknown>);
			},
			buffered: () => 0,
		};
		daemon.addPeer(peer);
		return innerClient(
			inbox,
			(msg) => daemon.handle(peer, msg),
			() => {
				closed = true;
				daemon.removePeer(peer);
			},
		);
	};

	cleanups.push(async () => {
		await daemon.shutdown();
		home.cleanup();
		workspace.cleanup();
		fakeUserHome.cleanup();
	});

	return { home, workspace, fakeUserHome, daemon, connect };
}

describe("admin privilege boundary & path deny policy (RFC-004 §3.1.4 & §3.2.1)", () => {
	it("returns forbidden for member on every admin-only RPC while allowing safe operations", async () => {
		const { workspace, connect } = createDaemonPair();
		const member = connect("member");
		const fp = "a".repeat(64);

		expect((await member.requestError("clients.allow", { fingerprint: fp })).code).toBe("forbidden");
		expect((await member.requestError("clients.remove", { fingerprint: fp })).code).toBe("forbidden");
		expect((await member.requestError("models.status")).code).toBe("forbidden");
		expect((await member.requestError("models.login_start", { providerId: "anthropic", authType: "api_key" })).code).toBe("forbidden");
		expect((await member.requestError("models.login_respond", { loginId: "l1", promptId: "p1", cancelled: true })).code).toBe("forbidden");
		expect((await member.requestError("models.login_cancel", { loginId: "l1" })).code).toBe("forbidden");
		expect((await member.requestError("models.logout", { providerId: "anthropic" })).code).toBe("forbidden");
		expect((await member.requestError("models.sync_magpie", { apiKey: "secret-key" })).code).toBe("forbidden");
		expect(
			(await member.requestError("checkout.clone", { url: "https://github.com/org/repo.git", targetPath: join(workspace.dir, "cloned") }))
				.code,
		).toBe("forbidden");
		expect((await member.requestError("checkout.create", { targetPath: join(workspace.dir, "created") })).code).toBe("forbidden");
		expect((await member.requestError("agent.delete", { sessionId: "sess-1" })).code).toBe("forbidden");
		expect((await member.requestError("node.upgrade", {})).code).toBe("forbidden");
		expect((await member.requestError("node.diagnostics", { includeLogs: true })).code).toBe("forbidden");

		// Member CAN call read-only `agent.models` (no credentials, tokens, or authTypes exposed) while `models.status` stays admin-only
		const admin = connect("admin");
		await admin.request("models.sync_magpie", { apiKey: "super-secret-magpie-key" });
		const memberModels = await member.request<{ providers: AgentModelProviderCatalog[] }>("agent.models");
		expect(isAgentModelsResult(memberModels)).toBe(true);
		expect(Array.isArray(memberModels.providers)).toBe(true);
		expect(memberModels.providers.length).toBeGreaterThan(0);
		for (const p of memberModels.providers) {
			expect(isAgentModelProviderCatalog(p)).toBe(true);
			expect(Object.keys(p).sort()).toEqual(["configured", "models", "name", "providerId"]);
		}
		expect(JSON.stringify(memberModels)).not.toContain("super-secret-magpie-key");
		expect(JSON.stringify(memberModels)).not.toContain("authTypes");
		expect((await member.requestError("models.status")).code).toBe("forbidden");

		// Member CAN call non-log diagnostics
		const diag = await member.request<{ os: string; logs?: unknown }>("node.diagnostics", { includeLogs: false });
		expect(diag.os).toBeTruthy();
		expect(diag.logs).toBeUndefined();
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
		const home = tempHome();
		const workspace = tempWorkspace();
		ensureDirs(home);
		saveConfig(home, { version: 1, roots: [workspace.dir], desktop: "off" });

		const helperSent: Record<string, unknown>[] = [];
		const msgListeners = new Set<(msg: Record<string, unknown>) => void>();
		const exitListeners = new Set<(code: number | null, signal: string | null) => void>();
		const daemon = new Daemon({
			paths: home,
			account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
			agentOptions: { workerPath: MOCK_WORKER },
			rtcOptions: {
				spawnHelper: () => ({
					pid: 7777,
					send(msg) {
						helperSent.push(msg);
					},
					onMessage(fn) {
						msgListeners.add(fn);
						return () => msgListeners.delete(fn);
					},
					onExit(fn) {
						exitListeners.add(fn);
						return () => exitListeners.delete(fn);
					},
					kill() {},
				}),
			},
		});
		cleanups.push(async () => {
			await daemon.shutdown();
			home.cleanup();
			workspace.cleanup();
		});

		const inbox = new Inbox();
		let closed = false;
		let sentAfterClose = 0;
		const peer: Peer = {
			name: "rtc-peer",
			channelId: "ch-rtc-term-1",
			clientFingerprint: "d".repeat(64),
			role: "admin",
			get closed() {
				return closed;
			},
			send(msg: NodeMessage) {
				if (closed) {
					sentAfterClose++;
					return;
				}
				inbox.push(msg as NodeMessage & Record<string, unknown>);
			},
			buffered: () => 0,
		};
		daemon.addPeer(peer);
		const client = innerClient(
			inbox,
			(msg) => daemon.handle(peer, msg),
			() => {
				closed = true;
				daemon.removePeer(peer);
			},
		);

		const { terminal } = await client.request<{ terminal: { terminalId: string } }>("term.create", {
			cols: 80,
			rows: 24,
			cwd: workspace.dir,
			argv: ["cat"],
		});
		const tid = terminal.terminalId;

		const opened = await client.request<{ rtcId: string }>("rtc.open", {
			targets: [{ kind: "terminal", id: tid }],
		});

		// Attach PTY over pika-term/1 DataChannel
		const attachFrame = JSON.stringify({ type: "term.attach", id: "rt1", terminalId: tid });
		for (const fn of [...msgListeners]) {
			fn({
				type: "channel.open",
				rtcId: opened.rtcId,
				channel: "pika-term/1",
			});
			fn({
				type: "channel.data",
				rtcId: opened.rtcId,
				channel: "pika-term/1",
				dataBase64: Buffer.from(attachFrame, "utf8").toString("base64"),
				binary: false,
			});
		}

		// Wait until reply for rt1 goes out on pika-term/1
		const waitReply = async () => {
			for (let i = 0; i < 40; i++) {
				if (helperSent.some((m) => m.type === "channel.send" && m.channel === "pika-term/1")) return;
				await new Promise((r) => setTimeout(r, 25));
			}
		};
		await waitReply();
		expect(helperSent.some((m) => m.type === "channel.send" && m.channel === "pika-term/1")).toBe(true);

		// Close parent Plane 1 peer -> live `closed` getter prevents rtc.state send to closed peer AND detaches #rtcTermPeers
		client.close();
		expect(sentAfterClose).toBe(0);

		const sentCountAfterClose = helperSent.filter((m) => m.type === "channel.send" && m.channel === "pika-term/1").length;
		// Write to PTY from another peer -> detached rtcTermPeer must NOT receive any more term.output frames
		const peer2Inbox = new Inbox();
		const peer2: Peer = {
			name: "observer",
			channelId: "ch-obs",
			clientFingerprint: "e".repeat(64),
			role: "admin",
			closed: false,
			send(msg: NodeMessage) {
				peer2Inbox.push(msg as NodeMessage & Record<string, unknown>);
			},
			buffered: () => 0,
		};
		daemon.addPeer(peer2);
		const obs = innerClient(
			peer2Inbox,
			(m) => daemon.handle(peer2, m),
			() => daemon.removePeer(peer2),
		);
		await obs.request("term.attach", { terminalId: tid });
		obs.send({ type: "term.input", terminalId: tid, data: "after-disconnect\n" });
		await peer2Inbox.waitFor((m) => m.type === "term.output" && m.terminalId === tid && String(m.data).includes("after-disconnect"), 5_000);
		await new Promise((r) => setTimeout(r, 50));

		const sentCountLater = helperSent.filter((m) => m.type === "channel.send" && m.channel === "pika-term/1").length;
		expect(sentCountLater).toBe(sentCountAfterClose);

		await obs.request("term.kill", { terminalId: tid, signal: "SIGKILL" });
	});
});
