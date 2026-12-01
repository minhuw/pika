import { createHash } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	MAX_STAGED_LINE_BYTES,
	measureNextLine,
	STAGE_LINE_THRESHOLD_BYTES,
	type StageLineRequest,
	Uploader,
	type UploaderTransport,
} from "../uploader.ts";

describe("Uploader RFC-007 stage-line streaming path", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "pika-stage-line-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("exports RFC-007 default thresholds (8 MiB threshold, 32 MiB ceiling)", () => {
		expect(STAGE_LINE_THRESHOLD_BYTES).toBe(8 * 1024 * 1024);
		expect(MAX_STAGED_LINE_BYTES).toBe(32 * 1024 * 1024);
	});

	it("streams single lines > threshold (up to ceiling) via PUT /api/ingest/v1/stage-line and references { stagedKey, rawBytes, sha256 } in /api/ingest/v1/batch", async () => {
		const sessionFile = join(dir, "session.jsonl");
		const smallLine = JSON.stringify({ type: "message", text: "small" });
		const bigPayload = JSON.stringify({ type: "message", blob: "x".repeat(4096) });
		const trailingLine = JSON.stringify({ type: "message", text: "after" });
		await writeFile(sessionFile, `${smallLine}\n${bigPayload}\n${trailingLine}\n`, "utf8");

		const expectedBigBytes = Buffer.byteLength(bigPayload, "utf8");
		const expectedBigSha = createHash("sha256").update(bigPayload, "utf8").digest("hex");

		const stageCalls: { req: StageLineRequest; bytesRead: number; sha256: string }[] = [];
		const batchBodies: Array<{
			streams?: Array<{
				key: string;
				offset: number;
				lines: string[];
				stagedLines?: Array<{ stagedKey: string; rawBytes: number; sha256: string }>;
			}>;
		}> = [];

		const transport: UploaderTransport = {
			async stageLine(req) {
				const handle = await open(req.path, "r");
				try {
					const buf = Buffer.alloc(req.rawBytes);
					const { bytesRead } = await handle.read(buf, 0, req.rawBytes, req.offset);
					const digest = createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex");
					stageCalls.push({ req, bytesRead, sha256: digest });
					return {
						status: 200,
						text: JSON.stringify({
							stagedKey: "u/usr1/staging/01JSTAGEDLINE",
							rawBytes: bytesRead,
							sha256: digest,
						}),
					};
				} finally {
					await handle.close();
				}
			},
			async postBatch(_url, _token, body) {
				const parsed = JSON.parse(gunzipSync(body).toString("utf8"));
				batchBodies.push(parsed);
				const streams: Record<string, { length: number }> = {};
				for (const s of parsed.streams ?? []) {
					let advance = 0;
					for (const line of s.lines ?? []) advance += Buffer.byteLength(line, "utf8") + 1;
					for (const staged of s.stagedLines ?? []) advance += staged.rawBytes + 1;
					streams[s.key] = { length: s.offset + advance };
				}
				return { status: 200, text: JSON.stringify({ streams, missingBlobs: [] }) };
			},
			async fetchHealth() {
				return { status: 200, ok: true, json: async () => ({ features: [] }) };
			},
		};

		const uploader = new Uploader({
			url: "https://pika.example",
			token: "test-token",
			dir: join(dir, "spool"),
			stageLineThresholdBytes: 1024,
			maxStagedLineBytes: 16 * 1024,
			transport,
		});
		try {
			await uploader.openStream({ key: "sess:1", kind: "session", path: sessionFile });
			await uploader.drain(5_000);

			expect(stageCalls).toHaveLength(1);
			expect(stageCalls[0]?.req.streamKey).toBe("sess:1");
			expect(stageCalls[0]?.req.offset).toBe(Buffer.byteLength(smallLine, "utf8") + 1);
			expect(stageCalls[0]?.bytesRead).toBe(expectedBigBytes);
			expect(stageCalls[0]?.sha256).toBe(expectedBigSha);

			const stagedBatch = batchBodies.find((b) => b.streams?.some((s) => (s.stagedLines?.length ?? 0) > 0));
			expect(stagedBatch).toBeDefined();
			expect(stagedBatch?.streams?.[0]?.lines).toEqual([]);
			expect(stagedBatch?.streams?.[0]?.stagedLines).toEqual([
				{
					stagedKey: "u/usr1/staging/01JSTAGEDLINE",
					rawBytes: expectedBigBytes,
					sha256: expectedBigSha,
				},
			]);

			const inlineLines = batchBodies.flatMap((b) => (b.streams ?? []).flatMap((s) => s.lines));
			expect(inlineLines).toEqual([smallLine, trailingLine]);
		} finally {
			await uploader.stop();
		}
	});

	it("stops a stream cleanly without OOMing when a single line exceeds maxStagedLineBytes", async () => {
		const sessionFile = join(dir, "huge.jsonl");
		const hugeLine = "z".repeat(4096);
		await writeFile(sessionFile, `${hugeLine}\n`, "utf8");

		const measured = await measureNextLine(sessionFile, 0, Buffer.byteLength(hugeLine) + 1, 2048);
		expect(measured.kind).toBe("too_large");

		let stageAttempts = 0;
		const uploader = new Uploader({
			url: "https://pika.example",
			token: "test-token",
			dir: join(dir, "spool-huge"),
			stageLineThresholdBytes: 512,
			maxStagedLineBytes: 2048,
			transport: {
				async stageLine() {
					stageAttempts++;
					return { status: 200, text: "{}" };
				},
				async postBatch() {
					return { status: 200, text: JSON.stringify({ streams: {}, missingBlobs: [] }) };
				},
				async fetchHealth() {
					return { status: 200, ok: true, json: async () => ({ features: [] }) };
				},
			},
		});
		try {
			await uploader.openStream({ key: "sess:huge", kind: "session", path: sessionFile });
			await uploader.drain(5_000);

			expect(stageAttempts).toBe(0);
			const status = uploader.status();
			expect(status.stoppedStreams).toHaveLength(1);
			expect(status.stoppedStreams[0]?.key).toBe("sess:huge");
			expect(status.stoppedStreams[0]?.reason).toContain("exceeds");
		} finally {
			await uploader.stop();
		}
	});

	it("preserves 413 batch halving alongside stage-line", async () => {
		const sessionFile = join(dir, "halve.jsonl");
		const lines = Array.from({ length: 6 }, (_, i) => JSON.stringify({ i, pad: "a".repeat(200) }));
		await writeFile(sessionFile, `${lines.join("\n")}\n`, "utf8");

		let first = true;
		const receivedCounts: number[] = [];
		const uploader = new Uploader({
			url: "https://pika.example",
			token: "test-token",
			dir: join(dir, "spool-halve"),
			stageLineThresholdBytes: 1024 * 1024,
			transport: {
				async stageLine() {
					throw new Error("should not stage small lines");
				},
				async postBatch(_url, _token, body) {
					const parsed = JSON.parse(gunzipSync(body).toString("utf8"));
					const count = (parsed.streams ?? []).reduce((n: number, s: { lines?: string[] }) => n + (s.lines?.length ?? 0), 0);
					receivedCounts.push(count);
					if (first && count > 1) {
						first = false;
						return { status: 413, text: JSON.stringify({ error: "too_large" }) };
					}
					const streams: Record<string, { length: number }> = {};
					for (const s of parsed.streams ?? []) {
						let advance = 0;
						for (const line of s.lines ?? []) advance += Buffer.byteLength(line, "utf8") + 1;
						streams[s.key] = { length: s.offset + advance };
					}
					return { status: 200, text: JSON.stringify({ streams, missingBlobs: [] }) };
				},
				async fetchHealth() {
					return { status: 200, ok: true, json: async () => ({ features: [] }) };
				},
			},
		});
		try {
			await uploader.openStream({ key: "sess:halve", kind: "session", path: sessionFile });
			await uploader.drain(5_000);
			expect(receivedCounts[0]).toBe(6);
			expect(receivedCounts.length).toBeGreaterThanOrEqual(2);
			expect(uploader.status().stoppedStreams).toEqual([]);
		} finally {
			await uploader.stop();
		}
	});
});
