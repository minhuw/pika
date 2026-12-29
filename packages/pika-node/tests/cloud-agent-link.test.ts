/**
 * RFC-015 Phase 1 — zero-brick `"cloud_agent_v1"` handshake over `/api/node/ws`:
 * - `hello` advertises capability + pairingGen; control-capable `welcome` drives provider snapshot sync
 *   before control-ready + persists botMinEpochs and ACKs.
 * - Legacy 0.10.0 welcome omitting tenantId/pairingGen keeps E2E relay with ZERO reset.
 * - Retryable `4504` attachment loss never hard-resets.
 * - HTTP 401 `node_revoked` hard-resets; generic `401 unauthorized` does not.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMagpieProvider } from "@pika/agent-modules/magpie-provider";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { Link } from "../src/link.ts";
import { openNodeDb } from "../src/node-db.ts";
import { loadConfig, loadIdentity, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv, type DaemonTestEnvOptions, REAL_AGENT_WORKER, tempHome, tempWorkspace, until } from "./support.ts";

const CREDENTIAL = `pkn_${randomBytes(32).toString("base64url")}`;
const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

interface FakeServerOptions {
	rejectUpgradeError?: string;
	welcomeExtras?: Record<string, unknown>;
	onHello?: (ws: WebSocket, hello: Record<string, unknown>) => void;
	providerSnapshot?: Record<string, unknown>;
}

class FakeControlServer {
	httpServer: HttpServer;
	wss: WebSocketServer;
	ws: WebSocket | undefined;
	hello: Record<string, unknown> | undefined;
	acks: Record<string, unknown>[] = [];
	outgoing: Record<string, unknown>[] = [];
	connections = 0;
	providerGets = 0;
	providerSnapshot: Record<string, unknown> | undefined;
	#ready: Promise<void>;
	#options: FakeServerOptions;

	constructor(options: FakeServerOptions = {}) {
		this.#options = options;
		this.providerSnapshot = options.providerSnapshot;
		this.httpServer = createServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${CREDENTIAL}`) {
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			if (req.method === "GET" && req.url === "/api/node/sync/providers") {
				this.providerGets++;
				res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
				res.end(JSON.stringify(this.providerSnapshot ?? { tenantId: "tenant-1", pairingGen: 1, snapshotRev: 0, snapshotLoaded: true, providers: [] }));
				return;
			}
			if (req.method === "POST" && req.url === "/api/node/sync/providers/ack") {
				const chunks: Buffer[] = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					try {
						this.acks.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
					} catch {
						/* ignore */
					}
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: true }));
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});
		this.#ready = new Promise((resolve) => this.httpServer.listen(0, "127.0.0.1", () => resolve()));
		this.wss = new WebSocketServer({ noServer: true });
		this.httpServer.on("upgrade", (req, socket, head) => {
			const rejectError = this.#options.rejectUpgradeError ?? (req.headers.authorization !== `Bearer ${CREDENTIAL}` ? "unauthorized" : undefined);
			if (rejectError) {
				const body = JSON.stringify({ error: rejectError });
				socket.write(
					`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
				);
				socket.destroy();
				return;
			}
			this.wss.handleUpgrade(req, socket, head, (ws) => {
				this.connections++;
				this.ws = ws;
				ws.on("message", (data) => {
					const rawText = data.toString();
					if (rawText === '{"type":"ping"}') {
						ws.send('{"type":"pong"}');
						return;
					}
					const raw = JSON.parse(rawText) as Record<string, unknown>;
					if (raw.type === "hello") {
						this.hello = raw;
						const welcome: Record<string, unknown> = {
							type: "welcome",
							node: "11111111-2222-3333-4444-555555555555",
							nodeName: "test-node",
							serverVersion: "0.11.0",
							transportVersion: 2,
							limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 64 },
							...(this.#options.welcomeExtras ?? {}),
						};
						ws.send(JSON.stringify(welcome));
						this.#options.onHello?.(ws, raw);
					} else {
						this.outgoing.push(raw);
					}
				});
			});
		});
	}

	async ready(): Promise<void> {
		await this.#ready;
	}
	get url(): string {
		return `http://127.0.0.1:${(this.httpServer.address() as AddressInfo).port}`;
	}
	async close(): Promise<void> {
		for (const ws of this.wss.clients) ws.terminate();
		await new Promise<void>((resolve) => this.wss.close(() => this.httpServer.close(() => resolve())));
	}
}

async function startLink(
	server: FakeControlServer,
	options: {
		tenantId?: string;
		pairingGen?: number;
		authSeed?: Record<string, unknown>;
		agentOptions?: DaemonTestEnvOptions["agentOptions"];
	} = {},
) {
	const home = tempHome();
	const ws = tempWorkspace();
	cleanups.push(home.cleanup, ws.cleanup);
	const env = createDaemonTestEnv({
		home,
		workspace: ws,
		server: { url: server.url, credential: CREDENTIAL },
		...(options.agentOptions ? { agentOptions: options.agentOptions } : {}),
		beforeDaemon: (h, w) => {
			const cfg = loadConfig(h);
			cfg.roots = [w.dir];
			if (options.tenantId) cfg.tenantId = options.tenantId;
			if (options.pairingGen) cfg.pairingGen = options.pairingGen;
			saveConfig(h, cfg);
			if (options.authSeed) writeFileSync(h.agentAuth, JSON.stringify(options.authSeed), { mode: 0o600 });
		},
	});
	cleanups.push(() => void env.cleanup());
	const identity = await loadIdentity(home);
	const logs: string[] = [];
	const link = new Link({
		paths: home,
		daemon: env.daemon,
		identity,
		log: (line) => logs.push(line),
	});
	env.daemon.setCloudTransport((frame) => {
		server.outgoing.push(frame);
		return true;
	});
	link.start();
	cleanups.push(() => link.stop());
	return { home, ws, env, link, logs };
}

describe("RFC-015 Phase 1 — zero-brick cloud_agent_v1 handshake", () => {
	it("advertises capability + pairingGen, syncs provider snapshot before control-ready, persists botMinEpochs, and ACKs", async () => {
		const snapshot = {
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 7,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "openai",
					api: "openai-completions",
					baseUrl: "https://api.example",
					models: [{ id: "m1" }],
					credentials: { type: "api_key", key: "sk-tenant" },
				},
			],
		};
		const server = new FakeControlServer({
			welcomeExtras: {
				connGen: 1,
				tenantId: "tenant-1",
				pairingGen: 1,
				snapshotRev: 7,
				botMinEpochs: { bot_1: 3 },
			},
			providerSnapshot: snapshot,
		});
		cleanups.push(() => void server.close());
		await server.ready();
		const { home, env, logs } = await startLink(server);
		await until(() => env.daemon.cloudControlState().controlReady, 10_000, "control ready");
		expect(server.hello?.capabilities).toEqual(["cloud_agent_v1"]);
		expect(server.hello?.pairingGen).toBe(1);
		expect(server.providerGets).toBeGreaterThanOrEqual(1);
		expect(server.acks[0]).toMatchObject({ tenantId: "tenant-1", pairingGen: 1, snapshotRev: 7 });
		expect(env.daemon.cloudControlState()).toMatchObject({
			controlReady: true,
			legacyServer: false,
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 7,
			snapshotLoaded: true,
		});
		const auth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, unknown>;
		expect(auth.openai).toMatchObject({ type: "api_key", key: "sk-tenant" });
		const db = openNodeDb(home.db);
		try {
			const row = db.prepare("SELECT min_epoch FROM node_bot_min_epoch WHERE bot_id = 'bot_1'").get() as { min_epoch: number };
			expect(row.min_epoch).toBe(3);
		} finally {
			db.close();
		}
		expect(server.outgoing.some((f) => f.type === "bot_epoch_ack" && f.botId === "bot_1" && f.ackedEpoch === 3)).toBe(true);
		expect(logs.some((l) => l.includes("control-ready"))).toBe(true);
	});

	it("treats a 0.10.0 legacy welcome (missing tenantId/pairingGen) as legacy server with ZERO hard reset", async () => {
		const server = new FakeControlServer({ welcomeExtras: {} });
		cleanups.push(() => void server.close());
		await server.ready();
		const { home, env } = await startLink(server, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { magpie: { type: "api_key", key: "keep-me" } },
		});
		await until(() => server.hello !== undefined, 10_000, "hello");
		await until(() => env.daemon.cloudControlState().legacyServer, 10_000, "legacy state");
		const cfg = loadConfig(home);
		expect(cfg.pairingGen).toBe(1);
		expect(cfg.tenantId).toBe("tenant-1");
		expect(existsSync(home.agentAuth)).toBe(true);
		expect(env.daemon.cloudControlState().controlReady).toBe(false);
	});

	it("does NOT hard reset on transient retryable 4504 attachment loss", async () => {
		let closes = 0;
		const server = new FakeControlServer({
			welcomeExtras: { connGen: 1, tenantId: "tenant-1", pairingGen: 1, snapshotRev: 0, botMinEpochs: {} },
			onHello: (ws) => {
				closes++;
				if (closes === 1) {
					setTimeout(() => ws.close(4504, "attachment_lost_retry"), 50);
				}
			},
		});
		cleanups.push(() => void server.close());
		await server.ready();
		const { home, env } = await startLink(server, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { openai: { type: "api_key", key: "keep" } },
		});
		await until(() => closes >= 2, 10_000, "reconnect after 4504");
		const cfg = loadConfig(home);
		expect(cfg.pairingGen).toBe(1);
		expect(cfg.tenantId).toBe("tenant-1");
		expect(existsSync(home.agentAuth)).toBe(true);
		expect(env.daemon.cloudControlState().legacyServer).toBe(false);
	});

	it("hard resets on HTTP 401 node_revoked, but NOT on generic 401 unauthorized", async () => {
		const revokedServer = new FakeControlServer({ rejectUpgradeError: "node_revoked" });
		cleanups.push(() => void revokedServer.close());
		await revokedServer.ready();
		const revoked = await startLink(revokedServer, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { openai: { type: "api_key", key: "wipe-me" } },
		});
		await until(() => loadConfig(revoked.home).pairingGen === 2, 10_000, "node_revoked hard reset");
		expect(loadConfig(revoked.home).tenantId).toBeUndefined();
		expect(existsSync(revoked.home.agentAuth)).toBe(false);

		const genericServer = new FakeControlServer({ rejectUpgradeError: "unauthorized" });
		cleanups.push(() => void genericServer.close());
		await genericServer.ready();
		const generic = await startLink(genericServer, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { openai: { type: "api_key", key: "keep-me" } },
		});
		// Wait for at least one rejected handshake, then confirm no reset happened.
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(loadConfig(generic.home).pairingGen).toBe(1);
		expect(loadConfig(generic.home).tenantId).toBe("tenant-1");
		expect(existsSync(generic.home.agentAuth)).toBe(true);
	});

	it("applyProviderSnapshot writes direct providers to models.json, never writes providers.magpie (assertNativeCatalog passes), and exposes direct providers in models.catalog()", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const env = createDaemonTestEnv({ home, workspace: ws });
		cleanups.push(() => void env.cleanup());

		const applied = await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 4,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "magpie",
					name: "Magpie",
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:19998/v1///",
					apiKey: "mgp-secret-1",
					enabled: true,
					models: [],
				},
				{
					providerId: "acme-direct",
					name: "Acme Direct",
					api: "openai-completions",
					baseUrl: "https://llm.acme.example/v1",
					apiKey: "sk-acme-1",
					enabled: true,
					models: [{ id: "acme-pro", name: "Acme Pro", reasoning: true, contextWindow: 128_000 }],
				},
				{
					providerId: "disabled-one",
					api: "openai-completions",
					baseUrl: "https://disabled.example/v1",
					apiKey: "sk-disabled",
					enabled: false,
					models: [{ id: "nope" }],
				},
				{
					providerId: "deleted-one",
					api: "openai-completions",
					baseUrl: "https://deleted.example/v1",
					apiKey: "sk-deleted",
					deleted: true,
					models: [{ id: "gone" }],
				},
			],
		});

		expect(applied).toEqual({ revision: 4, providerCount: 2, modelCount: 1 });
		expect(statSync(home.agentAuth).mode & 0o777).toBe(0o600);
		const auth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { type?: string; key?: string; env?: Record<string, string> }>;
		expect(auth.magpie).toEqual({
			type: "api_key",
			key: "mgp-secret-1",
			env: { MAGPIE_BASE_URL: "http://127.0.0.1:19998" },
		});
		expect(auth["acme-direct"]?.key).toBe("sk-acme-1");
		expect(auth["disabled-one"]).toBeUndefined();
		expect(auth["deleted-one"]).toBeUndefined();

		const modelsPath = join(home.agentDir, "models.json");
		expect(statSync(modelsPath).mode & 0o777).toBe(0o600);
		const modelsJson = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, unknown> };
		expect(modelsJson.providers).not.toHaveProperty("magpie");
		expect(modelsJson.providers).not.toHaveProperty("disabled-one");
		expect(modelsJson.providers).not.toHaveProperty("deleted-one");
		expect(modelsJson.providers["acme-direct"]).toMatchObject({
			name: "Acme Direct",
			api: "openai-completions",
			baseUrl: "https://llm.acme.example/v1",
			models: [{ id: "acme-pro", name: "Acme Pro", reasoning: true, contextWindow: 128_000 }],
		});

		// `magpie-provider` `assertNativeCatalog()` succeeds without throwing because `providers.magpie` is absent.
		process.env.PI_CODING_AGENT_DIR = home.agentDir;
		const magpie = createMagpieProvider({ MAGPIE_BASE_URL: "http://127.0.0.1:19998" });
		const resolved = await magpie.auth.apiKey!.resolve({
			credential: { type: "api_key", key: "mgp-secret-1", env: { MAGPIE_BASE_URL: "http://127.0.0.1:19998" } },
			ctx: { env: async () => undefined, fileExists: async () => false },
			signal: new AbortController().signal,
		});
		expect(resolved?.auth.baseUrl).toBe("http://127.0.0.1:19998/v1");

		// `models.catalog()` exposes direct providers from `models.json`.
		const catalog = await env.daemon.models.catalog();
		const acme = catalog.providers.find((p) => p.providerId === "acme-direct");
		expect(acme).toMatchObject({ providerId: "acme-direct", name: "Acme Direct", configured: true });
		expect(acme?.models.some((m) => m.id === "acme-pro")).toBe(true);
	});

	it("accepts concurrent snapshot rev bump during welcome barrier (committed.revision >= snapshotRev)", async () => {
		const server = new FakeControlServer({
			welcomeExtras: {
				connGen: 1,
				tenantId: "tenant-1",
				pairingGen: 1,
				snapshotRev: 2,
				botMinEpochs: {},
			},
			providerSnapshot: {
				tenantId: "tenant-1",
				pairingGen: 1,
				snapshotRev: 5,
				snapshotLoaded: true,
				providers: [
					{
						providerId: "acme-direct",
						api: "openai-completions",
						baseUrl: "https://llm.acme.example/v1",
						apiKey: "sk-acme-5",
						models: [{ id: "acme-v5" }],
					},
				],
			},
		});
		cleanups.push(() => void server.close());
		await server.ready();
		const { env } = await startLink(server);
		await until(() => env.daemon.cloudControlState().controlReady, 10_000, "control ready on concurrent rev bump");
		expect(env.daemon.cloudControlState()).toMatchObject({
			controlReady: true,
			snapshotRev: 5,
			snapshotLoaded: true,
		});
		expect(server.acks[0]).toMatchObject({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 5,
			providerCount: 1,
			modelCount: 1,
		});
	});

	it("settings_sync scope providers advances cloudControlState().snapshotRev, rejects lower same-gen rev, and hot-refreshes live worker ModelRuntime without disrupting an active turn", async () => {
		const server = new FakeControlServer({
			welcomeExtras: {
				connGen: 1,
				tenantId: "tenant-1",
				pairingGen: 1,
				snapshotRev: 1,
				botMinEpochs: {},
			},
			providerSnapshot: {
				tenantId: "tenant-1",
				pairingGen: 1,
				snapshotRev: 1,
				snapshotLoaded: true,
				providers: [],
			},
		});
		cleanups.push(() => void server.close());
		await server.ready();
		const { home, ws, env, logs } = await startLink(server, {
			agentOptions: {
				workerPath: REAL_AGENT_WORKER,
				skipAgentModules: true,
				injectFauxProvider: true,
			},
		});
		await until(() => env.daemon.cloudControlState().controlReady && server.ws !== undefined, 10_000, "control ready");
		expect(env.daemon.cloudControlState().snapshotRev).toBe(1);

		// Spawn a live real `agent-host.ts` worker on the faux provider and record its PID.
		const client = env.connect("admin");
		const spawned = await client.request<{ agent: { agentId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
			provider: "pika-host-faux",
			model: "test",
		});
		const agentId = spawned.agent.agentId;
		const initialPid = env.daemon.agents.workerDiagnostics().find((w) => w.agentId === agentId)?.pid;
		expect(initialPid).toBeGreaterThan(0);

		// Before rev 2, `acme-direct/acme-1` is not registered in the live worker's ModelRuntime.
		const beforeErr = await client.requestError("agent.command", {
			agentId,
			command: { type: "set_model", provider: "acme-direct", modelId: "acme-1" },
		});
		expect(beforeErr.code).toBe("not_found");

		// Push settings_sync rev 2 adding `acme-direct/acme-1`.
		server.providerSnapshot = {
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 2,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "acme-direct",
					name: "Acme Direct",
					api: "openai-completions",
					baseUrl: "https://llm.acme.example/v1",
					apiKey: "sk-acme-2",
					models: [{ id: "acme-1", name: "Acme 1" }],
				},
			],
		};
		server.ws!.send(JSON.stringify({ type: "settings_sync", scope: "providers", revision: 2 }));
		await until(() => server.acks.some((a) => a.snapshotRev === 2), 10_000, "rev 2 ack");
		expect(env.daemon.cloudControlState().snapshotRev).toBe(2);
		expect(server.acks.find((a) => a.snapshotRev === 2)).toMatchObject({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 2,
			providerCount: 1,
			modelCount: 1,
		});

		// Live worker hot-refreshed ModelRuntime without restarting (same PID) and now recognizes `acme-direct/acme-1`!
		const switchRev2 = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId,
			command: { type: "set_model", provider: "acme-direct", modelId: "acme-1" },
		});
		expect(switchRev2.response.data).toMatchObject({ provider: "acme-direct", model: "acme-1" });
		expect(env.daemon.agents.workerDiagnostics().find((w) => w.agentId === agentId)?.pid).toBe(initialPid);

		// Switch back to faux model to verify active-turn non-disruption during rev 3 settings_sync.
		await client.request("agent.command", {
			agentId,
			command: { type: "set_model", provider: "pika-host-faux", modelId: "test" },
		});
		await client.request("agent.attach", { agentId });
		await client.request("agent.command", {
			agentId,
			command: { type: "prompt", message: "__FAUX_SLEEP__ 350" },
		});
		await until(
			() => env.daemon.agents.list().agents.find((a) => a.agentId === agentId)?.runState === "running",
			5_000,
			"active turn running",
		);

		// Mid-turn rev 3 adds `beta-direct/beta-1`; active turn must complete cleanly and next command sees `beta-direct/beta-1`.
		server.providerSnapshot = {
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 3,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "acme-direct",
					api: "openai-completions",
					baseUrl: "https://llm.acme.example/v1",
					apiKey: "sk-acme-2",
					models: [{ id: "acme-1" }],
				},
				{
					providerId: "beta-direct",
					api: "openai-completions",
					baseUrl: "https://llm.beta.example/v1",
					apiKey: "sk-beta-3",
					models: [{ id: "beta-1" }],
				},
			],
		};
		server.ws!.send(JSON.stringify({ type: "settings_sync", scope: "providers", revision: 3 }));
		await until(() => server.acks.some((a) => a.snapshotRev === 3), 10_000, "rev 3 ack");
		await until(
			() => env.daemon.agents.list().agents.find((a) => a.agentId === agentId)?.runState === "idle",
			10_000,
			"active turn completed cleanly",
		);
		expect(env.daemon.agents.workerDiagnostics().find((w) => w.agentId === agentId)?.pid).toBe(initialPid);
		expect(env.daemon.cloudControlState().snapshotRev).toBe(3);

		const switchRev3 = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId,
			command: { type: "set_model", provider: "beta-direct", modelId: "beta-1" },
		});
		expect(switchRev3.response.data).toMatchObject({ provider: "beta-direct", model: "beta-1" });

		// Lower same-gen snapshotRev from server is rejected without regressing state or overwriting models.json.
		const ackCountBeforeStale = server.acks.length;
		server.providerSnapshot = {
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 2,
			snapshotLoaded: true,
			providers: [],
		};
		server.ws!.send(JSON.stringify({ type: "settings_sync", scope: "providers", revision: 4 }));
		await until(
			() => logs.some((l) => l.includes("rejected lower same-gen snapshotRev 2 < 3")),
			10_000,
			"lower same-gen snapshotRev rejected",
		);
		expect(env.daemon.cloudControlState().snapshotRev).toBe(3);
		expect(server.acks).toHaveLength(ackCountBeforeStale);
		const modelsAfterStale = JSON.parse(readFileSync(join(home.agentDir, "models.json"), "utf8")) as {
			providers: Record<string, unknown>;
		};
		expect(modelsAfterStale.providers).toHaveProperty("beta-direct");
	}, 30_000);
});

describe("Astra 6.3 P1-1 & P1-2 — dual Magpie preservation and empty rev-0 snapshot safety", () => {
	it("P1-1 dual LAN + public Magpie: prefers local Magpie for auth.magpie, omits model-less stubs from models.json, and discovers live local models", async () => {
		const requests: Array<{ url?: string; auth?: string }> = [];
		const mockMagpie = createServer((req, res) => {
			requests.push({
				...(req.url ? { url: req.url } : {}),
				...(typeof req.headers.authorization === "string" ? { auth: req.headers.authorization } : {}),
			});
			if (req.url === "/v1/models" && req.headers.authorization === "Bearer sk-local") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [
							{
								id: "anthropic/claude-sonnet-4-6",
								owned_by: "anthropic",
								display_name: "Claude Sonnet 4.6",
								context_window: 200_000,
							},
						],
					}),
				);
				return;
			}
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
		});
		await new Promise<void>((resolve) => mockMagpie.listen(0, "127.0.0.1", () => resolve()));
		cleanups.push(() => {
			mockMagpie.closeAllConnections?.();
			mockMagpie.close();
		});
		const mockPort = (mockMagpie.address() as AddressInfo).port;
		const localOrigin = `http://127.0.0.1:${mockPort}`;

		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const env = createDaemonTestEnv({ home, workspace: ws, modelsOptions: { env: {} } });
		cleanups.push(() => void env.cleanup());

		const applied = await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 3,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "magpie",
					kind: "magpie",
					name: "Magpie",
					api: "openai-completions",
					baseUrl: "https://cloud.magpie.example/v1/",
					apiKey: "sk-cloud",
					enabled: true,
					models: [],
				},
				{
					providerId: "magpie-local",
					kind: "magpie",
					name: "Magpie (Local)",
					api: "openai-completions",
					baseUrl: `${localOrigin}/v1///`,
					apiKey: "sk-local",
					enabled: true,
					models: [],
				},
				{
					providerId: "acme-direct",
					kind: "direct",
					name: "Acme Direct",
					api: "openai-completions",
					baseUrl: "https://llm.acme.example/v1",
					apiKey: "sk-acme",
					enabled: true,
					models: [{ id: "acme-1", name: "Acme One" }],
				},
			],
		});

		expect(applied).toMatchObject({ revision: 3, providerCount: 2 });
		expect(applied.modelCount).toBeGreaterThanOrEqual(2);
		const auth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<
			string,
			{ type?: string; key?: string; env?: Record<string, string> }
		>;
		expect(auth.magpie).toEqual({
			type: "api_key",
			key: "sk-local",
			env: { MAGPIE_BASE_URL: localOrigin },
		});
		expect(auth["magpie-local"]).toBeUndefined();
		expect(auth["acme-direct"]?.key).toBe("sk-acme");

		const modelsPath = join(home.agentDir, "models.json");
		const modelsJson = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, unknown> };
		expect(modelsJson.providers).not.toHaveProperty("magpie");
		expect(modelsJson.providers).not.toHaveProperty("magpie-local");
		expect(modelsJson.providers).toHaveProperty("acme-direct");

		expect(requests.some((r) => r.url === "/v1/models" && r.auth === "Bearer sk-local")).toBe(true);
		const catalog = await env.daemon.models.catalog();
		const magpieCatalog = catalog.providers.find((p) => p.providerId === "magpie");
		expect(magpieCatalog?.configured).toBe(true);
		expect(magpieCatalog?.models.some((m) => m.id === "anthropic/claude-sonnet-4-6")).toBe(true);
		expect(catalog.providers.some((p) => p.providerId === "magpie-local")).toBe(false);

		// When the local Magpie entry is disabled, fall back to canonical `"magpie"`.
		await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 4,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "magpie",
					kind: "magpie",
					baseUrl: "https://cloud.magpie.example/v1/",
					apiKey: "sk-cloud",
					enabled: true,
					models: [],
				},
				{
					providerId: "magpie-local",
					kind: "magpie",
					baseUrl: localOrigin,
					apiKey: "sk-local",
					enabled: false,
					disabled: true,
					models: [],
				},
			],
		});
		const fallbackAuth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<
			string,
			{ type?: string; key?: string; env?: Record<string, string> }
		>;
		expect(fallbackAuth.magpie).toEqual({
			type: "api_key",
			key: "sk-cloud",
			env: { MAGPIE_BASE_URL: "https://cloud.magpie.example" },
		});
		expect(existsSync(modelsPath)).toBe(false);
	}, 20_000);

	it("P1-1 same-URL distinct key, key-only local credential never hitting Cloud origin, loopback fallback, and direct-ID collision handling", async () => {
		const cloudRequests: Array<{ url?: string; auth?: string }> = [];
		const cloudMagpieServer = createServer((req, res) => {
			cloudRequests.push({
				...(req.url ? { url: req.url } : {}),
				...(typeof req.headers.authorization === "string" ? { auth: req.headers.authorization } : {}),
			});
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ object: "list", data: [] }));
		});
		await new Promise<void>((resolve) => cloudMagpieServer.listen(0, "127.0.0.1", () => resolve()));
		cleanups.push(() => {
			cloudMagpieServer.closeAllConnections?.();
			cloudMagpieServer.close();
		});
		const cloudPort = (cloudMagpieServer.address() as AddressInfo).port;
		const cloudOrigin = `http://127.0.0.1:${cloudPort}`;

		const localRequests: Array<{ url?: string; auth?: string }> = [];
		const localAmbientServer = createServer((req, res) => {
			localRequests.push({
				...(req.url ? { url: req.url } : {}),
				...(typeof req.headers.authorization === "string" ? { auth: req.headers.authorization } : {}),
			});
			if (req.url === "/v1/models" && req.headers.authorization === "Bearer sk-node-key-only") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [{ id: "openai/gpt-5", owned_by: "openai", display_name: "GPT-5" }],
					}),
				);
				return;
			}
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
		});
		await new Promise<void>((resolve) => localAmbientServer.listen(0, "127.0.0.1", () => resolve()));
		cleanups.push(() => {
			localAmbientServer.closeAllConnections?.();
			localAmbientServer.close();
		});
		const localPort = (localAmbientServer.address() as AddressInfo).port;
		const localAmbientOrigin = `http://127.0.0.1:${localPort}`;

		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			modelsOptions: { env: { MAGPIE_BASE_URL: localAmbientOrigin } },
		});
		cleanups.push(() => void env.cleanup());
		const modelsPath = join(home.agentDir, "models.json");

		// 1. Same URL, distinct node key -> selects `sk-node-only` and writes no model-less stub.
		await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 1,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "magpie",
					kind: "magpie",
					baseUrl: "https://magpie.example/v1",
					apiKey: "sk-cloud",
					enabled: true,
					models: [],
				},
				{
					providerId: "magpie-local",
					kind: "magpie",
					baseUrl: "https://magpie.example",
					apiKey: "sk-node-only",
					enabled: true,
					models: [],
				},
			],
		});
		let auth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<
			string,
			{ type?: string; key?: string; env?: Record<string, string> }
		>;
		expect(auth.magpie).toEqual({
			type: "api_key",
			key: "sk-node-only",
			env: { MAGPIE_BASE_URL: "https://magpie.example" },
		});
		expect(auth["magpie-local"]).toBeUndefined();
		expect(existsSync(modelsPath)).toBe(false);

		// 2. Key-only local legacy credential (no baseUrl) MUST NOT inherit Cloud's separately configured origin
		//    and MUST NEVER send `sk-node-key-only` to `cloudOrigin` during discovery!
		await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 2,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "magpie-local",
					kind: "magpie",
					apiKey: "sk-node-key-only",
					enabled: true,
					models: [],
				},
				{
					providerId: "magpie",
					kind: "magpie",
					baseUrl: `${cloudOrigin}/v1/`,
					apiKey: "sk-cloud",
					enabled: true,
					models: [],
				},
			],
		});
		auth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<
			string,
			{ type?: string; key?: string; env?: Record<string, string> }
		>;
		expect(auth.magpie).toEqual({
			type: "api_key",
			key: "sk-node-key-only",
		});
		expect(auth.magpie?.env).toBeUndefined();
		expect(existsSync(modelsPath)).toBe(false);
		expect(cloudRequests).toHaveLength(0);
		expect(localRequests.some((r) => r.url === "/v1/models" && r.auth === "Bearer sk-node-key-only")).toBe(true);

		// 3. Explicit `kind: "direct"` named `"magpie-local"` + migrated `kind: "magpie"` `"magpie-local-2"` on loopback without key:
		//    loopback fallback uses `"magpie-pi"` (never leaks `sk-cloud`), `"magpie-local-2"` is omitted from `models.json`,
		//    and the direct `"magpie-local"` provider stays in `models.json`.
		await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 3,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "magpie",
					kind: "magpie",
					baseUrl: "https://cloud.magpie.example",
					apiKey: "sk-cloud",
					enabled: true,
					models: [],
				},
				{
					providerId: "magpie-local",
					kind: "direct",
					baseUrl: "https://direct.example/v1",
					apiKey: "sk-direct",
					enabled: true,
					models: [{ id: "direct-1" }],
				},
				{
					providerId: "magpie-local-2",
					kind: "magpie",
					baseUrl: "http://127.0.0.1:19997/v1/",
					enabled: true,
					models: [],
				},
			],
		});
		auth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<
			string,
			{ type?: string; key?: string; env?: Record<string, string> }
		>;
		expect(auth.magpie).toEqual({
			type: "api_key",
			key: "magpie-pi",
			env: { MAGPIE_BASE_URL: "http://127.0.0.1:19997" },
		});
		expect(auth["magpie-local"]?.key).toBe("sk-direct");
		expect(auth["magpie-local-2"]).toBeUndefined();
		const modelsJson = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, unknown> };
		expect(modelsJson.providers).not.toHaveProperty("magpie");
		expect(modelsJson.providers).not.toHaveProperty("magpie-local-2");
		expect(modelsJson.providers["magpie-local"]).toMatchObject({
			baseUrl: "https://direct.example/v1",
			models: [{ id: "direct-1" }],
		});
	}, 20_000);

	it("P1-2 ownership-scoped sync preserves unrelated local OAuth logins and custom local models across rev-0, non-empty first sync, and subsequent cloud removals", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const env = createDaemonTestEnv({ home, workspace: ws, modelsOptions: { env: {} } });
		cleanups.push(() => void env.cleanup());

		const modelsPath = join(home.agentDir, "models.json");
		const originalAuth = {
			anthropic: { type: "oauth", access: "local-oauth-access", refresh: "local-oauth-refresh", expires: 9_999_999_999_999 },
			openai: { type: "api_key", key: "sk-local-openai" },
		};
		const originalModels = {
			providers: {
				"local-custom": {
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:11434/v1",
					models: [{ id: "llama-local", name: "Local Llama" }],
				},
			},
		};
		const originalAuthRaw = `${JSON.stringify(originalAuth, null, 2)}\n`;
		const originalModelsRaw = `${JSON.stringify(originalModels, null, 2)}\n`;
		writeFileSync(home.agentAuth, originalAuthRaw, { mode: 0o600 });
		writeFileSync(modelsPath, originalModelsRaw, { mode: 0o600 });

		// 1. Empty rev-0 snapshot leaves local files byte-for-byte intact.
		const rev0 = await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 0,
			snapshotLoaded: true,
			providers: [],
		});
		expect(rev0).toEqual({ revision: 0, providerCount: 0, modelCount: 0 });
		expect(readFileSync(home.agentAuth, "utf8")).toBe(originalAuthRaw);
		expect(readFileSync(modelsPath, "utf8")).toBe(originalModelsRaw);
		expect(env.daemon.models.readProviderSnapshotState()).toMatchObject({
			loaded: true,
			revision: 0,
			tenantId: "tenant-1",
			pairingGen: 1,
			managedAuthIds: [],
			managedModelIds: [],
		});

		// 2. NON-EMPTY first cloud snapshot (rev 1) adds cloud providers WITHOUT wiping local OAuth logins or local custom models!
		const rev1 = await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 1,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "acme-cloud",
					kind: "direct",
					name: "Acme Cloud",
					api: "openai-completions",
					baseUrl: "https://llm.acme.example/v1",
					apiKey: "sk-acme-cloud",
					enabled: true,
					models: [{ id: "acme-1", name: "Acme One" }],
				},
				{
					providerId: "magpie",
					kind: "magpie",
					baseUrl: "http://127.0.0.1:19996",
					apiKey: "sk-magpie-cloud",
					enabled: true,
					models: [],
				},
			],
		});
		expect(rev1).toMatchObject({ revision: 1, providerCount: 2, modelCount: 1 });
		const authAfterRev1 = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, unknown>;
		expect(authAfterRev1.anthropic).toEqual(originalAuth.anthropic);
		expect(authAfterRev1.openai).toEqual(originalAuth.openai);
		expect(authAfterRev1["acme-cloud"]).toMatchObject({ type: "api_key", key: "sk-acme-cloud" });
		expect(authAfterRev1.magpie).toMatchObject({ type: "api_key", key: "sk-magpie-cloud" });
		const modelsAfterRev1 = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, unknown> };
		expect(modelsAfterRev1.providers["local-custom"]).toEqual(originalModels.providers["local-custom"]);
		expect(modelsAfterRev1.providers["acme-cloud"]).toMatchObject({
			baseUrl: "https://llm.acme.example/v1",
			models: [{ id: "acme-1", name: "Acme One" }],
		});
		expect(env.daemon.models.readProviderSnapshotState()).toMatchObject({
			loaded: true,
			revision: 1,
			managedAuthIds: ["acme-cloud", "magpie"],
			managedModelIds: ["acme-cloud"],
		});

		// 3. Subsequent cloud removal (rev 2 empty) removes ONLY cloud-managed providers while keeping unrelated local OAuth & local models intact!
		const rev2 = await env.daemon.models.applyProviderSnapshot({
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 2,
			snapshotLoaded: true,
			providers: [],
		});
		expect(rev2).toEqual({ revision: 2, providerCount: 0, modelCount: 0 });
		const authAfterRev2 = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, unknown>;
		expect(authAfterRev2).toEqual(originalAuth);
		expect(authAfterRev2).not.toHaveProperty("acme-cloud");
		expect(authAfterRev2).not.toHaveProperty("magpie");
		const modelsAfterRev2 = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, unknown> };
		expect(modelsAfterRev2.providers).toEqual(originalModels.providers);
		expect(modelsAfterRev2.providers).not.toHaveProperty("acme-cloud");
		expect(env.daemon.models.readProviderSnapshotState()).toMatchObject({
			loaded: true,
			revision: 2,
			managedAuthIds: [],
			managedModelIds: [],
		});
	});
});
