/**
 * Real-stack `/api/node/relay/*` end-to-end check: the real Agent module (`createRoomManager`) runs
 * in a daemon worker and sends its requests through `AgentManager`'s `relay.http` IPC path to a
 * real `pika` server process and back. Covers an ordinary session and a Bot-bound session. Runs in CI when `pika` is built; a missing binary fails in CI.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "@pika/protocol/protocol";
import { runDaemon, type Running } from "../src/run.ts";
import { socketClient, tempHome, tempWorkspace, until, type InnerClient } from "./support.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const BIN = [process.env.PIKA_BIN, join(REPO, "target", "debug", "pika"), join(REPO, "target", "release", "pika")].find(
	(candidate): candidate is string => Boolean(candidate && existsSync(candidate)),
);
if (process.env.CI && !BIN) {
	throw new Error("relay-node-routes.e2e.test.ts needs a built pika binary (set PIKA_BIN or run cargo build -p pika --bin pika)");
}
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

const freePort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const srv = createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => resolve(port));
		});
	});

interface Server {
	url: string;
	token: string;
	nodeId: string;
	nodeName: string;
	dir: string;
	stop: () => Promise<void>;
}

async function startServer(): Promise<Server> {
	if (!BIN) throw new Error("no pika binary");
	const dir = mkdtempSync(join(tmpdir(), "pika-node-relay-"));
	const nodeName = "relay-e2e-node";
	const created = spawnSync(BIN, ["--data-dir", dir, "node", "create", nodeName], { encoding: "utf8" });
	if (created.status !== 0) throw new Error(`node create failed: ${created.stderr}`);
	const token = created.stdout.trim();
	const nodeId = /created node ([0-9a-f-]{36})/.exec(created.stderr)?.[1];
	if (!nodeId) throw new Error(`could not read node id from: ${created.stderr}`);
	const port = await freePort();
	const child = spawn(BIN, ["--data-dir", dir, "serve", "--bind", `127.0.0.1:${port}`], {
		env: { ...process.env, PIKA_AUTH: "none", PIKA_NODES: "1", PIKA_RELAY: "on", PIKA_PRICES: "off" },
		stdio: "ignore",
	});
	const url = `http://127.0.0.1:${port}`;
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	const stop = async () => {
		child.kill("SIGTERM");
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))]);
		rmSync(dir, { recursive: true, force: true });
	};
	cleanups.push(stop);
	for (let i = 0; i < 200; i++) {
		try {
			const res = await fetch(`${url}/api/health`);
			if (res.ok) return { url, token, nodeId, nodeName, dir, stop };
		} catch {
			/* starting */
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	await stop();
	throw new Error("pika server did not become healthy");
}

async function command(c: InnerClient, agentId: string, message: string): Promise<Record<string, unknown>> {
	const { response } = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
		agentId,
		command: { type: "prompt", message },
	});
	return response.data ?? {};
}

async function onlineSessionIds(server: Server): Promise<string[]> {
	const res = await fetch(`${server.url}/api/v1/relay/sessions`);
	expect(res.status).toBe(200);
	const body = (await res.json()) as { items?: { id?: string }[] };
	return (body.items ?? []).map((item) => item.id ?? "");
}

async function waitOnline(server: Server, sessionId: string) {
	await until(async () => (await onlineSessionIds(server)).includes(sessionId), 10_000, `session ${sessionId} online`);
}

const realSuite = BIN ? describe : describe.skip;

realSuite("Agent module relay HTTP routes through AgentManager to a real pika server", () => {
	it("serves ordinary and Bot-bound node requests through the daemon", async () => {
		const server = await startServer();
		const home = tempHome();
		const workspace = tempWorkspace();
		cleanups.push(() => home.cleanup());
		cleanups.push(() => workspace.cleanup());
		writeFileSync(
			home.config,
			JSON.stringify({
				version: 1,
				server: { url: server.url, credential: server.token },
				roots: [workspace.dir],
			}),
		);
		const running: Running = (await runDaemon(home, {
			daemonOptions: { agentOptions: { workerPath: join(import.meta.dirname, "fixtures", "relay-agent-worker.mjs") } },
		}))!;
		cleanups.push(async () => {
			await running.stop("test done");
		});
		await until(() => running.link.state.state === "online", 10_000, "node link online");
		const client = await socketClient(home);
		cleanups.push(() => client.close());

		const spawn = async (name: string) =>
			(await client.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: workspace.dir }, name })).agent;
		const ordinary = await spawn("ordinary");
		const triggerPath = join(workspace.dir, "bot-trigger");
		const resultPath = join(workspace.dir, "bot-result.json");
		process.env.PIKA_E2E_RELAY_TRIGGER = triggerPath;
		process.env.PIKA_E2E_RELAY_RESULT = resultPath;
		let bot: AgentInfo;
		try {
			bot = await spawn("bot");
		} finally {
			delete process.env.PIKA_E2E_RELAY_TRIGGER;
			delete process.env.PIKA_E2E_RELAY_RESULT;
		}
		await waitOnline(server, ordinary.sessionId);
		await waitOnline(server, bot.sessionId);

		// Ordinary session through AgentManager -> real router: create, list, page, and dotted room names.
		const joined = await command(client, ordinary.agentId, "RELAY_JOIN alpha Alpha room");
		expect([joined.room && (joined.room as { name?: string }).name, (joined.room as { topic?: string } | undefined)?.topic]).toEqual([
			"alpha",
			"Alpha room",
		]);
		await command(client, ordinary.agentId, "RELAY_JOIN a..b");
		const listed = await command(client, ordinary.agentId, "RELAY_ROOMS");
		const names = ((listed.items as { name?: string }[] | undefined) ?? []).map((item) => item.name);
		expect(names).toContain("alpha");
		expect(names).toContain("a..b");
		for (let n = 1; n <= 5; n++) {
			const res = await fetch(`${server.url}/api/v1/relay/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ room: "alpha", text: `message ${n}` }),
			});
			expect(res.status).toBe(200);
		}
		const page1 = await command(client, ordinary.agentId, "RELAY_HISTORY alpha 2");
		expect([
			(page1.messages as { seq: number }[]).map((m) => m.seq),
			page1.hasMore,
			page1.nextBefore,
		]).toEqual([[4, 5], true, 4]);
		const page2 = await command(client, ordinary.agentId, "RELAY_HISTORY alpha 2 4");
		expect([
			(page2.messages as { seq: number }[]).map((m) => m.seq),
			page2.hasMore,
			page2.nextBefore,
		]).toEqual([[2, 3], true, 2]);
		const page3 = await command(client, ordinary.agentId, "RELAY_HISTORY alpha 2 2");
		expect([(page3.messages as { seq: number }[]).map((m) => m.seq), page3.hasMore, page3.nextBefore]).toEqual([[1], false, undefined]);
		const dotted = await command(client, ordinary.agentId, "RELAY_HISTORY a..b 5");
		expect(dotted.error).toBeUndefined();

		// Bot-bound session: the daemon refuses before any HTTP request, whatever the server says.
		running.daemon.agents.setCloudBinding(bot.agentId, {
			pairingId: "default:1",
			tenantId: "default",
			pairingGen: 1,
			sessionId: bot.sessionId,
			agentId: bot.agentId,
			controllerActor: "actor:bot:bot_e2e",
			botId: "bot_e2e",
			conversationId: "conv_e2e",
			controllerGeneration: 1,
			botEpoch: 1,
			issuingAdmissionId: "adm_e2e_bot",
			trustClass: "owner_trusted",
			projectId: null,
			execFloor: "propose-only",
			allowedTools: ["relay_room"],
			allowedMemoryScopes: [],
		});
		for (const room of ["target", "other"]) {
			const res = await fetch(`${server.url}/api/v1/relay/rooms`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: room, members: [ordinary.sessionId, bot.sessionId] }),
			});
			expect(res.status).toBe(200);
		}
		writeFileSync(triggerPath, "go");
		await until(() => existsSync(resultPath), 10_000, "bot worker relay result");
		const botResult = JSON.parse(readFileSync(resultPath, "utf8")) as {
			rooms: { error?: string; items?: { name?: string }[] };
			target: { error?: string };
			other: { error?: string };
			join: { error?: string };
		};
		for (const result of [botResult.rooms, botResult.target, botResult.other, botResult.join]) {
			expect(String(result.error)).toContain("controlled by a Bot");
		}
		expect(botResult.rooms.items).toBeUndefined();

		// The ordinary session still works while a Bot-controlled session exists.
		const mixedOrdinary = await command(client, ordinary.agentId, "RELAY_ROOMS");
		expect(((mixedOrdinary.items as { name?: string }[] | undefined) ?? []).some((r) => r.name === "alpha")).toBe(true);

		// After the owner takes the session over, the same worker works at once.
		running.daemon.agents.setCloudBinding(bot.agentId, undefined);
		const afterTakeover = await command(client, bot.agentId, "RELAY_ROOMS");
		expect(afterTakeover.error).toBeUndefined();
		expect(((afterTakeover.items as { name?: string }[] | undefined) ?? []).map((r) => r.name)).toEqual(expect.arrayContaining(["other", "target"]));

		// Revoked node credential is refused.
		execFileSync(BIN!, ["--data-dir", server.dir, "node", "revoke", server.nodeName], { encoding: "utf8" });
		const revoked = await fetch(`${server.url}/api/node/relay/rooms`, {
			headers: { authorization: `Bearer ${server.token}`, "x-pika-session-id": ordinary.sessionId },
		});
		expect(revoked.status).toBe(401);
	});
});
