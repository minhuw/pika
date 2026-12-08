// Parallel corpus generation and concurrent per-device gzipped HTTP ingest loader for pika.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import {
	DEVICES,
	type DocumentOut,
	type FamilyOut,
	type PerfConfig,
	type Plan,
	type StreamOut,
	buildPlan,
	buildPlanMetadata,
	generateFamily,
	sha256Hex,
} from "./dataset.ts";
import { Vocab } from "./text.ts";

const ACTIVE_STREAMS = 12;
const CHUNK_LINES = 64;
const MAX_BATCH_LINES = 4_096;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_SINGLE_LINE_BYTES = 32 * 1024 * 1024;
const AHEAD = 64;

interface WorkerInit {
	readonly kind: "perf-dataset-worker";
	readonly plan: Plan;
}

if (!isMainThread && workerData && (workerData as WorkerInit).kind === "perf-dataset-worker") {
	const { plan } = workerData as WorkerInit;
	const vocab = new Vocab();
	parentPort?.on("message", (idx: number) => {
		const out = generateFamily(plan, vocab, plan.families[idx]!);
		parentPort?.postMessage({ idx, out });
	});
}

export interface LoadOptions {
	readonly baseUrl: string;
	readonly tokens: Record<string, string>;
	readonly planPath: string;
	readonly statsPath: string;
	readonly config: PerfConfig;
	readonly dataDir?: string;
	readonly settleMs?: number;
	readonly quiet?: boolean;
}

export interface LoadStats {
	readonly loadSeconds: number;
	readonly entries: number;
	readonly entriesPerSecond: number;
	readonly lineBytes: number;
	readonly gzipBytes: number;
	readonly batches: number;
	readonly timedSessions: number;
	readonly threads: number;
}

interface OpenStream {
	readonly device: number;
	readonly stream: StreamOut;
	next: number;
	offset: number;
}

interface BatchStreamPayload {
	readonly key: string;
	readonly kind: "session" | "herder-journal";
	readonly offset: number;
	readonly lines: string[];
	readonly path?: string;
}

interface BatchDocumentPayload {
	readonly key: string;
	readonly kind: string;
	readonly runId: string;
	readonly sha256: string;
	readonly content: string;
}

interface BatchPayload {
	readonly client: { readonly host: string };
	readonly streams?: BatchStreamPayload[];
	readonly documents?: BatchDocumentPayload[];
}

export function resolveDeviceTokens(opts: {
	tokensJson?: string;
	tokensFile?: string;
	bin?: string;
	dataDir?: string;
}): Record<string, string> {
	let parsed: Record<string, unknown> | undefined;
	if (opts.tokensJson) {
		parsed = JSON.parse(opts.tokensJson) as Record<string, unknown>;
	} else if (opts.tokensFile) {
		const raw = execFileSync("cat", [opts.tokensFile], { encoding: "utf8" });
		parsed = JSON.parse(raw) as Record<string, unknown>;
	} else if (opts.bin && opts.dataDir) {
		const out: Record<string, string> = {};
		for (const dev of DEVICES) {
			const token = execFileSync(opts.bin, ["--data-dir", opts.dataDir, "node", "create", dev], {
				encoding: "utf8",
			}).trim();
			if (!/^pkn_[A-Za-z0-9_-]{43}$/.test(token)) {
				throw new Error(`unexpected node credential for ${dev}: ${token}`);
			}
			out[dev] = token;
		}
		return out;
	} else {
		throw new Error("missing device tokens: pass --tokens, --tokens-file, or --bin with --data-dir");
	}
	const result: Record<string, string> = {};
	for (const dev of DEVICES) {
		const tok = parsed[dev];
		if (typeof tok !== "string" || tok.length === 0) {
			throw new Error(`missing token for device "${dev}"`);
		}
		result[dev] = tok;
	}
	return result;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

interface HttpReply {
	readonly status: number;
	readonly body: Buffer;
}

function httpRequest(
	urlStr: string,
	method: string,
	headers: Record<string, string>,
	body?: Buffer,
	agent?: http.Agent | https.Agent,
): Promise<HttpReply> {
	return new Promise((resolve, reject) => {
		const u = new URL(urlStr);
		const isHttps = u.protocol === "https:";
		const mod = isHttps ? https : http;
		const req = mod.request(
			{
				protocol: u.protocol,
				hostname: u.hostname,
				port: u.port || (isHttps ? 443 : 80),
				path: `${u.pathname}${u.search}`,
				method,
				headers,
				agent,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
				});
			},
		);
		req.on("error", reject);
		req.setTimeout(120_000, () => {
			req.destroy(new Error(`HTTP ${method} ${urlStr} timed out`));
		});
		if (body) req.write(body);
		req.end();
	});
}

async function postBatch(
	baseUrl: string,
	token: string,
	payload: BatchPayload,
	agent: http.Agent | https.Agent,
	expectedLengths: ReadonlyMap<string, number>,
): Promise<{ rawBytes: number; gzipBytes: number }> {
	const raw = Buffer.from(JSON.stringify(payload), "utf8");
	const gzipped = gzipSync(raw);
	const url = `${baseUrl.replace(/\/+$/, "")}/api/ingest/v1/batch`;

	let lastErr: unknown;
	for (let attempt = 0; attempt < 6; attempt++) {
		try {
			const res = await httpRequest(
				url,
				"POST",
				{
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					"Content-Encoding": "gzip",
					"Content-Length": String(gzipped.length),
				},
				gzipped,
				agent,
			);
			if (res.status === 200) {
				const body = JSON.parse(res.body.toString("utf8")) as {
					streams?: Record<string, { length: number }>;
					missingBlobs?: string[];
				};
				if (body.missingBlobs && body.missingBlobs.length > 0) {
					throw new Error(`server reported missingBlobs: ${body.missingBlobs.join(", ")}`);
				}
				for (const [key, expected] of expectedLengths) {
					const got = body.streams?.[key]?.length;
					if (got !== expected) {
						throw new Error(`stream ${key} has length ${String(got)}, expected ${expected}`);
					}
				}
				return { rawBytes: raw.length, gzipBytes: gzipped.length };
			}
			if (res.status === 409) {
				const errBody = JSON.parse(res.body.toString("utf8")) as { error?: string; key?: string; length?: number };
				if (errBody.error === "conflict" && errBody.key && errBody.length === expectedLengths.get(errBody.key)) {
					return { rawBytes: raw.length, gzipBytes: gzipped.length };
				}
				throw new Error(`HTTP 409 from ingest: ${res.body.toString("utf8")}`);
			}
			if (res.status === 503 || res.status === 429 || res.status >= 500) {
				lastErr = new Error(`HTTP ${res.status}: ${res.body.toString("utf8")}`);
			} else {
				throw new Error(`HTTP ${res.status} from ingest: ${res.body.toString("utf8")}`);
			}
		} catch (err) {
			lastErr = err;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.startsWith("HTTP 4") && !msg.startsWith("HTTP 429")) {
				throw err;
			}
		}
		await sleep(50 * Math.pow(2, attempt));
	}
	throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function dirSnapshot(dir: string): { files: number; bytes: number } {
	if (!existsSync(dir)) return { files: 0, bytes: 0 };
	let files = 0;
	let bytes = 0;
	const stack = [dir];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(cur, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const full = join(cur, e.name);
			if (e.isDirectory()) {
				stack.push(full);
			} else if (e.isFile()) {
				try {
					bytes += statSync(full).size;
					files += 1;
				} catch {
					// file may be concurrently rotated/retired
				}
			}
		}
	}
	return { files, bytes };
}

async function stabilize(baseUrl: string, dataDir: string | undefined, settleMs: number): Promise<void> {
	if (settleMs <= 0) return;
	const deadline = Date.now() + settleMs;
	const searchUrl = `${baseUrl.replace(/\/+$/, "")}/api/v1/search?q=the&limit=1`;

	while (Date.now() < deadline) {
		try {
			const res = await httpRequest(searchUrl, "GET", { Accept: "application/json" });
			if (res.status === 200) break;
			if (res.status !== 503) {
				throw new Error(`unexpected HTTP ${res.status} during stabilization search`);
			}
		} catch (err) {
			if (Date.now() >= deadline) throw err;
		}
		await sleep(250);
	}

	if (dataDir) {
		const objectsDir = join(dataDir, "objects");
		if (existsSync(objectsDir)) {
			let prev = dirSnapshot(objectsDir);
			while (Date.now() + 500 < deadline) {
				await sleep(1_000);
				const next = dirSnapshot(objectsDir);
				if (next.files === prev.files && next.bytes === prev.bytes) {
					break;
				}
				prev = next;
			}
		}
	}
}

async function generateFamiliesRange(
	plan: Plan,
	vocab: Vocab,
	startIdx: number,
	endIdx: number,
	threads: number,
	onFamily: (familyIdx: number, out: FamilyOut) => Promise<void>,
): Promise<void> {
	const count = endIdx - startIdx;
	if (count <= 0) return;
	if (threads <= 1 || count < 80) {
		for (let i = startIdx; i < endIdx; i++) {
			const out = generateFamily(plan, vocab, plan.families[i]!);
			await onFamily(i, out);
		}
		return;
	}

	const workerUrl = new URL(import.meta.url);
	const workers: Worker[] = [];
	const waiting = new Map<number, FamilyOut>();
	let nextToDispatch = startIdx;
	let nextToConsume = startIdx;
	let activeWorkers = 0;
	let failed: unknown = null;

	await new Promise<void>((resolve, reject) => {
		const maybeAbort = (err: unknown): void => {
			if (failed) return;
			failed = err;
			for (const w of workers) {
				void w.terminate();
			}
			reject(err instanceof Error ? err : new Error(String(err)));
		};

		let consuming = false;
		const pumpConsume = async (): Promise<void> => {
			if (consuming || failed) return;
			consuming = true;
			try {
				while (waiting.has(nextToConsume)) {
					const idx = nextToConsume;
					const out = waiting.get(idx)!;
					waiting.delete(idx);
					nextToConsume += 1;
					await onFamily(idx, out);
					drainIdleWorkers();
				}
				if (nextToConsume === endIdx) {
					for (const w of workers) {
						void w.terminate();
					}
					resolve();
				}
			} catch (err) {
				maybeAbort(err);
			} finally {
				consuming = false;
			}
		};

		const idleWorkers: Worker[] = [];
		const drainIdleWorkers = (): void => {
			while (idleWorkers.length > 0 && nextToDispatch < endIdx && nextToDispatch < nextToConsume + AHEAD) {
				const w = idleWorkers.shift()!;
				const idx = nextToDispatch;
				nextToDispatch += 1;
				w.postMessage(idx);
			}
		};

		for (let t = 0; t < threads; t++) {
			const w = new Worker(workerUrl, {
				workerData: { kind: "perf-dataset-worker", plan } satisfies WorkerInit,
				execArgv: ["--experimental-strip-types", "--no-warnings=ExperimentalWarning"],
			});
			activeWorkers += 1;
			workers.push(w);
			idleWorkers.push(w);
			w.on("message", (msg: { idx: number; out: FamilyOut }) => {
				if (failed) return;
				waiting.set(msg.idx, msg.out);
				idleWorkers.push(w);
				drainIdleWorkers();
				void pumpConsume();
			});
			w.on("error", (err) => {
				maybeAbort(err);
			});
			w.on("exit", (code) => {
				activeWorkers -= 1;
				if (!failed && code !== 0 && nextToConsume < endIdx) {
					maybeAbort(new Error(`worker exited with code ${code}`));
				}
				if (activeWorkers === 0 && nextToConsume === endIdx && !failed) {
					resolve();
				}
			});
		}
		drainIdleWorkers();
	});
}

export async function runLoad(options: LoadOptions): Promise<LoadStats> {
	const started = performance.now();
	const vocab = new Vocab();
	const plan = buildPlan(options.config, vocab);
	const planMeta = buildPlanMetadata(plan, vocab);

	mkdirSync(dirname(options.planPath), { recursive: true });
	mkdirSync(dirname(options.statsPath), { recursive: true });
	writeFileSync(options.planPath, JSON.stringify(planMeta));

	const plannedEntries = planMeta.entries;
	if (!options.quiet) {
		console.error(
			`perf: generating and loading ${plan.sessions.length} sessions in ${plan.families.length} families (${plannedEntries} planned entries)`,
		);
	}

	const isHttps = options.baseUrl.startsWith("https://");
	const agents = DEVICES.map(() =>
		isHttps ? new https.Agent({ keepAlive: true, maxSockets: 4 }) : new http.Agent({ keepAlive: true, maxSockets: 4 }),
	);

	let totalEntries = 0;
	let totalLineBytes = 0;
	let totalGzipBytes = 0;
	let totalBatches = 0;

	const open: OpenStream[] = [];
	const queue: Array<{ device: number; stream: StreamOut }> = [];

	const sendDocuments = async (device: number, docs: readonly DocumentOut[]): Promise<void> => {
		if (docs.length === 0) return;
		const devName = DEVICES[device]!;
		const token = options.tokens[devName]!;
		const agent = agents[device]!;
		let batchDocs: BatchDocumentPayload[] = [];
		let batchBytes = 0;
		const flush = async (): Promise<void> => {
			if (batchDocs.length === 0) return;
			totalBatches += 1;
			const res = await postBatch(
				options.baseUrl,
				token,
				{ client: { host: `${devName}.local` }, documents: batchDocs },
				agent,
				new Map(),
			);
			totalGzipBytes += res.gzipBytes;
			batchDocs = [];
			batchBytes = 0;
		};
		for (const d of docs) {
			const size = Buffer.byteLength(d.content, "utf8");
			if (batchDocs.length > 0 && batchBytes + size > MAX_BATCH_BYTES) {
				await flush();
			}
			batchDocs.push({
				key: d.key,
				kind: d.kind,
				runId: d.runId,
				sha256: sha256Hex(d.content),
				content: d.content,
			});
			batchBytes += size;
		}
		await flush();
	};

	const round = async (): Promise<void> => {
		const deviceTasks: Array<Promise<void>> = [];
		for (let device = 0; device < DEVICES.length; device++) {
			const devStreams: Array<{ idx: number; o: OpenStream }> = [];
			for (let i = 0; i < open.length; i++) {
				if (open[i]!.device === device) devStreams.push({ idx: i, o: open[i]! });
			}
			if (devStreams.length === 0) continue;

			const batchStreams: BatchStreamPayload[] = [];
			const expectedLengths = new Map<string, number>();
			const updates: Array<{ o: OpenStream; end: number; newOffset: number; linesSent: number; deltaBytes: number }> = [];
			let totalLines = 0;
			let totalRawBytes = 0;

			for (const { o } of devStreams) {
				if (totalLines >= MAX_BATCH_LINES || totalRawBytes >= MAX_BATCH_BYTES) break;
				const lines: string[] = [];
				let end = o.next;
				let streamBytes = 0;
				while (end < o.stream.lines.length && lines.length < CHUNK_LINES && totalLines < MAX_BATCH_LINES) {
					const line = o.stream.lines[end]!;
					const lineLen = Buffer.byteLength(line, "utf8") + 1;
					if (lineLen > MAX_SINGLE_LINE_BYTES) {
						throw new Error(`single line exceeds 32 MiB limit (${lineLen} bytes)`);
					}
					if (totalRawBytes + lineLen > MAX_BATCH_BYTES) {
						if (totalLines === 0) {
							// Single line > 8 MiB (up to 32 MiB): send alone in this batch.
							lines.push(line);
							streamBytes += lineLen;
							totalRawBytes += lineLen;
							totalLines += 1;
							end += 1;
						}
						break;
					}
					lines.push(line);
					streamBytes += lineLen;
					totalRawBytes += lineLen;
					totalLines += 1;
					end += 1;
				}
				if (lines.length === 0) continue;
				const newOffset = o.offset + streamBytes;
				const payload: BatchStreamPayload =
					o.next === 0
						? { key: o.stream.key, kind: o.stream.kind, offset: o.offset, lines, path: o.stream.path }
						: { key: o.stream.key, kind: o.stream.kind, offset: o.offset, lines };
				batchStreams.push(payload);
				expectedLengths.set(o.stream.key, newOffset);
				updates.push({ o, end, newOffset, linesSent: end - o.next, deltaBytes: streamBytes });
			}

			if (batchStreams.length === 0) continue;
			const devName = DEVICES[device]!;
			const token = options.tokens[devName]!;
			const agent = agents[device]!;

			deviceTasks.push(
				(async () => {
					totalBatches += 1;
					const res = await postBatch(
						options.baseUrl,
						token,
						{ client: { host: `${devName}.local` }, streams: batchStreams },
						agent,
						expectedLengths,
					);
					totalGzipBytes += res.gzipBytes;
					for (const u of updates) {
						totalEntries += u.linesSent;
						totalLineBytes += u.deltaBytes;
						u.o.next = u.end;
						u.o.offset = u.newOffset;
					}
				})(),
			);
		}
		if (deviceTasks.length > 0) {
			await Promise.all(deviceTasks);
		}
	};

	const drain = async (all: boolean): Promise<void> => {
		while (true) {
			while (open.length < ACTIVE_STREAMS && queue.length > 0) {
				const next = queue.shift()!;
				open.push({ device: next.device, stream: next.stream, next: 0, offset: 0 });
			}
			if (open.length === 0 || (!all && open.length < ACTIVE_STREAMS)) {
				return;
			}
			await round();
			for (let i = open.length - 1; i >= 0; i--) {
				if (open[i]!.next >= open[i]!.stream.lines.length) {
					open.splice(i, 1);
				}
			}
		}
	};

	const threads = plan.families.length < 80 ? 1 : Math.max(2, cpus().length - 1);
	let loadedFamilies = 0;
	let lastReport = Date.now();

	const consumeFamily = async (out: FamilyOut): Promise<void> => {
		loadedFamilies += 1;
		await sendDocuments(out.device, out.documents);
		for (const s of out.streams) {
			queue.push({ device: out.device, stream: s });
		}
		await drain(false);
		if (!options.quiet && Date.now() - lastReport >= 15_000) {
			lastReport = Date.now();
			const elapsed = (performance.now() - started) / 1_000;
			console.error(`perf: ${loadedFamilies}/${plan.families.length} families, ${totalEntries} entries, ${elapsed.toFixed(0)} s`);
		}
	};

	const bulkEnd = plan.families.length >= 20 ? Math.floor(plan.families.length * 0.98) : plan.families.length;
	await generateFamiliesRange(plan, vocab, 0, bulkEnd, threads, async (_idx, out) => {
		await consumeFamily(out);
	});
	await drain(true);

	const settleMs = options.settleMs ?? 120_000;
	if (bulkEnd < plan.families.length && settleMs > 0) {
		await stabilize(options.baseUrl, options.dataDir, settleMs);
	}

	if (bulkEnd < plan.families.length) {
		await generateFamiliesRange(plan, vocab, bulkEnd, plan.families.length, threads, async (_idx, out) => {
			await consumeFamily(out);
		});
		await drain(true);
	}

	// Final stabilization & publish selective project
	if (settleMs > 0) {
		await stabilize(options.baseUrl, options.dataDir, Math.min(settleMs, 60_000));
	}

	const base = options.baseUrl.replace(/\/+$/, "");
	const listPubRes = await httpRequest(`${base}/api/v1/settings/publishing`, "GET", { Accept: "application/json" });
	if (listPubRes.status < 200 || listPubRes.status >= 300) {
		throw new Error(`GET /api/v1/settings/publishing failed: HTTP ${listPubRes.status} ${listPubRes.body.toString("utf8")}`);
	}
	const listedPub = JSON.parse(listPubRes.body.toString("utf8")) as {
		projects?: Array<{ project?: string; projectKey?: string }>;
	};
	const publishKeys = [
		...new Set(
			(listedPub.projects ?? [])
				.filter((p) => p.project === plan.publishedProject && typeof p.projectKey === "string" && p.projectKey.length > 0)
				.map((p) => p.projectKey!),
		),
	];
	if (publishKeys.length === 0) {
		throw new Error(`GET /api/v1/settings/publishing had no projectKey for ${plan.publishedProject}`);
	}
	for (const projectKey of publishKeys) {
		const pubBody = Buffer.from(JSON.stringify({ projectKey, published: true }), "utf8");
		const pubRes = await httpRequest(
			`${base}/api/v1/settings/publishing`,
			"PATCH",
			{ "Content-Type": "application/json", "Content-Length": String(pubBody.length) },
			pubBody,
		);
		if (pubRes.status < 200 || pubRes.status >= 300) {
			throw new Error(`PATCH /api/v1/settings/publishing failed for ${projectKey}: HTTP ${pubRes.status} ${pubRes.body.toString("utf8")}`);
		}
	}

	for (const a of agents) a.destroy();

	const loadSeconds = Math.max(0.001, (performance.now() - started) / 1_000);
	const stats: LoadStats = {
		loadSeconds,
		entries: totalEntries,
		entriesPerSecond: totalEntries / loadSeconds,
		lineBytes: totalLineBytes,
		gzipBytes: totalGzipBytes,
		batches: totalBatches,
		timedSessions: planMeta.timedSessions,
		threads,
	};
	writeFileSync(options.statsPath, JSON.stringify(stats));
	if (!options.quiet) {
		console.error(
			`perf: loaded ${totalEntries} entries in ${loadSeconds.toFixed(1)} s (${stats.entriesPerSecond.toFixed(0)} entries/s)`,
		);
	}
	return stats;
}
