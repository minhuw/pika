/**
 * Wave 2 unit & integration tests for daemon-owned ingest (`IngestService`),
 * daemon-owned `/api/node/agent/*` HTTP proxy with canonical `scopeKey` resolution,
 * zero-`pkn_` worker isolation, and `dream.activity` -> `dream.preempt` IPC fanout.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
					end += ref.rawBytes;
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
				text: JSON.stringify({ stagedKey: `staged/${sha}`, sha256: sha, rawBytes: req.rawBytes, wireBytes: req.rawBytes }),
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
					return { status: 413, text: JSON.stringify({ error: "payload_too_large" }) };
				}
				if (return409Once) {
					return409Once = false;
					const first = batch.payload.streams[0]!;
					return {
						status: 409,
						text: JSON.stringify({ error: "gap", details: { key: first.key, length: 0 } }),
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
					const canonical = raw.length > 0 && raw[raw.length - 1] === 0x0a ? raw : Buffer.concat([raw, Buffer.from([0x0a])]);
					const sha = createHash("sha256").update(canonical).digest("hex");
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ stagedKey: `staged/${sha}`, sha256: sha, rawBytes: canonical.length, wireBytes: canonical.length }));
					return;
				}
				if (req.method === "POST" && url === "/api/node/ingest/batch") {
					const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
					const parsed = JSON.parse(body.toString("utf8")) as { streams: IngestStreamWire[] };
					const streams: Record<string, { length: number }> = {};
					for (const s of parsed.streams) {
						let end = s.offset;
						for (const l of s.lines) end += Buffer.byteLength(l, "utf8") + 1;
						for (const r of s.stagedLines ?? []) end += r.rawBytes;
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
			send({ type: "agent.http", callId, request: { method: "GET", path: "/memory", query: { view: "index", emptyKey: "" }, resolveProjectScope: true } });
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
		expect(parsedUrl.searchParams.has("emptyKey")).toBe(false);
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

describe("RFC-009 Step 4A IngestService hardening", () => {
	it("aligns measureNextLine boundary (maxBytes content + LF -> too_large, maxBytes-1 + LF -> staged), preserves BOM & CR verbatim, and flushes valid lines before invalid UTF-8", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const token = `pkn_${randomBytes(32).toString("base64url")}`;
		const fake = createFakeIngestTransport();
		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => ({ url: "https://pika.example", credential: token }),
			transport: fake.transport,
			stageLineThresholdBytes: 64,
			maxStagedLineBytes: 128,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service.stop());

		// 1. Exact boundary: 128-byte content + \n = 129 wire bytes > 128 -> local too_large with 0 uploads
		const tooLargeFile = join(home.agentSessions, "sess-too-large.jsonl");
		writeFileSync(tooLargeFile, `${"a".repeat(128)}\n`, "utf8");
		await service.openStream({ key: "session:too-large", kind: "session", path: tooLargeFile });

		// 2. Exact max: 127-byte content + \n = 128 wire bytes == 128 -> staged & accepted
		const exactMaxFile = join(home.agentSessions, "sess-exact-max.jsonl");
		writeFileSync(exactMaxFile, `${"b".repeat(127)}\n`, "utf8");
		await service.openStream({ key: "session:exact-max", kind: "session", path: exactMaxFile });

		// 3. BOM + CRLF + lone-CR preserved verbatim; valid line before invalid UTF-8 is still flushed!
		const bomCrlfFile = join(home.agentSessions, "sess-bom-crlf.jsonl");
		const bom = Buffer.from([0xef, 0xbb, 0xbf]);
		const validLine1 = Buffer.concat([bom, Buffer.from('{"a":"x\ry"}\r\n', "utf8")]);
		const invalidLine2 = Buffer.from([0xff, 0xfe, 0x0a]);
		writeFileSync(bomCrlfFile, Buffer.concat([validLine1, invalidLine2]));
		await service.openStream({ key: "session:bom-crlf", kind: "session", path: bomCrlfFile });

		// 4. Invalid UTF-8 on line 0 halts that stream cleanly without blocking siblings
		const invalidLine0File = join(home.agentSessions, "sess-invalid-0.jsonl");
		writeFileSync(invalidLine0File, Buffer.from([0xff, 0xfe, 0x0a]));
		await service.openStream({ key: "session:invalid-0", kind: "session", path: invalidLine0File });

		await service.flush();

		expect(fake.staged.map((r) => r.streamKey)).toEqual(["session:exact-max"]);
		expect(fake.staged[0]!.rawBytes).toBe(128);

		const allSentStreams = fake.batches.flatMap((b) => b.payload.streams);
		expect(allSentStreams.some((s) => s.key === "session:too-large")).toBe(false);
		expect(allSentStreams.some((s) => s.key === "session:invalid-0")).toBe(false);

		const exactSent = allSentStreams.find((s) => s.key === "session:exact-max");
		expect(exactSent?.stagedLines?.[0]?.rawBytes).toBe(128);

		const bomSent = allSentStreams.find((s) => s.key === "session:bom-crlf");
		expect(bomSent?.lines).toEqual([`\ufeff{"a":"x\ry"}\r`]);
		expect(Buffer.byteLength(bomSent!.lines[0]!, "utf8") + 1).toBe(validLine1.length);
	});

	it("evicts #stagedCache and re-PUTs on 404 staged_line_not_found, resets stagedRetries on accept, and bounds retries at 3", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const token = `pkn_${randomBytes(32).toString("base64url")}`;
		let missOnce = true;
		const fake = createFakeIngestTransport({
			onBatch: (batch) => {
				const hasStaged = batch.payload.streams.some((s) => (s.stagedLines?.length ?? 0) > 0);
				if (hasStaged && missOnce) {
					missOnce = false;
					return { status: 404, text: JSON.stringify({ error: "staged_line_not_found" }) };
				}
				return undefined;
			},
		});
		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => ({ url: "https://pika.example", credential: token }),
			transport: fake.transport,
			stageLineThresholdBytes: 64,
			maxStagedLineBytes: 4096,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service.stop());

		const f = join(home.agentSessions, "sess-evict.jsonl");
		writeFileSync(f, `${JSON.stringify({ msg: "x".repeat(120) })}\n`, "utf8");
		await service.openStream({ key: "session:evict", kind: "session", path: f });
		await service.flush();

		const readCursor = (dir: string, key: string): { length: number; stopped?: string } =>
			JSON.parse(readFileSync(join(dir, "streams", `${encodeURIComponent(key)}.json`), "utf8"));

		// First PUT -> POST 404 staged_line_not_found -> evict cache -> second PUT -> POST 200
		expect(fake.staged).toHaveLength(2);
		expect(fake.batches).toHaveLength(2);
		const evictStatus = readCursor(join(home.home, "pika"), "session:evict");
		expect(evictStatus.stopped).toBeUndefined();
		expect(evictStatus.length).toBeGreaterThan(0);

		// Persistent staged_line_mismatch exhausts stagedRetries <= 3 (initial + 3 retries = 4 PUTs)
		const fake2 = createFakeIngestTransport({
			onBatch: () => ({ status: 409, text: JSON.stringify({ error: "staged_line_mismatch" }) }),
		});
		const service2 = new IngestService({
			dir: join(home.home, "pika2"),
			getServer: () => ({ url: "https://pika.example", credential: token }),
			transport: fake2.transport,
			stageLineThresholdBytes: 64,
			maxStagedLineBytes: 4096,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service2.stop());
		await service2.openStream({ key: "session:evict-fail", kind: "session", path: f });
		await service2.flush();
		expect(fake2.staged.length).toBeLessThanOrEqual(4);
		const failStatus = readCursor(join(home.home, "pika2"), "session:evict-fail");
		expect(failStatus.stopped).toContain("staged_line_mismatch");
	});

	it("isolates stream-scoped 400 PUT/POST and 409 storage_inconsistency while making progress on healthy siblings", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const token = `pkn_${randomBytes(32).toString("base64url")}`;
		const fBadUtf8 = join(home.agentSessions, "bad-utf8.jsonl");
		const fBadLine = join(home.agentSessions, "bad-line.jsonl");
		const fCorrupt = join(home.agentSessions, "corrupt.jsonl");
		const fHealthy = join(home.agentSessions, "healthy.jsonl");
		writeFileSync(fBadUtf8, `${"u".repeat(96)}\n`, "utf8");
		writeFileSync(fBadLine, `${"l".repeat(96)}\n`, "utf8");
		writeFileSync(fCorrupt, `{"ok":false}\n`, "utf8");
		writeFileSync(fHealthy, `{"ok":true}\n`, "utf8");

		let badLinePutCalls = 0;
		let ready = false;
		const fake = createFakeIngestTransport({
			onStageLine: (req) => {
				if (req.streamKey === "session:bad-utf8") {
					return { status: 400, text: JSON.stringify({ error: "invalid_staged_utf8" }) };
				}
				if (req.streamKey === "session:bad-line") {
					badLinePutCalls++;
					// Simulate concurrent rewrite changing totalBytes on attempt 1 so bounded retry fires once
					if (badLinePutCalls === 1) {
						writeFileSync(fBadLine, `${"l".repeat(112)}\n`, "utf8");
					}
					return { status: 400, text: JSON.stringify({ error: "invalid_staged_line" }) };
				}
				return undefined;
			},
			onBatch: (batch) => {
				if (batch.payload.streams.some((s) => s.key === "session:corrupt")) {
					return {
						status: 409,
						text: JSON.stringify({ error: "storage_inconsistency", details: { key: "session:corrupt" } }),
					};
				}
				return undefined;
			},
		});

		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => (ready ? { url: "https://pika.example", credential: token } : undefined),
			transport: fake.transport,
			stageLineThresholdBytes: 64,
			maxStagedLineBytes: 4096,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service.stop());

		await service.openStream({ key: "session:bad-utf8", kind: "session", path: fBadUtf8 });
		await service.openStream({ key: "session:bad-line", kind: "session", path: fBadLine });
		await service.openStream({ key: "session:corrupt", kind: "session", path: fCorrupt });
		await service.openStream({ key: "session:healthy", kind: "session", path: fHealthy });
		ready = true;
		await service.flush();

		const readCursor = (key: string): { length: number; stopped?: string } =>
			JSON.parse(readFileSync(join(home.home, "pika", "streams", `${encodeURIComponent(key)}.json`), "utf8"));

		// invalid_staged_utf8 halts immediately (1 PUT), invalid_staged_line retries at most once (2 PUTs)
		expect(fake.staged.filter((r) => r.streamKey === "session:bad-utf8")).toHaveLength(1);
		expect(badLinePutCalls).toBe(2);
		expect(readCursor("session:bad-utf8").stopped).toContain("invalid UTF-8");
		expect(readCursor("session:bad-line").stopped).toContain("invalid_staged_line");
		expect(readCursor("session:corrupt").stopped).toContain("storage inconsistency");

		// Healthy sibling still uploaded and advanced its cursor!
		const healthy = readCursor("session:healthy");
		expect(healthy.stopped).toBeUndefined();
		expect(healthy.length).toBe(Buffer.byteLength(`{"ok":true}\n`, "utf8"));
	});

	it("bisects sticky #maxUnits on 413 batch_commit_too_large, preserves solo heads, handles Herder docs under shrunk budget, and recovers on accept", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const token = `pkn_${randomBytes(32).toString("base64url")}`;
		let ready = false;
		const batchStreamCounts: number[] = [];
		const fake = createFakeIngestTransport({
			onBatch: (batch) => {
				batchStreamCounts.push(batch.payload.streams.length);
				// Reject any multi-stream batch with > 2 streams to force sticky #maxUnits bisection
				if (batch.payload.streams.length > 2) {
					return { status: 413, text: JSON.stringify({ error: "batch_commit_too_large" }) };
				}
				return undefined;
			},
		});

		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => (ready ? { url: "https://pika.example", credential: token } : undefined),
			transport: fake.transport,
			stageLineThresholdBytes: 512,
			maxStagedLineBytes: 4096,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => service.stop());

		// Open 6 small streams so first attempt sends all together -> 413 -> bisects -> succeeds!
		for (let i = 0; i < 6; i++) {
			const f = join(home.agentSessions, `s${i}.jsonl`);
			writeFileSync(f, `{"i":${i}}\n`, "utf8");
			await service.openStream({ key: `session:s${i}`, kind: "session", path: f });
		}
		// Also attach a Herder run with goalMd + planMd so it flushes cleanly alongside shrunk budgets
		const hDir = join(ws.dir, "herder-run-bisect");
		mkdirSync(hDir, { recursive: true });
		const jPath = join(hDir, "journal.jsonl");
		const gPath = join(hDir, "goal.md");
		const pPath = join(hDir, "plan.md");
		writeFileSync(jPath, "", "utf8");
		writeFileSync(gPath, "# Goal\n", "utf8");
		writeFileSync(pPath, "# Plan\n", "utf8");
		service.herderRun({ runId: "run_bisect", journalPath: jPath, goalPath: gPath, planPath: pPath });

		ready = true;
		await service.flush();

		expect(batchStreamCounts[0]).toBeGreaterThan(2);
		for (let i = 0; i < 6; i++) {
			const st: { length: number; stopped?: string } = JSON.parse(
				readFileSync(join(home.home, "pika", "streams", `${encodeURIComponent(`session:s${i}`)}.json`), "utf8"),
			);
			expect(st.stopped).toBeUndefined();
			expect(st.length).toBeGreaterThan(0);
		}
		const herderSent = fake.batches.flatMap((b) => b.payload.streams).find((s) => s.key === "herder:run_bisect");
		expect(herderSent?.goalMd).toBe("# Goal\n");
		expect(herderSent?.planMd).toBe("# Plan\n");
	});
});
