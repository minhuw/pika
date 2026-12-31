/**
 * Capability-gated `magpie-images` RPCs: model listing, idempotent generation (no auto-retry of a
 * billable call), bounded chunked reads, error sanitization and credential isolation.
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromBase64Url, isImagesGenerateResult, isImagesListModelsResult, isImagesReadResult } from "@pika/protocol/protocol";
import { ModelsManager, type ModelsManagerOptions } from "../src/models.ts";
import { ensureDirs } from "../src/paths.ts";
import { createDaemonTestEnv, tempHome } from "./support.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const SECRET = "sk-magpie-secret-key-12345";
const ENV = { MAGPIE_BASE_URL: "https://magpie.example/v1", MAGPIE_API_KEY: SECRET };

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function makeManager(fetchFn: typeof fetch, env: NodeJS.ProcessEnv = ENV, options: Partial<ModelsManagerOptions> = {}): ModelsManager {
	const home = tempHome();
	cleanups.push(() => home.cleanup());
	ensureDirs(home);
	const manager = new ModelsManager({ paths: home, env, fetchFn, ...options });
	cleanups.push(() => manager.dispose());
	return manager;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BYTES = Buffer.concat([PNG_MAGIC, randomBytes(700 * 1024)]);
const PNG_SMALL = Buffer.concat([PNG_MAGIC, randomBytes(64)]);
const JPEG_SMALL = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), randomBytes(32)]);

async function until(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
	const started = Date.now();
	while (!condition()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("ModelsManager images.*", () => {
	it("advertises availability only when Magpie is configured", () => {
		const unconfigured = makeManager(vi.fn(), {});
		expect(unconfigured.magpieImagesAvailable()).toBe(false);
		const configured = makeManager(vi.fn());
		expect(configured.magpieImagesAvailable()).toBe(true);
	});

	it("lists image models from GET /v1/models?kind=image with Bearer auth and sanitized fields", async () => {
		const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe("https://magpie.example/v1/models?kind=image");
			expect(init?.method).toBe("GET");
			expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe(`Bearer ${SECRET}`);
			return jsonResponse({
				object: "list",
				data: [
					{ id: "grok/grok-imagine-image", name: "Grok Imagine", owned_by: "xai" },
					{ id: "magpie/image-2", display_name: "Image Two", label: "Fast" },
					{ id: `magpie/secret-${SECRET}`, name: `Leaky ${SECRET}`, owned_by: `Owner ${SECRET}`, label: `Label ${SECRET}` },
					{ id: "magpie/image-3", name: `Leaky ${SECRET}`, owned_by: "safe", label: `Label ${SECRET}` },
					{ id: "" },
					{ id: "bad\nid" },
				],
			});
		}) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		const result = await manager.imagesListModels();
		expect(isImagesListModelsResult(result)).toBe(true);
		expect(result.models).toEqual([
			{ id: "grok/grok-imagine-image", name: "Grok Imagine", ownedBy: "xai" },
			{ id: "magpie/image-2", name: "Image Two", label: "Fast" },
			{ id: "magpie/image-3", ownedBy: "safe" },
		]);
		expect(JSON.stringify(result)).not.toContain(SECRET);
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it("sanitizes upstream model-listing errors without leaking credentials", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ error: `unauthorized ${SECRET}` }, 401)) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		await expect(manager.imagesListModels()).rejects.toMatchObject({ code: "io" });
		await expect(manager.imagesListModels()).rejects.not.toThrow(SECRET);
	});

	it("generates once per jobId, serializes concurrency to 1, and deduplicates reconnects", async () => {
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let activeCalls = 0;
		let maxActive = 0;
		const calls: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
		const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			activeCalls++;
			maxActive = Math.max(maxActive, activeCalls);
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({
				url: String(input),
				body,
				auth: String((init?.headers as Record<string, string> | undefined)?.Authorization),
			});
			if (calls.length === 1) await firstGate;
			activeCalls--;
			return jsonResponse({ model: body.model, data: [{ b64_json: PNG_BYTES.toString("base64") }] });
		}) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);

		const first = manager.imagesGenerate({ jobId: "job-1", model: "grok/grok-imagine-image", prompt: "draw a cat", size: "1024x1024" });
		const duplicate = manager.imagesGenerate({ jobId: "job-1", model: "grok/grok-imagine-image", prompt: "draw a cat" });
		const second = manager.imagesGenerate({ jobId: "job-2", prompt: "draw a dog" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(fetchFn).toHaveBeenCalledTimes(1);
		releaseFirst();
		const [a, b, c] = await Promise.all([first, duplicate, second]);
		expect(a).toEqual({ jobId: "job-1", status: "done", totalBytes: PNG_BYTES.length, mimeType: "image/png", model: "grok/grok-imagine-image" });
		expect(b).toEqual(a);
		expect(c).toMatchObject({ jobId: "job-2", status: "done", totalBytes: PNG_BYTES.length, mimeType: "image/png", model: "grok/grok-imagine-image" });
		expect(isImagesGenerateResult(a)).toBe(true);
		expect(fetchFn).toHaveBeenCalledTimes(2);
		expect(maxActive).toBe(1);
		expect(calls[0]!.url).toBe("https://magpie.example/v1/images/generations");
		expect(calls[0]!.auth).toBe(`Bearer ${SECRET}`);
		expect(calls[0]!.body).toMatchObject({ model: "grok/grok-imagine-image", prompt: "draw a cat", n: 1, response_format: "b64_json", size: "1024x1024" });

		// Reconnect/retry after completion returns the stored metadata and never calls fetch again.
		const replay = await manager.imagesGenerate({ jobId: "job-1", prompt: "draw a cat" });
		expect(replay).toEqual(a);
		expect(fetchFn).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(replay)).not.toContain(SECRET);
	});

	it("reads generated bytes in bounded chunks, releases on eof/release, and keeps dedupe metadata", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ data: [{ b64_json: PNG_BYTES.toString("base64") }] })) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		const generated = await manager.imagesGenerate({ jobId: "chunk-job", prompt: "big sheet" });
		expect(generated.status).toBe("done");

		const chunks: Buffer[] = [];
		let offset = 0;
		for (;;) {
			const part = manager.imagesRead({ jobId: "chunk-job", offset, length: 300 * 1024 });
			expect(isImagesReadResult(part)).toBe(true);
			expect(fromBase64Url(part.data)!.length).toBeLessThanOrEqual(256 * 1024);
			const decoded = Buffer.from(fromBase64Url(part.data)!);
			chunks.push(decoded);
			offset += decoded.length;
			if (part.eof) {
				expect(part.totalBytes).toBe(PNG_BYTES.length);
				break;
			}
		}
		expect(Buffer.concat(chunks).equals(PNG_BYTES)).toBe(true);
		expect(chunks.length).toBeGreaterThanOrEqual(3);
		expect(() => manager.imagesRead({ jobId: "chunk-job", offset: 0 })).toThrowError(/no longer available/);

		// Same jobId after release still returns done metadata without a billable call.
		expect(await manager.imagesGenerate({ jobId: "chunk-job", prompt: "big sheet" })).toEqual(generated);
		expect(fetchFn).toHaveBeenCalledTimes(1);

		// Explicit release immediately drops the job and frees its slot, while the jobId stays
		// non-billable until the TTL tombstone expires.
		await manager.imagesGenerate({ jobId: "release-job", prompt: "another" });
		expect(manager.imageJobStats().jobs).toBe(2);
		manager.imagesRelease("release-job");
		expect(manager.imageJobStats().jobs).toBe(1);
		expect(() => manager.imagesRead({ jobId: "release-job", offset: 0 })).toThrowError(/not found/);
		await expect(manager.imagesGenerate({ jobId: "release-job", prompt: "another" })).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringMatching(/already released/),
		});
		expect(fetchFn).toHaveBeenCalledTimes(2);
	});

	it("rejects replay of a released jobId within TTL with zero extra POSTs and allows a fresh jobId immediately", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ data: [{ b64_json: PNG_SMALL.toString("base64") }] })) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		expect((await manager.imagesGenerate({ jobId: "released-replay", prompt: "sheet" })).status).toBe("done");
		expect(fetchFn).toHaveBeenCalledTimes(1);
		manager.imagesRelease("released-replay");
		expect(manager.imageJobStats().jobs).toBe(0);
		await expect(manager.imagesGenerate({ jobId: "released-replay", prompt: "sheet" })).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringMatching(/already released/),
		});
		expect(fetchFn).toHaveBeenCalledTimes(1);
		expect((await manager.imagesGenerate({ jobId: "fresh-after-release", prompt: "sheet" })).status).toBe("done");
		expect(fetchFn).toHaveBeenCalledTimes(2);

		// After the TTL elapses the tombstone expires and the jobId may be generated again.
		const short = makeManager(fetchFn, ENV, { imageJobTtlMs: 30 });
		expect((await short.imagesGenerate({ jobId: "short-released", prompt: "sheet" })).status).toBe("done");
		short.imagesRelease("short-released");
		await expect(short.imagesGenerate({ jobId: "short-released", prompt: "sheet" })).rejects.toMatchObject({ code: "conflict" });
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect((await short.imagesGenerate({ jobId: "short-released", prompt: "sheet" })).status).toBe("done");
	});

	it("respects the peer producer budget when reading chunks", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ data: [{ b64_json: PNG_BYTES.subarray(0, 4096).toString("base64") }] })) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		await manager.imagesGenerate({ jobId: "budget-job", prompt: "small" });
		const part = manager.imagesRead({ jobId: "budget-job", offset: 0, length: 256 * 1024 }, 2048);
		const decoded = fromBase64Url(part.data)!;
		expect(decoded.length).toBeLessThan(2048);
		expect(JSON.stringify(part).length).toBeLessThan(2048);
	});

	it("returns sanitized status=error for upstream failures and never retries a billable failure on duplicate jobId", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ error: `quota failed for ${SECRET}` }, 500)) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		const result = await manager.imagesGenerate({ jobId: "fail-job", prompt: "fail" });
		expect(result.status).toBe("error");
		expect(result.error).toMatch(/HTTP 500/);
		expect(JSON.stringify(result)).not.toContain(SECRET);
		const replay = await manager.imagesGenerate({ jobId: "fail-job", prompt: "fail" });
		expect(replay).toEqual(result);
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it("replays existing jobIds before capacity checks, never evicts unexpired jobs, and frees slots on release", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ data: [{ b64_json: PNG_SMALL.toString("base64") }] })) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		for (let i = 0; i < 16; i++) {
			expect((await manager.imagesGenerate({ jobId: `cap-${i}`, prompt: "sheet" })).status).toBe("done");
		}
		expect(fetchFn).toHaveBeenCalledTimes(16);
		const replay = await manager.imagesGenerate({ jobId: "cap-0", prompt: "sheet" });
		expect(replay).toMatchObject({ jobId: "cap-0", status: "done", totalBytes: PNG_SMALL.length, mimeType: "image/png" });
		expect(fetchFn).toHaveBeenCalledTimes(16);
		await expect(manager.imagesGenerate({ jobId: "cap-new", prompt: "sheet" })).rejects.toMatchObject({ code: "busy" });
		expect(fetchFn).toHaveBeenCalledTimes(16);

		// Reading at capacity must not evict its own or another unexpired result.
		const read0 = manager.imagesRead({ jobId: "cap-0", offset: 0 });
		expect(Buffer.from(fromBase64Url(read0.data)!).equals(PNG_SMALL)).toBe(true);
		expect(read0.eof).toBe(true);
		const read15 = manager.imagesRead({ jobId: "cap-15", offset: 0 });
		expect(Buffer.from(fromBase64Url(read15.data)!).equals(PNG_SMALL)).toBe(true);
		expect(manager.imageJobStats().jobs).toBe(16);

		manager.imagesRelease("cap-0");
		expect(manager.imageJobStats().jobs).toBe(15);
		expect((await manager.imagesGenerate({ jobId: "cap-new", prompt: "sheet" })).status).toBe("done");
		expect(fetchFn).toHaveBeenCalledTimes(17);
	});

	it("never POSTs a queued job after release, TTL expiry, or shutdown", async () => {
		const makeGatedFetch = (rejectOnAbort = true) => {
			const prompts: string[] = [];
			let releaseFirst!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
				const prompt = body.prompt ?? "";
				prompts.push(prompt);
				if (prompt === "first") {
					await new Promise<void>((resolve, reject) => {
						const signal = init?.signal;
						if (rejectOnAbort && signal?.aborted) {
							reject(new Error("aborted"));
							return;
						}
						if (rejectOnAbort) signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						void gate.then(resolve);
					});
				}
				return jsonResponse({ data: [{ b64_json: PNG_SMALL.toString("base64") }] });
			}) as unknown as typeof fetch;
			return { fetchFn, prompts, releaseFirst: () => releaseFirst() };
		};

		// Release while queued: zero POST for the released job.
		const released = makeGatedFetch();
		const manager = makeManager(released.fetchFn);
		const p1 = manager.imagesGenerate({ jobId: "q-1", prompt: "first" });
		await until(() => released.prompts.length === 1);
		const p2 = manager.imagesGenerate({ jobId: "q-2", prompt: "second" });
		await until(() => manager.imageJobStats().jobs === 2);
		manager.imagesRelease("q-2");
		released.releaseFirst();
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1.status).toBe("done");
		expect(r2).toMatchObject({ jobId: "q-2", status: "error" });
		expect(r2.error).toMatch(/released/);
		expect(released.prompts).toEqual(["first"]);
		expect(released.fetchFn).toHaveBeenCalledTimes(1);

		// Shutdown while queued: zero POST for the queued job.
		const shuttingDown = makeGatedFetch();
		const shutdownManager = makeManager(shuttingDown.fetchFn);
		const s1 = shutdownManager.imagesGenerate({ jobId: "s-1", prompt: "first" });
		await until(() => shuttingDown.prompts.length === 1);
		const s2 = shutdownManager.imagesGenerate({ jobId: "s-2", prompt: "second" });
		await until(() => shutdownManager.imageJobStats().jobs === 2);
		await shutdownManager.dispose();
		const [sr1, sr2] = await Promise.all([s1, s2]);
		expect(sr1.status).toBe("error");
		expect(sr2.status).toBe("error");
		expect(shuttingDown.prompts).toEqual(["first"]);
		expect(shuttingDown.fetchFn).toHaveBeenCalledTimes(1);

		// TTL expiry while queued: zero POST for the expired queued job.
		const expiring = makeGatedFetch(false);
		const ttlManager = makeManager(expiring.fetchFn, ENV, { imageJobTtlMs: 30 });
		const e1 = ttlManager.imagesGenerate({ jobId: "e-1", prompt: "first" });
		await until(() => expiring.prompts.length === 1);
		const e2 = ttlManager.imagesGenerate({ jobId: "e-2", prompt: "second" });
		await until(() => ttlManager.imageJobStats().jobs === 2);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expiring.releaseFirst();
		const [er1, er2] = await Promise.all([e1, e2]);
		expect(er1.status).toBe("error");
		expect(er2.status).toBe("error");
		expect(er2.error).toMatch(/expired/);
		expect(expiring.prompts).toEqual(["first"]);
		expect(expiring.fetchFn).toHaveBeenCalledTimes(1);
	});

	it("evicts idle image buffers automatically at TTL and enforces a total byte ceiling", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ data: [{ b64_json: PNG_SMALL.toString("base64") }] })) as unknown as typeof fetch;
		const manager = makeManager(fetchFn, ENV, { imageJobTtlMs: 30 });
		await manager.imagesGenerate({ jobId: "ttl-job", prompt: "sheet" });
		expect(manager.imageJobStats()).toEqual({ jobs: 1, bufferedBytes: PNG_SMALL.length });
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(manager.imageJobStats()).toEqual({ jobs: 0, bufferedBytes: 0 });

		const ceiling = makeManager(fetchFn, ENV, { imageMaxTotalBytes: PNG_SMALL.length + 10 });
		expect((await ceiling.imagesGenerate({ jobId: "under", prompt: "sheet" })).status).toBe("done");
		const over = await ceiling.imagesGenerate({ jobId: "over", prompt: "sheet" });
		expect(over.status).toBe("error");
		expect(over.error).toMatch(/buffer limit/);
		expect(ceiling.imageJobStats().bufferedBytes).toBe(PNG_SMALL.length);
	});

	it("rejects non-image payloads, mismatched mime types, and strips secrets from success metadata", async () => {
		const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
			const prompt = body.prompt ?? "";
			if (prompt === "garbage") return jsonResponse({ data: [{ b64_json: "not an image" }] });
			if (prompt === "mismatch") return jsonResponse({ data: [{ b64_json: PNG_SMALL.toString("base64"), mime_type: "image/jpeg" }] });
			if (prompt === "jpeg") return jsonResponse({ model: "grok/grok-imagine-image", data: [{ b64_json: JPEG_SMALL.toString("base64") }] });
			if (prompt === "secret") return jsonResponse({ model: `model-${SECRET}`, data: [{ b64_json: PNG_SMALL.toString("base64") }] });
			return jsonResponse({ data: [{ b64_json: PNG_SMALL.toString("base64") }] });
		}) as unknown as typeof fetch;
		const manager = makeManager(fetchFn);
		const garbage = await manager.imagesGenerate({ jobId: "garbage", prompt: "garbage" });
		expect(garbage.status).toBe("error");
		expect(garbage.error).toMatch(/invalid image data/);
		const mismatch = await manager.imagesGenerate({ jobId: "mismatch", prompt: "mismatch" });
		expect(mismatch.status).toBe("error");
		expect(mismatch.error).toMatch(/media type/);
		const jpeg = await manager.imagesGenerate({ jobId: "jpeg", prompt: "jpeg" });
		expect(jpeg).toMatchObject({ status: "done", mimeType: "image/jpeg", totalBytes: JPEG_SMALL.length });
		const secret = await manager.imagesGenerate({ jobId: "secret", prompt: "secret" });
		expect(secret.status).toBe("done");
		expect(secret.model).toBe("grok/grok-imagine-image");
		expect(JSON.stringify(secret)).not.toContain(SECRET);
	});

	it("rejects invalid input and unconfigured Magpie cleanly", async () => {
		const manager = makeManager(vi.fn() as unknown as typeof fetch);
		await expect(manager.imagesGenerate({ jobId: "x", prompt: "   " })).rejects.toMatchObject({ code: "invalid" });
		expect(() => manager.imagesRead({ jobId: "missing", offset: 0 })).toThrowError(/not found/);
		const unconfigured = makeManager(vi.fn() as unknown as typeof fetch, {});
		await expect(unconfigured.imagesGenerate({ jobId: "x", prompt: "hello" })).rejects.toMatchObject({ code: "magpie_unconfigured" });
		await expect(unconfigured.imagesListModels()).rejects.toMatchObject({ code: "magpie_unconfigured" });
	});
});

describe("Daemon images.* RPC wiring", () => {
	it("advertises magpie-images only when configured and serves validated images.* replies", async () => {
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/v1/models?kind=image")) {
				return jsonResponse({ data: [{ id: "grok/grok-imagine-image", name: "Grok Imagine" }] });
			}
			return jsonResponse({ model: "grok/grok-imagine-image", data: [{ b64_json: PNG_BYTES.subarray(0, 1024).toString("base64") }] });
		}) as unknown as typeof fetch;

		const unconfigured = createDaemonTestEnv({ modelsOptions: { env: {} } });
		cleanups.push(() => unconfigured.cleanup());
		const unconfiguredPeer = unconfigured.connectPeer();
		expect(unconfiguredPeer.welcome.capabilities).not.toContain("magpie-images");
		expect((await unconfiguredPeer.client.requestError("images.listModels", {})).code).toBe("magpie_unconfigured");

		const env = createDaemonTestEnv({ modelsOptions: { env: ENV, fetchFn } });
		cleanups.push(() => env.cleanup());
		const peer = env.connectPeer();
		expect(peer.welcome.capabilities).toContain("magpie-images");

		const models = await peer.client.request<{ models: Array<{ id: string; name?: string }> }>("images.listModels", {});
		expect(isImagesListModelsResult(models)).toBe(true);
		expect(models.models).toEqual([{ id: "grok/grok-imagine-image", name: "Grok Imagine" }]);

		const generated = await peer.client.request<{ jobId: string; status: string; totalBytes?: number }>("images.generate", {
			jobId: "daemon-job",
			prompt: "draw a sheet",
		});
		expect(isImagesGenerateResult(generated)).toBe(true);
		expect(generated).toMatchObject({ jobId: "daemon-job", status: "done", totalBytes: 1024 });

		const chunk = await peer.client.request<{ data: string; offset: number; totalBytes: number; eof: boolean }>("images.read", {
			jobId: "daemon-job",
			offset: 0,
		});
		expect(isImagesReadResult(chunk)).toBe(true);
		expect(fromBase64Url(chunk.data)!.length).toBe(1024);
		expect(chunk.eof).toBe(true);
		await expect(peer.client.request("images.release", { jobId: "daemon-job" })).resolves.toEqual({});
		expect(JSON.stringify([models, generated, chunk])).not.toContain(SECRET);
	});
});
