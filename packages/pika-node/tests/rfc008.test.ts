/**
 * Comprehensive RFC-008 tests for `packages/pika-node`:
 * 1. Separate `conversations.json` persistence, `welcome.capabilities` ("conversation"),
 *    durable `sessionIndex` across `S0 -> S1 -> S2 -> S3`, and `agent.resume(S1)` preserving `agentId` + `workspaceId`
 * 2. Canonical `projectKey` (`repo:<normalized-url>` & `local:<nodeId>:<sha256_16(canonicalRoot)>`),
 *    collision-free local keys (`/work/client-a/api` vs `/work/client-b/api`), empty-dir `agent.spawn`,
 *    and remote-added `projectKey` upgrade without mutating historical session JSONLs
 * 3. Real headless `agent-host` Conversation tests:
 *    - `memory=true, web=false, mcp=false, browser=false` -> `memory_*` callable (`user` scope only) & coding/MCP tools absent
 *    - `web=true, mcp=false` -> `mcp__magpie_web_search__web_search`/`web_fetch` callable while user MCP & coding tools excluded
 *    - `mcp=true, web=false` -> user MCP tool callable while Magpie web search & coding tools excluded
 *    - `conversation.updateTools` persists, reflects on `AgentInfo`, and holds across hibernation re-hydration & daemon restart
 * 4. Descendant-aware hibernation & capacity eviction:
 *    - 33rd-host eviction regression (worker #1 idle with `activeDescendants > 0` NOT evicted; returns `busy_queued`)
 *    - Low-RAM eviction skips idle workers with `activeDescendants > 0`
 *    - Defensive worker `hibernate_declined` race guard keeps worker alive & returns `busy_queued`
 *    - Real `agent-host` idle hibernation timer refuses hibernation while background descendant runs
 * 5. Grandchild Stop regression & all 5 `agent.stopTask` target kinds (`worker`, `subagent`, `herder_launch`, `herder_run`, `council`):
 *    - Real headless `agent-host` + real `orchestration` extension: `agent.stopTask({ kind: "worker", workerId: childId })`
 *      aborts child AND grandchild while keeping sibling & root Agent alive and responsive
 *    - `dispatchHostStopTask` + daemon RPC routing for `worker`, `subagent`, `herder_launch`, `herder_run`, `council` via `OrchestrationHostBridge`
 * 6. Relay v2 `agent.upsert` / `agent.sync` / `agent.remove` / `workspace.sync` & managed-room safety
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import {
	createAgentHostContext,
	type OrchestrationHostBridge,
	type OrchestrationStopTarget,
} from "@pika/agent-modules/host-context";
import { generateIdentity } from "@pika/protocol/crypto";
import {
	isAgentStopTaskResult,
	isOrchestrationStateSnapshot,
	type AgentInfo,
	type AgentStopTaskResult,
	type ConversationTools,
	type OrchestrationStateSnapshot,
} from "@pika/protocol/protocol";
import {
	computeConversationAllowedTools,
	computeTotalActiveDescendants,
	CONVERSATION_EXCLUDED_BUILTIN_TOOLS,
	dispatchHostStopTask,
	resolveConversationModulePaths,
} from "../src/agent-host.ts";
import type { Daemon } from "../src/daemon.ts";
import { Link } from "../src/link.ts";
import {
	batchAgentSync,
	filterUnmanagedRooms,
	isManagedRoomName,
	parseWorkspaceSyncUpdates,
	RelayV2Client,
	sanitizeSessionUpsertFrame,
	toRelayAgentSyncEntry,
	toRelayCatalogEntries,
} from "../src/relay.ts";
import { canonicalizeProjectRoot, localProjectKey, repoProjectKey } from "../src/repository.ts";
import {
	connectDaemonPeer,
	createDaemonTestEnv,
	REAL_AGENT_WORKER as REAL_WORKER,
	tempHome,
	until,
	type DaemonTestEnv,
	type InnerClient,
} from "./support.ts";

interface TestEnv {
	home: DaemonTestEnv["home"];
	workspace: DaemonTestEnv["workspace"];
	daemon: Daemon;
	connect(role?: "admin" | "member", name?: string): { client: InnerClient; welcome: Record<string, unknown> };
	restart(overrides?: Partial<CreateEnvOptions>): Daemon;
	cleanup(): Promise<void>;
}

interface CreateEnvOptions {
	nodeId?: string | (() => string);
	maxHostWorkers?: number;
	idleHibernateMs?: number;
	memoryProvider?: () => { free: number; total: number };
	workerPath?: string;
	injectFauxProvider?: boolean;
	skipAgentModules?: boolean;
	serverUrl?: string;
	serverToken?: string;
	home?: DaemonTestEnv["home"];
	beforeDaemon?: (home: DaemonTestEnv["home"], workspace: DaemonTestEnv["workspace"]) => void;
	relayBridge?: NonNullable<ConstructorParameters<typeof Daemon>[0]["agentOptions"]>["relayBridge"];
}

const activeEnvs: TestEnv[] = [];
const activeServers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
	while (activeEnvs.length > 0) await activeEnvs.pop()!.cleanup();
	while (activeServers.length > 0) await activeServers.pop()!.close();
});

function createEnv(options: CreateEnvOptions = {}): TestEnv {
	const toOpts = (o: CreateEnvOptions) => {
		const { nodeId, serverUrl, serverToken, home, beforeDaemon, ...agentOptions } = o;
		return {
			nodeId: nodeId ?? "node-test-1",
			server: serverUrl ? { url: serverUrl, credential: serverToken ?? `pkn_${"a".repeat(43)}` } : null,
			...(home ? { home } : {}),
			...(beforeDaemon ? { beforeDaemon } : {}),
			agentOptions,
		};
	};
	const base = createDaemonTestEnv(toOpts(options));
	const env: TestEnv = {
		home: base.home,
		workspace: base.workspace,
		get daemon() {
			return base.daemon;
		},
		connect: (role, name) => base.connectPeer(role, name),
		restart: (overrides = {}) => base.restart(toOpts({ ...options, ...overrides })),
		cleanup: () => base.cleanup().catch(() => {}),
	};
	activeEnvs.push(env);
	return env;
}

const makeNoopRelayBridge = (
	onAgentUpsert: (rec: { agentId: string; projectKey?: string }) => void,
): NonNullable<CreateEnvOptions["relayBridge"]> => ({
	onConnect() {},
	onSend() {},
	onDisconnect() {},
	onHttp: async () => ({ ok: true, status: 200, data: {} }),
	onCatalogChanged() {},
	onAgentUpsert,
	onSessionArchived() {},
	onSessionDeleted() {},
});

function runGit(cwd: string, args: string[]): void {
	execFileSync("git", args, {
		cwd,
		stdio: "ignore",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Starts a loopback HTTP server and registers automatic cleanup. */
async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void): Promise<{
	server: Server;
	url: string;
	port: number;
}> {
	const server = createServer((req, res) => {
		void Promise.resolve(handler(req, res)).catch((err) => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: String(err) }));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	activeServers.push({
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	});
	return { server, url: `http://127.0.0.1:${port}`, port };
}

/** Minimal Streamable HTTP MCP JSON-RPC handler for real `createMcpExtension` tests. */
function makeMcpHttpHandler(options: {
	serverName: string;
	tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
	onCall: (name: string, args: Record<string, unknown>) => string;
	onRequest?: (method: string, path: string) => void;
}) {
	return async (req: IncomingMessage, res: ServerResponse) => {
		const urlPath = req.url ?? "/";
		if (req.method === "GET" && urlPath.startsWith("/v1/models")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "m1" }] }));
			return;
		}
		if (req.method === "DELETE") {
			res.writeHead(200);
			res.end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405);
			res.end();
			return;
		}
		const body = await readRequestBody(req);
		let rpc: { id?: string | number | null; method?: string; params?: Record<string, unknown> } = {};
		try {
			rpc = JSON.parse(body) as typeof rpc;
		} catch {
			res.writeHead(400);
			res.end();
			return;
		}
		options.onRequest?.(rpc.method ?? "", urlPath);

		if (rpc.method === "notifications/initialized" || rpc.id === undefined) {
			res.writeHead(202);
			res.end();
			return;
		}

		let result: unknown = {};
		if (rpc.method === "initialize") {
			result = {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: options.serverName, version: "1.0.0" },
			};
		} else if (rpc.method === "tools/list") {
			result = { tools: options.tools };
		} else if (rpc.method === "tools/call") {
			const params = (rpc.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
			const text = options.onCall(params.name ?? "", params.arguments ?? {});
			result = { content: [{ type: "text", text }], isError: false };
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
	};
}

/** Sends a prompt to a real `agent-host` worker and returns the assistant's text reply. */
async function promptAndCollectReply(
	client: InnerClient,
	agentId: string,
	message: string,
	timeoutMs = 25_000,
): Promise<string> {
	// Ensure client is attached so `agent.event` frames are delivered to `client.inbox`
	await client.request("agent.attach", { agentId });
	const beforeCount = client.inbox.messages.length;
	const waitDone = client.inbox.next(
		(m) => {
			if (m.type !== "agent.event" || m.agentId !== agentId) return false;
			const ev = m.event as Record<string, unknown>;
			return ev.type === "agent_end";
		},
		timeoutMs,
		`agent_end for ${message.slice(0, 60)}`,
	);
	await client.request("agent.command", {
		agentId,
		command: { type: "prompt", message },
	});
	await waitDone;
	const slice = client.inbox.messages.slice(beforeCount);
	const extractAssistantText = (raw: unknown): string => {
		const msg = raw as { role?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return "";
		return msg.content
			.filter((b) => b.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("");
	};
	// Extract the last assistant message text from message_end / agent_end events
	let lastText = "";
	for (const m of slice) {
		if (m.type !== "agent.event" || m.agentId !== agentId) continue;
		const ev = m.event as Record<string, unknown>;
		if (ev.type === "message_end") {
			const text = extractAssistantText(ev.message);
			if (text) lastText = text;
		}
		if (ev.type === "agent_end" && Array.isArray(ev.messages)) {
			for (const raw of ev.messages) {
				const text = extractAssistantText(raw);
				if (text) lastText = text;
			}
		}
	}
	return lastText;
}

describe("RFC-008: Persistence, sessionIndex, and conversation capability", () => {
	it("advertises conversation capability, separates conversations.json from agents.json, and resolves S0->S1->S2->S3 resume to original agentId", async () => {
		const env = createEnv({ nodeId: "node-persist-1" });
		const { client, welcome } = env.connect("admin");

		// 1. welcome.capabilities advertises "agent"
		expect(Array.isArray(welcome.capabilities)).toBe(true);
		expect(welcome.capabilities as string[]).toContain("agent");

		// 2. Spawn 1 coding Agent and 1 Conversation
		const { agent: coding } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Coding Root",
		});
		const { agent: conv } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "conversation" },
			name: "General Chat",
		});

		expect(coding.kind).toBe("agent");
		expect(coding.projectKey).toMatch(/^local:node-persist-1:[0-9a-f]{16}$/);
		expect(conv.kind).toBe("conversation");
		expect(conv.projectKey).toBeUndefined();
		expect(conv.projectName).toBeUndefined();
		expect(conv.projectRoot).toBeUndefined();
		expect(conv.workspaceId).toBeUndefined();
		expect(conv.conversationTools).toEqual({
			browser: false,
			mcp: false,
			memory: true,
			web: false,
		});

		// 3. Separate on-disk persistence: agents.json has ONLY coding Agent; conversations.json has ONLY Conversation
		const agentsDisk = JSON.parse(readFileSync(env.home.agents, "utf8")) as { agents: Array<Record<string, unknown>> };
		const convsDisk = JSON.parse(readFileSync(env.home.conversations, "utf8")) as {
			conversations: Array<Record<string, unknown>>;
		};
		expect(agentsDisk.agents.map((a) => a.agentId)).toEqual([coding.agentId]);
		expect(agentsDisk.agents[0]?.kind).toBe("agent");
		expect(convsDisk.conversations.map((c) => c.agentId)).toEqual([conv.agentId]);
		expect(convsDisk.conversations[0]?.kind).toBe("conversation");
		expect(convsDisk.conversations[0]?.projectKey).toBeUndefined();
		// Conversation session JSONL lives under $PIKA_NODE_HOME/conversations/<sessionId>/
		expect(String(convsDisk.conversations[0]?.sessionFile)).toContain(env.home.conversationsDir);
		expect(String(agentsDisk.agents[0]?.sessionFile)).toContain(env.home.agentSessions);

		// 4. Assign Workspace ID via authoritative workspace.sync and persist
		env.daemon.agents.applyWorkspaceSync([{ agentId: coding.agentId, workspaceId: "ws-alpha" }]);
		const listedAfterWs = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		const codingAfterWs = listedAfterWs.agents.find((a) => a.agentId === coding.agentId);
		expect(codingAfterWs?.workspaceId).toBe("ws-alpha");

		// 5. Rotate coding Agent through S0 -> S1 -> S2 -> S3 via worker rotation commands
		const s0 = coding.sessionId;
		const s1 = `rot-s1-${Date.now()}`;
		const s2 = `rot-s2-${Date.now()}`;
		const s3 = `rot-s3-${Date.now()}`;
		for (const nextId of [s1, s2, s3]) {
			await client.request("agent.command", {
				agentId: coding.agentId,
				command: { type: "prompt", message: `ROTATE_SESSION ${nextId}` },
			});
			await until(
				async () => {
					const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
					return agents.find((a) => a.agentId === coding.agentId)?.sessionId === nextId;
				},
				5_000,
				`rotation to ${nextId}`,
			);
		}

		// Also rotate Conversation C0 -> C1
		const c0 = conv.sessionId;
		const c1 = `conv-c1-${Date.now()}`;
		await client.request("agent.command", {
			agentId: conv.agentId,
			command: { type: "prompt", message: `ROTATE_SESSION ${c1}` },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === conv.agentId)?.sessionId === c1;
			},
			5_000,
			`conversation rotation to ${c1}`,
		);

		// Verify durable session-index.json maps all S0..S3 and C0..C1
		const indexDisk = JSON.parse(readFileSync(env.home.sessionIndex, "utf8")) as {
			entries: Record<string, { agentId: string; kind: string; sessionFile?: string }>;
		};
		for (const sid of [s0, s1, s2, s3]) {
			expect(indexDisk.entries[sid]?.agentId).toBe(coding.agentId);
			expect(indexDisk.entries[sid]?.kind).toBe("agent");
		}
		for (const sid of [c0, c1]) {
			expect(indexDisk.entries[sid]?.agentId).toBe(conv.agentId);
			expect(indexDisk.entries[sid]?.kind).toBe("conversation");
		}
		const agentsAfterRot = JSON.parse(readFileSync(env.home.agents, "utf8")) as {
			agents: Array<{ agentId: string; sessionIds: string[]; workspaceId?: string }>;
		};
		expect(agentsAfterRot.agents[0]?.sessionIds).toEqual([s0, s1, s2, s3]);
		expect(agentsAfterRot.agents[0]?.workspaceId).toBe("ws-alpha");

		// 6. Full Daemon restart, then call agent.resume({ sessionId: S1 })
		await env.daemon.shutdown();
		env.restart();
		const { client: client2 } = env.connect("admin");

		const resumed = await client2.request<{ agent: AgentInfo }>("agent.resume", { sessionId: s1 });
		expect(resumed.agent.agentId).toBe(coding.agentId);
		expect(resumed.agent.workspaceId).toBe("ws-alpha");
		expect(resumed.agent.sessionId).toBe(s1);
		const catalogAfterResume = env.daemon.agents.catalogRecords().find((r) => r.agentId === coding.agentId);
		expect(catalogAfterResume?.sessionIds).toEqual([s0, s1, s2, s3]);

		// Resuming Conversation C0 resolves original Conversation agentId & conversationTools
		const resumedConv = await client2.request<{ agent: AgentInfo }>("agent.resume", { sessionId: c0 });
		expect(resumedConv.agent.agentId).toBe(conv.agentId);
		expect(resumedConv.agent.kind).toBe("conversation");
		expect(resumedConv.agent.conversationTools).toEqual({
			browser: false,
			mcp: false,
			memory: true,
			web: false,
		});

		// No duplicate agents were allocated!
		const finalCatalog = await client2.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(finalCatalog.agents.map((a) => a.agentId).sort()).toEqual([coding.agentId, conv.agentId].sort());
	});
});

describe("RFC-008: Canonical projectKey derivation, empty-dir spawn, and remote upgrade", () => {
	it("matches Rust repo:/local: normalization and derives collision-free local keys + remote upgrade", async () => {
		// Unit parity with crates/pika-core/src/util.rs
		expect(repoProjectKey("git@github.com:Org/Repo.git")).toBe("repo:https://github.com/Org/Repo");
		expect(repoProjectKey("https://user:pass@GitHub.com/org/repo.git///")).toBe("repo:https://github.com/org/repo");
		expect(repoProjectKey("ssh://git@gitlab.com:2222/team/app.git/")).toBe("repo:https://gitlab.com/team/app");
		expect(canonicalizeProjectRoot("/work/client-a/api///")).toBe("/work/client-a/api");
		expect(canonicalizeProjectRoot("/")).toBe("/");
		expect(localProjectKey("node-1", "/work/client-a/api/")).toBe(localProjectKey("node-1", "/work/client-a/api"));
		expect(localProjectKey("node-1", "/work/client-a/api")).not.toBe(localProjectKey("node-1", "/work/client-b/api"));

		const upserts: Array<{ agentId: string; projectKey?: string }> = [];
		const env = createEnv({
			nodeId: "node-alpha",
			relayBridge: makeNoopRelayBridge((rec) => upserts.push({ agentId: rec.agentId, projectKey: rec.projectKey })),
		});
		const { client } = env.connect("admin");

		// Create two empty non-git directories with identical basename `api`
		const dirA = join(env.workspace.dir, "work", "client-a", "api");
		const dirB = join(env.workspace.dir, "work", "client-b", "api");
		const dirGit = join(env.workspace.dir, "work", "existing-repo");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		mkdirSync(dirGit, { recursive: true });
		runGit(dirGit, ["init"]);
		runGit(dirGit, ["remote", "add", "origin", "git@github.com:acme/widget.git"]);

		// Spawn coding Agents in empty non-git dirs + git repo
		const { agent: agentA } = await client.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: dirA }, name: "Client A" });
		const { agent: agentB } = await client.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: dirB }, name: "Client B" });
		const { agent: agentGit } = await client.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: dirGit }, name: "Widget" });

		const realA = realpathSync(dirA);
		const realB = realpathSync(dirB);
		expect(agentA.projectKey).toBe(localProjectKey("node-alpha", realA));
		expect(agentB.projectKey).toBe(localProjectKey("node-alpha", realB));
		expect(agentA.projectKey).not.toBe(agentB.projectKey);
		expect(agentA.projectName).toBe("api");
		expect(agentB.projectName).toBe("api");
		expect(agentA.projectRoot).toBe(realA);
		expect(agentB.projectRoot).toBe(realB);
		expect(agentGit.projectKey).toBe("repo:https://github.com/acme/widget");

		// Snapshot historical JSONL of agentA before adding a git remote
		const agentsBefore = JSON.parse(readFileSync(env.home.agents, "utf8")) as {
			agents: Array<{ agentId: string; sessionFile: string }>;
		};
		const sessionFileA = agentsBefore.agents.find((a) => a.agentId === agentA.agentId)!.sessionFile;
		expect(existsSync(sessionFileA)).toBe(true);
		const jsonlBefore = readFileSync(sessionFileA, "utf8");

		// Initialize git & add remote in client-a/api
		upserts.length = 0;
		runGit(dirA, ["init"]);
		runGit(dirA, ["remote", "add", "origin", "https://github.com/client-a/api.git"]);

		// Background checkout scanning (`reconcileCheckouts`) may observe the new remote before
		// this explicit refresh runs; calling `refreshProjectIdentity` guarantees the upgrade has
		// settled without racing on who flipped the key first.
		await env.daemon.agents.refreshProjectIdentity(agentA.agentId);

		// Verify live AgentInfo, persisted agents.json, agent.status broadcast, and Relay agent.upsert
		const statusEvt = await client.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agentA.agentId &&
				(m.agent as AgentInfo).projectKey === "repo:https://github.com/client-a/api",
			5_000,
			"upgraded projectKey agent.status",
		);
		expect((statusEvt.agent as AgentInfo).projectKey).toBe("repo:https://github.com/client-a/api");
		expect(upserts).toContainEqual({ agentId: agentA.agentId, projectKey: "repo:https://github.com/client-a/api" });

		// Historical JSONL untouched, Agent A upgraded, & Agent B still local
		expect(readFileSync(sessionFileA, "utf8")).toBe(jsonlBefore);
		const listed = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(listed.agents.find((a) => a.agentId === agentA.agentId)?.projectKey).toBe("repo:https://github.com/client-a/api");
		expect(listed.agents.find((a) => a.agentId === agentB.agentId)?.projectKey).toBe(agentB.projectKey);
	});
});

describe("RFC-008: Real headless agent-host Conversation allowlist, MCP scoping, and updateTools", () => {
	it("enforces pure Conversation tool allowlist helper invariants", () => {
		const { extensionPaths: modulesOff, skillPaths: skillsOff } = resolveConversationModulePaths({
			browser: false,
			mcp: false,
			memory: true,
			web: false,
		});
		expect(modulesOff.at(-1)).toMatch(/\/pika\/index\.ts$/);
		expect(modulesOff.some((p) => p.includes("agent-browser"))).toBe(false);
		expect(skillsOff.some((p) => p.includes("agent-browser"))).toBe(false);

		const { extensionPaths: modulesOn, skillPaths: skillsOn } = resolveConversationModulePaths({
			browser: true,
			mcp: false,
			memory: true,
			web: false,
		});
		expect(modulesOn.at(-1)).toMatch(/\/pika\/index\.ts$/);
		expect(modulesOn.some((p) => p.includes("agent-browser"))).toBe(true);
		expect(skillsOn.some((p) => p.includes("agent-browser"))).toBe(true);

		const allTools: Array<{ name: string; exposure?: string }> = [
			...CONVERSATION_EXCLUDED_BUILTIN_TOOLS.map((name) => ({ name })),
			{ name: "memory_read" },
			{ name: "memory_save" },
			{ name: "recall_sessions" },
			{ name: "agent_browser" },
			{ name: "mcp__magpie_web_search__web_search", exposure: "direct" },
			{ name: "mcp__magpie_web_search__web_fetch", exposure: "direct" },
			{ name: "mcp__user_calc__secret_calc", exposure: "direct" },
			{ name: "mcp__user_deferred__lazy_op", exposure: "deferred" },
			{ name: "tool_search" },
			{ name: "codemode" },
		];
		expect(computeConversationAllowedTools(allTools, { browser: false, mcp: false, memory: true, web: false })).toEqual([
			"memory_read",
			"memory_save",
			"recall_sessions",
		]);
		expect(computeConversationAllowedTools(allTools, { browser: false, mcp: false, memory: true, web: true })).toEqual([
			"memory_read",
			"memory_save",
			"recall_sessions",
			"mcp__magpie_web_search__web_search",
			"mcp__magpie_web_search__web_fetch",
		]);
		expect(computeConversationAllowedTools(allTools, { browser: false, mcp: true, memory: false, web: false })).toEqual([
			"mcp__user_calc__secret_calc",
			"tool_search",
		]);
		expect(computeConversationAllowedTools(allTools, { browser: true, mcp: false, memory: false, web: false })).toEqual([
			"agent_browser",
		]);
	});

	it("runs real headless agent-host Conversations proving memory-only, web-only MCP, user-only MCP, updateTools, and persistence across hibernation & restart", async () => {
		const memoryRequests: Array<{ method: string; url: string }> = [];
		const memoryServer = await startHttpServer(async (req, res) => {
			const url = req.url ?? "/";
			memoryRequests.push({ method: req.method ?? "GET", url });
			if (req.method === "GET" && url.startsWith("/api/node/agent/memory")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						index: "[n1] Prefers Rust — Language preference",
						archivalCount: 0,
						scopes: [{ kind: "user", label: "user" }],
						notes: [
							{
								id: "n1",
								scope: { kind: "user", label: "user" },
								category: "user",
								tier: "pinned",
								title: "Prefers Rust",
								hook: "Language preference",
								body: "User prefers concise Rust code over verbose boilerplate.",
								revision: 1,
								createdAt: "2026-01-01T00:00:00Z",
								updatedAt: "2026-01-01T00:00:00Z",
							},
						],
					}),
				);
				return;
			}
			// Accept trajectory / memory/used / other pika agent API writes cleanly
			await readRequestBody(req);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});

		let magpieRequests = 0;
		const magpieServer = await startHttpServer(
			makeMcpHttpHandler({
				serverName: "magpie-web-search",
				tools: [
					{
						name: "web_search",
						description: "Search the web via Magpie",
						inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
					},
					{
						name: "web_fetch",
						description: "Fetch a URL via Magpie",
						inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
					},
				],
				onRequest: () => {
					magpieRequests++;
				},
				onCall: (name, args) => `magpie-${name}-hit:${String(args.query ?? args.url ?? "")}`,
			}),
		);

		let userMcpRequests = 0;
		const userMcpServer = await startHttpServer(
			makeMcpHttpHandler({
				serverName: "user-calc",
				tools: [
					{
						name: "secret_calc",
						description: "User private MCP calculator",
						inputSchema: { type: "object", properties: { x: { type: "number" } } },
					},
				],
				onRequest: () => {
					userMcpRequests++;
				},
				onCall: (_name, args) => `user-mcp-result:${Number(args.x ?? 0) * 2}`,
			}),
		);

		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: false,
			idleHibernateMs: 60_000,
			serverUrl: memoryServer.url,
			serverToken: `pkn_${"b".repeat(43)}`,
		});

		// Configure Magpie auth (for `magpie-web-search`) AND a separate user MCP server in `$PIKA_NODE_HOME/agent/`
		mkdirSync(env.home.agentDir, { recursive: true });
		writeFileSync(
			join(env.home.agentDir, "auth.json"),
			JSON.stringify({
				magpie: {
					type: "api_key",
					key: "magpie-test-key",
					env: { MAGPIE_BASE_URL: magpieServer.url },
				},
			}),
		);
		writeFileSync(
			join(env.home.agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					user_calc: {
						url: `${userMcpServer.url}/mcp`,
						exposure: "direct",
					},
				},
			}),
		);

		const { client } = env.connect("admin");

		// 1. Default Conversation: memory=true, web=false, mcp=false, browser=false
		const { agent: conv } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "conversation" },
			name: "Real Conversation",
		});
		expect(conv.kind).toBe("conversation");
		expect(conv.conversationTools).toEqual({
			browser: false,
			mcp: false,
			memory: true,
			web: false,
		});

		const list1 = JSON.parse(await promptAndCollectReply(client, conv.agentId, "__FAUX_LIST_TOOLS__")) as {
			tools: string[];
		};
		expect(list1.tools).toContain("memory_read");
		expect(list1.tools).toContain("memory_save");
		for (const forbidden of [
			...CONVERSATION_EXCLUDED_BUILTIN_TOOLS,
			"agent_browser",
			"mcp__magpie_web_search__web_search",
			"mcp__magpie_web_search__web_fetch",
			"mcp__user_calc__secret_calc",
			"codemode",
			"tool_search",
		]) {
			expect(list1.tools).not.toContain(forbidden);
		}
		// Calling memory_read works end-to-end against mock memory server (user scope only)
		const memRead = JSON.parse(
			await promptAndCollectReply(client, conv.agentId, '__FAUX_CALL_TOOL__ memory_read {"scope":"user"}'),
		) as { toolName: string; isError: boolean; text: string };
		expect(memRead.toolName).toBe("memory_read");
		expect(memRead.isError).toBe(false);
		expect(memRead.text).toContain("Prefers Rust");

		// Project scope memory call is refused in Conversation mode
		const memProject = JSON.parse(
			await promptAndCollectReply(client, conv.agentId, '__FAUX_CALL_TOOL__ memory_read {"scope":"project"}'),
		) as { toolName: string; isError: boolean; text: string };
		expect(memProject.isError).toBe(true);
		expect(memProject.text.toLowerCase()).toContain("user");

		// Neither MCP server was touched while web=false, mcp=false
		expect(userMcpRequests).toBe(0);
		expect(magpieRequests).toBe(0);

		// 2. Toggle web=true, mcp=false -> Magpie web_search/web_fetch allowed, user MCP + coding tools excluded
		const updatedWeb = await client.request<{ agent: AgentInfo }>("conversation.updateTools", {
			agentId: conv.agentId,
			conversationTools: { browser: false, mcp: false, memory: true, web: true },
		});
		expect(updatedWeb.agent.conversationTools).toEqual({
			browser: false,
			mcp: false,
			memory: true,
			web: true,
		});

		const list2 = JSON.parse(await promptAndCollectReply(client, conv.agentId, "__FAUX_LIST_TOOLS__")) as {
			tools: string[];
		};
		expect(list2.tools).toContain("mcp__magpie_web_search__web_search");
		expect(list2.tools).toContain("mcp__magpie_web_search__web_fetch");
		expect(list2.tools).toContain("memory_read");
		for (const forbidden of [
			...CONVERSATION_EXCLUDED_BUILTIN_TOOLS,
			"mcp__user_calc__secret_calc",
			"codemode",
			"tool_search",
			"agent_browser",
		]) {
			expect(list2.tools).not.toContain(forbidden);
		}
		const webCall = JSON.parse(
			await promptAndCollectReply(
				client,
				conv.agentId,
				'__FAUX_CALL_TOOL__ mcp__magpie_web_search__web_search {"query":"rfc008"}',
			),
		) as { toolName: string; isError: boolean; text: string };
		expect(webCall.isError).toBe(false);
		expect(webCall.text).toContain("magpie-web_search-hit:rfc008");
		// User MCP server STILL never touched when mcp=false!
		expect(userMcpRequests).toBe(0);
		expect(magpieRequests).toBeGreaterThan(0);

		// 3. Toggle mcp=true, web=false, memory=false -> User MCP allowed, Magpie web_search + memory + coding excluded
		const updatedMcp = await client.request<{ agent: AgentInfo }>("conversation.updateTools", {
			agentId: conv.agentId,
			conversationTools: { browser: false, memory: false, web: false, mcp: true },
		});
		expect(updatedMcp.agent.conversationTools).toEqual({
			browser: false,
			mcp: true,
			memory: false,
			web: false,
		});

		const list3 = JSON.parse(await promptAndCollectReply(client, conv.agentId, "__FAUX_LIST_TOOLS__")) as {
			tools: string[];
		};
		expect(list3.tools).toContain("mcp__user_calc__secret_calc");
		for (const forbidden of [
			...CONVERSATION_EXCLUDED_BUILTIN_TOOLS,
			"mcp__magpie_web_search__web_search",
			"mcp__magpie_web_search__web_fetch",
			"memory_read",
			"memory_save",
			"codemode",
			"agent_browser",
		]) {
			expect(list3.tools).not.toContain(forbidden);
		}
		const mcpCall = JSON.parse(
			await promptAndCollectReply(client, conv.agentId, '__FAUX_CALL_TOOL__ mcp__user_calc__secret_calc {"x":21}'),
		) as { toolName: string; isError: boolean; text: string };
		expect(mcpCall.isError).toBe(false);
		expect(mcpCall.text).toContain("user-mcp-result:42");
		expect(userMcpRequests).toBeGreaterThan(0);

		// 4. Toggle back to { memory: true, web: true, mcp: false } and verify persistence across hibernation & full restart
		await client.request("conversation.updateTools", {
			agentId: conv.agentId,
			conversationTools: { browser: false, memory: true, web: true, mcp: false },
		});
		// Verify conversations.json persisted exact flags
		const savedConvs = JSON.parse(readFileSync(env.home.conversations, "utf8")) as {
			conversations: Array<{ agentId: string; conversationTools: ConversationTools }>;
		};
		expect(savedConvs.conversations.find((c) => c.agentId === conv.agentId)?.conversationTools).toEqual({
			browser: false,
			mcp: false,
			memory: true,
			web: true,
		});

		// Restart with a short idleHibernateMs to verify BOTH cold restart AND idle hibernation re-hydration
		await env.daemon.shutdown();
		env.restart({ idleHibernateMs: 500 });
		const { client: client2 } = env.connect("admin");

		// Cold restart catalog preserves conversationTools
		const listedAfterRestart = await client2.request<{ agents: AgentInfo[] }>("agent.list", {});
		const restartedConv = listedAfterRestart.agents.find((a) => a.agentId === conv.agentId);
		expect(restartedConv?.kind).toBe("conversation");
		expect(restartedConv?.runState).toBe("hibernated");
		expect(restartedConv?.conversationTools).toEqual({
			browser: false,
			mcp: false,
			memory: true,
			web: true,
		});

		// Re-hydrate after cold restart and verify exact active tools
		const listAfterRestart = JSON.parse(await promptAndCollectReply(client2, conv.agentId, "__FAUX_LIST_TOOLS__")) as {
			tools: string[];
		};
		expect(listAfterRestart.tools).toContain("memory_read");
		expect(listAfterRestart.tools).toContain("mcp__magpie_web_search__web_search");
		expect(listAfterRestart.tools).not.toContain("mcp__user_calc__secret_calc");
		expect(listAfterRestart.tools).not.toContain("bash");

		// Wait for idle hibernation -> then re-hydrate again and verify allowlist still holds
		await until(
			async () => {
				const { agents } = await client2.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === conv.agentId)?.runState === "hibernated";
			},
			10_000,
			"conversation idle hibernation",
		);
		const listAfterHibernate = JSON.parse(
			await promptAndCollectReply(client2, conv.agentId, "__FAUX_LIST_TOOLS__"),
		) as { tools: string[] };
		expect(listAfterHibernate.tools).toContain("memory_read");
		expect(listAfterHibernate.tools).toContain("mcp__magpie_web_search__web_search");
		expect(listAfterHibernate.tools).not.toContain("mcp__user_calc__secret_calc");
		expect(listAfterHibernate.tools).not.toContain("bash");
	}, 90_000);
});

describe("RFC-008: Descendant-aware hibernation & capacity eviction", () => {
	it("33rd-host eviction regression: never evicts an idle worker with activeDescendants > 0, returns busy_queued", async () => {
		const env = createEnv({ maxHostWorkers: 32 });
		const { client } = env.connect("admin");

		// Spawn 32 live workers (default maxHostWorkers = 32)
		const spawned: AgentInfo[] = [];
		for (let i = 0; i < 32; i++) {
			const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: env.workspace.dir },
				name: `Worker ${i + 1}`,
			});
			spawned.push(agent);
		}
		const worker1 = spawned[0]!;
		const worker1Pid = worker1.pid;
		expect(worker1Pid).toBeTypeOf("number");

		// Worker #1 stays root-idle (`runState: "idle"`) while holding `activeDescendants: 1`
		await client.request("agent.command", {
			agentId: worker1.agentId,
			command: { type: "prompt", message: "SET_DESCENDANTS 1" },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				const info = agents.find((a) => a.agentId === worker1.agentId);
				return info?.runState === "idle" && info?.activeDescendants === 1;
			},
			5_000,
			"worker1 idle with activeDescendants=1",
		);

		// Workers #2..#32 are actively running so ONLY worker #1 is root-idle
		await Promise.all(
			spawned.slice(1).map((a) =>
				client.request("agent.command", {
					agentId: a.agentId,
					command: { type: "prompt", message: "STAY_RUNNING" },
				}),
			),
		);
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return spawned.slice(1).every((a) => agents.find((x) => x.agentId === a.agentId)?.runState === "running");
			},
			5_000,
			"workers 2..32 running",
		);

		// Spawning the 33rd worker MUST NOT evict worker #1 and MUST return busy_queued
		const err33 = await client.requestError("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "Worker 33" });
		expect(err33.code).toBe("busy_queued");

		// Worker #1 is still live with the exact same PID and activeDescendants === 1
		const afterRefusal = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		const w1After = afterRefusal.agents.find((a) => a.agentId === worker1.agentId);
		expect(w1After?.runState).toBe("idle");
		expect(w1After?.pid).toBe(worker1Pid);
		expect(w1After?.activeDescendants).toBe(1);

		// Once worker #1's descendants finish (activeDescendants -> 0), 33rd spawn cleanly evicts worker #1
		await client.request("agent.command", {
			agentId: worker1.agentId,
			command: { type: "prompt", message: "SET_DESCENDANTS 0" },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === worker1.agentId)?.activeDescendants === 0;
			},
			5_000,
			"worker1 activeDescendants=0",
		);
		const { agent: worker33 } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Worker 33 Retry",
		});
		expect(worker33.runState).not.toBe("hibernated");
		expect(worker33.pid).toBeTypeOf("number");
		const afterEvict = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(afterEvict.agents.find((a) => a.agentId === worker1.agentId)?.runState).toBe("hibernated");
	}, 30_000);

	it("guards low-RAM eviction and handles defensive worker hibernate_declined without killing the worker", async () => {
		// Part A: Low-RAM eviction skips idle workers with activeDescendants > 0
		let lowRam = false;
		const envLowRam = createEnv({
			maxHostWorkers: 4,
			memoryProvider: () => ({ free: lowRam ? 50 * 1024 * 1024 : 4 * 1024 * 1024 * 1024, total: 16 * 1024 * 1024 * 1024 }),
		});
		const { client: c1 } = envLowRam.connect("admin");
		const { agent: a1 } = await c1.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: envLowRam.workspace.dir }, name: "LowRam-1" });
		await c1.request("agent.command", { agentId: a1.agentId, command: { type: "prompt", message: "SET_DESCENDANTS 2" } });
		await until(
			async () => {
				const { agents } = await c1.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === a1.agentId)?.activeDescendants === 2;
			},
			5_000,
			"LowRam-1 activeDescendants=2",
		);
		lowRam = true;
		const lowRamErr = await c1.requestError("agent.spawn", { profile: { kind: "coding", cwd: envLowRam.workspace.dir }, name: "LowRam-2" });
		expect(lowRamErr.code).toBe("busy_queued");
		const afterLowRam = await c1.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(afterLowRam.agents.find((a) => a.agentId === a1.agentId)?.pid).toBe(a1.pid);

		// Part B: Race where manager thinks activeDescendants===0, sends non-forced hibernate, worker replies hibernate_declined
		const envDecline = createEnv({ maxHostWorkers: 1 });
		const { client: c2 } = envDecline.connect("admin");
		const { agent: d1 } = await c2.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: envDecline.workspace.dir }, name: "Decline-1" });
		await c2.request("agent.command", {
			agentId: d1.agentId,
			command: { type: "prompt", message: "DECLINE_NEXT_HIBERNATE" },
		});
		await until(
			async () => {
				const { agents } = await c2.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === d1.agentId)?.runState === "idle";
			},
			5_000,
			"Decline-1 idle",
		);
		const declineErr = await c2.requestError("agent.spawn", { profile: { kind: "coding", cwd: envDecline.workspace.dir }, name: "Decline-2" });
		expect(declineErr.code).toBe("busy_queued");

		// Worker stayed alive (same PID) and manager learned activeDescendants >= 1 from hibernate_declined
		const afterDecline = await c2.request<{ agents: AgentInfo[] }>("agent.list", {});
		const d1After = afterDecline.agents.find((a) => a.agentId === d1.agentId);
		expect(d1After?.runState).toBe("idle");
		expect(d1After?.pid).toBe(d1.pid);
		expect((d1After?.activeDescendants ?? 0)).toBeGreaterThanOrEqual(1);
	});
});

describe("RFC-008: Grandchild Stop regression, idle timer guard, and typed agent.stopTask", () => {
	it("routes all 4 agent.stopTask targets via OrchestrationHostBridge and daemon RPC without double-counting activeDescendants", async () => {
		// Without an installed bridge, dispatchHostStopTask cleanly reports stopped: false for all 4 kinds.
		const host = createAgentHostContext();
		expect(await dispatchHostStopTask(host, { kind: "worker", workerId: "w-none" }, "s-1")).toEqual({
			stopped: false,
			scope: "worker",
		});
		expect(await dispatchHostStopTask(host, { kind: "herder_launch", runId: "hl-none" }, "s-1")).toEqual({
			stopped: false,
			scope: "herder_launch",
		});
		expect(await dispatchHostStopTask(host, { kind: "herder_run", runId: "hr-none" }, "s-1")).toEqual({
			stopped: false,
			scope: "herder_run",
		});
		expect(await dispatchHostStopTask(host, { kind: "council", councilId: "cn-none" }, "s-1")).toEqual({
			stopped: false,
			scope: "council",
		});

		const calls: Array<{ sessionId: string; target: OrchestrationStopTarget }> = [];
		let activeCount = 2;
		const bridge: OrchestrationHostBridge = {
			getSnapshot: () => undefined,
			subscribe: () => () => {},
			dispatchCommand: async () => ({ ok: true }),
			stopTarget: async (sessionId, target) => {
				calls.push({ sessionId, target });
				const id = target.workerId ?? target.runId ?? target.councilId ?? target.id ?? "";
				if (id === "already-done") {
					return { ok: true, stopped: false, alreadyStopped: true };
				}
				if (id === "missing-target") {
					return { ok: false, stopped: false, error: `Target "${id}" not found in session "${sessionId}".` };
				}
				if (target.kind === "worker") {
					return { ok: true, stopped: true, abortedIds: [id, `${id}-grandchild`] };
				}
				return { ok: true, stopped: true };
			},
			countActive: () => activeCount,
		};

		host.orchestrationBridge = bridge;
		try {
			const wRes = await dispatchHostStopTask(host, { kind: "worker", workerId: "w-1" }, "sess-1");
			expect(wRes).toEqual({ stopped: true, scope: "worker", abortedIds: ["w-1", "w-1-grandchild"] });
			expect(isAgentStopTaskResult(wRes)).toBe(true);

			const hlRes = await dispatchHostStopTask(host, { kind: "herder_launch", runId: "hl-7" }, "sess-1");
			expect(hlRes).toEqual({ stopped: true, scope: "herder_launch" });
			expect(isAgentStopTaskResult(hlRes)).toBe(true);

			const hrRes = await dispatchHostStopTask(host, { kind: "herder_run", runId: "hr-9" }, "sess-1");
			expect(hrRes).toEqual({ stopped: true, scope: "herder_run" });
			expect(isAgentStopTaskResult(hrRes)).toBe(true);

			const cnRes = await dispatchHostStopTask(host, { kind: "council", councilId: "cn-3" }, "sess-1");
			expect(cnRes).toEqual({ stopped: true, scope: "council" });
			expect(isAgentStopTaskResult(cnRes)).toBe(true);

			expect(calls).toHaveLength(4);
			expect(calls.every((c) => c.sessionId === "sess-1")).toBe(true);

			// alreadyStopped resolves cleanly as stopped: false without throwing.
			expect(await dispatchHostStopTask(host, { kind: "worker", workerId: "already-done" }, "sess-1")).toEqual({
				stopped: false,
				scope: "worker",
			});

			// ok: false surfaces bridge errors cleanly.
			await expect(dispatchHostStopTask(host, { kind: "worker", workerId: "missing-target" }, "sess-1")).rejects.toThrow(
				/not found/i,
			);

			// Descendant-aware hibernation guard uses max(activeDescendants, bridge.countActive()) + oneShot.
			expect(computeTotalActiveDescendants(host, "sess-1", 1)).toBe(3);
			const disposeContrib = host.activeDescendants.register("orchestration", () => 2);
			try {
				expect(computeTotalActiveDescendants(host, "sess-1", 1)).toBe(3); // no double-counting
				activeCount = 4;
				expect(computeTotalActiveDescendants(host, "sess-1", 1)).toBe(5);
			} finally {
				disposeContrib();
			}
		} finally {
			host.orchestrationBridge = undefined;
		}

		// Daemon RPC routing over IPC for all 4 targets + offline hibernated worker returns stopped: false without hydrating
		const env = createEnv({ idleHibernateMs: 60_000 });
		const { client } = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "Stop RPC" });

		const r0 = await client.request<{ response: { command: string; data: AgentStopTaskResult } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "orchestration", action: "stop", target: { kind: "worker", workerId: "w-x" } },
		});
		expect(r0.response.data).toMatchObject({ stopped: true, scope: "worker", abortedIds: ["w-x", "w-x-grandchild"] });

		const r2 = await client.request<{ response: { command: string; data: AgentStopTaskResult } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "orchestration", action: "stop", target: { kind: "herder_launch", runId: "hl-x" } },
		});
		expect(r2.response.data).toMatchObject({ stopped: true, scope: "herder_launch" });

		const r3 = await client.request<{ response: { command: string; data: AgentStopTaskResult } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "orchestration", action: "stop", target: { kind: "herder_run", runId: "hr-x" } },
		});
		expect(r3.response.data).toMatchObject({ stopped: true, scope: "herder_run" });

		const r4 = await client.request<{ response: { command: string; data: AgentStopTaskResult } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "orchestration", action: "stop", target: { kind: "council", councilId: "cn-x" } },
		});
		expect(r4.response.data).toMatchObject({ stopped: true, scope: "council" });

		// After restart (worker hibernated), orchestration stop does NOT hydrate the worker
		await env.daemon.shutdown();
		env.restart();
		const { client: c2 } = env.connect("admin");
		const offlineStop = await c2.request<{ response: { command: string; data: AgentStopTaskResult } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "orchestration", action: "stop", target: { kind: "worker", workerId: "w-x" } },
		});
		expect(offlineStop.response.data).toMatchObject({ stopped: false, scope: "worker" });
		const listAfter = await c2.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(listAfter.agents.find((a) => a.agentId === agent.agentId)?.runState).toBe("hibernated");
	});

	it("real headless agent-host Grandchild Stop regression, live orchestration_state, worker_steer/worker_stop, and idle hibernation guard", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: false,
			idleHibernateMs: 600,
		});

		// Place a minimal nested-capable custom worker role in `$PIKA_NODE_HOME/agent/agents/test-nested.md`
		// so the worker inherits `ctx.model` (`pika-host-faux/test`) and receives the nested `worker` tool.
		const agentsDir = join(env.home.agentDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "test-nested.md"),
			[
				"---",
				"name: test-nested",
				"description: Fast nested test worker",
				"allowed_subroles: test-nested",
				"---",
				"You are a fast nested test worker.",
				"",
			].join("\n"),
		);

		const { client } = env.connect("admin");
		const { agent: root } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Grandchild Root",
		});
		const rootPid = root.pid;
		expect(rootPid).toBeTypeOf("number");
		await client.request("agent.attach", { agentId: root.agentId });

		// 1. Spawn sibling background worker (sleeps 25s)
		const siblingReply = await promptAndCollectReply(
			client,
			root.agentId,
			`__FAUX_CALL_TOOL__ worker ${JSON.stringify({
				action: "spawn",
				role: "test-nested",
				prompt: "__FAUX_SLEEP__ 25000",
				description: "sibling background task",
				background: true,
			})}`,
		);
		const siblingParsed = JSON.parse(siblingReply) as { isError: boolean; text: string };
		expect(siblingParsed.isError).toBe(false);
		const siblingId = /Worker ID:\s*([^\s]+)/.exec(siblingParsed.text)?.[1];
		expect(siblingId).toBeTruthy();

		// 2. Spawn child background worker that spawns a nested grandchild worker (grandchild sleeps 25s while child awaits it)
		const childPrompt = `__FAUX_CALL_TOOL__ worker ${JSON.stringify({
			action: "spawn",
			role: "test-nested",
			prompt: "__FAUX_SLEEP__ 25000",
			description: "grandchild nested task",
		})} __FAUX_THEN_SLEEP__ 25000`;
		const childReply = await promptAndCollectReply(
			client,
			root.agentId,
			`__FAUX_CALL_TOOL__ worker ${JSON.stringify({
				action: "spawn",
				role: "test-nested",
				prompt: childPrompt,
				description: "child background task",
				background: true,
			})}`,
		);
		const childParsed = JSON.parse(childReply) as { isError: boolean; text: string };
		expect(childParsed.isError).toBe(false);
		const childId = /Worker ID:\s*([^\s]+)/.exec(childParsed.text)?.[1];
		expect(childId).toBeTruthy();
		expect(childId).not.toBe(siblingId);

		// Wait until root is root-idle AND has all 3 live descendants (sibling + child + grandchild)
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				const info = agents.find((a) => a.agentId === root.agentId);
				return info?.runState === "idle" && (info?.activeDescendants ?? 0) >= 3;
			},
			15_000,
			"root idle with sibling + child + grandchild activeDescendants >= 3",
		);

		// Verify canonical `orchestration_state` emitted with all 3 active workers and ZERO legacy UI events.
		const latestSnapshot = [...client.inbox.messages]
			.reverse()
			.find(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === root.agentId &&
					(m.event as { type?: string }).type === "orchestration_state",
			);
		expect(latestSnapshot).toBeDefined();
		const snap = (latestSnapshot!.event as { snapshot: OrchestrationStateSnapshot }).snapshot;
		expect(isOrchestrationStateSnapshot(snap)).toBe(true);
		expect(snap.workers.some((w) => w.id === siblingId && w.status === "running")).toBe(true);
		expect(snap.workers.some((w) => w.id === childId && w.status === "running")).toBe(true);
		expect(snap.workers.some((w) => w.parentId === childId && w.status === "running")).toBe(true);

		const legacyEvents = client.inbox.messages.filter((m) => {
			if (m.type !== "agent.event" || m.agentId !== root.agentId) return false;
			const t = (m.event as { type?: string }).type;
			return t === "subagents_telemetry" || t === "herder_run" || t === "council_state" || t === "swarm_board";
		});
		expect(legacyEvents).toEqual([]);

		// Idle hibernation timer guard: wait > 1.5x idleHibernateMs (600ms) while root is idle with descendants -> MUST stay live!
		await new Promise((r) => setTimeout(r, 950));
		const midList = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		const midRoot = midList.agents.find((a) => a.agentId === root.agentId);
		expect(midRoot?.runState).toBe("idle");
		expect(midRoot?.pid).toBe(rootPid);
		expect(midRoot?.activeDescendants ?? 0).toBeGreaterThanOrEqual(3);

		// 3. Call agent.command orchestration stop targeting ONLY childId with kind: "worker" -> MUST stop childId AND its grandchild, keeping sibling & root alive!
		const stopReply = await client.request<{ response: { command: string; data: AgentStopTaskResult } }>("agent.command", {
			agentId: root.agentId,
			command: { type: "orchestration", action: "stop", target: { kind: "worker", workerId: childId! } },
		});
		const stopRes = stopReply.response.data;
		expect(stopRes.stopped).toBe(true);
		expect(stopRes.scope).toBe("worker");
		expect(stopRes.abortedIds).toContain(childId);
		// Must include the grandchild ID as well (at least 2 IDs aborted) and NEVER siblingId
		expect(stopRes.abortedIds?.length ?? 0).toBeGreaterThanOrEqual(2);
		expect(stopRes.abortedIds).not.toContain(siblingId);

		// activeDescendants drops down to 1 (only sibling still running)
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				const info = agents.find((a) => a.agentId === root.agentId);
				return info?.activeDescendants === 1;
			},
			10_000,
			"activeDescendants drops to 1 (sibling alive)",
		);

		// 4. Typed orchestration `worker_steer` redirects the still-running sibling worker cleanly.
		const steerReply = await client.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: root.agentId,
			command: { type: "orchestration", action: "worker_steer", workerId: siblingId!, message: "focus on verification" },
		});
		expect(steerReply.response.command).toBe("orchestration");
		expect(steerReply.response.data?.action).toBe("worker_steer");

		// Root Agent is still alive (same PID) and responds cleanly to a normal prompt
		const followUp = await promptAndCollectReply(client, root.agentId, "ping after subtree stop");
		expect(followUp).toContain("faux reply");

		// 5. Stop remaining sibling via typed `worker_stop` -> activeDescendants drops to 0 -> idle hibernation timer cleanly hibernates root!
		const stoppedSnapshotWait = client.inbox.next(
			(m) => {
				if (m.type !== "agent.event" || m.agentId !== root.agentId) return false;
				const ev = m.event as { type?: string; snapshot?: OrchestrationStateSnapshot };
				return (
					ev.type === "orchestration_state" &&
					Boolean(ev.snapshot?.workers.some((w) => w.id === siblingId && w.status === "stopped"))
				);
			},
			10_000,
			"orchestration_state showing sibling stopped",
		);
		const stopSibling = await client.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: root.agentId,
			command: { type: "orchestration", action: "worker_stop", workerId: siblingId! },
		});
		expect(stopSibling.response.command).toBe("orchestration");
		expect(stopSibling.response.data?.action).toBe("worker_stop");
		await stoppedSnapshotWait;

		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === root.agentId)?.runState === "hibernated";
			},
			10_000,
			"root hibernates after all descendants stopped",
		);
	}, 90_000);
});

describe("RFC-008: Relay v2 agent.upsert / agent.sync / agent.remove / workspace.sync & managed-room safety", () => {
	it("sanitizes managed ws-*/proj-* rooms and excludes Conversations from session.upsert", () => {
		expect(isManagedRoomName("#ws-alpha")).toBe(true);
		expect(isManagedRoomName("ws-alpha")).toBe(true);
		expect(isManagedRoomName("#proj-abc123")).toBe(true);
		expect(isManagedRoomName("PROJ-XYZ")).toBe(true);
		expect(isManagedRoomName("#ops")).toBe(false);
		expect(isManagedRoomName("general")).toBe(false);

		expect(filterUnmanagedRooms(["#ws-1", "ws-2", "#proj-a", "proj-b", "#ops", "dev"])).toEqual(["#ops", "dev"]);
		expect(filterUnmanagedRooms(["#ws-1", "#proj-a"])).toBeUndefined();

		const sanitized = sanitizeSessionUpsertFrame({
			type: "session.upsert",
			sessions: [
				{ sessionId: "s1", rooms: ["#ws-1", "proj-2", "#ops"] },
				{ sessionId: "s2", rooms: ["#ws-only"] },
			],
		});
		expect(sanitized).toEqual({
			type: "session.upsert",
			sessions: [
				{ sessionId: "s1", rooms: ["#ops"] },
				{ sessionId: "s2" },
			],
		});

		const codingRec = {
			agentId: "a1",
			sessionId: "s2",
			rootSessionId: "s1",
			sessionIds: ["s1", "s2"],
			kind: "agent" as const,
			cwd: "/tmp/app",
			realCwd: "/tmp/app",
			projectKey: "local:node-1:0123456789abcdef",
			projectName: "app",
			projectRoot: "/tmp/app",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			createdAt: 1,
			updatedAt: 2,
			runState: "idle" as const,
		};
		const convRec = {
			...codingRec,
			agentId: "c1",
			sessionId: "cs1",
			rootSessionId: "cs1",
			sessionIds: ["cs1"],
			kind: "conversation" as const,
			projectKey: undefined,
			projectName: undefined,
			projectRoot: undefined,
		};
		expect(toRelayCatalogEntries([codingRec, convRec]).map((e) => e.sessionId)).toEqual(["s2"]);
		const syncEntry = toRelayAgentSyncEntry(codingRec);
		expect(syncEntry).toMatchObject({
			agentId: "a1",
			currentSessionId: "s2",
			sessionIds: ["s1", "s2"],
			kind: "agent",
			projectKey: "local:node-1:0123456789abcdef",
			projectName: "app",
			projectRoot: "/tmp/app",
			cwd: "/tmp/app",
			archived: false,
		});
		const convEntry = toRelayAgentSyncEntry(convRec);
		expect(convEntry.kind).toBe("conversation");
		expect(convEntry.projectKey).toBeUndefined();
		expect(convEntry.cwd).toBeUndefined();
		expect(batchAgentSync([syncEntry, convEntry])).toHaveLength(1);
		expect(
			parseWorkspaceSyncUpdates({
				type: "agent.upsert.ok",
				agentId: "a1",
				workspaceId: "ws-1",
				rooms: ["#ws-1"],
				assignments: [{ agentId: "a1", workspaceId: "ws-1", rooms: ["#ws-1"] }],
			}),
		).toEqual([{ agentId: "a1", workspaceId: "ws-1", rooms: ["#ws-1"] }]);
	});

	it("emits agent.upsert, agent.remove, reconnect agent.sync, strips managed rooms on send, and applies workspace.sync", async () => {
		const received: Array<Record<string, unknown>> = [];
		const sockets = new Set<WsSocket>();
		const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/api/node/ws" });
		await new Promise<void>((resolve) => wss.once("listening", resolve));
		const wsPort = (wss.address() as AddressInfo).port;
		activeServers.push({
			close: () =>
				new Promise<void>((resolve) => {
					for (const s of sockets) s.terminate();
					wss.close(() => resolve());
				}),
		});
		wss.on("connection", (ws) => {
			sockets.add(ws);
			ws.on("close", () => sockets.delete(ws));
			ws.on("message", (data) => {
				const parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
				received.push(parsed);
				if (parsed.type === "hello") {
					ws.send(
						JSON.stringify({
							type: "welcome",
							node: "node-relay-1",
							nodeName: "relay-test-node",
							serverVersion: "test",
							transportVersion: 2,
							limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 64 },
						}),
					);
				} else if (parsed.type === "agent.upsert") {
					ws.send(
						JSON.stringify({
							type: "agent.upsert.ok",
							agentId: parsed.agentId,
							workspaceId: null,
							rooms: [],
							assignments: [{ agentId: parsed.agentId, workspaceId: null, rooms: [] }],
						}),
					);
				}
			});
		});

		const serverUrl = `http://127.0.0.1:${wsPort}`;
		const home = tempHome();
		let daemonRef: Daemon | undefined;
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => ({ url: serverUrl, credential: `pkn_${"r".repeat(43)}` }),
			getCatalog: () => daemonRef?.agents.catalogRecords() ?? [],
			deliverMessage: async () => {},
			onWorkspaceSync: (updates) => daemonRef?.agents.applyWorkspaceSync(updates),
		});
		const bridge = relay.createWorkerBridge();
		const env = createEnv({
			home,
			nodeId: "node-relay-1",
			serverUrl,
			serverToken: `pkn_${"r".repeat(43)}`,
			relayBridge: bridge,
		});
		const { workspace, daemon } = env;
		daemonRef = daemon;
		const link = new Link({
			paths: home,
			daemon,
			identity: await generateIdentity(),
			log: () => {},
			relay,
		});
		activeServers.push({
			close: async () => {
				link.stop();
				relay.stop();
				home.cleanup();
			},
		});

		const { client } = connectDaemonPeer(daemon, {
			name: "relay-peer",
			channelId: "ch-relay",
			fingerprint: "f".repeat(64),
			role: "admin",
			validate: false,
		});

		link.start();
		await until(() => relay.online && received.some((f) => f.type === "agent.sync"), 5_000, "initial agent.sync");
		expect(received.find((f) => f.type === "agent.sync")).toMatchObject({ type: "agent.sync", pruneMissing: true });

		// 1. Spawn coding Agent + Conversation -> agent.upsert emitted for both; session.upsert excludes Conversation
		const projDir = join(workspace.dir, "relay-proj");
		mkdirSync(projDir, { recursive: true });
		const { agent: coding } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: projDir },
			name: "Relay Coder",
		});
		const { agent: conv } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "conversation" },
			name: "Relay Conv",
		});
		await until(
			() =>
				received.some((f) => f.type === "agent.upsert" && f.agentId === coding.agentId) &&
				received.some((f) => f.type === "agent.upsert" && f.agentId === conv.agentId),
			5_000,
			"agent.upsert on spawn",
		);
		const upsertCoding = received.find((f) => f.type === "agent.upsert" && f.agentId === coding.agentId)!;
		expect(upsertCoding.kind).toBe("agent");
		expect(upsertCoding.projectKey).toMatch(/^local:node-relay-1:[0-9a-f]{16}$/);
		expect(upsertCoding.sessionIds).toEqual([coding.sessionId]);

		const upsertConv = received.find((f) => f.type === "agent.upsert" && f.agentId === conv.agentId)!;
		expect(upsertConv.kind).toBe("conversation");
		expect(upsertConv.projectKey).toBeUndefined();

		// 2. Session rotation emits agent.upsert with full sessionIds[]
		const rotId = `rel-rot-${Date.now()}`;
		await client.request("agent.command", {
			agentId: coding.agentId,
			command: { type: "prompt", message: `ROTATE_SESSION ${rotId}` },
		});
		await until(
			() =>
				received.some(
					(f) =>
						f.type === "agent.upsert" &&
						f.agentId === coding.agentId &&
						f.currentSessionId === rotId &&
						Array.isArray(f.sessionIds) &&
						(f.sessionIds as string[]).includes(coding.sessionId) &&
						(f.sessionIds as string[]).includes(rotId),
				),
			5_000,
			"agent.upsert on rotation",
		);

		// 3. Archive / unarchive emits agent.upsert
		await client.request("agent.archive", { agentId: coding.agentId, archived: true });
		await until(
			() => received.some((f) => f.type === "agent.upsert" && f.agentId === coding.agentId && f.archived === true),
			5_000,
			"agent.upsert archived=true",
		);
		await client.request("agent.archive", { agentId: coding.agentId, archived: false });
		await until(
			() =>
				received.some(
					(f) =>
						f.type === "agent.upsert" &&
						f.agentId === coding.agentId &&
						f.archived === false &&
						f.currentSessionId === rotId,
				),
			5_000,
			"agent.upsert archived=false",
		);

		// 4. Remote-added projectKey change emits agent.upsert with upgraded repo:... key
		runGit(projDir, ["init"]);
		runGit(projDir, ["remote", "add", "origin", "https://github.com/acme/relay-proj.git"]);
		await daemon.agents.refreshProjectIdentity(coding.agentId);
		await until(
			() =>
				received.some(
					(f) =>
						f.type === "agent.upsert" &&
						f.agentId === coding.agentId &&
						f.projectKey === "repo:https://github.com/acme/relay-proj",
				),
			5_000,
			"agent.upsert upgraded projectKey",
		);

		// 5. Server pushes workspace.sync -> updates agents.json read-through cache & broadcasts agent.status
		const wsConn = [...sockets][0]!;
		wsConn.send(
			JSON.stringify({
				type: "workspace.sync",
				agentId: coding.agentId,
				workspaceId: "ws-team-9",
				rooms: ["#ws-team-9", "#proj-abc"],
			}),
		);
		const wsBroadcast = await client.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === coding.agentId &&
				(m.agent as AgentInfo).workspaceId === "ws-team-9",
			5_000,
			"workspace.sync agent.status broadcast",
		);
		expect((wsBroadcast.agent as AgentInfo).workspaceId).toBe("ws-team-9");
		const persistedAgents = JSON.parse(readFileSync(home.agents, "utf8")) as {
			agents: Array<{ agentId: string; workspaceId?: string }>;
		};
		expect(persistedAgents.agents.find((a) => a.agentId === coding.agentId)?.workspaceId).toBe("ws-team-9");

		// 6. Managed-room safety: worker sending session.upsert.rooms with ws-*/proj-* has managed rooms stripped
		bridge.onConnect(coding.agentId, rotId, "h-managed", {}, () => {}, () => {});
		bridge.onSend("h-managed", {
			type: "session.upsert",
			sessions: [{ sessionId: rotId, rooms: ["#ws-team-9", "proj-abc", "#ops"] }],
		});
		await until(
			() =>
				received.some(
					(f) =>
						f.type === "session.upsert" &&
						Array.isArray(f.sessions) &&
						(f.sessions as Array<Record<string, unknown>>).some(
							(s) => s.sessionId === rotId && Array.isArray(s.rooms) && (s.rooms as string[]).includes("#ops"),
						),
				),
			5_000,
			"sanitized session.upsert",
		);
		const sentUpsert = received.find(
			(f) =>
				f.type === "session.upsert" &&
				Array.isArray(f.sessions) &&
				(f.sessions as Array<Record<string, unknown>>).some((s) => s.sessionId === rotId && Array.isArray(s.rooms)),
		)!;
		const sentRooms = ((sentUpsert.sessions as Array<{ rooms?: string[] }>)[0]?.rooms ?? []);
		expect(sentRooms).toEqual(["#ops"]);

		// 7. Reconnect emits full agent.sync (and session.upsert excludes Conversations)
		const syncCountBefore = received.filter((f) => f.type === "agent.sync").length;
		wsConn.close(1012, "server restart");
		await until(
			() => received.filter((f) => f.type === "agent.sync").length > syncCountBefore,
			5_000,
			"reconnect agent.sync",
		);
		const lastSync = [...received].reverse().find((f) => f.type === "agent.sync")!;
		const syncedAgents = lastSync.agents as Array<{ agentId: string; kind: string; sessionIds: string[] }>;
		expect(syncedAgents.find((a) => a.agentId === coding.agentId)?.sessionIds).toEqual([coding.sessionId, rotId]);
		expect(syncedAgents.find((a) => a.agentId === conv.agentId)?.kind).toBe("conversation");

		const lastSessionUpsert = [...received].reverse().find((f) => f.type === "session.upsert")!;
		const upsertedSessions = lastSessionUpsert.sessions as Array<{ sessionId: string }>;
		expect(upsertedSessions.some((s) => s.sessionId === conv.sessionId)).toBe(false);

		// 8. agent.delete emits agent.remove
		await client.request("agent.delete", { sessionId: conv.sessionId });
		await until(
			() => received.some((f) => f.type === "agent.remove" && f.agentId === conv.agentId),
			5_000,
			"agent.remove on delete",
		);
	}, 30_000);
});

describe("RFC-008: Review regressions (offline/online projectKey, deferred busy updateTools recycle, clean-eviction exit race)", () => {
	it("upgrades legacy/offline local:local: projectKeys when nodeId comes online and preserves real local:<nodeId> across offline resume", async () => {
		const localSid = "legacy-local-s1";
		const gitSid = "legacy-git-s1";
		let realLocalDir = "";
		let realGitDir = "";
		let currentNodeId = "local";
		const upserts: Array<{ agentId: string; projectKey?: string }> = [];

		const base = createDaemonTestEnv({
			server: null,
			beforeDaemon: (home, workspace) => {
				const localOnlyDir = join(workspace.dir, "offline-folder");
				const gitRepoDir = join(workspace.dir, "legacy-git-repo");
				mkdirSync(localOnlyDir, { recursive: true });
				mkdirSync(gitRepoDir, { recursive: true });
				runGit(gitRepoDir, ["init"]);
				runGit(gitRepoDir, ["remote", "add", "origin", "https://github.com/acme/legacy-repo.git"]);

				const localFile = join(home.agentSessions, `${localSid}.jsonl`);
				const gitFile = join(home.agentSessions, `${gitSid}.jsonl`);
				realLocalDir = realpathSync(localOnlyDir);
				realGitDir = realpathSync(gitRepoDir);
				writeFileSync(
					localFile,
					`${JSON.stringify({ type: "session", version: 3, id: localSid, timestamp: new Date().toISOString(), cwd: realLocalDir })}\n`,
				);
				writeFileSync(
					gitFile,
					`${JSON.stringify({ type: "session", version: 3, id: gitSid, timestamp: new Date().toISOString(), cwd: realGitDir })}\n`,
				);

				// Offline-first agents.json seeded with `local:local:<hash>` projectKeys before link comes online
				const baseRec = { archived: false, pinned: false, generation: 1, leafId: null, createdAt: 1, updatedAt: 1, runState: "hibernated" };
				writeFileSync(
					home.agents,
					JSON.stringify({
						version: 1,
						agents: [
							{
								...baseRec,
								agentId: "alegacy000000001",
								sessionId: localSid,
								rootSessionId: localSid,
								cwd: realLocalDir,
								realCwd: realLocalDir,
								sessionFile: localFile,
								projectKey: localProjectKey("local", realLocalDir),
								projectName: "offline-only",
								projectRoot: realLocalDir,
							},
							{
								...baseRec,
								agentId: "alegacy000000002",
								sessionId: gitSid,
								rootSessionId: gitSid,
								cwd: realGitDir,
								realCwd: realGitDir,
								sessionFile: gitFile,
								projectKey: localProjectKey("local", realGitDir),
								projectName: "git-proj",
								projectRoot: realGitDir,
							},
						],
					}),
				);
			},
			nodeId: () => currentNodeId,
			agentOptions: {
				relayBridge: makeNoopRelayBridge((rec) => upserts.push({ agentId: rec.agentId, projectKey: rec.projectKey })),
			},
		});
		const { home, daemon } = base;
		activeServers.push({ close: () => base.cleanup() });
		const { client } = connectDaemonPeer(daemon, { name: "p1", channelId: "ch-1", fingerprint: "a".repeat(64), role: "admin", validate: false });

		// Initially loaded offline: fallback local:local:<hash>
		const initialList = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(initialList.agents.find((a) => a.agentId === "alegacy000000001")?.projectKey).toMatch(/^local:local:[0-9a-f]{16}$/);
		expect(initialList.agents.find((a) => a.agentId === "alegacy000000002")?.projectKey).toMatch(/^local:local:[0-9a-f]{16}$/);

		// Link comes online with real nodeId -> refreshProjectIdentity upgrades BOTH agents
		currentNodeId = "node-real-99";
		const changed = await daemon.agents.refreshProjectIdentity();
		expect(changed).toBe(true);

		const expectedRealLocalKey = localProjectKey("node-real-99", realLocalDir);
		const expectedGitKey = "repo:https://github.com/acme/legacy-repo";
		const onlineList = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(onlineList.agents.find((a) => a.agentId === "alegacy000000001")?.projectKey).toBe(expectedRealLocalKey);
		expect(onlineList.agents.find((a) => a.agentId === "alegacy000000002")?.projectKey).toBe(expectedGitKey);
		expect(upserts).toContainEqual({ agentId: "alegacy000000001", projectKey: expectedRealLocalKey });
		expect(upserts).toContainEqual({ agentId: "alegacy000000002", projectKey: expectedGitKey });

		// Go back offline (`nodeId === "local"`) and call agent.resume on the remote-less agent -> MUST preserve real nodeId key!
		currentNodeId = "local";
		const resumed = await client.request<{ agent: AgentInfo }>("agent.resume", { sessionId: localSid });
		expect(resumed.agent.agentId).toBe("alegacy000000001");
		expect(resumed.agent.projectKey).toBe(expectedRealLocalKey);
		const persisted = JSON.parse(readFileSync(home.agents, "utf8")) as {
			agents: Array<{ agentId: string; projectKey: string }>;
		};
		expect(persisted.agents.find((a) => a.agentId === "alegacy000000001")?.projectKey).toBe(expectedRealLocalKey);
	});

	it("defers conversation.updateTools recycle while worker is busy, cancels if toggled back, and broadcasts agent.status on busy_queued", async () => {
		let lowRam = false;
		const env = createEnv({
			maxHostWorkers: 4,
			memoryProvider: () => ({
				free: lowRam ? 50 * 1024 * 1024 : 4 * 1024 * 1024 * 1024,
				total: 16 * 1024 * 1024 * 1024,
			}),
		});
		const { client } = env.connect("admin");

		const { agent: conv } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "conversation" },
			name: "Deferred Recycle Conv",
		});
		const initialPid = conv.pid;
		expect(initialPid).toBeTypeOf("number");

		// 1. Put worker in busy `running` state and toggle `web: true` -> MUST NOT recycle mid-turn
		await client.request("agent.command", {
			agentId: conv.agentId,
			command: { type: "prompt", message: "STAY_RUNNING" },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === conv.agentId)?.runState === "running";
			},
			5_000,
			"conv running",
		);

		const busyUpdate = await client.request<{ agent: AgentInfo }>("conversation.updateTools", {
			agentId: conv.agentId,
			conversationTools: { browser: false, mcp: false, memory: true, web: true },
		});
		expect(busyUpdate.agent.conversationTools?.web).toBe(true);
		expect(busyUpdate.agent.pid).toBe(initialPid);

		// 2. Abort busy turn -> returns to idle -> deferred recycle AUTOMATICALLY recycles worker to a new PID with `web: true`
		await client.request("agent.command", {
			agentId: conv.agentId,
			command: { type: "abort" },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				const info = agents.find((a) => a.agentId === conv.agentId);
				return info?.runState === "idle" && typeof info.pid === "number" && info.pid !== initialPid;
			},
			5_000,
			"deferred recycle to new PID after settle",
		);
		const afterRecycleList = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		const recycledPid = afterRecycleList.agents.find((a) => a.agentId === conv.agentId)!.pid!;
		expect(recycledPid).not.toBe(initialPid);

		const stateReply = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: conv.agentId,
			command: { type: "prompt", message: "CHECK_CONVERSATION_STATE" },
		});
		expect(stateReply.response.data?.hostConfigConversationTools).toEqual({
			browser: false,
			mcp: false,
			memory: true,
			web: true,
		});

		// 3. Toggle `mcp: true` then back to `mcp: false` while busy -> clears pendingRecycle so settle does NOT recycle
		await client.request("agent.command", {
			agentId: conv.agentId,
			command: { type: "prompt", message: "STAY_RUNNING" },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === conv.agentId)?.runState === "running";
			},
			5_000,
			"conv running again",
		);
		await client.request("conversation.updateTools", {
			agentId: conv.agentId,
			conversationTools: { browser: false, mcp: true, memory: true, web: true },
		});
		await client.request("conversation.updateTools", {
			agentId: conv.agentId,
			conversationTools: { browser: false, mcp: false, memory: true, web: true },
		});
		await client.request("agent.command", {
			agentId: conv.agentId,
			command: { type: "abort" },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((a) => a.agentId === conv.agentId)?.runState === "idle";
			},
			5_000,
			"conv idle without recycle",
		);
		await new Promise((r) => setTimeout(r, 150));
		const noRecycleList = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(noRecycleList.agents.find((a) => a.agentId === conv.agentId)?.pid).toBe(recycledPid);

		// 4. Low-RAM pressure during idle recycle throws busy_queued yet STILL broadcasts updated agent.status
		lowRam = true;
		const beforeIdx = client.inbox.messages.length;
		const err = await client.requestError("conversation.updateTools", {
			agentId: conv.agentId,
			conversationTools: { browser: true, mcp: false, memory: true, web: true },
		});
		expect(err.code).toBe("busy_queued");
		const statusBroadcasts = client.inbox.messages
			.slice(beforeIdx)
			.filter((m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === conv.agentId);
		const lastBroadcast = statusBroadcasts.at(-1)?.agent as AgentInfo | undefined;
		expect(lastBroadcast?.conversationTools?.browser).toBe(true);
		expect(lastBroadcast?.runState).toBe("queued");
	});

	it("treats clean exit (code=0, signal=null) during non-forced eviction as clean hibernation even before IPC hibernating frame", async () => {
		const env = createEnv({ maxHostWorkers: 1 });
		const { client } = env.connect("admin");

		const { agent: a1 } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Fast Exit Victim",
		});
		await client.request("agent.attach", { agentId: a1.agentId });
		await client.request("agent.command", {
			agentId: a1.agentId,
			command: { type: "prompt", message: "FAST_EXIT_ON_HIBERNATE" },
		});

		const beforeIdx = client.inbox.messages.length;
		// Spawning a 2nd agent forces non-forced eviction of a1, which exits code=0 without sending `{ type: "hibernating" }`
		const { agent: a2 } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Evictor",
		});
		expect(a2.runState).toBe("idle");

		const listed = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(listed.agents.find((a) => a.agentId === a1.agentId)?.runState).toBe("hibernated");

		const hostExits = client.inbox.messages
			.slice(beforeIdx)
			.filter(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === a1.agentId &&
					(m.event as Record<string, unknown>).type === "host_exit",
			);
		expect(hostExits).toHaveLength(0);
	});
});
