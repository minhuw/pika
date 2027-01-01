// pika unified `/api/node/ws` Relay end to end (RFC-004 §3.2.4, RFC-006 §5.1, Wave 2):
// Two nodes (A & B) connect over unified multiplexed `/api/node/ws` using `pkn_` credentials,
// complete `hello` -> `welcome` (transportVersion: 2), exchange client-initiated `{"type":"ping"}` -> `{"type":"pong"}`,
// upsert sessions via `session.upsert`, exchange 1:1 messages + `ack` receipts + bounded hop chains without a server
// chain limit, test offline `session.remove` + mailbox TTL expiry + browser route `POST /api/v1/relay/messages`, rename
// Node A on `/settings/nodes`, send from `/active` dashboard in Chrome, and verify revoking Node B closes its
// `/api/node/ws` WebSocket with close code 4401 within 2 seconds.
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { generateIdentity, toBase64Url } from "@pika/protocol";
import type { ReadApi } from "./api.ts";
import type { Ui } from "./browser.ts";
import { check, checkEqual, log, waitFor } from "./util.ts";

/** The scripted chain ends itself after nine messages. */
const CHAIN_HOPS = 9;
/** What the server counts for a message of a local session without a cloud turn, whatever `hops` the client sends. */
const LOCAL_HOPS = 1;
const QUESTION = "What is the build status?";
const ANSWER = "The build is green.";
const LATE = "Here is a late note.";
const WEB_ROUTE_TEXT = "Please run the tests too. (sent through the browser route)";
const WEB_UI_TEXT = "Thanks, that is all for today.\nSent from the Active sessions page.";
const chainText = (hop: number) => `chain hop ${hop}`;
/** A's node name after the dashboard check renames it: free text, sorted before B's. */
const RENAMED_A = "Ana's workstation ✓";

export interface RelayTargets {
	url: string;
	api: ReadApi;
	/** Holds any temporary workspace paths for relay checks. */
	root: string;
	/** Unused in v2 multiplexed socket check, kept for call-site compatibility. */
	pidFile: string;
	machines: { a: Machine; b: Machine };
	/** The server's PIKA_RELAY_TTL_SECS. */
	ttlSeconds: number;
}

/** `deviceId` is the node's id; `device` is its name; `token` is its `pkn_` credential. */
interface Machine {
	deviceId: string;
	device: string;
	token: string;
	name: string;
	project: string;
}

interface OnlineSession {
	id: string;
	device: string;
	deviceName?: string;
	host: string;
	name?: string;
	title?: string;
	cwd: string;
	project: string;
	model?: string;
	state: string;
	connectedAt: string;
	stateSince: string;
	lastSeenAt: string;
	recorded: boolean;
}

interface RelayEvent {
	id: string;
	at: string;
	from: { kind: string; sessionId?: string };
	to: { sessionId: string };
	status: string;
	reason?: string;
	deliveredAt?: string;
	urgent: boolean;
	replyTo?: string;
	hops: number;
	text: string;
}

interface RelayFrame {
	type: string;
	[key: string]: unknown;
}

interface RelayV2Conn {
	ws: WebSocket;
	frames: RelayFrame[];
	closed: Promise<{ code: number; reason: string }>;
	send(frame: Record<string, unknown>): void;
	waitFrame(predicate: (frame: RelayFrame) => boolean, label: string, timeoutMs?: number, fromIndex?: number): Promise<RelayFrame>;
	close(): void;
}

function probeUpgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { headers });
		let settled = false;
		ws.once("open", () => {
			if (settled) return;
			settled = true;
			ws.terminate();
			resolve(101);
		});
		ws.once("unexpected-response", (req, res) => {
			if (settled) return;
			settled = true;
			res.resume();
			req.destroy();
			ws.terminate();
			resolve(res.statusCode ?? 0);
		});
		ws.once("error", (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		});
	});
}

async function connectNodeWs(baseUrl: string, token: string, hostName: string): Promise<RelayV2Conn> {
	const wsUrl = `${baseUrl.replace(/^http/, "ws")}/api/node/ws`;
	const identity = await generateIdentity();
	const publicKey = toBase64Url(identity.spki);
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
		const frames: RelayFrame[] = [];
		let settled = false;
		const closed = new Promise<{ code: number; reason: string }>((res) => {
			ws.once("close", (code, reason) => res({ code, reason: reason.toString("utf8") }));
		});
		ws.on("message", (raw) => {
			try {
				const parsed = JSON.parse(raw.toString("utf8")) as RelayFrame;
				frames.push(parsed);
			} catch {
				// Ignore malformed frames
			}
		});
		ws.once("open", () => {
			if (settled) return;
			settled = true;
			ws.send(JSON.stringify({
				type: "hello",
				protocolVersions: [1],
				nodeVersion: "e2e",
				publicKey,
				host: hostName,
			}));
			resolve({
				ws,
				frames,
				closed,
				send(frame) {
					ws.send(JSON.stringify(frame));
				},
				waitFrame(predicate, label, timeoutMs = 15_000, fromIndex = 0) {
					return waitFor(() => frames.slice(fromIndex).find(predicate) ?? false, timeoutMs, label, 25);
				},
				close() {
					ws.close(1000, "done");
				},
			});
		});
		ws.once("unexpected-response", (req, res) => {
			if (settled) return;
			settled = true;
			res.resume();
			req.destroy();
			ws.terminate();
			reject(new Error(`/api/node/ws connect rejected with HTTP ${res.statusCode}`));
		});
		ws.once("error", (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		});
	});
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${label}`)), ms);
		promise.then(
			(val) => {
				clearTimeout(timer);
				resolve(val);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

export async function checkRelay(browser: Ui, t: RelayTargets): Promise<void> {
	const wsEndpoint = `${t.url.replace(/^http/, "ws")}/api/node/ws`;
	const theme = browser.theme;
	const { a: ma, b: mb } = t.machines;
	const sidA = `relay-e2e-a-${randomUUID().slice(0, 8)}`;
	const sidB = `relay-e2e-b-${randomUUID().slice(0, 8)}`;
	const cwdA = `/tmp/pika-relay/${ma.project}`;
	const cwdB = `/tmp/pika-relay/${mb.project}`;

	// 1. Reject unauthenticated and legacy `pika_` connections on `/api/node/ws`.
	checkEqual(await probeUpgradeStatus(wsEndpoint), 401, "/api/node/ws without token returns 401");
	checkEqual(
		await probeUpgradeStatus(wsEndpoint, { authorization: `Bearer pika_${"a".repeat(64)}` }),
		401,
		"/api/node/ws with legacy pika_ token returns 401",
	);

	const connA = await connectNodeWs(t.url, ma.token, ma.device);
	const connB = await connectNodeWs(t.url, mb.token, mb.device);
	try {
		// 2. Verify unified welcome (transportVersion: 2, node) + client-initiated ping/pong.
		const welcomeA = await connA.waitFrame((f) => f.type === "welcome", "/api/node/ws welcome for A");
		const welcomeB = await connB.waitFrame((f) => f.type === "welcome", "/api/node/ws welcome for B");
		checkEqual(welcomeA.transportVersion, 2, "node ws A transportVersion");
		checkEqual(welcomeB.transportVersion, 2, "node ws B transportVersion");
		checkEqual(welcomeA.node, ma.deviceId, "node ws A welcome node");
		checkEqual(welcomeB.node, mb.deviceId, "node ws B welcome node");

		const pingIdx = connA.frames.length;
		connA.send({ type: "ping" });
		await connA.waitFrame((f) => f.type === "pong", "/api/node/ws literal pong reply", 5_000, pingIdx);
		log("node ws relay: connected A & B with pkn_, verified transportVersion=2 and client-initiated ping/pong");

		// 3. Upsert catalog sessions via `session.upsert` and verify browser route `GET /api/v1/relay/sessions`.
		const upsertSession = async (conn: RelayV2Conn, sid: string, machine: Machine, cwd: string) => {
			const idx = conn.frames.length;
			conn.send({
				type: "session.upsert",
				sessions: [
					{
						sessionId: sid,
						name: machine.name,
						cwd,
						project: machine.project,
						archived: false,
						pinned: false,
						subscribeRoomWakeups: true,
					},
				],
			});
			const ack = await conn.waitFrame((f) => f.type === "session.upsert.ok", `session.upsert.ok for ${sid}`, 10_000, idx);
			checkEqual(ack.count, 1, `session.upsert.ok count for ${sid}`);
		};

		await upsertSession(connA, sidA, ma, cwdA);
		await upsertSession(connB, sidB, mb, cwdB);

		const onlineSessions = async () => (await t.api.get<{ items: OnlineSession[] }>("relay/sessions"))?.items ?? [];
		const events = async () => (await t.api.get<{ items: RelayEvent[] }>("relay/events?limit=500"))?.items ?? [];

		const listed = await waitFor(
			async () => {
				const items = await onlineSessions();
				return items.length === 2 ? items : undefined;
			},
			10_000,
			"both relay v2 sessions online on GET /api/v1/relay/sessions",
		);
		// Sorted by node name: Bo's notebook (B) before workstation (A).
		checkEqual(
			listed.map((item) => ({ id: item.id, device: item.device, deviceName: item.deviceName, name: item.name, project: item.project })),
			[
				{ id: sidB, device: mb.deviceId, deviceName: mb.device, name: mb.name, project: mb.project },
				{ id: sidA, device: ma.deviceId, deviceName: ma.device, name: ma.name, project: ma.project },
			],
			"online relay v2 sessions on browser route",
		);
		log(`relay v2: A (${sidA}) and B (${sidB}) online via session.upsert`);

		// 4. 1:1 send from A -> B, ack from B, reply from B -> A. The server counts hops itself (RELAY.md): a local session
		// without a cloud turn is always 1, whether the client claims fewer or more.
		const sendAndReceive = async (
			sender: RelayV2Conn,
			fromSessionId: string,
			receiver: RelayV2Conn,
			toSessionId: string,
			text: string,
			claimedHops: number,
			replyTo?: string,
		): Promise<string> => {
			const clientId = randomUUID();
			const sIdx = sender.frames.length;
			const rIdx = receiver.frames.length;
			sender.send({
				type: "send",
				clientId,
				fromSessionId,
				to: toSessionId,
				text,
				hops: claimedHops,
				...(replyTo ? { replyTo } : {}),
			});
			const sentFrame = await sender.waitFrame(
				(f) => f.type === "sent" && f.clientId === clientId,
				`sent ack for ${text}`,
				10_000,
				sIdx,
			);
			const msgId = String(sentFrame.id);
			checkEqual(sentFrame.status, "delivered", `delivery status for ${text}`);
			const recv = await receiver.waitFrame(
				(f) => f.type === "message" && (f.id === msgId || f.messageId === msgId),
				`message ${msgId} received`,
				10_000,
				rIdx,
			);
			checkEqual(recv.text, text, `received text for ${msgId}`);
			checkEqual(recv.hops, LOCAL_HOPS, `received hops for ${msgId}, sent with hops ${claimedHops}`);
			if (replyTo) checkEqual(recv.replyTo, replyTo, `received replyTo for ${msgId}`);
			receiver.send({ type: "ack", sessionId: toSessionId, messageId: msgId, id: msgId });
			return msgId;
		};

		const askId = await sendAndReceive(connA, sidA, connB, sidB, QUESTION, 0);
		const answerId = await sendAndReceive(connB, sidB, connA, sidA, ANSWER, 2, askId);
		log(`relay v2: 1:1 exchange verified (${askId} claimed hops 0, ${answerId} claimed hops 2, both counted as ${LOCAL_HOPS})`);

		// 5. A 9-message reply chain with rising claimed hops: every message arrives and counts as 1, so no chain limit applies.
		let lastChainId = "";
		for (let hop = 1; hop <= CHAIN_HOPS; hop++) {
			const aToB = hop % 2 === 1;
			lastChainId = await sendAndReceive(
				aToB ? connA : connB,
				aToB ? sidA : sidB,
				aToB ? connB : connA,
				aToB ? sidB : sidA,
				chainText(hop),
				hop,
				lastChainId || undefined,
			);
		}
		const chainEvents = (await events()).filter((ev) => /^chain hop \d+$/.test(ev.text)).reverse();
		checkEqual(
			chainEvents.map((ev) => ({ text: ev.text, hops: ev.hops, status: ev.status, from: ev.from.sessionId })),
			Array.from({ length: CHAIN_HOPS }, (_, i) => ({
				text: chainText(i + 1),
				hops: LOCAL_HOPS,
				status: "delivered",
				from: i % 2 === 0 ? sidA : sidB,
			})),
			"the 9-hop chain events",
		);
		log(`relay v2: ${CHAIN_HOPS}-hop chain delivered; claimed hops 1 to ${CHAIN_HOPS} all counted as ${LOCAL_HOPS}`);

		// 6. `session.remove` takes B offline; a message to it queues and expires after `ttlSeconds`; re-upsert does not redeliver expired message.
		const remIdx = connB.frames.length;
		connB.send({ type: "session.remove", sessionId: sidB });
		const remAck = await connB.waitFrame((f) => f.type === "session.remove.ok", "session.remove.ok for B", 10_000, remIdx);
		checkEqual(remAck.count, 1, "session.remove.ok count");
		await waitFor(async () => (await onlineSessions()).length === 1, 10_000, "B removed from online sessions");

		const lateClientId = randomUUID();
		const lateIdx = connA.frames.length;
		connA.send({ type: "send", clientId: lateClientId, fromSessionId: sidA, to: sidB, text: LATE, hops: 1 });
		const lateSent = await connA.waitFrame((f) => f.type === "sent" && f.clientId === lateClientId, "queued sent for offline B", 10_000, lateIdx);
		checkEqual(lateSent.status, "queued", "message to offline B is queued");
		const lateId = String(lateSent.id);
		await waitFor(
			async () => (await events()).find((ev) => ev.id === lateId && ev.status === "expired") ?? false,
			(t.ttlSeconds + 15) * 1000,
			"queued message to expire after TTL",
		);
		const bBeforeReupsert = connB.frames.length;
		await upsertSession(connB, sidB, mb, cwdB);
		await waitFor(async () => (await onlineSessions()).length === 2, 10_000, "B back online after re-upsert");
		check(!connB.frames.slice(bBeforeReupsert).some((f) => f.type === "message" && (f.id === lateId || f.messageId === lateId)), "expired message must not be delivered on re-upsert");
		log(`relay v2: session.remove + mailbox expiry (${lateId}) verified`);

		// 7. Browser route `POST /api/v1/relay/messages` reaches B and rejects unknown target with 400.
		const bWebIdx = connB.frames.length;
		const sent = await t.api.post<{ id: string; status: string; to: { sessionId: string; device?: string; deviceName?: string; name?: string } }>("relay/messages", {
			to: sidB,
			text: WEB_ROUTE_TEXT,
		});
		checkEqual(
			{ status: sent.status, delivery: sent.body.status, to: [sent.body.to?.sessionId, sent.body.to?.device, sent.body.to?.deviceName, sent.body.to?.name] },
			{ status: 200, delivery: "delivered", to: [sidB, mb.deviceId, mb.device, mb.name] },
			"POST relay/messages to B",
		);
		const refused = await t.api.post<{ error: string }>("relay/messages", { to: "no-such-session", text: "hello" });
		checkEqual({ status: refused.status, body: refused.body }, { status: 400, body: { error: "unknown_session" } }, "POST relay/messages to unknown session");
		const webFrame = await connB.waitFrame(
			(f) => f.type === "message" && (f.id === sent.body.id || f.messageId === sent.body.id),
			"browser route message delivered to B",
			10_000,
			bWebIdx,
		);
		checkEqual(webFrame.text, WEB_ROUTE_TEXT, "browser route message text");
		connB.send({ type: "ack", sessionId: sidB, messageId: sent.body.id, id: sent.body.id });
		log(`relay v2: browser route message ${sent.body.id} delivered and acked`);

		// 8. Renaming Node A on `/settings/nodes` updates relay sessions & `/active` dashboard; Message -> Send reaches B.
		await browser.go("/settings/nodes");
		await browser.click(`[data-open-node="${ma.deviceId}"]`);
		await browser.visible(`[data-node-detail="${ma.deviceId}"]`);
		await browser.click(`[data-rename-node-btn="${ma.deviceId}"]`);
		await browser.visible("[data-rename-node-input]");
		await browser.page.$eval("[data-rename-node-input]", (input) => (input as HTMLInputElement).select());
		await browser.page.type("[data-rename-node-input]", RENAMED_A);
		await browser.click("[data-rename-node-save]");
		await browser.visible("[data-settings-toast]");
		checkEqual(await browser.textOf("[data-settings-toast]"), `Renamed ${ma.device} to ${RENAMED_A}.`, "notice after renaming Node A");
		checkEqual(await browser.textOf(`[data-node-detail="${ma.deviceId}"] h2`), RENAMED_A, "Node A heading after rename");

		// Ana's workstation now sorts before Bo's notebook.
		checkEqual(
			(await onlineSessions()).map((item) => [item.id, item.deviceName]),
			[
				[sidA, RENAMED_A],
				[sidB, mb.device],
			],
			"online sessions after renaming Node A",
		);

		await browser.go("/active");
		await browser.visible(`[data-relay-device="${ma.deviceId}"][data-device-name="${RENAMED_A}"] [data-online-session="${sidA}"]`);
		await browser.visible(`[data-relay-device="${mb.deviceId}"][data-device-name="${mb.device}"] [data-online-session="${sidB}"]`);
		for (const id of [askId, answerId, lastChainId, lateId, sent.body.id]) await browser.visible(`[data-relay-event="${id}"]`);
		checkEqual(await browser.page.$eval(`[data-relay-event="${lastChainId}"]`, (node) => node.getAttribute("data-status")), "delivered", "dashboard status of last chain message");
		checkEqual(await browser.page.$eval(`[data-relay-event="${lateId}"]`, (node) => node.getAttribute("data-status")), "expired", "dashboard status of expired message");
		check((await browser.textOf("[data-online-count]")).includes("2"), "sign band counts 2 online sessions");
		for (const each of ["light", "dark"] as const) {
			await browser.setTheme(each);
			await browser.page.$eval("[data-scroll-root]", (root) => { root.scrollTop = 0; }).catch(() => {});
			await browser.shot("19-active");
		}

		// Send message from `/active` dashboard to B.
		const bUiIdx = connB.frames.length;
		await browser.click(`[data-online-session="${sidB}"] button[aria-label^="Message"]`);
		const dialog = `[data-message-dialog="${sidB}"]`;
		await browser.visible(`${dialog} textarea`);
		await browser.page.type(`${dialog} textarea`, WEB_UI_TEXT);
		await browser.click(`${dialog} button::-p-text(Send)`);
		await browser.visible(`${dialog} [data-send-result="delivered"]`);
		await browser.shot("20-active-message");
		const uiFrame = await connB.waitFrame(
			(f) => f.type === "message" && f.text === WEB_UI_TEXT,
			"dashboard UI message delivered to B",
			10_000,
			bUiIdx,
		);
		const uiMsgId = String(uiFrame.id ?? uiFrame.messageId);
		connB.send({ type: "ack", sessionId: sidB, messageId: uiMsgId, id: uiMsgId });
		await browser.page.keyboard.press("Escape");
		await browser.page.waitForSelector(dialog, { hidden: true });
		await browser.visible(`[data-relay-event="${uiMsgId}"][data-status="delivered"]`);
		log(`relay v2: Message -> Send on /active delivered ${uiMsgId} to B`);

		// 9. Revoking Node B on `/settings/nodes` closes its `/api/node/ws` socket with 4401 within 2 seconds.
		await browser.go("/settings/nodes");
		await browser.click(`[data-open-node="${mb.deviceId}"]`);
		await browser.visible(`[data-node-detail="${mb.deviceId}"]`);
		const tRevoke = Date.now();
		await browser.click(`[data-revoke-node-btn="${mb.deviceId}"]`);
		await browser.visible("[data-revoke-node-confirm]");
		await browser.click("[data-confirm-revoke-node]");
		await browser.visible("[data-settings-toast]");
		const closeB = await withTimeout(connB.closed, 2_500, "B's /api/node/ws 4401 close");
		checkEqual(closeB.code, 4401, "revoking Node B closes /api/node/ws with 4401");
		check(Date.now() - tRevoke <= 2_500, `Node B revocation teardown took ${Date.now() - tRevoke} ms`);
		await waitFor(async () => (await onlineSessions()).length === 1, 10_000, "B removed after node revocation");
		checkEqual(await probeUpgradeStatus(wsEndpoint, { authorization: `Bearer ${mb.token}` }), 401, "revoked Node B cannot reconnect to /api/node/ws");
		browser.noProblems("while revoking Node B");
		log("node ws relay: revoking Node B closed /api/node/ws with 4401");

		connA.close();
		await waitFor(async () => (await onlineSessions()).length === 0, 10_000, "all relay v2 sessions offline after closing A");
	} finally {
		connA.close();
		connB.close();
		await browser.setTheme(theme).catch(() => {});
	}
}
