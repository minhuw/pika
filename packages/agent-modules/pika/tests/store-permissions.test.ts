import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../store.ts";

const [HASH_A, HASH_B] = ["a".repeat(64), "b".repeat(64)];
const modeOf = async (path: string) => (await stat(path)).mode & 0o777;
const storeDirs = (s: Store) => [s.dir, s.streams, s.done, join(s.dir, "spool"), s.requests, s.blobs, s.parked];
const expectModes = async (paths: string[], mode: number) => { for (const p of paths) expect(await modeOf(p)).toBe(mode); };
async function makeLoose(dirs: string[], files: string[]) {
	for (const d of dirs) { await mkdir(d, { recursive: true, mode: 0o755 }); await chmod(d, 0o755); }
	for (const f of files) { await writeFile(f, "data", { mode: 0o644 }); await chmod(f, 0o644); }
}

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "pi-pika-store-perms-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("Store permissions", () => {
	it("creates directories with 0700 and spool, stream, parked, and ack files with 0600", async () => {
		const store = new Store(join(root, "pika"));
		await store.init(); await expectModes(storeDirs(store), 0o700);
		const stream = { key: "sess:1", kind: "session" as const, path: "/tmp/s.jsonl", length: 12, updatedAt: "2026-01-01T00:00:00Z" };
		await store.saveStream(stream);
		expect(await modeOf(join(store.streams, `${encodeURIComponent(stream.key)}.json`))).toBe(0o600);
		await store.archiveStream(stream);
		await store.saveRequest({ id: "req-1", sessionId: "s1", seq: 1, at: "2026-01-01T00:00:00Z", fidelity: "payload", skeleton: {}, blocks: [HASH_A] });
		await store.saveBlob(HASH_A, "secret payload");
		await store.parkDocument("doc.json", '{"secret":true}');
		await expectModes([join(store.done, `${encodeURIComponent(stream.key)}.json`), join(store.requests, "req-1.json"), join(store.blobs, HASH_A), join(store.parked, "doc.json")], 0o600);
		await store.parkBlob(HASH_A); await store.parkRequest("req-1"); await store.appendAcked([HASH_A]);
		await expectModes([join(store.parked, HASH_A), join(store.parked, "req-1.json"), store.ackedLog], 0o600);
		await chmod(store.ackedLog, 0o644); await store.appendAcked([HASH_B]);
		expect(await modeOf(store.ackedLog)).toBe(0o600);
		await store.rewriteAcked("https://pika.example", [HASH_A, HASH_B]);
		await store.saveServerInfo({ url: "https://pika.example", features: ["inline_timing_v1"] });
		await expectModes([store.ackedLog, store.serverInfo], 0o600);
	});

	it("tightens pre-existing looser spool directories to 0700 and active files to 0600 on init", async () => {
		const store = new Store(join(root, "pika"));
		const [dirs, files] = [storeDirs(store), [store.ackedLog, store.serverInfo, join(store.streams, "active.json"), join(store.requests, "req-old.json"), join(store.blobs, HASH_A), join(store.parked, HASH_B)]];
		await makeLoose(dirs, files);
		const staleTmp = join(store.requests, "req-old.json.1.abcd.tmp");
		await writeFile(staleTmp, "partial", { mode: 0o644 });
		const old = new Date(Date.now() - 120_000); await utimes(staleTmp, old, old);
		await store.init();
		await expectModes(dirs, 0o700); await expectModes(files, 0o600);
		for (const file of files) expect(await readFile(file, "utf8")).toBe("data");
		await expect(stat(staleTmp)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("hardens streams/done and active streams without scanning or chmoding historical files in streams/done", async () => {
		const store = new Store(join(root, "pika"));
		const [activeFile, historicalFile] = [join(store.streams, "active.json"), join(store.done, "historical.json")];
		await makeLoose([store.dir, store.streams, store.done], [activeFile, historicalFile]);
		await store.init(); await expectModes([store.streams, store.done], 0o700);
		expect([await modeOf(activeFile), await modeOf(historicalFile), await readFile(historicalFile, "utf8")]).toEqual([0o600, 0o644, "data"]);
	});
});
