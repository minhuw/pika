import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import pikaExtension from "../index.ts";
import { currentUploader, readLines, Uploader } from "../uploader.ts";
import { TOKEN } from "./support/ingest-server.ts";
import { ingestSuite, readText, sleep, waitFor, withEnv, type Workspace } from "./support/runtime.ts";

const env = ingestSuite({ restoreMocks: true });
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"timed out">((r) => setTimeout(() => r("timed out"), ms).unref())]);
const openPika = async (replies: string[] = [], opts: Parameters<typeof env.open>[0] = {}, enable = true) => {
	if (enable) await env.workspace.enable(env.ingest.url);
	const h = await env.open({ extensions: [pikaExtension], ...opts });
	if (replies.length) h.faux.setResponses(replies.map((r) => fauxAssistantMessage(r)));
	return h;
};
const mkUploader = (opts: Partial<ConstructorParameters<typeof Uploader>[0]> = {}) =>
	env.track(new Uploader({ url: env.ingest.url, token: TOKEN, dir: env.workspace.pikaDir, ...opts }));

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

it("keeps the stream cursor when a 200 is not an ingest answer, and delivers once the server answers", async () => {
	env.ingest.mode = "page";
	const h = await openPika(["one"]);
	const key = `session:${h.session.sessionId}`;
	await h.session.prompt("one");
	await waitFor(() => /answered 200 without an ingest result/.test(currentUploader()?.status().lastError ?? ""), 5_000, "upload error");
	const sent = env.ingest.responses.length;
	await waitFor(() => env.ingest.responses.length > sent, 5_000, "another refused batch");
	const cursorLen = (JSON.parse(await readFile(join(env.workspace.pikaDir, "streams", `${encodeURIComponent(key)}.json`), "utf8")) as { length: number }).length;
	expect([env.ingest.responses.every((s) => s === 200), cursorLen]).toEqual([true, 0]);
	env.ingest.mode = "ok";
	await waitFor(async () => env.ingest.data(key) === await readText(h.session.sessionFile!), 10_000, "delivery");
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
	{ name: "disabled: true in host-config", setup: (w: Workspace, url: string) => w.enable(url, { disabled: true }) },
])("uploads nothing with $name", async ({ setup, envVars }) => {
	await setup(env.workspace, env.ingest.url);
	await withEnv(envVars ?? {}, async () => {
		const h = await openPika(["quiet"], {}, false);
		await h.session.prompt("hello"); await sleep(1_500);
		expect([env.ingest.bodies, h.errors]).toEqual([[], []]);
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
