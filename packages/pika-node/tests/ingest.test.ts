/**
 * Wave 2 unit & integration tests for daemon-owned ingest (`IngestService`),
 * daemon-owned `/api/node/agent/*` HTTP proxy with canonical `scopeKey` resolution,
 * zero-`pkn_` worker isolation, and `dream.activity` -> `dream.preempt` IPC fanout.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "@pika/protocol/protocol";
import {
	IngestService,
	type IngestStreamWire,
	type IngestTransport,
	type StageLineRequest,
} from "../src/ingest.ts";
import { ensureDirs } from "../src/paths.ts";
import { localProjectKey } from "../src/repository.ts";
import {
	createDaemonTestEnv,
	tempHome,
	tempWorkspace,
	until,
	type DaemonTestEnv,
} from "./support.ts";

interface CapturedBatch {
	url: string;
	token: string;
	payload: {
		streams: IngestStreamWire[];
		documents?: unknown;
	};
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
});

function createFakeIngestTransport(options: {
	onBatch?: (batch: CapturedBatch, attempt: number) => { status: number; text: string } | undefined;
	onStageLine?: (req: StageLineRequest) => { status: number; text: string; computedSha256?: string } | undefined;
} = {}): {
	transport: IngestTransport;
	batches: CapturedBatch[];
	staged: StageLineRequest[];
} {
	const batches: CapturedBatch[] = [];
	const staged: StageLineRequest[] = [];
	let attempts = 0;

	const transport: IngestTransport = {
		async postBatch(url, token, body) {
			attempts++;
			const payload = JSON.parse(gunzipSync(body).toString("utf8")) as CapturedBatch["payload"];
			const captured: CapturedBatch = { url, token, payload };
			batches.push(captured);
			if (options.onBatch) {
				const custom = options.onBatch(captured, attempts);
				if (custom) return custom;
			}
			const streams: Record<string, { length: number }> = {};
			for (const stream of payload.streams) {
				let end = stream.offset;
				for (const line of stream.lines) {
					end += Buffer.byteLength(line, "utf8") + 1;
				}
				for (const ref of stream.stagedLines ?? []) {
					end += ref.rawBytes + 1;
				}
				streams[stream.key] = { length: end };
			}
			return { status: 200, text: JSON.stringify({ streams }) };
		},
		async stageLine(req) {
			staged.push(req);
			if (options.onStageLine) {
				const custom = options.onStageLine(req);
				if (custom) return custom;
			}
			const sha = createHash("sha256").update(`${req.streamKey}:${req.offset}:${req.rawBytes}`).digest("hex");
			return {
				status: 200,
				text: JSON.stringify({ stagedKey: `staged/${sha}`, sha256: sha, rawBytes: req.rawBytes }),
				computedSha256: sha,
			};
		},
	};
	return { transport, batches, staged };
}

describe("Wave 2 daemon-owned IngestService", () => {
	it("uploads gzipped session lines to /api/node/ingest/batch with 0600 cursors and sends inline Herder goalMd/planMd without top-level documents[]", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const token = `pkn_${randomBytes(32).toString("base64url")}`;
		const fake = createFakeIngestTransport();
		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => ({ url: "https://pika.example", credential: token }),
			transport: fake.transport,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service.stop());

		// 1. Session JSONL tailing
		const sessionFile = join(home.agentSessions, "sess-ingest-1.jsonl");
		const line1 = JSON.stringify({ type: "session", version: 3, id: "sess-ingest-1", cwd: ws.dir });
		const line2 = JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hello" } });
		writeFileSync(sessionFile, `${line1}\n${line2}\n`, "utf8");

		await service.openStream({
			key: "session:sess-ingest-1",
			kind: "session",
			path: sessionFile,
			meta: { cwd: ws.dir },
		});
		await service.flush();

		expect(fake.batches).toHaveLength(1);
		expect(fake.batches[0]!.url).toBe("https://pika.example");
		expect(fake.batches[0]!.token).toBe(token);
		expect(fake.batches[0]!.payload.documents).toBeUndefined();
		expect(fake.batches[0]!.payload.streams).toHaveLength(1);
		expect(fake.batches[0]!.payload.streams[0]).toMatchObject({
			key: "session:sess-ingest-1",
			kind: "session",
			offset: 0,
			lines: [line1, line2],
		});

		// Cursor file persisted with 0600 permissions
		const cursorPath = join(home.home, "pika", "streams", `${encodeURIComponent("session:sess-ingest-1")}.json`);
		expect(statSync(cursorPath).mode & 0o777).toBe(0o600);

		// 2. Herder inline goalMd & planMd (works even with lines: [], zero top-level documents[]!)
		const herderDir = join(ws.dir, "herder-run-1");
		mkdirSync(herderDir, { recursive: true });
		const journalPath = join(herderDir, "journal.jsonl");
		const goalPath = join(herderDir, "goal.md");
		const planPath = join(herderDir, "plan.md");
		writeFileSync(journalPath, "", "utf8");
		writeFileSync(goalPath, "# Ship Wave 2\n", "utf8");
		writeFileSync(planPath, "1. Unify WS\n2. Move ingest to daemon\n", "utf8");

		service.herderRun({ runId: "run_1", journalPath, goalPath, planPath });
		await service.flush();

		const docOnlyBatch = fake.batches.at(-1)!;
		expect(docOnlyBatch.payload.documents).toBeUndefined();
		const herderStream = docOnlyBatch.payload.streams.find((s) => s.key === "herder:run_1");
		expect(herderStream).toBeDefined();
		expect(herderStream?.kind).toBe("herder-journal");
		expect(herderStream?.lines).toEqual([]);
		expect(herderStream?.goalMd).toBe("# Ship Wave 2\n");
		expect(herderStream?.planMd).toBe("1. Unify WS\n2. Move ingest to daemon\n");

		// Unchanged docs are deduplicated on next flush
		const countAfterFirstDocs = fake.batches.length;
		service.herderRun({ runId: "run_1", journalPath, goalPath, planPath });
		await service.flush();
		expect(fake.batches.length).toBe(countAfterFirstDocs);

		// Updating goal.md + appending a journal line re-sends ONLY the changed goalMd alongside the new line
		writeFileSync(goalPath, "# Ship Wave 2 (Revised)\n", "utf8");
		const jLine = JSON.stringify({ type: "step", step: "verified" });
		appendFileSync(journalPath, `${jLine}\n`, "utf8");
		service.herderRun({ runId: "run_1", journalPath, goalPath, planPath });
		await service.flush();

		const revisedBatch = fake.batches.at(-1)!;
		const revisedStream = revisedBatch.payload.streams.find((s) => s.key === "herder:run_1");
		expect(revisedStream?.lines).toEqual([jLine]);
		expect(revisedStream?.goalMd).toBe("# Ship Wave 2 (Revised)\n");
		expect(revisedStream?.planMd).toBeUndefined();
	});

	it("stages oversized lines via /api/node/ingest/stage-line, recovers from 409 gaps, shrinks on 413, and halts/resumes across 401", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		let currentToken = `pkn_${randomBytes(32).toString("base64url")}`;
		let return413Once = true;
		let return409Once = false;
		let return401 = false;

		const fake = createFakeIngestTransport({
			onBatch(batch) {
				if (return401) return { status: 401, text: JSON.stringify({ error: "unauthorized" }) };
				if (return413Once) {
					return413Once = false;
					return { status: 413, text: JSON.stringify({ error: "too_large" }) };
				}
				if (return409Once) {
					return409Once = false;
					const first = batch.payload.streams[0]!;
					return {
						status: 409,
						text: JSON.stringify({ error: "gap", key: first.key, length: 0 }),
					};
				}
				return undefined;
			},
		});

		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => ({ url: "https://pika.example", credential: currentToken }),
			stageLineThresholdBytes: 128,
			maxStagedLineBytes: 4096,
			transport: fake.transport,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service.stop());

		const file = join(home.agentSessions, "sess-edge.jsonl");
		const lineA = JSON.stringify({ type: "message", text: "first" });
		const lineB = JSON.stringify({ type: "message", text: "second" });
		writeFileSync(file, `${lineA}\n${lineB}\n`, "utf8");
		await service.openStream({ key: "session:sess-edge", kind: "session", path: file });

		// 1st attempt gets 413 on a 2-unit batch -> shrinks budget and immediately retries cleanly!
		await service.flush();
		expect(fake.batches.length).toBeGreaterThanOrEqual(2);

		// Oversized line (> 128 B threshold) stages via PUT /api/node/ingest/stage-line
		const bigLine = JSON.stringify({ type: "message", text: "x".repeat(256) });
		appendFileSync(file, `${bigLine}\n`, "utf8");
		await service.flush();
		expect(fake.staged).toHaveLength(1);
		expect(fake.staged[0]!.url).toBe("https://pika.example");
		const succeededBatch = fake.batches.at(-1)!;
		expect(succeededBatch.payload.streams[0]?.stagedLines).toHaveLength(1);

		// 409 gap recovery: append another line, server returns length: 0 -> rewinds and re-uploads from 0
		return409Once = true;
		const smallLine = JSON.stringify({ type: "message", text: "third" });
		appendFileSync(file, `${smallLine}\n`, "utf8");
		await service.flush();
		expect(fake.batches.some((b) => b.payload.streams[0]?.offset === 0 && b.payload.streams[0]?.lines.includes(lineA))).toBe(true);

		// 401 halts uploads until credentials change
		return401 = true;
		appendFileSync(file, `${JSON.stringify({ type: "message", text: "after-401" })}\n`, "utf8");
		await service.flush();
		expect(service.status().state).toBe("halted");
		expect(service.status().lastError).toMatch(/401/);

		// Rotating credentials automatically clears halt and uploads pending lines!
		return401 = false;
		currentToken = `pkn_${randomBytes(32).toString("base64url")}`;
		await service.flush();
		expect(service.status().state).not.toBe("halted");
		expect(fake.batches.at(-1)?.token).toBe(currentToken);
	});

	it("hits canonical /api/node/ingest/batch and /api/node/ingest/stage-line over real HTTP with the default transport", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const token = `pkn_${randomBytes(32).toString("base64url")}`;
		const seenUrls: string[] = [];
		const server = createServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${token}`) {
				res.writeHead(401).end();
				return;
			}
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const raw = Buffer.concat(chunks);
				const url = req.url ?? "";
				seenUrls.push(`${req.method} ${url}`);
				if (req.method === "PUT" && url.startsWith("/api/node/ingest/stage-line")) {
					const sha = createHash("sha256").update(raw).digest("hex");
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ stagedKey: `staged/${sha}`, sha256: sha, rawBytes: raw.length }));
					return;
				}
				if (req.method === "POST" && url === "/api/node/ingest/batch") {
					const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
					const parsed = JSON.parse(body.toString("utf8")) as { streams: IngestStreamWire[] };
					const streams: Record<string, { length: number }> = {};
					for (const s of parsed.streams) {
						let end = s.offset;
						for (const l of s.lines) end += Buffer.byteLength(l, "utf8") + 1;
						for (const r of s.stagedLines ?? []) end += r.rawBytes + 1;
						streams[s.key] = { length: end };
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ streams }));
					return;
				}
				res.writeHead(404).end();
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => ({ url: baseUrl, credential: token }),
			stageLineThresholdBytes: 128,
			maxStagedLineBytes: 4096,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service.stop());

		const file = join(home.agentSessions, "sess-http.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "message", text: "y".repeat(220) })}\n`, "utf8");
		await service.openStream({ key: "session:sess-http", kind: "session", path: file });
		await service.flush();

		expect(seenUrls.some((u) => u.startsWith("PUT /api/node/ingest/stage-line"))).toBe(true);
		expect(seenUrls).toContain("POST /api/node/ingest/batch");
	});
});

describe("Wave 2 daemon /api/node/agent/* IPC proxy & dream preemption (zero pkn_ in workers)", () => {
	it("proxies worker agent.http calls with Bearer pkn_ + canonical scopeKey/projectName, never exposes pkn_ to workers, and fans out dream.preempt", async () => {
		const workerDir = tempWorkspace();
		cleanups.push(() => workerDir.cleanup());

		// Custom worker that verifies init has NO pkn_ token, calls agent.http over IPC, and listens for dream.preempt
		const proxyWorker = join(workerDir.dir, "proxy-worker.mjs");
		writeFileSync(
			proxyWorker,
			`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
let initHadCredential = false;
let callSeq = 0;
const pendingHttp = new Map();
const preempted = [];
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		initHadCredential = JSON.stringify(msg).includes("pkn_");
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({ type: "ready", sessionId: msg.sessionId, sessionFile: sf, leafId: null, provider: "mock", model: "mock-1", tools: [], chdirDisabled: true });
		return;
	}
	if (msg.type === "agent.http_reply") {
		const cb = pendingHttp.get(msg.callId);
		if (cb) { pendingHttp.delete(msg.callId); cb(msg.response); }
		return;
	}
	if (msg.type === "dream.preempt") {
		preempted.push(msg);
		return;
	}
	if (msg.type === "command") {
		const text = msg.command?.message ?? "";
		if (text === "INSPECT_AND_CALL_HTTP") {
			const callId = "c" + (++callSeq);
			pendingHttp.set(callId, (resp) => {
				send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { initHadCredential, resp } });
			});
			send({ type: "agent.http", callId, request: { method: "GET", path: "/memory", query: { view: "index" }, resolveProjectScope: true } });
			return;
		}
		if (text === "CALL_BAD_PATH") {
			const callId = "c" + (++callSeq);
			pendingHttp.set(callId, (resp) => {
				send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { resp } });
			});
			send({ type: "agent.http", callId, request: { method: "GET", path: "/../v1/nodes" } });
			return;
		}
		if (text === "EMIT_DREAM_ACTIVITY") {
			send({ type: "dream.activity", cwd: process.cwd() });
			send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { emitted: true } });
			return;
		}
		if (text === "GET_PREEMPTS") {
			send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { preempted } });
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

		const token = `pkn_${"z".repeat(43)}`;
		const fetched: Array<{ url: string; auth: string | null }> = [];
		const env: DaemonTestEnv = createDaemonTestEnv({
			nodeId: "node-proxy-1",
			server: { url: "https://pika.example", credential: token },
			agentOptions: {
				workerPath: proxyWorker,
				fetchFn: (async (input, init) => {
					const url = String(input);
					const headers = new Headers(init?.headers);
					fetched.push({ url, auth: headers.get("authorization") });
					return new Response(JSON.stringify({ index: "[n1] Fact", notes: [] }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}) as typeof fetch,
			},
		});
		cleanups.push(() => env.cleanup());

		const c = env.connect("admin");
		const { agent: a1 } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Worker One",
		});
		const { agent: a2 } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Worker Two",
		});

		// 1. Worker IPC never received any pkn_ credential; daemon proxy attaches Bearer pkn_ & canonical scopeKey/projectName
		const httpRes = await c.request<{
			response: {
				data: {
					initHadCredential: boolean;
					resp: { ok: boolean; status: number; scopeKey?: string; projectName?: string; data?: { index?: string } };
				};
			};
		}>("agent.command", {
			agentId: a1.agentId,
			command: { type: "prompt", message: "INSPECT_AND_CALL_HTTP" },
		});
		expect(httpRes.response.data.initHadCredential).toBe(false);
		expect(httpRes.response.data.resp.ok).toBe(true);
		expect(httpRes.response.data.resp.status).toBe(200);
		expect(httpRes.response.data.resp.data?.index).toBe("[n1] Fact");

		const expectedScopeKey = localProjectKey("node-proxy-1", env.workspace.dir);
		expect(httpRes.response.data.resp.scopeKey).toBe(expectedScopeKey);
		expect(fetched).toHaveLength(1);
		expect(fetched[0]!.auth).toBe(`Bearer ${token}`);
		const parsedUrl = new URL(fetched[0]!.url);
		expect(parsedUrl.pathname).toBe("/api/node/agent/memory");
		expect(parsedUrl.searchParams.get("scopeKey")).toBe(expectedScopeKey);
		expect(parsedUrl.searchParams.get("view")).toBe("index");

		// 2. Path traversal attempt is rejected by daemon with 400 before any fetch occurs
		const badRes = await c.request<{ response: { data: { resp: { ok: boolean; status: number } } } }>("agent.command", {
			agentId: a1.agentId,
			command: { type: "prompt", message: "CALL_BAD_PATH" },
		});
		expect(badRes.response.data.resp.ok).toBe(false);
		expect(badRes.response.data.resp.status).toBe(400);
		expect(fetched).toHaveLength(1);

		// 3. dream.activity from worker 1 fans out dream.preempt IPC to sibling worker 2 on the same cwd!
		await c.request("agent.command", {
			agentId: a1.agentId,
			command: { type: "prompt", message: "EMIT_DREAM_ACTIVITY" },
		});
		await until(async () => {
			const res = await c.request<{ response: { data: { preempted: unknown[] } } }>("agent.command", {
				agentId: a2.agentId,
				command: { type: "prompt", message: "GET_PREEMPTS" },
			});
			return res.response.data.preempted.length >= 1;
		}, 5_000, "sibling worker received dream.preempt");
	});
});
