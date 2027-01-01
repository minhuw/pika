import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ThreadMessage } from "@pika/documents";
import { testAnchor } from "@pika/documents/testing";
import { HEADER_AUTH, HEADER_SCOPE, sign } from "../src/auth.ts";
import {
	HEADER_ACTOR,
	HEADER_EXPECTED_AGENT_WRITES,
	HEADER_MAX_EFFECT,
	buildCloudConvSigningInput,
	buildDocsToEdgeHeaders,
	buildEdgeInternalUrl,
	reconstructPrivateServiceHeaders,
	verifyDocsToEdgeHeaders,
} from "../src/outbound.ts";
import { ada, bindings, create, evict, newTenant, objectOf, open, ownerOf, SECRET, until, worker } from "./people.ts";
import { executeBatchSend, executeQuickSend, initialCloudDeliveryStatus } from "../src/quick-send.ts";
import { createMemoryStorage } from "@pika/documents/storage";

const CLOUD_CONV_SECRET = "test-cloud-conv-secret";
type ExtMessage = ThreadMessage & { messageUid?: string; revision?: number; batchId?: string; attribution?: Record<string, unknown> };

async function callAs(
	uid: string,
	scope: string,
	path: string,
	init: RequestInit = {},
	extraHeaders: Record<string, string> = {},
): Promise<Response> {
	const url = new URL(`https://pika-docs.internal/u/${encodeURIComponent(uid)}${path}`);
	const headers = new Headers(init.headers as HeadersInit);
	for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
	headers.set(HEADER_SCOPE, scope);
	headers.set(HEADER_AUTH, await sign(SECRET, { uid, scope, method: init.method ?? "GET", target: url.pathname + url.search, timestampMs: Date.now() }));
	return worker.fetch(new Request(url, { ...init, headers }));
}

async function firstMessage(session: Awaited<ReturnType<typeof open>>): Promise<ExtMessage> {
	await until(() => Boolean((session.threads.get()[0]?.messages[0] as ExtMessage | undefined)?.messageUid), "message metadata");
	return session.threads.get()[0]!.messages[0] as ExtMessage;
}

describe("batch.quickSend exact messages", () => {
	it("sends only the named comment, leaves private drafts unbatched, and is idempotent per digest", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one two three");
		const session = await open(client, id);
		const first = session.createThread(testAnchor(session.doc, "two"), "first");
		const second = session.createThread(testAnchor(session.doc, "one"), "private draft");
		await until(() => session.threads.get().length === 2, "threads");
		const message = await firstMessage(session);
		expect(message).toMatchObject({ id: first.messages[0]!.id, revision: 1 });
		expect(message.messageUid).toMatch(/^msgu_/);

		const payload = {
			batchId: "bat_quicksend_1",
			to: { sessionId: "session-ada", name: "Ada", nodeId: "node_1" },
			items: [{ threadId: first.id, messageId: message.id, messageUid: message.messageUid!, revision: message.revision! }],
			note: "Only this one",
		};
		const response = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
		expect(response.status).toBe(200);
		const batch = (await response.json()) as { id: string; delivery: string; threadIds: string[]; commandDigest: string };
		expect(batch).toMatchObject({ id: "bat_quicksend_1", delivery: "stored", threadIds: [first.id] });
		expect(batch.commandDigest).toMatch(/^[0-9a-f]{64}$/);
		await until(() => {
			const threads = session.threads.get();
			const firstThread = threads.find((thread) => thread.id === first.id);
			const secondThread = threads.find((thread) => thread.id === second.id);
			return (
				(firstThread?.messages[0] as ExtMessage | undefined)?.batchId === "bat_quicksend_1" &&
				(secondThread?.messages[0] as ExtMessage | undefined)?.batchId === undefined
			);
		}, "only the exact message is batched");

		// Repeating the same command with the same digest returns the stored batch.
		const replay = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
		expect(replay.status).toBe(200);
		expect(((await replay.json()) as { id: string }).id).toBe("bat_quicksend_1");

		// Same batchId with different content is a 409 batch_conflict BEFORE draft validation.
		const conflict = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...payload, note: "Different" }),
		});
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toMatchObject({ error: "batch_conflict", details: { reason: "batch_conflict" } });
	});

	it("bumps revision on edit and refuses stale revisions or delete/recreate drift", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one two");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "one"), "original");
		await until(() => session.threads.get().length === 1, "thread");
		const initial = await firstMessage(session);
		session.editMessage(thread.id, initial.id, "edited");
		await until(() => (session.threads.get()[0]?.messages[0] as ExtMessage | undefined)?.revision === 2, "revision bump");
		const edited = session.threads.get()[0]!.messages[0] as ExtMessage;
		expect(edited).toMatchObject({ text: "edited", revision: 2, messageUid: initial.messageUid });

		const stale = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				batchId: "bat_stale_1",
				to: { sessionId: "session-ada", name: "Ada", nodeId: "node_1" },
				items: [{ threadId: thread.id, messageId: initial.id, messageUid: initial.messageUid!, revision: 1 }],
			}),
		});
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ error: "revision_conflict", details: { reason: "revision_conflict" } });

		// Delete/recreate with the same thread and message ids must not revive the old messageUid.
		session.deleteThread(thread.id);
		await until(() => session.threads.get().length === 0, "thread deleted");
		session.createThread(testAnchor(session.doc, "two"), "recreated", { threadId: thread.id, messageId: initial.id });
		await until(() => session.threads.get().length === 1 && Boolean((session.threads.get()[0]?.messages[0] as ExtMessage | undefined)?.messageUid), "recreated");
		const recreated = session.threads.get()[0]!.messages[0] as ExtMessage;
		expect(recreated.messageUid).not.toBe(initial.messageUid);
		const drift = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				batchId: "bat_drift_1",
				to: { sessionId: "session-ada", name: "Ada", nodeId: "node_1" },
				items: [{ threadId: thread.id, messageId: initial.id, messageUid: initial.messageUid!, revision: 1 }],
			}),
		});
		expect(drift.status).toBe(409);
		expect(await drift.json()).toMatchObject({ error: "revision_conflict" });
	});

	it("delivers a cloud batch over PIKA_EDGE with pinned HMAC and marks announced only on admitted receipt", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "hello");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "hello"), "to bot");
		await until(() => session.threads.get().length === 1, "thread");
		const message = await firstMessage(session);
		const response = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				batchId: "bat_cloud_1",
				to: { sessionId: "session-bot", name: "Cloud Bot", conversationId: "cc_bot1234", botId: "bot_1" },
				items: [{ threadId: thread.id, messageId: message.id, messageUid: message.messageUid!, revision: message.revision! }],
			}),
		});
		expect(response.status).toBe(200);
		await until(async () => {
			const object = await objectOf(uid, id);
			const record = await runInDurableObject(object, (_o, state) => {
				const rows = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'bat_cloud_1'").toArray();
				return rows[0] ? (JSON.parse(rows[0].value) as { status: string; submissionId?: string; occurrenceId: string }) : undefined;
			});
			return record?.status === "announced" && record.submissionId === "sub_bat_cloud_1";
		}, "cloud delivery admitted");
		await until(() => session.batches.get().find((batch) => batch.id === "bat_cloud_1")?.delivery === "announced", "batch announced");
		const object = await objectOf(uid, id);
		const delivery = await runInDurableObject(object, (_o, state) => {
			const rows = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'bat_cloud_1'").toArray();
			return JSON.parse(rows[0]!.value) as { occurrenceId: string; status: string };
		});
		// 43-char hashed occurrence key: sha256_b64url(docId + "\0" + batchId).slice(0, 43)
		const expectedOccurrence = createHash("sha256").update(`${id}\0bat_cloud_1`).digest("base64url").slice(0, 43);
		expect(delivery.occurrenceId).toBe(expectedOccurrence);
	});

	it("keeps frozen cloud delivery pending across reads and client ACKs, settling only on admission receipt", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "Original title");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "Original"), "read me");
		await until(() => session.threads.get().length === 1, "thread");
		const message = await firstMessage(session);
		const response = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				batchId: "retry_once_read_1",
				to: { sessionId: "session-bot", name: "Cloud Bot", conversationId: "cc_read1234", botId: "bot_1" },
				items: [{ threadId: thread.id, messageId: message.id, messageUid: message.messageUid!, revision: message.revision! }],
			}),
		});
		expect(response.status).toBe(200);
		const object = await objectOf(uid, id);
		const readRecords = () =>
			runInDurableObject(object, (_o, state) => {
				const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'retry_once_read_1'").toArray()[0];
				const batchRow = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch' AND id = 'retry_once_read_1'").toArray()[0];
				return {
					delivery: row ? (JSON.parse(row.value) as { status: string; attempts: number; frozenPayload?: string; nextAttemptAt: number }) : undefined,
					batch: batchRow ? (JSON.parse(batchRow.value) as { delivery: string; frozenAnnouncement?: string; frozenPayload?: string; readAt?: number }) : undefined,
				};
			});
		await until(async () => ((await readRecords()).delivery?.attempts ?? 0) >= 1, "first delivery attempt failed");
		const before = await readRecords();
		expect(before.delivery).toMatchObject({ status: "pending", attempts: 1 });
		expect(before.batch).toMatchObject({ delivery: "stored" });
		const frozen = before.delivery?.frozenPayload;
		expect(frozen).toBeTruthy();
		expect(frozen).toContain('document \\"Plan\\"');
		expect(before.batch?.frozenPayload).toBe(frozen);

		// A title change after commit must never alter the frozen announcement payload.
		await client.rename(id, "Renamed title");
		const read = await callAs(uid, "conversation:cc_read1234", `/documents/${id}/comments`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agent: { name: "Cloud Bot" }, batchId: "retry_once_read_1" }),
		});
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ batch: { alreadyRead: false } });
		const afterRead = await readRecords();
		expect(afterRead.batch).toMatchObject({ delivery: "stored" });
		expect(afterRead.batch?.readAt).toBeTypeOf("number");
		expect(afterRead.delivery).toMatchObject({ status: "pending", attempts: 1 });
		expect(afterRead.delivery?.frozenPayload).toBe(frozen);

		// A client ACK never settles cloud delivery and never deletes pending work.
		const ack = await callAs(uid, "owner", `/documents/${id}/commands`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ type: "batch.announced", batchId: "retry_once_read_1" }),
		});
		expect(ack.status).toBe(200);
		await ack.text();
		const afterAck = await readRecords();
		expect(afterAck.batch).toMatchObject({ delivery: "stored" });
		expect(afterAck.delivery).toMatchObject({ status: "pending", attempts: 1 });
		expect(afterAck.delivery?.frozenPayload).toBe(frozen);

		await runInDurableObject(object, (_o, state) => {
			const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'retry_once_read_1'").toArray()[0]!;
			const record = JSON.parse(row.value) as Record<string, unknown>;
			record.nextAttemptAt = Date.now() - 1;
			state.storage.sql.exec("UPDATE records SET value = ? WHERE kind = 'batch_delivery' AND id = 'retry_once_read_1'", JSON.stringify(record));
		});
		await runDurableObjectAlarm(object);
		await until(async () => (await readRecords()).delivery?.status === "announced", "admitted on retry");
		const afterAdmit = await readRecords();
		expect(afterAdmit.batch).toMatchObject({ delivery: "announced" });
		expect(afterAdmit.batch?.frozenAnnouncement).toContain('document "Plan"');
		// Nothing is sent again, so the request goes from both. The rows stay.
		expect(afterAdmit.delivery).toMatchObject({ status: "announced", attempts: 2 });
		expect(afterAdmit.delivery).not.toHaveProperty("frozenPayload");
		expect(afterAdmit.batch).not.toHaveProperty("frozenPayload");
	});

	it("answers a repeated command from the announced batch, and tells no window the frozen request, also of an older build", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "hello");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "hello"), "to bot");
		await until(() => session.threads.get().length === 1, "thread");
		const message = await firstMessage(session);
		const command = {
			batchId: "bat_announced_1",
			to: { sessionId: "session-bot", name: "Cloud Bot", conversationId: "cc_bot1234", botId: "bot_1" },
			items: [{ threadId: thread.id, messageId: message.id, messageUid: message.messageUid!, revision: message.revision! }],
		};
		const send = (body: object) => callAs(uid, "owner", `/documents/${id}/quick-send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		expect((await send(command)).status).toBe(200);
		await until(() => session.batches.get().find((batch) => batch.id === "bat_announced_1")?.delivery === "announced", "batch announced");
		expect(session.batches.get()[0]).not.toHaveProperty("frozenPayload");

		const object = await objectOf(uid, id);
		const rows = () =>
			runInDurableObject(object, (_o, state) =>
				state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind IN ('batch', 'batch_delivery') ORDER BY kind").toArray().map((row) => JSON.parse(row.value) as Record<string, unknown>),
			);
		const settled = await rows();
		expect(settled).toHaveLength(2);
		expect(JSON.stringify(settled)).not.toContain("frozenPayload");
		const replay = await send(command);
		expect([replay.status, await replay.json()]).toMatchObject([200, { id: "bat_announced_1", delivery: "announced" }]);
		const other = await send({ ...command, note: "Different" });
		expect([other.status, await other.json()]).toMatchObject([409, { error: "batch_conflict" }]);
		expect(await rows()).toEqual(settled);

		// Rows of an older build still have it. They load, are not sent again, and stay out of the greeting.
		await runInDurableObject(object, (_o, state) => {
			for (const kind of ["batch", "batch_delivery"]) {
				state.storage.sql.exec("UPDATE records SET value = json_set(value, '$.frozenPayload', 'an old request') WHERE kind = ?", kind);
			}
		});
		await evict(uid, id);
		const later = await open(ownerOf(uid), id);
		expect(later.batches.get()).toMatchObject([{ id: "bat_announced_1", delivery: "announced" }]);
		expect(later.batches.get()[0]).not.toHaveProperty("frozenPayload");
		expect((await send(command)).status).toBe(200);
	});

	it("does not lose a pending cloud delivery across eviction/restart and keeps frozen payload", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "Restart title");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "Restart"), "restart me");
		await until(() => session.threads.get().length === 1, "thread");
		const message = await firstMessage(session);
		const response = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				batchId: "retry_once_restart_1",
				to: { sessionId: "session-bot", name: "Cloud Bot", conversationId: "cc_restart1" },
				items: [{ threadId: thread.id, messageId: message.id, messageUid: message.messageUid!, revision: message.revision! }],
			}),
		});
		expect(response.status).toBe(200);
		const object = await objectOf(uid, id);
		const recordOf = (target: typeof object) =>
			runInDurableObject(target, (_o, state) => {
				const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'retry_once_restart_1'").toArray()[0];
				return row ? (JSON.parse(row.value) as { status: string; attempts: number; frozenPayload?: string; submissionId?: string }) : undefined;
			});
		await until(async () => ((await recordOf(object))?.attempts ?? 0) >= 1, "first attempt failed");
		const frozen = (await recordOf(object))?.frozenPayload;
		expect(frozen).toContain('document \\"Plan\\"');
		await evict(uid, id);
		const restarted = await objectOf(uid, id);
		await runInDurableObject(restarted, (_o, state) => {
			const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'retry_once_restart_1'").toArray()[0]!;
			const record = JSON.parse(row.value) as Record<string, unknown>;
			record.nextAttemptAt = Date.now() - 1;
			state.storage.sql.exec("UPDATE records SET value = ? WHERE kind = 'batch_delivery' AND id = 'retry_once_restart_1'", JSON.stringify(record));
		});
		await runDurableObjectAlarm(restarted);
		await until(async () => (await runInDurableObject(restarted, (_o, state) => {
			const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'retry_once_restart_1'").toArray()[0];
			return row ? (JSON.parse(row.value) as { status: string }).status : undefined;
		})) === "announced", "delivery after restart");
		await until(() => session.batches.get().find((batch) => batch.id === "retry_once_restart_1")?.delivery === "announced", "batch announced after restart");
		const finalRecord = await recordOf(restarted);
		expect(finalRecord).toMatchObject({ status: "announced", submissionId: "sub_retry_once_restart_1", attempts: 2 });
		expect(finalRecord).not.toHaveProperty("frozenPayload");
	});

	it("accepts batch.send alias and commits frozen cloud payload atomically", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "Alias title");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "Alias"), "alias");
		await until(() => session.threads.get().length === 1, "thread");
		await firstMessage(session);
		const sent = await callAs(uid, "owner", `/documents/${id}/commands`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "batch.send",
				batchId: "bat_alias_cloud",
				threadIds: [thread.id],
				to: { sessionId: "session-bot", name: "Bot", conversationId: "cc_alias1" },
			}),
		});
		expect(sent.status).toBe(200);
		const object = await objectOf(uid, id);
		const stored = await runInDurableObject(object, (_o, state) => {
			const batchRow = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch' AND id = 'bat_alias_cloud'").toArray()[0];
			const deliveryRow = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = 'bat_alias_cloud'").toArray()[0];
			return {
				batch: batchRow ? (JSON.parse(batchRow.value) as { frozenAnnouncement?: string; frozenPayload?: string }) : undefined,
				delivery: deliveryRow ? (JSON.parse(deliveryRow.value) as { frozenPayload?: string }) : undefined,
			};
		});
		expect(stored.batch?.frozenAnnouncement).toContain('document "Plan"');
		expect(stored.delivery?.frozenPayload).toBe(stored.batch?.frozenPayload);
		await until(() => session.batches.get().find((batch) => batch.id === "bat_alias_cloud")?.delivery === "announced", "batch.send delivered");
	});

	it("keeps bound-but-secret-unconfigured cloud deliveries pending and retryable (routine upgrade)", async () => {
		// Binding exists but the HMAC secret has not synced yet (0.11.0 upgrade window): the batch
		// must stay pending/retryable, never permanently disabled or dropped.
		expect(initialCloudDeliveryStatus(true)).toBe("pending");
		expect(initialCloudDeliveryStatus(false)).toBe("local_dev_disabled");

		const storage = createMemoryStorage();
		storage.putRecord("thread", "thr_bound", {
			id: "thr_bound",
			anchor: { kind: "paragraph", data: null, quote: "hi", label: "Hi" },
			status: "open",
			messages: [{ id: "msg_bound", author: { kind: "owner" }, text: "bound hello", createdAt: 1, messageUid: "msgu_bound1", revision: 1 }],
			createdAt: 1,
			updatedAt: 1,
		} as never);
		const summary = { id: "doc_bound", title: "Bound", type: "text", createdAt: 1, updatedAt: 1, openThreads: 1 } as never;
		const sent = await executeQuickSend(storage, "doc_bound", {
			type: "batch.quickSend",
			batchId: "bat_bound_unconfigured",
			to: { sessionId: "session-bot", name: "Cloud Bot", conversationId: "cc_bound1", botId: "bot_1" },
			items: [{ threadId: "thr_bound", messageId: "msg_bound", messageUid: "msgu_bound1", revision: 1 }],
		}, { now: 1000, edgeAvailable: true, summary });
		expect(sent.delivery).toMatchObject({ status: "pending", attempts: 0 });
		expect(sent.batch.localDevNotice).toBeUndefined();
		expect(sent.delivery?.frozenPayload).toBeTruthy();

		const legacy = await executeBatchSend(storage, "doc_bound", {
			type: "batch.send",
			batchId: "bat_bound_legacy",
			threadIds: ["thr_bound"],
			to: { sessionId: "session-bot", name: "Bot", conversationId: "cc_bound1" },
		}, { now: 2000, edgeAvailable: true, summary });
		expect(legacy.delivery).toMatchObject({ status: "pending", attempts: 0 });

		const unbound = await executeBatchSend(storage, "doc_bound", {
			type: "batch.send",
			batchId: "bat_unbound",
			threadIds: ["thr_bound"],
			to: { sessionId: "session-bot", name: "Bot", conversationId: "cc_bound1" },
		}, { now: 3000, edgeAvailable: false, summary });
		expect(unbound.delivery).toMatchObject({ status: "local_dev_disabled" });
		expect(unbound.batch.localDevNotice).toBeTruthy();
	});

	it("sends cloud session batches only through DocumentDO, never client HTTP", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "Client split");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "Client"), "cloud only");
		await until(() => session.threads.get().length === 1, "thread");
		await firstMessage(session);
		const batch = await session.sendThreads({ threadIds: [thread.id], to: { sessionId: "session-bot", name: "Cloud Bot", conversationId: "cc_client1" } });
		expect(batch.delivery).toBe("stored");
		await until(() => session.batches.get().find((candidate) => candidate.id === batch.id)?.delivery === "announced", "DocumentDO delivered cloud batch");
	});

	it("retries a failed cloud delivery from the recovery alarm", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "retry");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "retry"), "retry me");
		await until(() => session.threads.get().length === 1, "thread");
		const message = await firstMessage(session);
		// A legacy batch.create to a cloud target also commits a durable batch_delivery row.
		const created = await callAs(uid, "owner", `/documents/${id}/commands`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "batch.create",
				batchId: "bat_legacy_cloud",
				threadIds: [thread.id],
				to: { sessionId: "session-bot", name: "Bot", conversationId: "cc_legacy1" },
			}),
		});
		expect(created.status).toBe(200);
		expect(message.messageUid).toBeTruthy();
		await until(() => session.batches.get().find((batch) => batch.id === "bat_legacy_cloud")?.delivery === "announced", "legacy cloud delivery announced");
		const object = await objectOf(uid, id);
		await runDurableObjectAlarm(object);
	});
});

type DeliveryRecord = {
	status: string;
	attempts: number;
	recipient?: string;
	recipientPending?: boolean;
	lastError?: string;
	submissionId?: string;
	frozenPayload?: string;
	nextAttemptAt: number;
};

async function deliveryRecord(uid: string, docId: string, batchId: string): Promise<DeliveryRecord | undefined> {
	const object = await objectOf(uid, docId);
	return runInDurableObject(object, (_o, state) => {
		const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = ?", batchId).toArray()[0];
		return row ? (JSON.parse(row.value) as DeliveryRecord) : undefined;
	});
}

async function resetFakeEdge(): Promise<void> {
	await bindings.PIKA_EDGE!.fetch("https://pika-edge.internal/__test/doc-batch", { method: "DELETE" });
	await bindings.PIKA_EDGE!.fetch("https://pika-edge.internal/__test/attention-projections", { method: "DELETE" });
}

async function clearFakeEdgeCalls(): Promise<void> {
	await bindings.PIKA_EDGE!.fetch("https://pika-edge.internal/__test/doc-batch-calls", { method: "DELETE" });
}

async function fakeDocBatchState(): Promise<{
	calls: { pathname: string; body: Record<string, unknown> }[];
	conversations: { id: string; archived: boolean; deleted: boolean }[];
}> {
	const response = await bindings.PIKA_EDGE!.fetch("https://pika-edge.internal/__test/doc-batch");
	return (await response.json()) as { calls: { pathname: string; body: Record<string, unknown> }[]; conversations: { id: string; archived: boolean; deleted: boolean }[] };
}

async function fakeAttentionProjections(): Promise<{ body: Record<string, unknown> }[]> {
	const response = await bindings.PIKA_EDGE!.fetch("https://pika-edge.internal/__test/attention-projections");
	return ((await response.json()) as { projections: { body: Record<string, unknown> }[] }).projections;
}

async function retryDeliveryNow(uid: string, docId: string, batchId: string): Promise<void> {
	const object = await objectOf(uid, docId);
	await runInDurableObject(object, (_o, state) => {
		const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = ?", batchId).toArray()[0];
		if (!row) return;
		const record = JSON.parse(row.value) as Record<string, unknown>;
		record.nextAttemptAt = Date.now() - 1;
		state.storage.sql.exec("UPDATE records SET value = ? WHERE kind = 'batch_delivery' AND id = ?", JSON.stringify(record), batchId);
	});
	await runDurableObjectAlarm(object);
}

async function sendCloudBatch(uid: string, batchId: string, to: Record<string, unknown>): Promise<{ docId: string; session: Awaited<ReturnType<typeof open>> }> {
	const client = ownerOf(uid);
	const { id } = await create(client, "hello");
	const session = await open(client, id);
	const thread = session.createThread(testAnchor(session.doc, "hello"), "to bot");
	await until(() => session.threads.get().length === 1, "thread");
	const message = await firstMessage(session);
	const response = await callAs(uid, "owner", `/documents/${id}/quick-send`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			batchId,
			to,
			items: [{ threadId: thread.id, messageId: message.id, messageUid: message.messageUid!, revision: message.revision! }],
		}),
	});
	expect(response.status).toBe(200);
	return { docId: id, session };
}

const CLOUD_BOT = { sessionId: "bot:bot_1", name: "Cloud Bot", botId: "bot_1" };

describe("one chosen recipient per document batch", () => {
	it("keeps one recipient after a lost reply and archive, so the batch is admitted once", async () => {
		await resetFakeEdge();
		const uid = newTenant();
		const batchId = "lost_reply_archive_1";
		const { docId, session } = await sendCloudBatch(uid, batchId, CLOUD_BOT);
		await until(async () => (await deliveryRecord(uid, docId, batchId))?.attempts === 1, "first attempt");
		const first = await deliveryRecord(uid, docId, batchId);
		expect(first).toMatchObject({ status: "pending", attempts: 1, recipient: "cc_A_1" });
		expect(first?.lastError).toContain("503");
		const afterFirst = await fakeDocBatchState();
		expect(afterFirst.conversations).toMatchObject([{ id: "cc_A_1", archived: true, deleted: false }]);
		expect(afterFirst.calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"))).toHaveLength(1);

		await retryDeliveryNow(uid, docId, batchId);
		await until(async () => (await deliveryRecord(uid, docId, batchId))?.status === "announced", "announced on retry");
		await until(() => session.batches.get().find((batch) => batch.id === batchId)?.delivery === "announced", "batch announced");
		const final = await deliveryRecord(uid, docId, batchId);
		expect(final).toMatchObject({ status: "announced", attempts: 2, recipient: "cc_A_1" });
		const state = await fakeDocBatchState();
		expect(state.conversations).toHaveLength(1);
		expect(state.calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"))).toHaveLength(1);
		const admitCalls = state.calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-admit"));
		expect(admitCalls.map((call) => (call.body.to as { conversationId?: string }).conversationId)).toEqual(["cc_A_1", "cc_A_1"]);
	});

	it("ends visibly when the stored recipient was deleted, without choosing a second one", async () => {
		await resetFakeEdge();
		const uid = newTenant();
		const batchId = "lost_reply_delete_1";
		const { docId, session } = await sendCloudBatch(uid, batchId, CLOUD_BOT);
		await until(async () => (await deliveryRecord(uid, docId, batchId))?.attempts === 1, "first attempt");
		expect(await deliveryRecord(uid, docId, batchId)).toMatchObject({ status: "pending", recipient: "cc_A_1" });
		await retryDeliveryNow(uid, docId, batchId);
		await until(async () => (await deliveryRecord(uid, docId, batchId))?.status === "failed", "failed");
		const failed = await deliveryRecord(uid, docId, batchId);
		expect(failed).toMatchObject({ status: "failed", attempts: 2, recipient: "cc_A_1" });
		expect(failed?.lastError).toContain("conversation_deleted");
		expect(session.batches.get().find((batch) => batch.id === batchId)?.delivery).toBe("stored");
		const state = await fakeDocBatchState();
		expect(state.conversations).toHaveLength(1);
		expect(state.calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"))).toHaveLength(1);
		expect(state.calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-admit"))).toHaveLength(2);

		const noticeId = `doc_batch_failed:${docId}:${batchId}`;
		await until(async () => (await fakeAttentionProjections()).some((item) => item.body.itemId === noticeId), "failure notice");
		const notices = (await fakeAttentionProjections()).filter((item) => item.body.itemId === noticeId);
		expect(notices).toHaveLength(1);
		expect(notices[0]!.body).toMatchObject({ kind: "doc_mention", docId, state: "open", projRev: 1, metadata: { docId, batchId } });
		expect(String(notices[0]!.body.body)).toContain("conversation_deleted");

		await runDurableObjectAlarm(await objectOf(uid, docId));
		expect((await fakeDocBatchState()).calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-admit"))).toHaveLength(2);
		expect((await fakeAttentionProjections()).filter((item) => item.body.itemId === noticeId)).toHaveLength(1);
	});

	it("waits without sending the old way when Edge lacks the recipient route", async () => {
		await resetFakeEdge();
		const uid = newTenant();
		const batchId = "old_edge_1";
		const { docId } = await sendCloudBatch(uid, batchId, CLOUD_BOT);
		await until(async () => (await deliveryRecord(uid, docId, batchId))?.attempts === 1, "first attempt");
		const first = await deliveryRecord(uid, docId, batchId);
		expect(first).toMatchObject({ status: "pending", attempts: 1 });
		expect(first?.recipient).toBeUndefined();
		expect(first?.lastError).toContain("recipient route unavailable");
		const afterFirst = await fakeDocBatchState();
		expect(afterFirst.calls.every((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"))).toBe(true);
		expect(afterFirst.calls.some((call) => call.pathname.endsWith("/__internal/doc-batch-admit"))).toBe(false);

		await retryDeliveryNow(uid, docId, batchId);
		await until(async () => (await deliveryRecord(uid, docId, batchId))?.attempts === 2, "second attempt");
		expect((await deliveryRecord(uid, docId, batchId))?.status).toBe("pending");
		expect((await fakeDocBatchState()).calls.some((call) => call.pathname.endsWith("/__internal/doc-batch-admit"))).toBe(false);
	});

	it("handles pre-upgrade tried deliveries without creating a conversation", async () => {
		await resetFakeEdge();
		const uid = newTenant();
		const noneId = "legacy_none_1";
		const none = await sendCloudBatch(uid, noneId, CLOUD_BOT);
		await until(async () => (await deliveryRecord(uid, none.docId, noneId))?.attempts === 1, "legacy none first attempt");
		const object = await objectOf(uid, none.docId);
		await runInDurableObject(object, (_o, state) => {
			const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = ?", noneId).toArray()[0]!;
			const record = JSON.parse(row.value) as Record<string, unknown>;
			delete record.recipientPending;
			record.nextAttemptAt = Date.now() - 1;
			state.storage.sql.exec("UPDATE records SET value = ? WHERE kind = 'batch_delivery' AND id = ?", JSON.stringify(record), noneId);
		});
		await clearFakeEdgeCalls();
		await runDurableObjectAlarm(object);
		await until(async () => (await deliveryRecord(uid, none.docId, noneId))?.status === "failed", "legacy none failed");
		const noneFailed = await deliveryRecord(uid, none.docId, noneId);
		expect(noneFailed?.lastError).toContain("doc_batch_recipient_not_found");
		const noneState = await fakeDocBatchState();
		expect(noneState.conversations).toHaveLength(0);
		expect(noneState.calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-admit"))).toHaveLength(0);
		expect(noneState.calls.find((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"))?.body.existingBeforeMs).toBeTypeOf("number");

		const oneId = "legacy_one_1";
		const one = await sendCloudBatch(uid, oneId, CLOUD_BOT);
		await until(async () => (await deliveryRecord(uid, one.docId, oneId))?.attempts === 1, "legacy one first attempt");
		const oneObject = await objectOf(uid, one.docId);
		await runInDurableObject(oneObject, (_o, state) => {
			const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = ?", oneId).toArray()[0]!;
			const record = JSON.parse(row.value) as Record<string, unknown>;
			delete record.recipientPending;
			record.nextAttemptAt = Date.now() - 1;
			state.storage.sql.exec("UPDATE records SET value = ? WHERE kind = 'batch_delivery' AND id = ?", JSON.stringify(record), oneId);
		});
		await clearFakeEdgeCalls();
		await runDurableObjectAlarm(oneObject);
		await until(async () => (await deliveryRecord(uid, one.docId, oneId))?.status === "announced", "legacy one announced");
		expect(await deliveryRecord(uid, one.docId, oneId)).toMatchObject({ recipient: "cc_legacy_old" });
		const oneState = await fakeDocBatchState();
		expect(oneState.conversations.map((conversation) => conversation.id)).toContain("cc_legacy_old");
		expect(oneState.calls.find((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"))?.body.existingBeforeMs).toBeTypeOf("number");

		const newId = "legacy_new_1";
		const fresh = await sendCloudBatch(uid, newId, CLOUD_BOT);
		await until(async () => (await deliveryRecord(uid, fresh.docId, newId))?.attempts === 1, "legacy new first attempt");
		const newObject = await objectOf(uid, fresh.docId);
		await runInDurableObject(newObject, (_o, state) => {
			const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'batch_delivery' AND id = ?", newId).toArray()[0]!;
			const record = JSON.parse(row.value) as Record<string, unknown>;
			delete record.recipientPending;
			record.attempts = 0;
			record.nextAttemptAt = Date.now() - 1;
			state.storage.sql.exec("UPDATE records SET value = ? WHERE kind = 'batch_delivery' AND id = ?", JSON.stringify(record), newId);
		});
		await clearFakeEdgeCalls();
		await runDurableObjectAlarm(newObject);
		await until(async () => (await deliveryRecord(uid, fresh.docId, newId))?.status === "announced", "legacy new announced");
		expect(await deliveryRecord(uid, fresh.docId, newId)).toMatchObject({ recipient: "cc_A_1" });
		const newState = await fakeDocBatchState();
		expect(newState.calls.find((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"))?.body.existingBeforeMs).toBeUndefined();
	});

	it("counts a changed-envelope digest mismatch as delivered and ends stale epochs visibly", async () => {
		await resetFakeEdge();
		const digestUid = newTenant();
		const digest = await sendCloudBatch(digestUid, "digest_mismatch_1", CLOUD_BOT);
		await until(async () => (await deliveryRecord(digestUid, digest.docId, "digest_mismatch_1"))?.status === "announced", "digest mismatch delivered");
		expect(digest.session.batches.get().find((batch) => batch.id === "digest_mismatch_1")?.delivery).toBe("announced");

		const staleUid = newTenant();
		const stale = await sendCloudBatch(staleUid, "stale_epoch_1", CLOUD_BOT);
		await until(async () => (await deliveryRecord(staleUid, stale.docId, "stale_epoch_1"))?.status === "failed", "stale epoch failed");
		expect((await deliveryRecord(staleUid, stale.docId, "stale_epoch_1"))?.lastError).toContain("stale_bot_epoch");
		expect(stale.session.batches.get().find((batch) => batch.id === "stale_epoch_1")?.delivery).toBe("stored");

		const discardedUid = newTenant();
		const discarded = await sendCloudBatch(discardedUid, "discarded_200_1", CLOUD_BOT);
		await until(async () => (await deliveryRecord(discardedUid, discarded.docId, "discarded_200_1"))?.status === "failed", "discarded 200 failed");
		expect(discarded.session.batches.get().find((batch) => batch.id === "discarded_200_1")?.delivery).toBe("stored");
		await until(async () => (await fakeAttentionProjections()).filter((item) => String(item.body.itemId).startsWith("doc_batch_failed:")).length === 2, "failure notices");
		const notices = (await fakeAttentionProjections()).filter((item) => String(item.body.itemId).startsWith("doc_batch_failed:"));
		expect(notices.map((item) => item.body.itemId).sort()).toEqual([`doc_batch_failed:${stale.docId}:stale_epoch_1`, `doc_batch_failed:${discarded.docId}:discarded_200_1`].sort());
	});

	it("stores the explicit recipient without choosing anything", async () => {
		await resetFakeEdge();
		const uid = newTenant();
		const batchId = "explicit_batch_1";
		const { docId, session } = await sendCloudBatch(uid, batchId, { sessionId: "cc_explicit1", name: "Cloud Bot", conversationId: "cc_explicit1" });
		await until(async () => (await deliveryRecord(uid, docId, batchId))?.status === "announced", "explicit delivered");
		expect(await deliveryRecord(uid, docId, batchId)).toMatchObject({ recipient: "cc_explicit1" });
		expect(session.batches.get().find((batch) => batch.id === batchId)?.delivery).toBe("announced");
		const state = await fakeDocBatchState();
		const recipientCalls = state.calls.filter((call) => call.pathname.endsWith("/__internal/doc-batch-recipient"));
		expect(recipientCalls).toHaveLength(1);
		expect(recipientCalls[0]!.body.to).toMatchObject({ conversationId: "cc_explicit1" });
	});
});

describe("Docs private binding rollout tolerance and reconstructed headers", () => {
	it("accepts legacy scope-only owner/node/conversation requests but never grants Bot access without actor+max-effect", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "secret");
		// Legacy scope-only requests still work during Docs -> Conv -> Edge rollout.
		for (const scope of ["owner", "node:node_1", "conversation:cloud"]) {
			const response = await callAs(uid, scope, `/documents/${id}${scope === "owner" ? "" : "/read"}`, {
				method: scope === "owner" ? "GET" : "POST",
				...(scope !== "owner" && { headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: { sessionId: "session-legacy", name: "Legacy" } }) }),
			}, { "X-Pika-Cloud-Conv-Token": "legitimate-callback-header" });
			expect(response.status, scope).toBe(200);
			await response.text();
		}
		// Bot actor without X-Pika-Docs-Max-Effect is refused.
		const noEffect = await callAs(uid, "conversation:cloud", `/documents/${id}/edit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agent: { name: "Bot" }, turnId: "t", requestId: "r", ops: [{ op: "append", content: "x" }] }),
		}, { [HEADER_ACTOR]: "bot:bot_1" });
		expect(noEffect.status).toBe(403);
		await noEffect.text();
		// Legacy scope-only request claiming Bot fields in the body is refused.
		const bodyClaim = await callAs(uid, "conversation:cloud", `/documents/${id}/edit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agent: { name: "Bot" }, maxPermittedEffect: "edit", turnId: "t", requestId: "r", ops: [{ op: "append", content: "x" }] }),
		});
		expect(bodyClaim.status).toBe(403);
		await bodyClaim.text();
	});

	it("enforces max effect and expectedAgentWrites atomically on Bot mutations", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "base");
		const editBody = { agent: { name: "Bot" }, turnId: "t", requestId: "r1", ops: [{ op: "append", content: "x" }] };
		const proposeInDirect = await callAs(uid, "conversation:cloud", `/documents/${id}/edit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(editBody),
		}, { [HEADER_ACTOR]: "bot:bot_1", [HEADER_MAX_EFFECT]: "propose", [HEADER_EXPECTED_AGENT_WRITES]: "direct" });
		expect(proposeInDirect.status).toBe(403);
		await proposeInDirect.text();
		const mismatch = await callAs(uid, "conversation:cloud", `/documents/${id}/edit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(editBody),
		}, { [HEADER_ACTOR]: "bot:bot_1", [HEADER_MAX_EFFECT]: "edit", [HEADER_EXPECTED_AGENT_WRITES]: "review" });
		expect(mismatch.status).toBe(409);
		expect(await mismatch.json()).toMatchObject({ error: "mode_mismatch", details: { expected: "review", actual: "direct" } });
		const allowed = await callAs(uid, "conversation:cloud", `/documents/${id}/edit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...editBody, requestId: "r2" }),
		}, { [HEADER_ACTOR]: "bot:bot_1", [HEADER_MAX_EFFECT]: "edit", [HEADER_EXPECTED_AGENT_WRITES]: "direct" });
		expect(allowed.status).toBe(200);
		await allowed.text();
	});

	it("flows turn-specific attribution metadata through DocumentDO edits and comments", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one");
		const session = await open(client, id);
		const thread = session.createThread(testAnchor(session.doc, "one"), "note");
		await until(() => session.threads.get().length === 1, "thread");
		const attributionHeaders = {
			"X-Pika-Docs-Pairing-Id": "pair_1",
			"X-Pika-Docs-Session-Id": "session-ada",
			"X-Pika-Docs-Controller-Gen": "7",
			"X-Pika-Docs-Issuing-Admission-Id": "adm_1",
			"X-Pika-Docs-Bot-Epoch": "3",
		};
		const edited = await callAs(uid, "node:node_1", `/documents/${id}/edit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agent: ada, turnId: "turn-1", requestId: "attr-edit", ops: [{ op: "append", content: "!" }] }),
		}, attributionHeaders);
		expect(edited.status).toBe(200);
		const change = ((await edited.json()) as { change: { id: string; attribution?: Record<string, unknown> } }).change;
		expect(change.attribution).toEqual({ pairingId: "pair_1", sessionId: "session-ada", controllerGen: 7, issuingAdmissionId: "adm_1", botEpoch: 3 });
		const replied = await callAs(uid, "node:node_1", `/documents/${id}/reply`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agent: ada, threadId: thread.id, text: "answered", requestId: "attr-reply" }),
		}, attributionHeaders);
		expect(replied.status).toBe(200);
		await replied.text();
		await until(() => {
			const messages = session.threads.get()[0]?.messages ?? [];
			return messages.some((message) => (message as ExtMessage).attribution?.issuingAdmissionId === "adm_1");
		}, "attribution on reply");
		const object = await objectOf(uid, id);
		const stored = await runInDurableObject(object, (_o, state) => {
			const changeRows = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'change' AND id = ?", change.id).toArray();
			return changeRows[0] ? (JSON.parse(changeRows[0].value) as { attribution?: Record<string, unknown> }) : undefined;
		});
		expect(stored?.attribution).toEqual({ pairingId: "pair_1", sessionId: "session-ada", controllerGen: 7, issuingAdmissionId: "adm_1", botEpoch: 3 });
	});

	it("builds fresh allowlisted outbound headers and the pinned cloud_auth.rs Docs -> Edge HMAC", async () => {
		const body = JSON.stringify({ docId: "doc_1", batchId: "bat_1" });
		const headers = await buildDocsToEdgeHeaders({
			secret: CLOUD_CONV_SECRET,
			uid: "tenant-1",
			body,
			nowMs: 1_700_000_000_000,
			attribution: { pairingId: "pair_1", botEpoch: 2 },
		});
		// Fresh reconstruction carries only allowlisted headers: spoofed inbound headers cannot survive.
		expect(headers.get(HEADER_ACTOR)).toBeNull();
		expect(headers.get("X-Pika-Docs-Scope")).toBe("owner");
		expect(headers.get("X-Pika-Docs-Pairing-Id")).toBe("pair_1");
		expect(headers.get("X-Pika-Docs-Bot-Epoch")).toBe("2");
		const scopeExtra = `docs_to_edge:${createHash("sha256").update(body).digest("hex")}`;
		expect(headers.get("X-Pika-Cloud-Conv-Scope")).toBe(scopeExtra);
		expect(headers.get("X-Pika-Cloud-Conv-Id")).toBeNull();
		const expectedInput = buildCloudConvSigningInput({
			dir: "c2e",
			timestampMs: 1_700_000_000_000,
			uid: "tenant-1",
			convId: "",
			method: "POST",
			relPath: "/__internal/doc-batch-admit",
			scopeExtra,
		});
		expect(expectedInput).toBe(
			["pika-cloud-conv/v1", "c2e", "primary", "1700000000000", "8:tenant-1", "0:", "POST", "/__internal/doc-batch-admit", `${scopeExtra.length}:${scopeExtra}`].join("\n"),
		);
		const expectedToken = createHmac("sha256", CLOUD_CONV_SECRET).update(expectedInput).digest("hex");
		expect(headers.get("X-Pika-Cloud-Conv-Token")).toBe(expectedToken);
		expect(await verifyDocsToEdgeHeaders({ PIKA_CLOUD_CONV_SECRET: CLOUD_CONV_SECRET }, headers, { uid: "tenant-1", method: "POST", relPath: "/__internal/doc-batch-admit", body }, 1_700_000_000_000)).toBe(true);

		expect(buildEdgeInternalUrl("/pika", "tenant-1", "/__internal/doc-batch-admit")).toBe(
			"https://pika-edge.internal/pika/u/tenant-1/__internal/doc-batch-admit",
		);
		const reconstructed = reconstructPrivateServiceHeaders({ scope: "node:node_1", actor: { kind: "bot", botId: "bot_1" }, maxEffect: "propose", expectedAgentWrites: "review" });
		expect(reconstructed.get(HEADER_ACTOR)).toBe("bot:bot_1");
		expect(reconstructed.get(HEADER_MAX_EFFECT)).toBe("propose");
		expect(reconstructed.get(HEADER_EXPECTED_AGENT_WRITES)).toBe("review");
		expect([...reconstructed.keys()].sort()).toEqual(["x-pika-docs-actor", "x-pika-docs-expected-agent-writes", "x-pika-docs-max-effect", "x-pika-docs-scope"]);
	});
});
