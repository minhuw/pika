import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import worker, {
	aggregateTraceEvents,
	classifyOutcome,
	extractLogEnvelope,
	isRecursiveTailEvent,
	TAIL_INGEST_URL,
	TAIL_SECRET_HEADER,
	TAIL_SELF_ENTRYPOINT,
	type TailEnv,
	type TailIngestBatch,
	type TraceItem,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const indexPath = resolve(here, "../src/index.ts");

describe("workers/pika-tail", () => {
	it("contains zero console.* calls in source (strictly non-recursive)", () => {
		const source = readFileSync(indexPath, "utf8");
		expect(source).not.toMatch(/\bconsole\s*\./);
	});

	it("parses structured { uid, req_id, entry } log envelopes across string, array, and object forms", () => {
		const fromJsonString = extractLogEnvelope({
			outcome: "ok",
			logs: [{ timestamp: 1000, level: "log", message: [JSON.stringify({ uid: "alice", req_id: "req_1234abcd", entry: "http_search" })] }],
		});
		expect(fromJsonString).toEqual({ uid: "alice", req_id: "req_1234abcd", entry: "http_search" });

		const fromObject = extractLogEnvelope({
			outcome: "ok",
			logs: [{ timestamp: 1000, level: "info", message: { uid: "bob", req_id: "req_5678efgh", entry: "queue_flush" } }],
		});
		expect(fromObject).toEqual({ uid: "bob", req_id: "req_5678efgh", entry: "queue_flush" });

		const ignoresNoise = extractLogEnvelope({
			outcome: "ok",
			logs: [
				{ timestamp: 1000, level: "log", message: "plain text line" },
				{ timestamp: 1001, level: "log", message: "{not json" },
				{ timestamp: 1002, level: "log", message: [JSON.stringify({ uid: "carol", entry: "http_trace" })] },
			],
		});
		expect(ignoresNoise).toEqual({ uid: "carol", entry: "http_trace" });
	});

	it("classifies exceededMemory, exceededCpu, and exception outcomes", () => {
		expect(classifyOutcome({ outcome: "exceededMemory" })).toBe("oom_128mb");
		expect(classifyOutcome({ outcome: "exceededCpu" })).toBe("cpu_exceeded");
		expect(classifyOutcome({ outcome: "exception" })).toBe("exception");
		expect(classifyOutcome({ outcome: "ok" })).toBeNull();
		expect(classifyOutcome({ outcome: "canceled" })).toBeNull();
	});

	it("aggregates cpuTime and wallTime per entrypoint including its own tail invocation count", () => {
		const events: TraceItem[] = [
			{
				scriptName: "pika",
				outcome: "ok",
				cpuTime: 12.5,
				wallTime: 48.2,
				logs: [{ timestamp: 100, level: "log", message: [JSON.stringify({ uid: "u1", req_id: "req_aaaa1111", entry: "http_search" })] }],
			},
			{
				scriptName: "pika",
				outcome: "ok",
				cpuTime: 7.5,
				wallTime: 31.8,
				logs: [{ timestamp: 200, level: "log", message: [JSON.stringify({ uid: "u1", req_id: "req_bbbb2222", entry: "http_search" })] }],
			},
			{
				scriptName: "pika",
				outcome: "exceededMemory",
				eventTimestamp: 1_700_000_000_000,
				cpuTime: 90,
				wallTime: 120,
				event: {
					request: {
						headers: {
							"cf-ray": "8c1234567890abcd-SJC",
						},
					},
				},
				logs: [{ timestamp: 300, level: "log", message: [JSON.stringify({ uid: "u1", req_id: "req_oom_1234", entry: "http_ingest" })] }],
			},
			{
				scriptName: "pika",
				outcome: "exceededCpu",
				eventTimestamp: 1_700_000_001_000,
				cpuTime: 300_000,
				wallTime: 300_500,
				event: { queue: "pika-jobs" },
				logs: [{ timestamp: 400, level: "log", message: [JSON.stringify({ uid: "u2", req_id: "req_cpu_5678", entry: "queue_merge" })] }],
			},
			{
				scriptName: "pika",
				outcome: "exception",
				eventTimestamp: 1_700_000_002_000,
				cpuTime: 15,
				wallTime: 25,
				exceptions: [
					{
						timestamp: 1_700_000_002_000,
						name: "RangeError",
						message: "sensitive user query text must never be forwarded",
					},
				],
				logs: [{ timestamp: 500, level: "log", message: [JSON.stringify({ uid: "u2", req_id: "req_exc_9999", entry: "http_trace" })] }],
			},
		];

		const batch = aggregateTraceEvents(events, "default", 1_700_000_005_000);
		expect(batch.version).toBe(1);
		expect(batch.tail_invocations).toBe(1);
		expect(batch.events_processed).toBe(5);

		const selfEntry = batch.entrypoints.find((e) => e.entry === TAIL_SELF_ENTRYPOINT);
		expect(selfEntry).toMatchObject({
			entry: "pika-tail",
			invocations: 1,
			ok_count: 1,
		});

		const searchEntry = batch.entrypoints.find((e) => e.entry === "http_search");
		expect(searchEntry).toEqual({
			entry: "http_search",
			invocations: 2,
			cpu_time_ms: 20,
			wall_time_ms: 80,
			ok_count: 2,
			error_count: 0,
			oom_count: 0,
			cpu_exceeded_count: 0,
			exception_count: 0,
		});

		const ingestEntry = batch.entrypoints.find((e) => e.entry === "http_ingest");
		expect(ingestEntry?.oom_count).toBe(1);
		expect(ingestEntry?.error_count).toBe(1);

		const queueEntry = batch.entrypoints.find((e) => e.entry === "queue_merge");
		expect(queueEntry?.cpu_exceeded_count).toBe(1);

		const traceEntry = batch.entrypoints.find((e) => e.entry === "http_trace");
		expect(traceEntry?.exception_count).toBe(1);

		expect(batch.anomalies).toHaveLength(3);
		expect(batch.anomalies[0]).toEqual({
			at_ms: 1_700_000_000_000,
			kind: "oom_128mb",
			entry: "http_ingest",
			uid: "u1",
			req_id: "req_oom_1234",
			cf_ray: "8c1234567890abcd-SJC",
			outcome: "exceededMemory",
			cpu_ms: 90,
			wall_ms: 120,
		});
		expect(batch.anomalies[1]).toMatchObject({
			kind: "cpu_exceeded",
			entry: "queue_merge",
			uid: "u2",
			req_id: "req_cpu_5678",
		});
		expect(batch.anomalies[2]).toEqual({
			at_ms: 1_700_000_002_000,
			kind: "exception",
			entry: "http_trace",
			uid: "u2",
			req_id: "req_exc_9999",
			outcome: "exception",
			cpu_ms: 15,
			wall_ms: 25,
			exception_name: "RangeError",
		});
		// Ensure raw exception message is never serialized into the ingest payload.
		expect(JSON.stringify(batch)).not.toContain("sensitive user query text");
		expect(Object.keys(batch.by_uid).sort()).toEqual(["default", "u1", "u2"]);
	});

	it("POSTs batched summary to PIKA_EDGE with X-Pika-Tail-Secret and zero console output", async () => {
		const logSpy = vi.spyOn(console, "log");
		const warnSpy = vi.spyOn(console, "warn");
		const errorSpy = vi.spyOn(console, "error");
		const infoSpy = vi.spyOn(console, "info");
		const debugSpy = vi.spyOn(console, "debug");

		const fetchMock = vi.fn(async (_url: string | Request, _init?: RequestInit) => new Response(null, { status: 204 }));
		const env: TailEnv = {
			PIKA_EDGE: { fetch: fetchMock },
			PIKA_TAIL_INGEST_SECRET: "super-secret-tail-token",
			PIKA_SINGLE_USER: "owner1",
		};

		try {
			await worker.tail(
				[
					{
						scriptName: "pika",
						outcome: "ok",
						cpuTime: 4.5,
						wallTime: 18.0,
						logs: [
							{ timestamp: 1, level: "log", message: [JSON.stringify({ uid: "owner1", req_id: "req_abcd1234", entry: "http_trace" })] },
						],
					},
				],
				env,
			);

			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [url, init] = fetchMock.mock.calls[0]!;
			expect(url).toBe(TAIL_INGEST_URL);
			expect(init?.method).toBe("POST");
			expect(init?.headers).toEqual({
				"Content-Type": "application/json",
				[TAIL_SECRET_HEADER]: "super-secret-tail-token",
			});

			const payload = JSON.parse(String(init?.body)) as TailIngestBatch;
			expect(payload.tail_invocations).toBe(1);
			expect(payload.events_processed).toBe(1);
			expect(payload.by_uid.owner1?.entrypoints.some((e) => e.entry === "http_trace")).toBe(true);
			expect(payload.by_uid.owner1?.entrypoints.some((e) => e.entry === "pika-tail")).toBe(true);

			// Swallows fetch errors silently with zero console output.
			fetchMock.mockRejectedValueOnce(new Error("network down"));
			await expect(worker.tail([{ scriptName: "pika", outcome: "ok" }], env)).resolves.toBeUndefined();

			// Skips posting when events are empty or secret is missing.
			fetchMock.mockClear();
			await worker.tail([], env);
			await worker.tail([{ scriptName: "pika", outcome: "ok" }], { PIKA_EDGE: { fetch: fetchMock } });
			expect(fetchMock).not.toHaveBeenCalled();

			expect(logSpy).not.toHaveBeenCalled();
			expect(warnSpy).not.toHaveBeenCalled();
			expect(errorSpy).not.toHaveBeenCalled();
			expect(infoSpy).not.toHaveBeenCalled();
			expect(debugSpy).not.toHaveBeenCalled();
		} finally {
			logSpy.mockRestore();
			warnSpy.mockRestore();
			errorSpy.mockRestore();
			infoSpy.mockRestore();
			debugSpy.mockRestore();
		}
	});

	it("filters out recursive /__internal/tail-ingest self-events and skips posting when no real events remain", async () => {
		const recursiveEvents: TraceItem[] = [
			{
				scriptName: "pika",
				outcome: "ok",
				cpuTime: 1.2,
				wallTime: 5.0,
				event: {
					request: {
						url: TAIL_INGEST_URL,
						method: "POST",
						headers: { [TAIL_SECRET_HEADER]: "super-secret-tail-token" },
					},
				},
			},
			{
				scriptName: "pika",
				outcome: "ok",
				cpuTime: 0.8,
				wallTime: 3.0,
				event: {
					request: {
						url: "https://pika.example.com/u/default/__internal/tail-ingest",
						method: "POST",
					},
				},
			},
			{
				scriptName: TAIL_SELF_ENTRYPOINT,
				outcome: "ok",
				cpuTime: 0.5,
				wallTime: 2.0,
			},
			{
				scriptName: "pika",
				outcome: "ok",
				logs: [{ timestamp: 1, level: "log", message: [JSON.stringify({ uid: "default", entry: "tail_ingest" })] }],
			},
		];

		for (const item of recursiveEvents) {
			expect(isRecursiveTailEvent(item)).toBe(true);
		}

		const fetchMock = vi.fn(async (_url: string | Request, _init?: RequestInit) => new Response(null, { status: 204 }));
		const env: TailEnv = {
			PIKA_EDGE: { fetch: fetchMock },
			PIKA_TAIL_INGEST_SECRET: "super-secret-tail-token",
			PIKA_SINGLE_USER: "default",
		};

		await worker.tail(recursiveEvents, env);
		expect(fetchMock).not.toHaveBeenCalled();

		// Mixed batch drops recursive items and forwards only real user traffic.
		const realEvent: TraceItem = {
			scriptName: "pika",
			outcome: "ok",
			cpuTime: 3.5,
			wallTime: 12.0,
			event: { request: { url: "https://pika.example.com/api/health", method: "GET" } },
			logs: [{ timestamp: 2, level: "log", message: [JSON.stringify({ uid: "default", entry: "http_health" })] }],
		};
		expect(isRecursiveTailEvent(realEvent)).toBe(false);

		await worker.tail([...recursiveEvents, realEvent], env);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as TailIngestBatch;
		expect(payload.events_processed).toBe(1);
		expect(payload.entrypoints.map((e) => e.entry).sort()).toEqual(["http_health", TAIL_SELF_ENTRYPOINT]);
	});
});
