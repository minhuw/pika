import { createHash } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_STAGED_LINE_BYTES, measureNextLine, STAGE_LINE_THRESHOLD_BYTES, type StageLineRequest, Uploader, type UploaderTransport } from "../uploader.ts";

type BatchBody = { streams?: { key: string; offset: number; lines: string[]; stagedLines?: { stagedKey: string; rawBytes: number; sha256: string }[] }[] };
const parseBatch = (body: Buffer) => JSON.parse(gunzipSync(body).toString("utf8")) as BatchBody;
const ackStreams = (p: BatchBody) => ({
	status: 200, text: JSON.stringify({ missingBlobs: [], streams: Object.fromEntries((p.streams ?? []).map((s) => [s.key, {
		length: s.offset + (s.lines ?? []).reduce((n, l) => n + Buffer.byteLength(l, "utf8") + 1, 0) + (s.stagedLines ?? []).reduce((n, l) => n + l.rawBytes + 1, 0),
	}])) }),
});

describe("Uploader RFC-007 stage-line streaming path", () => {
	let dir: string;
	const uploaders: Uploader[] = [];
	beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "pika-stage-line-")); });
	afterEach(async () => { for (const u of uploaders.splice(0)) await u.stop(); await rm(dir, { recursive: true, force: true }); });

	async function drainStream(name: string, content: string, key: string, opts: { stageLineThresholdBytes: number; maxStagedLineBytes?: number; transport: Partial<UploaderTransport> }) {
		const file = join(dir, name); await writeFile(file, content, "utf8");
		const transport: UploaderTransport = {
			stageLine: async () => ({ status: 200, text: "{}" }),
			postBatch: async (_u, _t, body) => ackStreams(parseBatch(body)),
			fetchHealth: async () => ({ status: 200, ok: true, json: async () => ({ features: [] }) }),
			...opts.transport,
		};
		const uploader = new Uploader({ url: "https://pika.example", token: "test-token", dir: join(dir, `spool-${name}`), ...opts, transport });
		uploaders.push(uploader);
		await uploader.openStream({ key, kind: "session", path: file }); await uploader.drain(5_000);
		return { file, uploader };
	}

	it("exports RFC-007 default thresholds (8 MiB threshold, 32 MiB ceiling)", () => {
		expect([STAGE_LINE_THRESHOLD_BYTES, MAX_STAGED_LINE_BYTES]).toEqual([8 * 1024 * 1024, 32 * 1024 * 1024]);
	});

	it("streams single lines > threshold (up to ceiling) via PUT /api/ingest/v1/stage-line and references { stagedKey, rawBytes, sha256 } in /api/ingest/v1/batch", async () => {
		const [smallLine, bigPayload, trailingLine] = [JSON.stringify({ type: "message", text: "small" }), JSON.stringify({ type: "message", blob: "x".repeat(4096) }), JSON.stringify({ type: "message", text: "after" })];
		const [expectedBytes, expectedSha] = [Buffer.byteLength(bigPayload, "utf8"), createHash("sha256").update(bigPayload, "utf8").digest("hex")];
		const [stageCalls, batchBodies] = [[] as { req: StageLineRequest; bytesRead: number; sha256: string }[], [] as BatchBody[]];
		await drainStream("session.jsonl", `${smallLine}\n${bigPayload}\n${trailingLine}\n`, "sess:1", {
			stageLineThresholdBytes: 1024, maxStagedLineBytes: 16 * 1024,
			transport: {
				async stageLine(req) {
					const h = await open(req.path, "r");
					try {
						const buf = Buffer.alloc(req.rawBytes); const { bytesRead } = await h.read(buf, 0, req.rawBytes, req.offset);
						const sha256 = createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex");
						stageCalls.push({ req, bytesRead, sha256 });
						return { status: 200, text: JSON.stringify({ stagedKey: "u/usr1/staging/01JSTAGEDLINE", rawBytes: bytesRead, sha256 }) };
					} finally { await h.close(); }
				},
				postBatch: async (_u, _t, body) => { const p = parseBatch(body); batchBodies.push(p); return ackStreams(p); },
			},
		});
		const stagedBatch = batchBodies.find((b) => b.streams?.some((s) => (s.stagedLines?.length ?? 0) > 0));
		expect([stageCalls, stagedBatch?.streams?.[0], batchBodies.flatMap((b) => (b.streams ?? []).flatMap((s) => s.lines))]).toEqual([
			[expect.objectContaining({ req: expect.objectContaining({ streamKey: "sess:1", offset: Buffer.byteLength(smallLine, "utf8") + 1 }), bytesRead: expectedBytes, sha256: expectedSha })],
			expect.objectContaining({ lines: [], stagedLines: [{ stagedKey: "u/usr1/staging/01JSTAGEDLINE", rawBytes: expectedBytes, sha256: expectedSha }] }),
			[smallLine, trailingLine],
		]);
	});

	it("stops a stream cleanly without OOMing when a single line exceeds maxStagedLineBytes, and preserves 413 batch halving", async () => {
		const hugeLine = "z".repeat(4096); let stageAttempts = 0;
		const huge = await drainStream("huge.jsonl", `${hugeLine}\n`, "sess:huge", {
			stageLineThresholdBytes: 512, maxStagedLineBytes: 2048,
			transport: { stageLine: async () => { stageAttempts++; return { status: 200, text: "{}" }; }, postBatch: async () => ({ status: 200, text: JSON.stringify({ streams: {}, missingBlobs: [] }) }) },
		});
		expect([(await measureNextLine(huge.file, 0, Buffer.byteLength(hugeLine) + 1, 2048)).kind, stageAttempts, huge.uploader.status().stoppedStreams])
			.toEqual(["too_large", 0, [expect.objectContaining({ key: "sess:huge", reason: expect.stringContaining("exceeds") })]]);

		const lines = Array.from({ length: 6 }, (_, i) => JSON.stringify({ i, pad: "a".repeat(200) }));
		let first = true; const counts: number[] = [];
		const halved = await drainStream("halve.jsonl", `${lines.join("\n")}\n`, "sess:halve", {
			stageLineThresholdBytes: 1024 * 1024,
			transport: {
				stageLine: async () => { throw new Error("should not stage small lines"); },
				postBatch: async (_u, _t, body) => {
					const parsed = parseBatch(body); const count = (parsed.streams ?? []).reduce((n, s) => n + (s.lines?.length ?? 0), 0);
					counts.push(count);
					if (first && count > 1) { first = false; return { status: 413, text: JSON.stringify({ error: "too_large" }) }; }
					return ackStreams(parsed);
				},
			},
		});
		expect([counts[0], counts.length >= 2, halved.uploader.status().stoppedStreams]).toEqual([6, true, []]);
	});
});
