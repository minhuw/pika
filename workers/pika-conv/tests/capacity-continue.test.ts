import { env, runInDurableObject, SELF } from "cloudflare:test";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_200K: CloudModelDescriptor = {
	id: "gpt-capacity-200k",
	name: "GPT Capacity 200K",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
};

async function signedFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	opts?: { body?: unknown; scopeExtra?: string },
): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, {
		dir: "e2c",
		uid,
		convId,
		method,
		relPath: actionPath,
		scopeExtra: opts?.scopeExtra,
	});
	return SELF.fetch(`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}`, {
		method,
		headers: {
			...headers,
			...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
		},
		...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
	});
}

async function configureMockEdge(patch: Record<string, unknown>): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

async function resetMockEdge(): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
}

async function mockRequests(): Promise<Array<{ method: string; url: string; body: string }>> {
	const res = await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests");
	const body = (await res.json()) as { requests?: Array<{ method: string; url: string; body: string }> };
	return body.requests ?? [];
}

async function initConv(uid: string, convId: string): Promise<void> {
	const nonce = "nonce-capacity-1";
	await configureMockEdge({
		configResponse: {
			status: 200,
			body: {
				conversationId: convId,
				lifecycleState: "active",
				initNonce: nonce,
				configRevision: 1,
				archiveEpoch: 1,
				sessionId: `sess-${convId}`,
				dataAccessMode: "unrestricted",
				provider: MODEL_200K.provider,
				model: MODEL_200K.id,
				thinking: "off",
				serviceTier: "standard",
				language: null,
				tools: { memory: true, web: false, mcp: false, browser: false },
				modelMeta: MODEL_200K,
				magpieCloud: {
					baseUrl: "https://magpie.example.com",
					apiKey: "sk-test-secret",
				},
				remoteMcpServers: [],
			},
		},
	});
	const resp = await signedFetch(uid, convId, "POST", "/__internal/init", {
		scopeExtra: nonce,
		body: {
			uid,
			conversationId: convId,
			initNonce: nonce,
			sessionId: `sess-${convId}`,
			provider: MODEL_200K.provider,
			model: MODEL_200K.id,
			dataAccessMode: "unrestricted",
			language: null,
			tools: { memory: true, web: false, mcp: false, browser: false },
			modelMeta: MODEL_200K,
		},
	});
	expect(resp.status).toBe(200);
}

describe("conversation capacity reporting", () => {
	beforeEach(async () => {
		await resetMockEdge();
	});

	afterEach(() => {});

	it("marks clean meta dirty and reports capacity on refusal at both message and admit sites", async () => {
		const uid = "alice";
		const convId = "cc_capacity_report";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (instance, state) => {
			(instance as ConversationDO)._configureForTest({ maxDbBytes: 1 });
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			await db.run(
				`UPDATE host_meta
				 SET state = 'active', init_check_at = NULL, meta_seq = 0, meta_dirty = 0,
				     meta_dirty_gen = 5, next_meta_retry_at = NULL
				 WHERE singleton = 1`,
			);
			await state.storage.deleteAlarm();
		});

		const blocked = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "capacity-full-1", content: "One more message" },
		});
		expect(blocked.status).toBe(507);
		expect(((await blocked.json()) as { error?: string }).error).toBe("storage_quota_exceeded");

		const afterRefusal = await runInDurableObject(stub, async (_instance, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			const row = await db.get<{ meta_dirty: number; meta_dirty_gen: number }>(
				`SELECT meta_dirty, meta_dirty_gen FROM host_meta WHERE singleton = 1`,
			);
			return { ...row, alarm: await state.storage.getAlarm() };
		});
		expect(afterRefusal.meta_dirty).toBe(1);
		expect(afterRefusal.meta_dirty_gen).toBe(6);
		expect(afterRefusal.alarm).not.toBeNull();

		await runInDurableObject(stub, async (instance) => {
			await (instance as ConversationDO).alarm();
		});

		const metaPosts = (await mockRequests()).filter(
			(r) => r.method === "POST" && r.url.includes(`/__internal/cloud-conv/meta/${convId}`),
		);
		expect(metaPosts.length).toBeGreaterThanOrEqual(1);
		const firstPayload = JSON.parse(metaPosts[metaPosts.length - 1]!.body) as {
			storageBytes?: number;
			storageLimitBytes?: number;
		};
		expect(firstPayload.storageLimitBytes).toBe(1);
		expect(firstPayload.storageBytes).toBeGreaterThan(1);

		const cleared = await runInDurableObject(stub, async (_instance, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			return db.get<{ meta_dirty: number }>(`SELECT meta_dirty FROM host_meta WHERE singleton = 1`);
		});
		expect(cleared?.meta_dirty).toBe(0);

		// The internal admit site does the same for an already-full chat with clean meta.
		await runInDurableObject(stub, async (_instance, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			await db.run(`UPDATE host_meta SET meta_dirty = 0, next_meta_retry_at = NULL WHERE singleton = 1`);
			await state.storage.deleteAlarm();
		});
		const admitBlocked = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-capacity-full-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				text: "One more admitted turn",
			},
		});
		expect(admitBlocked.status).toBe(507);
		expect(((await admitBlocked.json()) as { error?: string }).error).toBe("storage_quota_exceeded");

		const afterAdmitRefusal = await runInDurableObject(stub, async (_instance, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			const row = await db.get<{ meta_dirty: number; meta_dirty_gen: number }>(
				`SELECT meta_dirty, meta_dirty_gen FROM host_meta WHERE singleton = 1`,
			);
			return { ...row, alarm: await state.storage.getAlarm() };
		});
		expect(afterAdmitRefusal.meta_dirty).toBe(1);
		expect(afterAdmitRefusal.meta_dirty_gen).toBe(7);
		expect(afterAdmitRefusal.alarm).not.toBeNull();

		await runInDurableObject(stub, async (instance) => {
			await (instance as ConversationDO).alarm();
		});
		const metaPostsAfterAdmit = (await mockRequests()).filter(
			(r) => r.method === "POST" && r.url.includes(`/__internal/cloud-conv/meta/${convId}`),
		);
		expect(metaPostsAfterAdmit.length).toBeGreaterThan(metaPosts.length);
		const secondPayload = JSON.parse(metaPostsAfterAdmit[metaPostsAfterAdmit.length - 1]!.body) as {
			storageBytes?: number;
			storageLimitBytes?: number;
		};
		expect(secondPayload.storageLimitBytes).toBe(1);
		expect(secondPayload.storageBytes).toBeGreaterThan(1);
	});
});
