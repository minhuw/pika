// RFC-002/004/006 owner auth (Loopback + PKCE S256 pko_ minting, 403 non-escalation, pkn_ boundary,
// ?v=2 client-initiated WS ping/pong, <=2 s 4401 WS revocation teardown, telemetry + Server-Timing)
// and real packages/pika-node managed agent.* RPC (afterEntryId, agent.entries, agent.entry_read,
// approval, SIGKILL host_exit recovery, agent.archive/resume/delete) through the real pika binary.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import {
	finishClientHandshake,
	generateIdentity,
	startHandshake,
	type AgentAttachEntry,
	type AgentInfo,
	type ChannelBody,
	type Identity,
	type NodeMessage,
	type Results,
	type ServerToClient,
	type Session,
} from "@pika/protocol";
import { ReadApi } from "./api.ts";
import { check, checkEqual, checkMatches, createTempDir, log, pkcePair, removeDir, waitFor } from "./util.ts";

const PKO_PATTERN = /^pko_[A-Za-z0-9_-]{43}$/;
const REPO = join(import.meta.dirname, "..");
const PIKA_NODE_RUN_URL = pathToFileURL(join(REPO, "packages", "pika-node", "src", "run.ts")).href;
const PIKA_NODE_PATHS_URL = pathToFileURL(join(REPO, "packages", "pika-node", "src", "paths.ts")).href;
const MOCK_AGENT_HOST_PATH = join(REPO, "packages", "pika-node", "tests", "fixtures", "mock-agent-host.mjs");

export interface NodeOwnerTargets {
	url: string;
	api: ReadApi;
	cwd: string;
	nodeId: string;
	nodeCredential: string;
	nodeBin?: string;
}

interface WsProbe {
	status: number;
	ws?: WebSocket;
	messages: ServerToClient[];
	closed: Promise<{ code: number; reason: string }>;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${label}`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

function openWs(url: string, headers: Record<string, string> = {}): Promise<WsProbe> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { headers });
		const messages: ServerToClient[] = [];
		let settled = false;
		const closed = new Promise<{ code: number; reason: string }>((res) => {
			ws.once("close", (code, reason) => res({ code, reason: reason.toString("utf8") }));
		});
		ws.on("message", (raw) => {
			const msg = JSON.parse(raw.toString("utf8")) as ServerToClient;
			messages.push(msg);
		});
		ws.once("open", () => {
			if (settled) return;
			settled = true;
			resolve({ status: 101, ws, messages, closed });
		});
		ws.once("unexpected-response", (req, res) => {
			if (settled) return;
			settled = true;
			res.resume();
			req.destroy();
			ws.terminate();
			resolve({ status: res.statusCode ?? 0, messages, closed });
		});
		ws.once("error", (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		});
	});
}

async function mintLoopbackPkce(baseUrl: string, cookie: string, clientName: string): Promise<{ id: string; name: string; token: string }> {
	const base = baseUrl.replace(/\/+$/, "");
	const { verifier, challenge } = pkcePair();
	const state = randomBytes(12).toString("base64url");
	let resolveCb!: (cb: { code: string; state: string }) => void;
	const callbackReceived = new Promise<{ code: string; state: string }>((res) => {
		resolveCb = res;
	});
	const loopback = createServer((req, res) => {
		const u = new URL(req.url ?? "/", "http://127.0.0.1");
		if (u.pathname !== "/callback") {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { "content-type": "text/plain" }).end("ok");
		resolveCb({ code: u.searchParams.get("code") ?? "", state: u.searchParams.get("state") ?? "" });
	});
	await new Promise<void>((res) => loopback.listen(0, "127.0.0.1", () => res()));
	try {
		const port = (loopback.address() as AddressInfo).port;
		const redirectUri = `http://127.0.0.1:${port}/callback`;
		const qs = new URLSearchParams({
			response_type: "code",
			code_challenge: challenge,
			code_challenge_method: "S256",
			redirect_uri: redirectUri,
			state,
			client_name: clientName,
		});
		const authUrl = `${base}/auth/client/authorize?${qs.toString()}`;
		const getRes = await fetch(authUrl, { headers: { cookie }, redirect: "manual" });
		const html = await getRes.text();
		checkEqual(getRes.status, 200, "GET /auth/client/authorize returns 200");
		checkEqual(getRes.headers.get("cache-control"), "no-store", "authorize response is no-store");
		const csrf = /<input[^>]+name=["']_?csrf[_a-z]*["'][^>]+value=["']([^"']+)["']/i.exec(html)?.[1];
		check(csrf && csrf.length > 0, "authorize HTML includes CSRF token");

		const postRes = await fetch(authUrl, {
			method: "POST",
			headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ approve: "1", csrf_token: csrf }).toString(),
			redirect: "manual",
		});
		checkEqual(postRes.status, 302, "POST /auth/client/authorize redirects to loopback");
		const location = postRes.headers.get("location") ?? "";
		check(location.startsWith(`${redirectUri}?`), `unexpected redirect location: ${location}`);
		const cbRes = await fetch(location);
		await cbRes.text();
		const cb = await callbackReceived;
		checkEqual(cb.state, state, "loopback callback preserves PKCE state");
		check(cb.code.length > 0, "loopback callback carries authorization code");

		const tokRes = await fetch(`${base}/auth/clients/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: cb.code, code_verifier: verifier, redirect_uri: redirectUri }),
		});
		checkEqual(tokRes.status, 200, "POST /auth/clients/token exchanges PKCE code");
		const minted = (await tokRes.json()) as { id: string; name: string; token: string };
		checkMatches(minted.token, PKO_PATTERN, "minted pko_ token format");
		return minted;
	} finally {
		loopback.closeAllConnections();
		await new Promise<void>((res) => loopback.close(() => res()));
	}
}

async function openEncryptedChannel(
	ws: WebSocket,
	messages: ServerToClient[],
	identity: Identity,
	nodeId: string,
	pinnedFingerprint?: string,
): Promise<{ channel: string; session: Session; closeError?: string }> {
	const ref = `ref-${randomBytes(4).toString("hex")}`;
	const startIdx = messages.length;
	ws.send(JSON.stringify({ type: "open", ref, node: nodeId }));
	const opened = await waitFor(
		() => messages.slice(startIdx).find((m) => m.type === "opened" && m.ref === ref),
		10_000,
		"node channel opened",
		25,
	);
	check(opened.type === "opened", "expected opened frame");
	const channel = opened.channel;
	const pending = await startHandshake(identity, { channel, node: nodeId }, "e2e-owner");
	ws.send(JSON.stringify({ type: "frame", channel, body: pending.hs1 }));

	const hs2Frame = await waitFor(
		() => messages.slice(startIdx).find((m) => (m.type === "frame" || m.type === "close") && m.channel === channel),
		10_000,
		"hs2 or close",
		25,
	);
	if (hs2Frame.type === "close") return { channel, session: undefined as unknown as Session, closeError: hs2Frame.code };
	check(hs2Frame.type === "frame", `expected frame, got ${hs2Frame.type}`);
	const body = hs2Frame.body as ChannelBody;
	check(body.t === "hs2", `expected hs2, got ${body.t}`);
	const finished = await finishClientHandshake(pending, body, pinnedFingerprint);
	ws.send(JSON.stringify({ type: "frame", channel, body: finished.hs3 }));

	const outcome = await waitFor(
		() => {
			for (const m of messages.slice(startIdx)) {
				if (m.type === "close" && m.channel === channel) return { kind: "close" as const, code: m.code };
				if (m.type === "frame" && m.channel === channel && (m.body as ChannelBody).t === "rec") return { kind: "rec" as const };
			}
			return false;
		},
		10_000,
		"post-hs3 welcome or close",
		25,
	);
	if (outcome.kind === "close") return { channel, session: undefined as unknown as Session, closeError: outcome.code };
	return { channel, session: finished.session };
}

export async function checkNodeAndOwnerAuth(targets: NodeOwnerTargets): Promise<void> {
	const { url, api, cwd, nodeId, nodeCredential } = targets;
	const wsUrl = `${url.replace(/^http/, "ws")}/api/v1/node/connect`;

	// 1. Loopback + PKCE pko_ minting + owner access + hidden raw token.
	const c1 = await mintLoopbackPkce(url, api.authCookie, "e2e-owner-1");
	const bearer1 = ReadApi.withBearer(url, c1.token);
	checkEqual((await bearer1.raw("sessions")).status, 200, "Bearer pko_ GET /api/v1/sessions");
	checkEqual((await bearer1.raw("workspace/projects")).status, 200, "Bearer pko_ GET /api/v1/workspace/projects");
	const clientsList = await api.get<{ items: { id: string; name: string }[] }>("auth/clients");
	check(clientsList?.items.some((c) => c.id === c1.id), "cookie GET /api/v1/auth/clients lists minted client");
	check(!JSON.stringify(clientsList).includes(c1.token), "GET /api/v1/auth/clients never leaks raw pko_ token");

	// 2. Node management takes `pko_` like the cookie (SPEC.md, two-token boundary); account and credential management stays
	// cookie-only, and `pko_` & `pkn_` do not work in each other's place.
	for (const [method, path, want] of [
		["GET", "nodes", 200],
		["POST", "nodes/join-tickets", 201],
		["GET", "auth/clients", 403],
		["DELETE", `auth/clients/${c1.id}`, 403],
		["GET", "auth/sessions", 403],
	] as const) {
		const r = await bearer1.raw(path, {
			method,
			...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
		});
		checkEqual(r.status, want, `Bearer pko_ ${method} /api/v1/${path} returns ${want}`);
	}
	const pkoAuthorize = await fetch(
		`${url}/auth/client/authorize?response_type=code&code_challenge=abc&code_challenge_method=S256&redirect_uri=http://127.0.0.1:4321/callback&state=s&client_name=x`,
		{
			method: "POST",
			headers: { authorization: `Bearer ${c1.token}`, "content-type": "application/json" },
			body: JSON.stringify({ approve: true }),
			redirect: "manual",
		},
	);
	checkEqual(pkoAuthorize.status, 403, "Bearer pko_ cannot call POST /auth/client/authorize");
	await pkoAuthorize.text();
	const ingestRes = await fetch(`${url}/api/node/ingest/batch`, {
		method: "POST",
		headers: { authorization: `Bearer ${c1.token}`, "content-type": "application/json" },
		body: "{}",
	});
	checkEqual(ingestRes.status, 401, "pko_ rejected on /api/node/ingest/batch");
	await ingestRes.text();
	checkEqual((await api.agentRaw("sessions", c1.token)).status, 401, "pko_ rejected on /api/node/agent/sessions");

	// RFC-004/006 boundary: `Bearer pkn_` is strictly rejected with 403 on all owner `/api/v1/*` routes.
	const pknApi = ReadApi.withBearer(url, nodeCredential);
	checkEqual((await pknApi.raw("nodes")).status, 403, "Bearer pkn_ rejected with 403 on GET /api/v1/nodes");
	checkEqual(
		(await pknApi.raw("nodes/join-tickets", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status,
		403,
		"Bearer pkn_ rejected with 403 on POST /api/v1/nodes/join-tickets",
	);
	checkEqual((await pknApi.raw("telemetry")).status, 403, "Bearer pkn_ rejected with 403 on GET /api/v1/telemetry");

	// Owner telemetry endpoint returns 200 with Server-Timing & X-Pika-Req-Id headers.
	const telResp = await api.raw("telemetry");
	checkEqual(telResp.status, 200, "cookie GET /api/v1/telemetry returns 200");
	check(Boolean(telResp.headers.get("server-timing")), "GET /api/v1/telemetry includes Server-Timing header");
	check(Boolean(telResp.headers.get("x-pika-req-id")), "GET /api/v1/telemetry includes X-Pika-Req-Id header");
	const telJson = (await telResp.json()) as { storage?: { doSqlite?: unknown }; costEstimate?: unknown };
	check(Boolean(telJson.storage?.doSqlite && telJson.costEstimate), "GET /api/v1/telemetry payload contains storage.doSqlite and costEstimate");

	// 3. `?v=2` WS Origin boundary + client-initiated ping/pong + <= 2 s 4401 teardown on DELETE clients/:id and DELETE clients/self.
	const badCookieWs = await openWs(wsUrl, { cookie: api.authCookie, origin: "https://evil.example" });
	checkEqual(badCookieWs.status, 403, "cookie WS rejects cross-origin with 403");

	const ws1 = await openWs(wsUrl, { authorization: `Bearer ${c1.token}`, origin: "app://pika" });
	checkEqual(ws1.status, 101, "Bearer pko_ upgrades ?v=2 WS with Origin: app://pika");
	const w1Welcome = await waitFor(() => ws1.messages.find((m) => m.type === "welcome"), 5_000, "ws1 welcome", 25);
	check(w1Welcome.type === "welcome" && w1Welcome.transportVersion === 2, "ws1 welcome reports transportVersion === 2");
	const pongStart = ws1.messages.length;
	ws1.ws!.send(JSON.stringify({ type: "ping" }));
	await waitFor(() => ws1.messages.slice(pongStart).some((m) => m.type === "pong"), 5_000, "ws1 literal pong", 25);

	const t0 = Date.now();
	checkEqual((await api.del(`auth/clients/${c1.id}`)).status, 204, "cookie DELETE /api/v1/auth/clients/:id");
	const close1 = await withTimeout(ws1.closed, 2_000, "ws1 4401 close");
	checkEqual(close1.code, 4401, "DELETE clients/:id closes owner WS with 4401");
	check(Date.now() - t0 <= 2_000, `DELETE clients/:id WS teardown exceeded 2 s (${Date.now() - t0} ms)`);
	checkEqual((await bearer1.raw("sessions")).status, 401, "revoked pko_ token returns 401");

	const c2 = await mintLoopbackPkce(url, api.authCookie, "e2e-owner-self");
	const bearer2 = ReadApi.withBearer(url, c2.token);
	const ws2 = await openWs(wsUrl, { authorization: `Bearer ${c2.token}` });
	checkEqual(ws2.status, 101, "Bearer pko_ upgrades ?v=2 WS without Origin");
	await waitFor(() => ws2.messages.some((m) => m.type === "welcome"), 5_000, "ws2 welcome", 25);
	const t1 = Date.now();
	const delSelf = await bearer2.del("auth/clients/self");
	check(delSelf.status === 204 || delSelf.status === 200, `DELETE clients/self returned ${delSelf.status}`);
	const close2 = await withTimeout(ws2.closed, 2_000, "ws2 4401 close");
	checkEqual(close2.code, 4401, "DELETE clients/self closes owner WS with 4401");
	check(Date.now() - t1 <= 2_000, `DELETE clients/self WS teardown exceeded 2 s (${Date.now() - t1} ms)`);
	checkEqual((await bearer2.raw("sessions")).status, 401, "self-revoked pko_ token returns 401");

	// 4. Real packages/pika-node daemon over real pika server: encrypted channel + RFC-004 agent.* lifecycle.
	const nodeBin = targets.nodeBin ?? join(REPO, "packages", "pika-node", "bin", "pika-node");
	check(existsSync(nodeBin), `pika-node binary not found at ${nodeBin}`);
	check(existsSync(MOCK_AGENT_HOST_PATH), `mock-agent-host fixture not found at ${MOCK_AGENT_HOST_PATH}`);
	const homeDir = createTempDir("pika-node-e2e-");
	const nodeEnv: NodeJS.ProcessEnv = { ...process.env, PIKA_NODE_HOME: homeDir };
	const runNode = (args: string[], input?: string) => {
		const res = spawnSync(nodeBin, args, { input, encoding: "utf8", env: nodeEnv });
		checkEqual(res.status, 0, `pika-node ${args.join(" ")} failed: ${res.stderr} ${res.stdout}`);
		return res.stdout.trim();
	};

	const c3 = await mintLoopbackPkce(url, api.authCookie, "e2e-node-workspace");
	let ws3: WebSocket | undefined;
	let daemonChild: ReturnType<typeof spawn> | undefined;
	try {
		runNode(["server", url], `${nodeCredential}\n`);
		const daemonBoot = `
			import { runDaemon } from ${JSON.stringify(PIKA_NODE_RUN_URL)};
			import { paths } from ${JSON.stringify(PIKA_NODE_PATHS_URL)};
			await runDaemon(paths(), {
				exitOnStop: true,
				daemonOptions: { agentOptions: { workerPath: ${JSON.stringify(MOCK_AGENT_HOST_PATH)} } },
			});
		`;
		daemonChild = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "--input-type=module", "-e", daemonBoot], {
			env: nodeEnv,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const pidFile = join(homeDir, "run", "daemon.pid");
		await waitFor(() => existsSync(pidFile), 15_000, "pika-node daemon.pid", 50);
		const nodeFp = runNode(["identity"]).split(/\r?\n/).at(-1)!.trim();

		const probe3 = await openWs(wsUrl, { authorization: `Bearer ${c3.token}`, origin: "app://pika" });
		checkEqual(probe3.status, 101, "node workspace ?v=2 WS connected");
		ws3 = probe3.ws!;
		await waitFor(
			() => probe3.messages.some((m) => m.type === "nodes" && m.items.some((n) => n.id === nodeId && n.online)),
			15_000,
			`node ${nodeId} to appear online`,
			50,
		);

		const identity = await generateIdentity();
		const denied = await openEncryptedChannel(ws3, probe3.messages, identity, nodeId, nodeFp);
		checkEqual(denied.closeError, "client_not_allowed", "un-enrolled client rejected with client_not_allowed");

		runNode(["clients", "add", identity.fingerprint.slice(0, 24), "--admin"]);
		const { channel, session, closeError } = await openEncryptedChannel(ws3, probe3.messages, identity, nodeId, nodeFp);
		check(!closeError, `enrolled channel failed: ${closeError}`);

		const inner: NodeMessage[] = [];
		let decryptedCount = 0;
		const drain = async () => {
			const recs = probe3.messages.filter((m) => m.type === "frame" && m.channel === channel && (m.body as ChannelBody).t === "rec");
			while (decryptedCount < recs.length) {
				const frame = recs[decryptedCount++]!;
				if (frame.type === "frame" && (frame.body as ChannelBody).t === "rec") {
					inner.push(JSON.parse(await session.open(frame.body as { t: "rec"; n: number; ct: string })) as NodeMessage);
				}
			}
		};
		let reqSeq = 0;
		const rpc = async <K extends keyof Results>(type: K, payload: Record<string, unknown> = {}): Promise<Results[K]> => {
			const id = `r-${++reqSeq}`;
			ws3!.send(JSON.stringify({ type: "frame", channel, body: await session.seal(JSON.stringify({ type, id, ...payload })) }));
			const reply = await waitFor(
				async () => {
					await drain();
					return inner.find((m) => m.type === "reply" && m.id === id);
				},
				15_000,
				`reply for ${String(type)}`,
				25,
			);
			check(reply.type === "reply" && !reply.error, `${String(type)} failed: ${JSON.stringify(reply)}`);
			return reply.result as Results[K];
		};

		const welcome = await waitFor(
			async () => {
				await drain();
				return inner.find((m) => m.type === "welcome");
			},
			10_000,
			"inner welcome",
			25,
		);
		check(welcome.type === "welcome" && welcome.capabilities.includes("agent"), "node welcome advertises agent capability");

		// Spawn agent and verify RFC-004 `runState` + initial attach.
		const { agent } = await rpc("agent.spawn", { profile: { kind: "coding", cwd }, name: "e2e-managed" });
		checkEqual(agent.runState, "idle", "spawned agent starts idle");
		await rpc("agent.attach", { agentId: agent.agentId });

		// Send two turns, then verify incremental `agent.attach({ afterEntryId })` and backward paging `agent.entries`.
		await rpc("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "turn-one" } });
		const afterTurn1 = await rpc("agent.attach", { agentId: agent.agentId });
		check(afterTurn1.entries.length >= 2, `expected >= 2 entries after turn 1, got ${afterTurn1.entries.length}`);
		const firstLeafId = afterTurn1.leafId!;
		check(Boolean(firstLeafId), "leafId populated after turn 1");

		await rpc("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "turn-two" } });
		const incremental = await rpc("agent.attach", { agentId: agent.agentId, afterEntryId: firstLeafId });
		checkEqual(incremental.resync, false, "incremental afterEntryId attach does not require resync");
		check(incremental.entries.length >= 2, "incremental afterEntryId attach returns only newer entries");
		const paged = await rpc("agent.entries", { agentId: agent.agentId, beforeEntryId: incremental.entries[0]!.id, limit: 2 });
		check(paged.entries.length >= 1, "agent.entries backward pagination returns older entries");

		// Oversized 2 MiB entry stub + chunked `agent.entry_read` reassembly.
		await rpc("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "WRITE_OVERSIZED_2MIB" } });
		const withOversized = await rpc("agent.attach", { agentId: agent.agentId, afterEntryId: incremental.leafId ?? undefined });
		const stub = withOversized.entries.find((e: AgentAttachEntry) => e.id === "entry-2mib");
		check(stub && "oversized" in stub && stub.oversized === true, "2 MiB entry returned as oversized stub");
		let offset = 0;
		let totalRead = 0;
		for (;;) {
			const chunk = await rpc("agent.entry_read", {
				agentId: agent.agentId,
				entryId: "entry-2mib",
				offset,
				length: 512 * 1024,
			});
			totalRead += chunk.byteLength;
			offset += chunk.byteLength;
			if (chunk.eof) break;
		}
		check(totalRead >= 2 * 1024 * 1024, `expected >= 2 MiB reassembled from agent.entry_read, got ${totalRead}`);

		// Blocking approval UI request + `agent.respond`.
		const approvalStart = inner.length;
		await rpc("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "TRIGGER_CONFIRM req-e2e-1" } });
		const uiReq = await waitFor(
			async () => {
				await drain();
				return inner.slice(approvalStart).find((m) => m.type === "agent.event" && m.agentId === agent.agentId && m.event.type === "extension_ui_request");
			},
			10_000,
			"extension_ui_request",
			25,
		);
		check(uiReq.type === "agent.event" && uiReq.event.type === "extension_ui_request", "ui request event received");
		const reqObj = (uiReq.event as { request?: { id?: string } }).request;
		check(Boolean(reqObj?.id), "ui request carries request.id");
		const turnEndStart = inner.length;
		await rpc("agent.respond", { agentId: agent.agentId, requestId: reqObj!.id!, response: { confirmed: true } });
		await waitFor(
			async () => {
				await drain();
				return inner.slice(turnEndStart).some((m) => m.type === "agent.event" && m.agentId === agent.agentId && m.event.type === "turn_end");
			},
			10_000,
			"turn_end after approval",
			25,
		);

		// SIGKILL worker crash -> `host_exit` isolation event + `runState: "interrupted"` + cleared pendingRequests.
		await rpc("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "HANG_WITH_TOOL_CALL tc-e2e-crash" } });
		const liveList = await rpc("agent.list", { includeArchived: true });
		const liveAgent = liveList.agents.find((a: AgentInfo) => a.agentId === agent.agentId);
		check(liveAgent?.pid && liveAgent.pid > 0, "live agent reports worker pid");
		const crashStart = inner.length;
		process.kill(liveAgent.pid!, "SIGKILL");
		const hostExit = await waitFor(
			async () => {
				await drain();
				return inner.slice(crashStart).find((m) => m.type === "agent.event" && m.agentId === agent.agentId && m.event.type === "host_exit");
			},
			10_000,
			"host_exit event after worker SIGKILL",
			25,
		);
		check(hostExit.type === "agent.event" && hostExit.event.type === "host_exit", "host_exit event delivered");
		const afterCrash = await rpc("agent.attach", { agentId: agent.agentId });
		checkEqual(afterCrash.runState, "interrupted", "agent enters interrupted runState after host_exit");
		checkEqual(afterCrash.pendingRequests, [], "pendingRequests cleared after host_exit");

		// `agent.archive`, `agent.resume`, and `agent.delete`.
		const archived = await rpc("agent.archive", { agentId: agent.agentId, archived: true });
		checkEqual(archived.agent.archived, true, "agent.archive marks agent archived");
		const resumed = await rpc("agent.resume", { sessionId: agent.sessionId });
		checkEqual(resumed.agent.sessionId, agent.sessionId, "agent.resume rehydrates archived/interrupted session");
		const deleted = await rpc("agent.delete", { sessionId: agent.sessionId });
		checkEqual(deleted.deleted, true, "agent.delete removes session from catalog and disk");

		log("node & owner auth: RFC-002/004/006 PKCE pko_, pkn_ 403 boundary, ?v=2 ping, <=2 s 4401 teardown, telemetry, and agent.* lifecycle verified");
	} finally {
		ws3?.terminate();
		await api.del(`auth/clients/${c3.id}`).catch(() => {});
		const pidFile = join(homeDir, "run", "daemon.pid");
		if (existsSync(pidFile)) {
			let pid = Number.NaN;
			try {
				pid = Number(readFileSync(pidFile, "utf8").trim());
			} catch {
				/* already gone */
			}
			spawnSync(nodeBin, ["stop"], { encoding: "utf8", env: nodeEnv });
			if (Number.isFinite(pid)) {
				await waitFor(
					() => {
						try {
							process.kill(pid, 0);
							return false;
						} catch {
							return true;
						}
					},
					5_000,
					"pika-node exit",
					50,
				).catch(() => {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						/* gone */
					}
				});
			}
		}
		if (daemonChild && daemonChild.exitCode === null) {
			daemonChild.kill("SIGKILL");
		}
		removeDir(homeDir);
	}
}
