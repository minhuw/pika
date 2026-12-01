import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import agentBrowserExtension, {
	BROWSER_HUMAN_LEASE_KEY,
	HOST_CONFIG_KEY,
	HUMAN_TAKEOVER_PAUSED_MESSAGE,
	isHumanBrowserLeaseActive,
} from "../index.ts";

function makeFakeBrowserBin(dir: string): { binPath: string; logPath: string } {
	const logPath = path.join(dir, "invocations.jsonl");
	const binPath = path.join(dir, "fake-agent-browser");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  session: process.env.AGENT_BROWSER_SESSION,
  cdpHost: process.env.AGENT_BROWSER_CDP_HOST,
  cdpPort: process.env.AGENT_BROWSER_CDP_PORT,
}) + "\\n");
process.stdout.write("ok\\n");
`;
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
	return { binPath, logPath };
}

function registerBrowserExtension() {
	let tool: ToolDefinition | undefined;
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionToolContext) => Promise<void> | void>>();
	const pi = {
		registerTool(def: ToolDefinition) {
			tool = def;
		},
		registerCommand() {},
		on(event: string, fn: (event: unknown, ctx: ExtensionToolContext) => Promise<void> | void) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		appendEntry() {},
	} as unknown as ExtensionAPI;
	agentBrowserExtension(pi);
	return {
		tool: tool!,
		emit: async (event: string, ctx: ExtensionToolContext) => {
			for (const fn of handlers.get(event) ?? []) await fn({}, ctx);
		},
	};
}

function makeCtx(cwd: string, sessionId: string): ExtensionToolContext {
	return {
		cwd,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
		},
		ui: {
			setStatus: () => {},
			notify: () => {},
		},
	} as unknown as ExtensionToolContext;
}

describe("RFC-005 Phase 1 — Human Browser Lease, loopback CDP record, & anti-spoofing", () => {
	let tmpDir: string;
	let nodeHome: string;
	let savedBin: string | undefined;
	let savedNodeHome: string | undefined;

	beforeEach(() => {
		tmpDir = mkdtempSync(path.join(os.tmpdir(), "pika-browser-lease-"));
		nodeHome = path.join(tmpDir, "node-home");
		mkdirSync(nodeHome, { recursive: true });
		savedBin = process.env.AGENT_BROWSER_BIN;
		savedNodeHome = process.env.PIKA_NODE_HOME;
	});

	afterEach(() => {
		delete (globalThis as Record<symbol, unknown>)[BROWSER_HUMAN_LEASE_KEY];
		delete (globalThis as Record<symbol, unknown>)[HOST_CONFIG_KEY];
		if (savedBin === undefined) delete process.env.AGENT_BROWSER_BIN;
		else process.env.AGENT_BROWSER_BIN = savedBin;
		if (savedNodeHome === undefined) delete process.env.PIKA_NODE_HOME;
		else process.env.PIKA_NODE_HOME = savedNodeHome;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("blocks observation AND mutation invocations when Symbol.for('pi-pika.browser-human-lease') is active", async () => {
		const { binPath, logPath } = makeFakeBrowserBin(tmpDir);
		process.env.AGENT_BROWSER_BIN = binPath;
		const { tool } = registerBrowserExtension();
		const ctx = makeCtx(tmpDir, "sess-1");

		(globalThis as Record<symbol, unknown>)[BROWSER_HUMAN_LEASE_KEY] = new Map([
			["sess-1", { active: true, expiresAt: Date.now() + 60_000 }],
		]);

		for (const argv of [
			["screenshot"],
			["snapshot", "-i"],
			["get", "url"],
			["eval", "document.title"],
			["click", "@e1"],
			["type", "@e2", "secret"],
			["fill", "@e2", "password"],
			["open", "https://example.com"],
		]) {
			const res = await tool.execute("call-1", { argv }, undefined, undefined, ctx);
			expect(res.content[0]).toEqual({ type: "text", text: HUMAN_TAKEOVER_PAUSED_MESSAGE });
			expect((res.details as { status?: string }).status).toBe("paused");
		}
		expect(existsSync(logPath)).toBe(false);
	});

	it("checks $PIKA_NODE_HOME/run/leases/browser-<sessionId>.json and allows calls once lease expires", async () => {
		const { binPath, logPath } = makeFakeBrowserBin(tmpDir);
		process.env.AGENT_BROWSER_BIN = binPath;
		process.env.PIKA_NODE_HOME = nodeHome;

		const leaseDir = path.join(nodeHome, "run", "leases");
		mkdirSync(leaseDir, { recursive: true });
		const leaseFile = path.join(leaseDir, "browser-sess-2.json");

		// Active non-expired file lease blocks observation & mutation
		writeFileSync(leaseFile, JSON.stringify({ active: true, expiresAt: Date.now() + 60_000 }));
		const { tool } = registerBrowserExtension();
		const ctx = makeCtx(tmpDir, "sess-2");

		const pausedShot = await tool.execute("c1", { argv: ["screenshot"] }, undefined, undefined, ctx);
		expect(pausedShot.content[0]).toEqual({ type: "text", text: HUMAN_TAKEOVER_PAUSED_MESSAGE });
		expect(existsSync(logPath)).toBe(false);

		// Expired lease allows execution again
		writeFileSync(leaseFile, JSON.stringify({ active: true, expiresAt: Date.now() - 1_000 }));
		expect(await isHumanBrowserLeaseActive(["sess-2", "pi-sess-2"], { nodeHome })).toBe(false);

		const okRes = await tool.execute("c2", { argv: ["snapshot", "-i"] }, undefined, undefined, ctx);
		expect((okRes.details as { ok?: boolean }).ok).toBe(true);
		expect(existsSync(logPath)).toBe(true);
	});

	it("records loopback 127.0.0.1 CDP port in $PIKA_NODE_HOME/run/browsers/<sessionId>.json and prevents cross-session --session spoofing when hosted", async () => {
		const { binPath, logPath } = makeFakeBrowserBin(tmpDir);
		process.env.AGENT_BROWSER_BIN = binPath;
		(globalThis as Record<symbol, unknown>)[HOST_CONFIG_KEY] = { nodeHome };

		const { tool, emit } = registerBrowserExtension();
		const ctx = makeCtx(tmpDir, "sess-owned");

		// Cross-session spoofing via --session or params.session is rejected
		const spoofArgv = await tool.execute(
			"c-spoof-1",
			{ argv: ["--session", "pi-other-user", "snapshot"] },
			undefined,
			undefined,
			ctx,
		);
		expect((spoofArgv.details as { ok?: boolean }).ok).toBe(false);
		expect((spoofArgv.content[0] as { text: string }).text).toContain("Cross-session browser access denied");

		const spoofParam = await tool.execute(
			"c-spoof-2",
			{ argv: ["snapshot"], session: "pi-other-user" },
			undefined,
			undefined,
			ctx,
		);
		expect((spoofParam.details as { ok?: boolean }).ok).toBe(false);
		expect((spoofParam.content[0] as { text: string }).text).toContain("Cross-session browser access denied");
		expect(existsSync(logPath)).toBe(false);

		// Owned session writes loopback 127.0.0.1 CDP record
		const ok = await tool.execute("c-own", { argv: ["open", "https://example.com"] }, undefined, undefined, ctx);
		expect((ok.details as { ok?: boolean }).ok).toBe(true);

		const cdpPath = path.join(nodeHome, "run", "browsers", "sess-owned.json");
		expect(existsSync(cdpPath)).toBe(true);
		const cdpRecord = JSON.parse(readFileSync(cdpPath, "utf8")) as {
			sessionId: string;
			browserSession: string;
			host: string;
			port: number;
		};
		expect(cdpRecord.sessionId).toBe("sess-owned");
		expect(cdpRecord.browserSession).toBe("pi-sess-owned");
		expect(cdpRecord.host).toBe("127.0.0.1");
		expect(cdpRecord.port).toBeGreaterThan(0);

		const logged = JSON.parse(readFileSync(logPath, "utf8").trim()) as { cdpHost: string; cdpPort: string };
		expect(logged.cdpHost).toBe("127.0.0.1");
		expect(Number(logged.cdpPort)).toBe(cdpRecord.port);

		// Closing removes CDP record
		await emit("session_shutdown", ctx);
		expect(existsSync(cdpPath)).toBe(false);
	});
});
