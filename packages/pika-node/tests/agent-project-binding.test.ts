/**
 * End-to-end M:N `projectId` binding regressions for Human E2E `agent.spawn` in `pika-node`:
 * - Tri-state `projectId` (`"proj-b"` explicit logical project, `null` explicit Unscoped, `undefined` legacy default)
 *   accepted on E2E `agent.spawn`, reflected in `AgentInfo.projectId`, passed in worker `hostConfig.projectId`,
 *   and enforced by daemon-side `#handleAgentHttp` across `/memory`, `/memory/search`, `/memory/notes`,
 *   `/memory/notes/:id/forget`, and `/memory/used` (while preserving `user`/`room` writes untouched).
 * - Survives full daemon restart & worker re-hydration via additive `sessions.project_id` + `sessions.project_id_explicit`.
 * - Rollback-safe: legacy SQLite writers omitting `project_id`/`project_id_explicit` preserve existing tri-state bindings.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isAgentInfo, type AgentInfo } from "@pika/protocol/protocol";
import { openNodeDb } from "../src/node-db.ts";
import { createDaemonTestEnv, tempHome, tempWorkspace, type DaemonTestEnv } from "./support.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function initGitRepo(dir: string, remoteUrl: string): void {
	const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
	execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir, env });
	writeFileSync(join(dir, "README.md"), "# shared-core\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, env });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env });
}

function writeMemoryProbeWorker(dir: string): string {
	const script = join(dir, "memory-probe-worker.mjs");
	writeFileSync(
		script,
		`
import { writeFileSync } from "node:fs";
import { join } from "node:path";

let callSeq = 0;
let seenHostConfigProjectId;
let hasHostConfigProjectId = false;
const pendingHttp = new Map();
const send = (m, cb) =>
	typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		hasHostConfigProjectId = Boolean(msg.hostConfig && Object.hasOwn(msg.hostConfig, "projectId"));
		seenHostConfigProjectId = msg.hostConfig?.projectId;
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({
			type: "ready",
			sessionId: msg.sessionId,
			sessionFile: sf,
			leafId: null,
			provider: "mock",
			model: "mock-1",
			tools: [],
			chdirDisabled: true,
		});
		return;
	}
	if (msg.type === "agent.http_reply") {
		const cb = pendingHttp.get(msg.callId);
		if (cb) {
			pendingHttp.delete(msg.callId);
			cb(msg.response);
		}
		return;
	}
	if (msg.type === "command") {
		const text = msg.command?.message ?? "";
		if (text === "INSPECT_HOST_CONFIG") {
			send({
				type: "command_reply",
				reqId: msg.reqId,
				ok: true,
				data: { hasHostConfigProjectId, projectId: seenHostConfigProjectId },
			});
			return;
		}
		if (text.startsWith("HTTP:")) {
			const request = JSON.parse(text.slice(5));
			const callId = "m" + (++callSeq);
			pendingHttp.set(callId, (resp) => {
				send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { resp } });
			});
			send({ type: "agent.http", callId, request });
			return;
		}
		if (text === "EMIT_INGEST_META") {
			send({
				type: "ingest.open_stream",
				sessionId: process.env.TEST_SID || "sid-open",
				sessionFile: "/tmp/fake.jsonl",
				cwd: process.cwd(),
				meta: { project: "shared-core" },
			});
			send({
				type: "ingest.set_meta",
				sessionId: process.env.TEST_SID || "sid-open",
				meta: { project: "shared-core" },
			});
			send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { emitted: true } });
			return;
		}
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
		"utf8",
	);
	return script;
}

interface RecordedFetch {
	method: string;
	url: string;
	pathname: string;
	searchParams: Record<string, string>;
	body?: Record<string, unknown>;
}

describe("Human E2E agent.spawn tri-state projectId binding", () => {
	it("persists and enforces explicit Project B, explicit Unscoped (null), and omitted default across restart and hydration", async () => {
		const home = tempHome();
		const repoDir = tempWorkspace();
		const workerDir = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			repoDir.cleanup();
			workerDir.cleanup();
		});

		const repoUrl = "https://github.com/acme/shared-core";
		const physicalRepoKey = `repo:${repoUrl}`;
		initGitRepo(repoDir.dir, `${repoUrl}.git`);
		const workerPath = writeMemoryProbeWorker(workerDir.dir);

		const recorded: RecordedFetch[] = [];
		const ingestOpenMeta: Array<{ sessionId: string; meta?: Record<string, unknown> }> = [];
		const ingestSetMeta: Array<{ sessionId: string; meta: Record<string, unknown> }> = [];
		const makeFetch = (): typeof fetch =>
			(async (input, init) => {
				const parsed = new URL(String(input));
				let body: Record<string, unknown> | undefined;
				if (typeof init?.body === "string" && init.body.length > 0) {
					body = JSON.parse(init.body) as Record<string, unknown>;
				}
				recorded.push({
					method: init?.method ?? "GET",
					url: parsed.toString(),
					pathname: parsed.pathname,
					searchParams: Object.fromEntries(parsed.searchParams.entries()),
					...(body ? { body } : {}),
				});
				return new Response(JSON.stringify({ ok: true, notes: [], index: "" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch;

		const token = `pkn_${"a".repeat(43)}`;
		const startDaemon = (): DaemonTestEnv =>
			createDaemonTestEnv({
				home,
				workspace: repoDir,
				nodeId: "node-mn-1",
				server: { url: "https://pika.example", credential: token },
				agentOptions: {
					workerPath,
					fetchFn: makeFetch(),
					ingestBridge: {
						openStream: (p) => {
							ingestOpenMeta.push({ sessionId: p.sessionId, ...(p.meta ? { meta: p.meta } : {}) });
						},
						setMeta: (p) => {
							ingestSetMeta.push({ sessionId: p.sessionId, meta: p.meta });
						},
						poke: () => {},
						closeStream: () => {},
						herderRun: () => {},
						status: async () => ({ enabled: true, state: "idle", pendingBytes: 0, trackedStreams: 0 }),
					},
				},
			});

		const callHttp = async (
			c: ReturnType<DaemonTestEnv["connect"]>,
			agentId: string,
			request: Record<string, unknown>,
		) => {
			const res = await c.request<{ response: { data: { resp: Record<string, unknown> } } }>("agent.command", {
				agentId,
				command: { type: "prompt", message: `HTTP:${JSON.stringify(request)}` },
			});
			return res.response.data.resp;
		};

		const inspectHostConfig = async (c: ReturnType<DaemonTestEnv["connect"]>, agentId: string) => {
			const res = await c.request<{
				response: { data: { hasHostConfigProjectId: boolean; projectId?: string | null } };
			}>("agent.command", {
				agentId,
				command: { type: "prompt", message: "INSPECT_HOST_CONFIG" },
			});
			return res.response.data;
		};

		// --- Boot 1: spawn all three tri-state Human Agents in the same M:N repo ---
		let env = startDaemon();
		let envClosed = false;
		cleanups.push(async () => {
			if (!envClosed) await env.cleanup();
		});

		const c1 = env.connect("admin");
		const { agent: agentB } = await c1.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: repoDir.dir },
			name: "Project B Agent",
			projectId: "proj-b",
		});
		const { agent: agentUnscoped } = await c1.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: repoDir.dir },
			name: "Unscoped Agent",
			projectId: null,
		});
		const { agent: agentDefault } = await c1.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: repoDir.dir },
			name: "Legacy Default Agent",
		});

		expect(isAgentInfo(agentB)).toBe(true);
		expect(isAgentInfo(agentUnscoped)).toBe(true);
		expect(isAgentInfo(agentDefault)).toBe(true);
		expect(agentB.projectId).toBe("proj-b");
		expect(agentB.projectKey).toBe(physicalRepoKey);
		expect(agentUnscoped.projectId).toBeNull();
		expect(agentUnscoped.projectKey).toBe(physicalRepoKey);
		expect("projectId" in agentDefault).toBe(false);
		expect(agentDefault.projectKey).toBe(physicalRepoKey);

		expect(await inspectHostConfig(c1, agentB.agentId)).toEqual({
			hasHostConfigProjectId: true,
			projectId: "proj-b",
		});
		expect(await inspectHostConfig(c1, agentUnscoped.agentId)).toEqual({
			hasHostConfigProjectId: true,
			projectId: null,
		});
		expect(await inspectHostConfig(c1, agentDefault.agentId)).toEqual({
			hasHostConfigProjectId: false,
			projectId: undefined,
		});

		const verifyAllMemoryPaths = async (client: ReturnType<DaemonTestEnv["connect"]>) => {
			// 1. Explicit Project B: overrides physical repo scopeKey on read, search, project save, forget, used; preserves user save!
			recorded.length = 0;
			const bReadResp = await callHttp(client, agentB.agentId, {
				method: "GET",
				path: "/memory",
				query: { view: "index", scopeKey: physicalRepoKey, projectName: "shared-core" },
				resolveProjectScope: true,
			});
			expect(bReadResp.scopeKey).toBe("project:proj-b");
			expect(bReadResp.projectName).toBeUndefined();
			expect(recorded.at(-1)).toMatchObject({
				pathname: "/api/node/agent/memory",
				searchParams: { view: "index", scopeKey: "project:proj-b" },
			});
			expect(recorded.at(-1)!.searchParams.projectName).toBeUndefined();

			await callHttp(client, agentB.agentId, {
				method: "GET",
				path: "/memory/search",
				query: { q: "deploy", scopeKey: physicalRepoKey, projectName: "shared-core" },
				resolveProjectScope: true,
			});
			expect(recorded.at(-1)!.searchParams).toEqual({ q: "deploy", scopeKey: "project:proj-b" });

			await callHttp(client, agentB.agentId, {
				method: "POST",
				path: "/memory/notes",
				body: { scopeKey: physicalRepoKey, projectName: "shared-core", category: "project", title: "B rule", hook: "h", body: "b", expectedRevision: 0 },
				resolveProjectScope: true,
			});
			expect(recorded.at(-1)!.body).toMatchObject({ scopeKey: "project:proj-b", category: "project" });
			expect(recorded.at(-1)!.body?.projectName).toBeUndefined();

			// User-scoped save (resolveProjectScope: false) MUST NOT be overwritten to project:proj-b.
			await callHttp(client, agentB.agentId, {
				method: "POST",
				path: "/memory/notes",
				body: { scopeKey: "user", category: "user", title: "User pref", hook: "h", body: "b", expectedRevision: 0 },
			});
			expect(recorded.at(-1)!.body).toMatchObject({ scopeKey: "user", category: "user" });

			// Room-scoped save (resolveProjectScope: false) MUST NOT be overwritten to project:proj-b.
			await callHttp(client, agentB.agentId, {
				method: "POST",
				path: "/memory/notes",
				body: { scope: "room", room: "ops", scopeKey: "room:ops", category: "project", title: "Room note", hook: "h", body: "b", expectedRevision: 0 },
			});
			expect(recorded.at(-1)!.body).toMatchObject({ scope: "room", room: "ops", scopeKey: "room:ops" });

			await callHttp(client, agentB.agentId, {
				method: "POST",
				path: "/memory/notes/n-1/forget",
				body: { expectedRevision: 1, scopeKey: physicalRepoKey, projectName: "shared-core" },
				resolveProjectScope: true,
			});
			expect(recorded.at(-1)!.body).toEqual({ expectedRevision: 1, scopeKey: "project:proj-b" });

			await callHttp(client, agentB.agentId, {
				method: "POST",
				path: "/memory/used",
				body: { ids: ["n-1"], scopeKey: physicalRepoKey, projectName: "shared-core" },
				resolveProjectScope: true,
			});
			expect(recorded.at(-1)!.body).toEqual({ ids: ["n-1"], scopeKey: "project:proj-b" });

			// Even if worker omits resolveProjectScope (e.g. non-Git dir), GET /memory still targets project:proj-b.
			await callHttp(client, agentB.agentId, {
				method: "GET",
				path: "/memory",
				query: { view: "index" },
			});
			expect(recorded.at(-1)!.searchParams).toEqual({ view: "index", scopeKey: "project:proj-b" });

			// 2. Explicit Unscoped (projectId: null): NEVER falls back to physical repo/Project A!
			recorded.length = 0;
			const uReadResp = await callHttp(client, agentUnscoped.agentId, {
				method: "GET",
				path: "/memory",
				query: { view: "index", scopeKey: physicalRepoKey, projectName: "shared-core" },
				resolveProjectScope: true,
			});
			expect(uReadResp.scopeKey).toBeUndefined();
			expect(uReadResp.projectName).toBeUndefined();
			expect(recorded.at(-1)!.searchParams).toEqual({ view: "index" });

			await callHttp(client, agentUnscoped.agentId, {
				method: "GET",
				path: "/memory/search",
				query: { q: "deploy", scopeKey: physicalRepoKey, projectName: "shared-core" },
				resolveProjectScope: true,
			});
			expect(recorded.at(-1)!.searchParams).toEqual({ q: "deploy" });

			await callHttp(client, agentUnscoped.agentId, {
				method: "POST",
				path: "/memory/notes",
				body: { scopeKey: physicalRepoKey, projectName: "shared-core", category: "project", title: "Should strip", hook: "h", body: "b", expectedRevision: 0 },
				resolveProjectScope: true,
			});
			expect(recorded.at(-1)!.body?.scopeKey).toBeUndefined();
			expect(recorded.at(-1)!.body?.projectName).toBeUndefined();

			// User-scoped save still succeeds untouched when Unscoped.
			await callHttp(client, agentUnscoped.agentId, {
				method: "POST",
				path: "/memory/notes",
				body: { scopeKey: "user", category: "user", title: "User pref", hook: "h", body: "b", expectedRevision: 0 },
			});
			expect(recorded.at(-1)!.body).toMatchObject({ scopeKey: "user" });

			await callHttp(client, agentUnscoped.agentId, {
				method: "POST",
				path: "/memory/notes/n-2/forget",
				body: { expectedRevision: 1, scopeKey: physicalRepoKey, projectName: "shared-core" },
				resolveProjectScope: true,
			});
			expect(recorded.at(-1)!.body).toEqual({ expectedRevision: 1 });

			// 3. Omitted projectId (undefined): preserves legacy default physical repo resolution.
			recorded.length = 0;
			const dReadResp = await callHttp(client, agentDefault.agentId, {
				method: "GET",
				path: "/memory",
				query: { view: "index" },
				resolveProjectScope: true,
			});
			expect(dReadResp.scopeKey).toBe(physicalRepoKey);
			expect(recorded.at(-1)!.searchParams.scopeKey).toBe(physicalRepoKey);
		};

		await verifyAllMemoryPaths(c1);

		// Verify daemon authoritatively enriches ingest openStream & setMeta with tri-state projectId (P1-1).
		ingestOpenMeta.length = 0;
		ingestSetMeta.length = 0;
		await c1.request("agent.command", { agentId: agentB.agentId, command: { type: "prompt", message: "EMIT_INGEST_META" } });
		await c1.request("agent.command", { agentId: agentUnscoped.agentId, command: { type: "prompt", message: "EMIT_INGEST_META" } });
		await c1.request("agent.command", { agentId: agentDefault.agentId, command: { type: "prompt", message: "EMIT_INGEST_META" } });
		expect(ingestOpenMeta.map((m) => m.meta)).toEqual([
			{ project: "shared-core", projectId: "proj-b" },
			{ project: "shared-core", projectId: null },
			{ project: "shared-core" },
		]);
		expect(ingestSetMeta.map((m) => m.meta)).toEqual([
			{ project: "shared-core", projectId: "proj-b" },
			{ project: "shared-core", projectId: null },
			{ project: "shared-core" },
		]);
		expect("projectId" in (ingestOpenMeta[2]!.meta ?? {})).toBe(false);

		// --- Shut down daemon completely, simulate an older-build SQLite update on unrelated columns, then restart ---
		await env.cleanup();
		envClosed = true;

		// Rollback write-back check: an older build naming only its pre-project_id columns preserves project_id & project_id_explicit!
		const db = openNodeDb(home.db);
		try {
			db.prepare("UPDATE sessions SET run_state = 'hibernated' WHERE agent_id IN (?, ?, ?)").run(
				agentB.agentId,
				agentUnscoped.agentId,
				agentDefault.agentId,
			);
			const rows = db
				.prepare("SELECT agent_id, project_id, project_id_explicit FROM sessions WHERE agent_id IN (?, ?, ?)")
				.all(agentB.agentId, agentUnscoped.agentId, agentDefault.agentId) as Array<{
				agent_id: string;
				project_id: string | null;
				project_id_explicit: number | null;
			}>;
			const byId = new Map(rows.map((r) => [r.agent_id, r]));
			expect(byId.get(agentB.agentId)).toEqual({ agent_id: agentB.agentId, project_id: "proj-b", project_id_explicit: 1 });
			expect(byId.get(agentUnscoped.agentId)).toEqual({ agent_id: agentUnscoped.agentId, project_id: null, project_id_explicit: 1 });
			expect(byId.get(agentDefault.agentId)).toEqual({ agent_id: agentDefault.agentId, project_id: null, project_id_explicit: null });
		} finally {
			db.close();
		}

		// --- Boot 2: fresh daemon hydrates persisted catalog & wakes workers on demand ---
		env = startDaemon();
		envClosed = false;
		const c2 = env.connect("admin");

		const listed = await c2.request<{ agents: AgentInfo[] }>("agent.list", {});
		const byAgentId = new Map(listed.agents.map((a) => [a.agentId, a]));
		expect(byAgentId.get(agentB.agentId)?.projectId).toBe("proj-b");
		expect(byAgentId.get(agentUnscoped.agentId)?.projectId).toBeNull();
		expect("projectId" in byAgentId.get(agentDefault.agentId)!).toBe(false);

		// Waking each hibernated agent preserves hostConfig.projectId AND daemon-side memory scope resolution!
		expect(await inspectHostConfig(c2, agentB.agentId)).toEqual({
			hasHostConfigProjectId: true,
			projectId: "proj-b",
		});
		expect(await inspectHostConfig(c2, agentUnscoped.agentId)).toEqual({
			hasHostConfigProjectId: true,
			projectId: null,
		});
		expect(await inspectHostConfig(c2, agentDefault.agentId)).toEqual({
			hasHostConfigProjectId: false,
			projectId: undefined,
		});

		await verifyAllMemoryPaths(c2);
	});
});
