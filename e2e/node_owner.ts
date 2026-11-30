// RFC-002 owner auth (Loopback + PKCE S256 pko_ minting, 403 non-escalation, <=2 s 4401 WS revocation teardown)
// and real packages/pika-node managed agent.* RPC (spawn, attach, approval, stop) through the real pika binary.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import WebSocket from "ws";
import { finishClientHandshake, generateIdentity, startHandshake, type Identity, type Session } from "../packages/pika-node/src/crypto.ts";
import type { AgentInfo, ChannelBody, NodeMessage, ServerToClient } from "../packages/pika-node/src/protocol.ts";
import { ReadApi } from "./api.ts";
import { FAUX_PI_RPC_PATH } from "./support/faux-pi-rpc.ts";
import { check, checkEqual, checkMatches, createTempDir, log, pkcePair, removeDir, waitFor } from "./util.ts";

const PKO_PATTERN = /^pko_[A-Za-z0-9_-]{43}$/;
const REPO = join(import.meta.dirname, "..");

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
			(value) => { clearTimeout(timer); resolve(value); },
			(err) => { clearTimeout(timer); reject(err); },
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
			if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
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
	const callbackReceived = new Promise<{ code: string; state: string }>((res) => { resolveCb = res; });
	const loopback = createServer((req, res) => {
		const u = new URL(req.url ?? "/", "http://127.0.0.1");
		if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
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
			body: new URLSearchParams({ approve: "1", _csrf: csrf }).toString(),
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

		const tokRes = await fetch(`${base}/api/v1/auth/clients/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: cb.code, code_verifier: verifier, redirect_uri: redirectUri }),
		});
		checkEqual(tokRes.status, 200, "POST /api/v1/auth/clients/token exchanges PKCE code");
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

	const outcome = await waitFor(() => {
		for (const m of messages.slice(startIdx)) {
			if (m.type === "close" && m.channel === channel) return { kind: "close" as const, code: m.code };
			if (m.type === "frame" && m.channel === channel && (m.body as ChannelBody).t === "rec") return { kind: "rec" as const };
		}
		return false;
	}, 10_000, "post-hs3 welcome or close", 25);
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
	checkEqual((await bearer1.raw("deck/projects")).status, 200, "Bearer pko_ GET /api/v1/deck/projects");
	const clientsList = await api.get<{ items: { id: string; name: string }[] }>("auth/clients");
	check(clientsList?.items.some((c) => c.id === c1.id), "cookie GET /api/v1/auth/clients lists minted client");
	check(!JSON.stringify(clientsList).includes(c1.token), "GET /api/v1/auth/clients never leaks raw pko_ token");

	// 2. 403 non-escalation on cookie-only management endpoints & cross-token isolation.
	for (const [method, path] of [
		["GET", "devices"],
		["GET", "nodes"],
		["GET", "auth/clients"],
		["DELETE", `auth/clients/${c1.id}`],
		["GET", "auth/sessions"],
	] as const) {
		const r = await bearer1.raw(path, { method });
		checkEqual(r.status, 403, `Bearer pko_ ${method} /api/v1/${path} returns 403`);
	}
	const pkoAuthorize = await fetch(`${url}/auth/client/authorize?response_type=code&code_challenge=abc&code_challenge_method=S256&redirect_uri=http://127.0.0.1:4321/callback&state=s&client_name=x`, {
		method: "POST",
		headers: { authorization: `Bearer ${c1.token}`, "content-type": "application/json" },
		body: JSON.stringify({ approve: true }),
		redirect: "manual",
	});
	checkEqual(pkoAuthorize.status, 403, "Bearer pko_ cannot call POST /auth/client/authorize");
	await pkoAuthorize.text();
	const ingestRes = await fetch(`${url}/api/ingest/v1/batch`, { method: "POST", headers: { authorization: `Bearer ${c1.token}`, "content-type": "application/json" }, body: "{}" });
	checkEqual(ingestRes.status, 401, "pko_ rejected on /api/ingest/v1/batch");
	await ingestRes.text();
	checkEqual((await api.agentRaw("sessions", c1.token)).status, 401, "pko_ rejected on /api/agent/v1/sessions");

	// 3. WS Origin boundary + <= 2 s 4401 teardown on DELETE clients/:id and DELETE clients/self.
	const badCookieWs = await openWs(wsUrl, { cookie: api.authCookie, origin: "https://evil.example" });
	checkEqual(badCookieWs.status, 403, "cookie WS rejects cross-origin with 403");

	const ws1 = await openWs(wsUrl, { authorization: `Bearer ${c1.token}`, origin: "app://pika" });
	checkEqual(ws1.status, 101, "Bearer pko_ upgrades WS with Origin: app://pika");
	await waitFor(() => ws1.messages.some((m) => m.type === "welcome"), 5_000, "ws1 welcome", 25);
	const t0 = Date.now();
	checkEqual((await api.del(`auth/clients/${c1.id}`)).status, 204, "cookie DELETE /api/v1/auth/clients/:id");
	const close1 = await withTimeout(ws1.closed, 2_000, "ws1 4401 close");
	checkEqual(close1.code, 4401, "DELETE clients/:id closes owner WS with 4401");
	check(Date.now() - t0 <= 2_000, `DELETE clients/:id WS teardown exceeded 2 s (${Date.now() - t0} ms)`);
	checkEqual((await bearer1.raw("sessions")).status, 401, "revoked pko_ token returns 401");

	const c2 = await mintLoopbackPkce(url, api.authCookie, "e2e-owner-self");
	const bearer2 = ReadApi.withBearer(url, c2.token);
	const ws2 = await openWs(wsUrl, { authorization: `Bearer ${c2.token}` });
	checkEqual(ws2.status, 101, "Bearer pko_ upgrades WS without Origin");
	await waitFor(() => ws2.messages.some((m) => m.type === "welcome"), 5_000, "ws2 welcome", 25);
	const t1 = Date.now();
	const delSelf = await bearer2.del("auth/clients/self");
	check(delSelf.status === 204 || delSelf.status === 200, `DELETE clients/self returned ${delSelf.status}`);
	const close2 = await withTimeout(ws2.closed, 2_000, "ws2 4401 close");
	checkEqual(close2.code, 4401, "DELETE clients/self closes owner WS with 4401");
	check(Date.now() - t1 <= 2_000, `DELETE clients/self WS teardown exceeded 2 s (${Date.now() - t1} ms)`);
	checkEqual((await bearer2.raw("sessions")).status, 401, "self-revoked pko_ token returns 401");

	// 4. Real packages/pika-node daemon over real pika server: encrypted channel + agent.spawn/attach/approval/stop.
	const nodeBin = targets.nodeBin ?? join(REPO, "packages", "pika-node", "bin", "pika-node");
	check(existsSync(nodeBin), `pika-node binary not found at ${nodeBin}`);
	const homeDir = createTempDir("pika-node-e2e-");
	const binDir = join(homeDir, "bin");
	mkdirSync(binDir, { recursive: true });
	const piShim = join(binDir, "pi");
	writeFileSync(piShim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --experimental-strip-types --no-warnings=ExperimentalWarning ${JSON.stringify(FAUX_PI_RPC_PATH)} "$@"\n`, "utf8");
	chmodSync(piShim, 0o755);

	const nodeEnv: NodeJS.ProcessEnv = { ...process.env, PIKA_NODE_HOME: homeDir, PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
	delete nodeEnv.PIKA_NODE_PI_PATH;
	const runNode = (args: string[], input?: string) => {
		const res = spawnSync(nodeBin, args, { input, encoding: "utf8", env: nodeEnv });
		checkEqual(res.status, 0, `pika-node ${args.join(" ")} failed: ${res.stderr} ${res.stdout}`);
		return res.stdout.trim();
	};

	const c3 = await mintLoopbackPkce(url, api.authCookie, "e2e-node-deck");
	let ws3: WebSocket | undefined;
	try {
		runNode(["server", url], `${nodeCredential}\n`);
		runNode(["start"]);
		const nodeFp = runNode(["identity"]).split(/\r?\n/).at(-1)!.trim();

		const probe3 = await openWs(wsUrl, { authorization: `Bearer ${c3.token}`, origin: "app://pika" });
		checkEqual(probe3.status, 101, "node deck WS connected");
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

		runNode(["clients", "add", identity.fingerprint.slice(0, 24)]);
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
		const rpc = async <T>(type: string, payload: Record<string, unknown> = {}): Promise<T> => {
			const id = `r-${++reqSeq}`;
			ws3!.send(JSON.stringify({ type: "frame", channel, body: await session.seal(JSON.stringify({ type, id, ...payload })) }));
			const reply = await waitFor(async () => {
				await drain();
				return inner.find((m) => m.type === "reply" && m.id === id);
			}, 15_000, `reply for ${type}`, 25);
			check(reply.type === "reply" && !reply.error, `${type} failed: ${JSON.stringify(reply)}`);
			return reply.result as T;
		};

		const welcome = await waitFor(async () => { await drain(); return inner.find((m) => m.type === "welcome"); }, 10_000, "inner welcome", 25);
		check(welcome.type === "welcome" && welcome.capabilities.includes("agent"), "node welcome advertises agent capability");

		const { agent } = await rpc<{ agent: AgentInfo }>("agent.spawn", { cwd, name: "e2e-managed" });
		checkEqual(agent.status, "waiting_input", "spawned agent starts waiting_input");
		await rpc("agent.attach", { agentId: agent.agentId });
		await rpc("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "[approve] hello managed" } });

		const uiReq = await waitFor(async () => {
			await drain();
			return inner.find((m) => m.type === "agent.event" && m.agentId === agent.agentId && m.event.type === "extension_ui_request");
		}, 10_000, "extension_ui_request", 25);
		check(uiReq.type === "agent.event" && typeof uiReq.event.id === "string", "ui request carries id");
		await rpc("agent.respond", { agentId: agent.agentId, requestId: uiReq.event.id, response: { confirmed: true } });

		await waitFor(async () => {
			await drain();
			return inner.some((m) => m.type === "agent.event" && m.agentId === agent.agentId && m.event.type === "agent_settled");
		}, 10_000, "agent_settled after approval", 25);

		await rpc("agent.stop", { agentId: agent.agentId });
		await waitFor(async () => {
			await drain();
			return inner.some((m) => m.type === "agent.removed" && m.agentId === agent.agentId);
		}, 10_000, "agent.removed", 25);
		log("node & owner auth: RFC-002 PKCE pko_, 403 non-escalation, <=2 s 4401 WS teardown, and encrypted pika-node agent.* verified");
	} finally {
		ws3?.terminate();
		await api.del(`auth/clients/${c3.id}`).catch(() => {});
		const pidFile = join(homeDir, "run", "daemon.pid");
		if (existsSync(pidFile)) {
			let pid = Number.NaN;
			try {
				pid = Number(readFileSync(pidFile, "utf8").trim());
			} catch { /* already gone */ }
			spawnSync(nodeBin, ["stop"], { encoding: "utf8", env: nodeEnv });
			if (Number.isFinite(pid)) {
				await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5_000, "pika-node exit", 50).catch(() => {
					try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
				});
			}
		}
		removeDir(homeDir);
	}
}
