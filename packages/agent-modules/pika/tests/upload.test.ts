import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { splitPayload } from "../blocks.ts";
import pikaExtension from "../index.ts";
import { Store, type SpooledRequest } from "../store.ts";
import { currentUploader, readLines, Uploader, type RequestInput } from "../uploader.ts";
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { ingestSuite, readText, sleep, spooledNames, waitFor, withEnv, type Workspace } from "./support/runtime.ts";

const env = ingestSuite({ restoreMocks: true });
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"timed out">((r) => setTimeout(() => r("timed out"), ms).unref())]);
const spooled = (sub: "requests" | "blobs") => spooledNames(join(env.workspace.pikaDir, "spool", sub));
const uploaderBlobs = (u: Uploader) => (u as unknown as { blobs: Map<string, { size: number; refs: number; text?: string }> }).blobs;
const openPika = async (replies: string[] = [], opts: Parameters<typeof env.open>[0] = {}, enable = true) => {
	if (enable) await env.workspace.enable(env.ingest.url);
	const h = await env.open({ extensions: [pikaExtension], ...opts });
	if (replies.length) h.faux.setResponses(replies.map((r) => fauxAssistantMessage(r)));
	return h;
};
const mkUploader = (opts: Partial<ConstructorParameters<typeof Uploader>[0]> = {}) =>
	env.track(new Uploader({ url: env.ingest.url, token: TOKEN, dir: env.workspace.pikaDir, ...opts }));
const reqInput = (id: string, fidelity: RequestInput["fidelity"] = "payload"): RequestInput =>
	({ id, sessionId: "s-reconcile", seq: 1, at: new Date().toISOString(), fidelity, provider: "p", api: "a", model: "m" });
const pmsg = (content: string) => ({ model: "m", messages: [{ role: "user", content }] });
const splitOne = (payload: object) => { const split = splitPayload(payload); const hash = split.blocks[0]!; return { split, hash, text: split.data.get(hash)! }; };
const expectDrained = async (u: Uploader) => expect([uploaderBlobs(u).size, await spooled("requests"), await spooled("blobs"), u.status().lastError]).toEqual([0, [], [], undefined]);

function spyPostOnce(u: Uploader, onFirst: () => Promise<void>): void {
	const target = u as unknown as { post: (body: Buffer) => Promise<{ status: number; text: string }> };
	const origPost = target.post.bind(u);
	let fired = false;
	vi.spyOn(target, "post").mockImplementation(async (body) => { const res = await origPost(body); if (!fired) { fired = true; await onFirst(); } return res; });
}
async function seedStore(payload: object, awaiting?: SpooledRequest["awaiting"]) {
	const store = new Store(env.workspace.pikaDir); await store.init();
	const [{ split, hash, text }, id] = [splitOne(payload), randomUUID()];
	const record: SpooledRequest = { ...reqInput(id), skeleton: split.skeleton, blocks: split.blocks, ...(awaiting ? { awaiting } : {}) };
	await store.saveRequest(record);
	return { store, id, hash, text, record };
}

it("uploads every entry verbatim within 5 s, with offsets that rebuild the session file byte for byte", async () => {
	const h = await openPika(["first answer", "second answer"]);
	const [key, file] = [`session:${h.session.sessionId}`, h.session.sessionFile!];
	await h.session.prompt("hello");
	expect(await waitFor(async () => env.ingest.data(key) === await readText(file), 5_000, "first upload")).toBeLessThan(5_000);
	await h.session.prompt("again"); await env.waitUploaded(h, 5_000, "second upload");
	const text = await readText(file);
	for (const body of env.ingest.bodies) {
		for (const s of body.streams ?? []) {
			const bytes = s.lines.map((l) => `${l}\n`).join("");
			expect([Buffer.from(text).subarray(s.offset, s.offset + Buffer.byteLength(bytes)).toString(), s]).toEqual([bytes, expect.objectContaining({ kind: "session", path: file })]);
		}
		expect(body.client).toMatchObject({ pikaVersion: expect.any(String), host: expect.any(String) });
	}
	expect([env.ingest.headers.every((hdr) => hdr["content-encoding"] === "gzip"), JSON.parse(text.split("\n")[0]!), h.errors])
		.toEqual([true, expect.objectContaining({ type: "session", id: h.session.sessionId }), []]);
});

it("recovers from a 409 gap by resending from the server's length", async () => {
	const h = await openPika(["one", "two"]);
	await h.session.prompt("one");
	const key = await env.waitUploaded(h, 5_000, "first upload");
	const stored = env.ingest.streams.get(key)!;
	stored.data = stored.data.subarray(0, stored.data.indexOf(0x0a) + 1);
	await h.session.prompt("two"); await env.waitUploaded(h, 5_000, "upload after the gap");
	expect([env.ingest.gaps.includes(key), env.ingest.responses.includes(409), h.errors]).toEqual([true, true, []]);
});

it("keeps the spool and the cursor when a 200 is not an ingest answer, and delivers once the server answers", async () => {
	env.ingest.mode = "page";
	const h = await openPika(["one"]);
	const key = `session:${h.session.sessionId}`;
	await h.session.prompt("one");
	await waitFor(() => /answered 200 without an ingest result/.test(currentUploader()?.status().lastError ?? ""), 5_000, "upload error");
	await waitFor(async () => (await spooled("requests")).length === 1, 3_000, "spooled request");
	const sent = env.ingest.responses.length;
	await waitFor(() => env.ingest.responses.length > sent, 5_000, "another refused batch");
	const cursorLen = (JSON.parse(await readFile(join(env.workspace.pikaDir, "streams", `${encodeURIComponent(key)}.json`), "utf8")) as { length: number }).length;
	expect([env.ingest.responses.every((s) => s === 200), (await spooled("requests")).length, cursorLen]).toEqual([true, 1, 0]);
	env.ingest.mode = "ok";
	await waitFor(async () => env.ingest.data(key) === await readText(h.session.sessionFile!) && env.ingest.sessionRequests(h.session.sessionId).length === 1, 10_000, "delivery");
	await waitFor(async () => (await spooled("requests")).length === 0, 2_000, "empty spool");
	expect(h.errors).toEqual([]);
}, 30_000);

it("stops a stream on a 409 conflict and reports it, and leaves no state behind for an empty session", async () => {
	const h = await openPika(["one"]);
	const key = `session:${h.session.sessionId}`;
	env.ingest.streams.set(key, { kind: "session", data: Buffer.from(`${"x".repeat(5000)}\n`) });
	await h.session.prompt("one");
	await waitFor(() => env.ingest.conflicts.includes(key) && (currentUploader()?.status().stoppedStreams.some((s) => s.key === key) ?? false), 5_000, "conflict");
	expect(currentUploader()!.status().stoppedStreams[0]!.reason).toMatch(/conflict/);
	await h.shutdown();
	const [before, idle] = [env.ingest.bodies.length, await openPika([], {}, false)];
	await idle.shutdown();
	expect([existsSync(idle.session.sessionFile!), existsSync(join(env.workspace.pikaDir, "streams", `${encodeURIComponent(`session:${idle.session.sessionId}`)}.json`)), env.ingest.bodies.length])
		.toEqual([false, false, before]);
});

it("uploads only sessions started or resumed while enabled", async () => {
	const disabled = await openPika(["before"], {}, false);
	await disabled.session.prompt("before enabling");
	const [oldFile, oldId] = [disabled.session.sessionFile!, disabled.session.sessionId];
	await disabled.shutdown();
	const fresh = await openPika(["after"]);
	await fresh.session.prompt("after enabling"); await env.waitUploaded(fresh, 5_000, "new session upload");
	expect(env.ingest.streams.has(`session:${oldId}`)).toBe(false);
	await fresh.shutdown();
	const resumed = await openPika([], { sessionManager: SessionManager.open(oldFile, env.workspace.sessionDir) }, false);
	expect(resumed.session.sessionId).toBe(oldId);
	await waitFor(async () => env.ingest.data(`session:${oldId}`) === await readText(oldFile), 5_000, "resumed session upload");
}, 30_000);

it.each([
	{ name: "a cwd prefix in the exclude list", setup: (w: Workspace, url: string) => w.enable(url, { exclude: [w.cwd] }) },
	{ name: "a glob in the exclude list", setup: (w: Workspace, url: string) => w.enable(url, { exclude: [`${w.root}/*`] }) },
	{ name: "PIKA_DISABLED=1", setup: (w: Workspace, url: string) => w.enable(url), envVars: { PIKA_DISABLED: "1" } },
	{ name: "enabled: false", setup: (w: Workspace, url: string) => w.enable(url, { enabled: false }) },
])("uploads nothing with $name", async ({ setup, envVars }) => {
	await setup(env.workspace, env.ingest.url);
	await withEnv(envVars ?? {}, async () => {
		const h = await openPika(["quiet"], {}, false);
		await h.session.prompt("hello"); await sleep(1_500);
		expect([env.ingest.bodies, h.errors]).toEqual([[], []]);
	});
});

it("takes the server URL and token from the environment", async () => {
	await withEnv({ PIKA_URL: env.ingest.url, PIKA_TOKEN: "test-token" }, async () => {
		const h = await openPika(["env"], {}, false);
		await h.session.prompt("hello"); await env.waitUploaded(h);
	});
});

it("handles partial trailing lines in readLines and bounds stop() when a flush is stuck", async () => {
	const file = join(env.workspace.root, "short.jsonl");
	await writeFile(file, '{"type":"message"}\npartial');
	expect([await within(readLines(file, 0, 4096, 1024), 2_000), await within(readLines(file, 19, 4096, 1024), 2_000), await within(readLines(file, 100, 4096, 1024), 2_000)])
		.toEqual([['{"type":"message"}'], [], []]);
	const u = mkUploader(); await u.ready;
	const build = vi.spyOn(u as unknown as { build: () => Promise<unknown> }, "build").mockImplementation(() => new Promise(() => {}));
	void u.flush();
	await waitFor(() => build.mock.calls.length > 0, 2_000, "a stuck flush");
	const started = Date.now();
	expect([await within(u.stop(), 5_000), Date.now() - started < 2_000]).toEqual([undefined, true]);
});

it("snapshots requests before blobs in load() so a concurrently spooled request never loses its blocks", async () => {
	const payload = pmsg("concurrent cross-process spool");
	const [{ split, hash, text }, id, calls] = [splitOne(payload), randomUUID(), [] as string[]];
	const record: SpooledRequest = { ...reqInput(id), skeleton: split.skeleton, blocks: split.blocks };
	const [origLoad, origList] = [Store.prototype.loadRequests, Store.prototype.listBlobs];
	let injected = false;
	vi.spyOn(Store.prototype, "loadRequests").mockImplementation(async function (this: Store) {
		calls.push("loadRequests");
		if (!injected) { injected = true; await this.saveBlob(hash, text); await this.saveRequest(record); }
		return origLoad.call(this);
	});
	vi.spyOn(Store.prototype, "listBlobs").mockImplementation(async function (this: Store) { calls.push("listBlobs"); return origList.call(this); });
	const u = mkUploader(); await u.ready;
	expect([calls.indexOf("loadRequests") >= 0, calls.indexOf("listBlobs") > calls.indexOf("loadRequests"), uploaderBlobs(u).get(hash)])
		.toEqual([true, true, { size: Buffer.byteLength(text), refs: 1 }]);
	await u.flush(); expect(env.ingest.payload(id)).toEqual(payload); await expectDrained(u);
});

it("reconciles this.blobs in reload() when another process replaces a held request with different blocks", async () => {
	const writer = mkUploader({ url: (await new MockIngest().reserve()).url, owner: { pid: 1, machine: "other-machine" } });
	const [id, sharedId] = [randomUUID(), randomUUID()];
	const [ctxMsg, sharedMsg, uniqueMsg] = [{ role: "user", content: "initial context block" }, { role: "user", content: "shared payload block" }, { role: "assistant", content: "brand-new payload block" }];
	const [ctxPayload, sharedPayload, payPayload] = [{ messages: [ctxMsg] }, { model: "m", messages: [sharedMsg] }, { model: "m", messages: [sharedMsg, uniqueMsg] }];
	const [[hCtx], [hShared, hUnique]] = [splitPayload(ctxPayload).blocks as [string], splitPayload(payPayload).blocks as [string, string]];
	await writer.enqueueRequest(reqInput(id, "context"), { value: ctxPayload }, { awaiting: true });
	await writer.enqueueRequest(reqInput(sharedId, "payload"), { value: sharedPayload }, { awaiting: true });
	const b = mkUploader(); await b.ready; await b.flush();
	expect([env.ingest.requests.size, uploaderBlobs(b).has(hUnique), uploaderBlobs(b).get(hCtx)?.refs, uploaderBlobs(b).get(hShared)?.refs]).toEqual([0, false, 1, 1]);
	await writer.enqueueRequest(reqInput(id, "payload"), { value: payPayload }, { awaiting: true });
	await writer.completeRequest(id, { assistant: { timestamp: 99 } }); await b.flush();
	expect([env.ingest.requests.get(id), env.ingest.payload(id), uploaderBlobs(b).has(hCtx), uploaderBlobs(b).has(hUnique), uploaderBlobs(b).get(hShared)?.refs, await spooled("blobs"), b.status().lastError])
		.toEqual([expect.objectContaining({ fidelity: "payload", assistant: { timestamp: 99 } }), payPayload, false, false, 1, [hShared], undefined]);
	await writer.completeRequest(sharedId, { assistant: { timestamp: 100 } }); await b.flush();
	expect(env.ingest.payload(sharedId)).toEqual(sharedPayload); await expectDrained(b);
});

it("reconciles this.blobs in reload() when a request's block appears on disk after load()", async () => {
	const payload = pmsg("late-arriving blob");
	const { store, id, hash, text, record } = await seedStore(payload, { pid: 1, owner: "remote", machine: "other-machine" });
	const u = mkUploader(); await u.ready; await u.flush();
	expect([uploaderBlobs(u).has(hash), env.ingest.requests.has(id)]).toEqual([false, false]);
	await store.saveBlob(hash, text);
	const { awaiting: _, ...released } = record; await store.saveRequest(released);
	await u.flush(); expect(env.ingest.payload(id)).toEqual(payload); await expectDrained(u);
});

it("reconciles this.blobs in accepted() when a missing block appears on disk before the response is handled", async () => {
	const payload = pmsg("blob written before accepted");
	const { store, id, hash, text } = await seedStore(payload);
	const u = mkUploader(); await u.ready;
	expect(uploaderBlobs(u).has(hash)).toBe(false);
	spyPostOnce(u, () => store.saveBlob(hash, text));
	await u.flush(); expect([env.ingest.requestReceipts.get(id), env.ingest.payload(id)]).toEqual([2, payload]); await expectDrained(u);
});

it("does not drop a replaced request or corrupt blob refs when accepted() handles an earlier in-flight version", async () => {
	const u = mkUploader(); await u.ready;
	const [id, oldPayload, newPayload] = [randomUUID(), pmsg("in-flight old payload"), pmsg("replacement payload")];
	const { hash: hNew } = splitOne(newPayload);
	spyPostOnce(u, async () => { await u.enqueueRequest(reqInput(id, "payload"), { value: newPayload }); });
	await u.enqueueRequest(reqInput(id, "context"), { value: oldPayload }); await u.flush();
	await waitFor(() => env.ingest.requestReceipts.get(id) === 2, 5_000, "replacement uploaded");
	await u.flush();
	expect([env.ingest.bodies.flatMap((b) => b.requests ?? []).map((r) => r.fidelity), env.ingest.blobs.has(hNew), uploaderBlobs(u).has(hNew)]).toEqual([["context", "payload"], true, false]);
	await expectDrained(u);
});
