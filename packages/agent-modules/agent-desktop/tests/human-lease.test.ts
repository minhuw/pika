import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import agentDesktopExtension, {
	DESKTOP_HUMAN_LEASE_KEY,
	HOST_CONFIG_KEY,
	HUMAN_TAKEOVER_PAUSED_MESSAGE,
	isHumanDesktopLeaseActive,
} from "../index.ts";

function makeFakeDesktopBin(dir: string): { binPath: string; logPath: string } {
	const logPath = path.join(dir, "invocations.jsonl");
	const binPath = path.join(dir, "fake-agent-desktop");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  session: process.env.AGENT_DESKTOP_SESSION,
}) + "\\n");
process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
`;
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
	return { binPath, logPath };
}

function registerDesktopExtension() {
	let tool: ToolDefinition | undefined;
	const pi = {
		registerTool(def: ToolDefinition) {
			tool = def;
		},
		registerCommand() {},
		on() {},
		appendEntry() {},
	} as unknown as ExtensionAPI;
	agentDesktopExtension(pi);
	return tool!;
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

describe("RFC-005 Phase 3 — Full-surface Human Input Lease", () => {
	let tmpDir: string;
	let nodeHome: string;
	let savedBin: string | undefined;
	let savedNodeHome: string | undefined;

	beforeEach(() => {
		tmpDir = mkdtempSync(path.join(os.tmpdir(), "pika-desktop-lease-"));
		nodeHome = path.join(tmpDir, "node-home");
		mkdirSync(nodeHome, { recursive: true });
		savedBin = process.env.AGENT_DESKTOP_BIN;
		savedNodeHome = process.env.PIKA_NODE_HOME;
	});

	afterEach(() => {
		delete (globalThis as Record<symbol, unknown>)[DESKTOP_HUMAN_LEASE_KEY];
		delete (globalThis as Record<symbol, unknown>)[HOST_CONFIG_KEY];
		if (savedBin === undefined) delete process.env.AGENT_DESKTOP_BIN;
		else process.env.AGENT_DESKTOP_BIN = savedBin;
		if (savedNodeHome === undefined) delete process.env.PIKA_NODE_HOME;
		else process.env.PIKA_NODE_HOME = savedNodeHome;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("blocks both headed: true AND headed: false observation and mutation calls when Symbol.for('pi-pika.desktop-human-lease') is active", async () => {
		const { binPath, logPath } = makeFakeDesktopBin(tmpDir);
		process.env.AGENT_DESKTOP_BIN = binPath;
		const tool = registerDesktopExtension();
		const ctx = makeCtx(tmpDir, "sess-desktop-1");

		(globalThis as Record<symbol, unknown>)[DESKTOP_HUMAN_LEASE_KEY] = {
			active: true,
			expiresAt: Date.now() + 60_000,
		};

		const cases: Array<{ argv: string[]; headed?: boolean }> = [
			{ argv: ["screenshot"], headed: false },
			{ argv: ["snapshot", "-i"], headed: false },
			{ argv: ["click", "@s1:e1"], headed: false },
			{ argv: ["type", "@s1:e2", "password"], headed: false },
			{ argv: ["fill", "@s1:e2", "2fa-code"], headed: false },
			{ argv: ["set-value", "@s1:e2", "secret"], headed: false },
			{ argv: ["mouse-click", "10", "20"], headed: true },
			{ argv: ["screenshot"], headed: true },
		];

		for (const input of cases) {
			const res = await tool.execute("call-1", input, undefined, undefined, ctx);
			expect(res.content[0]).toEqual({ type: "text", text: HUMAN_TAKEOVER_PAUSED_MESSAGE });
			expect((res.details as { status?: string }).status).toBe("paused");
		}
		expect(existsSync(logPath)).toBe(false);
	});

	it("checks $PIKA_NODE_HOME/run/leases/desktop.json and resumes once lease expires or is removed", async () => {
		const { binPath, logPath } = makeFakeDesktopBin(tmpDir);
		process.env.AGENT_DESKTOP_BIN = binPath;
		process.env.PIKA_NODE_HOME = nodeHome;

		const leaseDir = path.join(nodeHome, "run", "leases");
		mkdirSync(leaseDir, { recursive: true });
		const leaseFile = path.join(leaseDir, "desktop.json");
		writeFileSync(leaseFile, JSON.stringify({ active: true, expiresAt: Date.now() + 60_000 }));

		const tool = registerDesktopExtension();
		const ctx = makeCtx(tmpDir, "sess-desktop-2");

		const blockedHeadless = await tool.execute(
			"c1",
			{ argv: ["set-value", "@s1:e1", "abc"], headed: false },
			undefined,
			undefined,
			ctx,
		);
		expect(blockedHeadless.content[0]).toEqual({ type: "text", text: HUMAN_TAKEOVER_PAUSED_MESSAGE });
		expect(existsSync(logPath)).toBe(false);

		// Expire the lease -> allowed again
		writeFileSync(leaseFile, JSON.stringify({ active: true, expiresAt: Date.now() - 1_000 }));
		expect(await isHumanDesktopLeaseActive({ nodeHome })).toBe(false);

		const ok = await tool.execute("c2", { argv: ["snapshot", "-i"], headed: false }, undefined, undefined, ctx);
		expect((ok.details as { ok?: boolean }).ok).toBe(true);
		expect(existsSync(logPath)).toBe(true);
	});
});
