// Raw keep-alive HTTP/1.1 p95 benchmark client and SLO evaluator for pika.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { type PlanMetadata, formatIsoMs } from "./dataset.ts";
import { Rng } from "./rng.ts";

const SEED = 0x6265_6e63_6870_696bn;
export const SAMPLES = 400;
export const WARMUP = 40;
export const SECTIONS = ["list", "session", "search"] as const;
export type SectionName = (typeof SECTIONS)[number];

export interface Reply {
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly body: Buffer;
	readonly elapsedMs: number;
}

function decodeReplyJson(reply: Reply): unknown {
	const enc = reply.headers["content-encoding"] ?? "";
	const raw = enc.toLowerCase().includes("gzip") ? gunzipSync(reply.body) : reply.body;
	return JSON.parse(raw.toString("utf8"));
}

/** Single keep-alive HTTP/1.1 client over raw TCP socket with TCP_NODELAY. */
class Http11Client {
	private readonly host: string;
	private readonly port: number;
	private readonly hostHeader: string;
	private readonly basePrefix: string;
	private socket: net.Socket | null = null;
	private recv: Buffer = Buffer.alloc(0);
	private onChunkWaiter: (() => void) | null = null;
	private socketErr: Error | null = null;
	private socketEnded = false;

	constructor(baseUrl: string) {
		const u = new URL(baseUrl);
		if (u.protocol !== "http:") {
			throw new Error(`Http11Client only supports http:// URLs (got ${u.protocol})`);
		}
		this.host = u.hostname;
		this.port = Number(u.port || 80);
		this.hostHeader = u.host;
		this.basePrefix = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
	}

	close(): void {
		if (this.socket) {
			const sock = this.socket;
			this.socket = null;
			sock.removeAllListeners();
			sock.on("error", () => {});
			sock.destroy();
		}
		this.onChunkWaiter = null;
	}

	private async ensureConnected(): Promise<net.Socket> {
		if (this.socket && !this.socket.destroyed && !this.socketEnded && !this.socketErr) {
			return this.socket;
		}
		this.close();
		this.recv = Buffer.alloc(0);
		this.socketErr = null;
		this.socketEnded = false;
		this.onChunkWaiter = null;

		await new Promise<void>((resolve, reject) => {
			const sock = net.connect({ host: this.host, port: this.port });
			sock.setNoDelay(true);
			sock.setTimeout(60_000);
			let settled = false;
			const cleanupBeforeConnect = (): void => {
				sock.removeAllListeners();
				sock.on("error", () => {});
				sock.destroy();
			};
			const onTimeoutBeforeConnect = (): void => {
				if (settled) return;
				settled = true;
				cleanupBeforeConnect();
				reject(new Error("socket timeout"));
			};
			const onErrorBeforeConnect = (err: Error): void => {
				if (settled) return;
				settled = true;
				cleanupBeforeConnect();
				reject(err);
			};
			const onCloseBeforeConnect = (): void => {
				if (settled) return;
				settled = true;
				cleanupBeforeConnect();
				reject(new Error("connection closed before connect"));
			};
			sock.once("timeout", onTimeoutBeforeConnect);
			sock.once("error", onErrorBeforeConnect);
			sock.once("close", onCloseBeforeConnect);
			sock.once("connect", () => {
				if (settled) return;
				settled = true;
				sock.removeListener("timeout", onTimeoutBeforeConnect);
				sock.removeListener("error", onErrorBeforeConnect);
				sock.removeListener("close", onCloseBeforeConnect);
				this.recv = Buffer.alloc(0);
				this.socketErr = null;
				this.socketEnded = false;
				this.onChunkWaiter = null;
				this.socket = sock;
				sock.on("timeout", () => {
					if (this.socket !== sock) return;
					sock.destroy(new Error("socket timeout"));
				});
				sock.on("data", (chunk: Buffer) => {
					if (this.socket !== sock) return;
					this.recv = this.recv.length === 0 ? chunk : Buffer.concat([this.recv, chunk]);
					const w = this.onChunkWaiter;
					this.onChunkWaiter = null;
					w?.();
				});
				sock.on("error", (err) => {
					if (this.socket !== sock) return;
					this.socketErr = err;
					const w = this.onChunkWaiter;
					this.onChunkWaiter = null;
					w?.();
				});
				sock.on("end", () => {
					if (this.socket !== sock) return;
					this.socketEnded = true;
					const w = this.onChunkWaiter;
					this.onChunkWaiter = null;
					w?.();
				});
				sock.on("close", () => {
					if (this.socket !== sock) return;
					this.socketEnded = true;
					const w = this.onChunkWaiter;
					this.onChunkWaiter = null;
					w?.();
				});
				resolve();
			});
		});
		return this.socket!;
	}

	private waitMore(): Promise<void> {
		if (this.socketErr) return Promise.reject(this.socketErr);
		if (this.socketEnded) return Promise.resolve();
		return new Promise<void>((resolve) => {
			this.onChunkWaiter = resolve;
		});
	}

	private async readHeaders(): Promise<{ status: number; headers: Record<string, string> }> {
		while (true) {
			const idx = this.recv.indexOf("\r\n\r\n");
			if (idx !== -1) {
				const headText = this.recv.subarray(0, idx).toString("latin1");
				this.recv = this.recv.subarray(idx + 4);
				const lines = headText.split("\r\n");
				const statusLine = lines[0] ?? "";
				const parts = statusLine.split(/\s+/);
				const status = Number(parts[1] ?? "0");
				if (!Number.isFinite(status) || status === 0) {
					throw new Error(`bad HTTP status line: ${statusLine}`);
				}
				const headers: Record<string, string> = {};
				for (let i = 1; i < lines.length; i++) {
					const line = lines[i]!;
					const colon = line.indexOf(":");
					if (colon <= 0) continue;
					const name = line.slice(0, colon).trim().toLowerCase();
					const val = line.slice(colon + 1).trim();
					headers[name] = val;
				}
				return { status, headers };
			}
			if (this.socketErr) throw this.socketErr;
			if (this.socketEnded) throw new Error("connection closed before response headers");
			await this.waitMore();
		}
	}

	private async readExact(n: number): Promise<Buffer> {
		while (this.recv.length < n) {
			if (this.socketErr) throw this.socketErr;
			if (this.socketEnded) throw new Error("connection closed before body complete");
			await this.waitMore();
		}
		const out = this.recv.subarray(0, n);
		this.recv = this.recv.subarray(n);
		return out;
	}

	private async readLine(): Promise<string> {
		while (true) {
			const idx = this.recv.indexOf("\r\n");
			if (idx !== -1) {
				const line = this.recv.subarray(0, idx).toString("latin1");
				this.recv = this.recv.subarray(idx + 2);
				return line;
			}
			if (this.socketErr) throw this.socketErr;
			if (this.socketEnded) throw new Error("connection closed while reading line");
			await this.waitMore();
		}
	}

	private async readChunked(): Promise<Buffer> {
		const chunks: Buffer[] = [];
		while (true) {
			const sizeLine = await this.readLine();
			const semi = sizeLine.indexOf(";");
			const hex = (semi >= 0 ? sizeLine.slice(0, semi) : sizeLine).trim();
			const size = Number.parseInt(hex, 16);
			if (!Number.isFinite(size) || size < 0) {
				throw new Error(`invalid chunk size: ${sizeLine}`);
			}
			if (size === 0) {
				// Consume trailing headers until empty line
				while (true) {
					const trailer = await this.readLine();
					if (trailer.length === 0) break;
				}
				break;
			}
			chunks.push(await this.readExact(size));
			const crlf = await this.readExact(2);
			if (crlf[0] !== 13 || crlf[1] !== 10) {
				throw new Error("missing CRLF after chunk payload");
			}
		}
		return Buffer.concat(chunks);
	}

	private async exchangeOnce(fullPath: string, extraHeaders: string): Promise<Reply> {
		const sock = await this.ensureConnected();
		const reqText = `GET ${fullPath} HTTP/1.1\r\nHost: ${this.hostHeader}\r\nAccept: application/json\r\n${extraHeaders}\r\n`;
		const started = process.hrtime.bigint();
		sock.write(reqText, "latin1");
		const { status, headers } = await this.readHeaders();
		const te = (headers["transfer-encoding"] ?? "").toLowerCase();
		const clRaw = headers["content-length"];
		const close = (headers.connection ?? "").toLowerCase() === "close";

		let body: Buffer;
		if (te.includes("chunked")) {
			body = await this.readChunked();
		} else if (clRaw !== undefined) {
			const len = Number(clRaw);
			body = len > 0 ? await this.readExact(len) : Buffer.alloc(0);
		} else {
			while (!this.socketEnded) {
				if (this.socketErr) throw this.socketErr;
				await this.waitMore();
			}
			if (this.socketErr) throw this.socketErr;
			body = this.recv;
			this.recv = Buffer.alloc(0);
			this.close();
		}
		const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
		if (close) {
			this.close();
		}
		return { status, headers, body, elapsedMs };
	}

	async getFull(apiPath: string, extraHeaders = ""): Promise<Reply> {
		const fullPath = `${this.basePrefix}${apiPath}`;
		let reply: Reply;
		try {
			reply = await this.exchangeOnce(fullPath, extraHeaders);
		} catch {
			this.close();
			reply = await this.exchangeOnce(fullPath, extraHeaders);
		}
		if (reply.status !== 200) {
			throw new Error(`GET ${fullPath}: HTTP ${reply.status} ${reply.body.toString("utf8")}`);
		}
		return reply;
	}

	getV1(rel: string, extraHeaders = ""): Promise<Reply> {
		return this.getFull(`/api/v1/${rel}`, extraHeaders);
	}

	getPublicV1(rel: string, extraHeaders = ""): Promise<Reply> {
		return this.getFull(`/api/public/${rel}`, extraHeaders);
	}

	getAgentV1(rel: string, token: string, extraHeaders = ""): Promise<Reply> {
		return this.getFull(`/api/node/agent/${rel}`, `Authorization: Bearer ${token}\r\n${extraHeaders}`);
	}
}

interface ClassStats {
	readonly n: number;
	readonly p50: number;
	readonly p95: number;
	readonly max: number;
}

interface ClassSummary extends ClassStats {
	readonly limitP95: number | null;
	readonly pass: boolean;
	readonly emptyResults: number;
	readonly subclasses: Record<string, ClassStats>;
}

class QueryClass {
	readonly name: string;
	readonly limitMs: number | null;
	readonly samples: Array<{ readonly tags: string[]; readonly ms: number }> = [];
	empty = 0;

	constructor(name: string, limitMs: number | null) {
		this.name = name;
		this.limitMs = limitMs;
	}

	private static computeStats(values: number[]): ClassStats {
		values.sort((a, b) => a - b);
		const at = (p: number): number => {
			const idx = Math.min(values.length, Math.max(1, Math.ceil(values.length * p))) - 1;
			return values[idx]!;
		};
		return {
			n: values.length,
			p50: at(0.5),
			p95: at(0.95),
			max: values[values.length - 1]!,
		};
	}

	summary(): ClassSummary {
		const all = this.samples.map((s) => s.ms);
		const top = QueryClass.computeStats(all);
		const tagSet = new Set<string>();
		for (const s of this.samples) {
			for (const t of s.tags) tagSet.add(t);
		}
		const subclasses: Record<string, ClassStats> = {};
		for (const tag of [...tagSet].sort()) {
			const vals = this.samples.filter((s) => s.tags.includes(tag)).map((s) => s.ms);
			subclasses[tag] = QueryClass.computeStats(vals);
		}
		return {
			...top,
			limitP95: this.limitMs,
			pass: this.limitMs === null || top.p95 < this.limitMs,
			emptyResults: this.empty,
			subclasses,
		};
	}
}

function q(value: string): string {
	return encodeURIComponent(value);
}

function timeParam(rng: Rng, ms: number): string {
	const mode = rng.below(3);
	if (mode === 0) return String(ms);
	if (mode === 1) return formatIsoMs(ms).slice(0, 10);
	return formatIsoMs(ms);
}

function sessionListQuery(rng: Rng, plan: PlanMetadata): { path: string; tags: string[] } {
	const params = ["limit=50"];
	const parts: string[] = [];
	if (rng.chance(0.4)) {
		params.push("root=true");
		parts.push("root");
	}
	if (rng.chance(0.35)) {
		params.push(`device=${q(rng.pick(plan.devices))}`);
		parts.push("device");
	}
	if (rng.chance(0.35)) {
		params.push(`project=${q(rng.pick(plan.projects))}`);
		parts.push("project");
	}
	if (rng.chance(0.3)) {
		params.push(`model=${q(rng.pick(plan.models))}`);
		parts.push("model");
	}
	if (rng.chance(0.35)) {
		const span = plan.endMs - plan.startMs;
		const from = plan.startMs + Math.floor(rng.f64() * span);
		const to = from + rng.range(1, 60) * 86_400_000;
		const pick = rng.below(3);
		if (pick === 0) params.push(`from=${q(timeParam(rng, from))}`);
		else if (pick === 1) params.push(`to=${q(timeParam(rng, to))}`);
		else {
			params.push(`from=${q(timeParam(rng, from))}`);
			params.push(`to=${q(timeParam(rng, to))}`);
		}
		parts.push("dates");
	}
	const tags = [...parts];
	if (parts.length === 0) tags.push("no filter");
	else if (parts.length > 1) tags.push("combination");
	return { path: `sessions?${params.join("&")}`, tags };
}

function searchTerms(rng: Rng, plan: PlanMetadata): { query: string; kind: string } {
	const pick = rng.below(5);
	if (pick === 0) {
		return { query: rng.pick(plan.commonWords), kind: "common" };
	}
	if (pick === 1) {
		return { query: rng.pick(plan.rareWords), kind: "rare" };
	}
	if (pick === 2) {
		const first = rng.chance(0.5) ? rng.pick(plan.commonWords) : rng.pick(plan.midWords);
		return { query: `${first} ${rng.pick(plan.midWords)}`, kind: "two-word" };
	}
	if (pick === 3) {
		if (rng.chance(0.5)) {
			return { query: `"${rng.pick(plan.idioms)}"`, kind: "phrase" };
		}
		const pool = plan.commonWords.slice(0, 30);
		return { query: `"${rng.pick(pool)} ${rng.pick(pool)}"`, kind: "phrase" };
	}
	// CJK phrase / cross-script term
	if (plan.cjkQueries.length > 0 && rng.chance(0.6)) {
		return { query: rng.pick(plan.cjkQueries), kind: "cjk" };
	}
	return { query: rng.pick(plan.idioms), kind: "phrase" };
}

function typedTerms(rng: Rng, plan: PlanMetadata): { query: string; kind: string } {
	const mode = rng.below(5);
	if (mode === 3 && plan.identQueries.length > 0) {
		const tok = rng.pick(plan.identQueries);
		const chars = Array.from(tok);
		if (chars.length >= 4) {
			return { query: chars.slice(0, chars.length - 1).join(""), kind: "ident" };
		}
	}
	if (mode === 4 && plan.cjkQueries.length > 0) {
		const cjk = rng.pick(plan.cjkQueries);
		const chars = Array.from(cjk);
		return { query: chars.slice(0, Math.min(2, chars.length)).join(""), kind: "cjk" };
	}
	let word: string;
	let kind: string;
	if (mode === 0) {
		word = rng.pick(plan.commonWords);
		kind = "common";
	} else if (mode === 1) {
		word = rng.pick(plan.midWords);
		kind = "mid";
	} else {
		word = rng.pick(plan.rareWords);
		kind = "rare";
	}
	const chars = Array.from(word);
	const cut = chars.length <= 3 ? chars.length : 3 + rng.below(chars.length - 3);
	const typed = chars.slice(0, cut).join("");
	if (rng.chance(0.3)) {
		return { query: `${rng.pick(plan.midWords)} ${typed}`, kind };
	}
	return { query: typed, kind };
}

function searchFilters(rng: Rng, plan: PlanMetadata, params: string[], forceSelective = false): string {
	if (forceSelective) {
		params.push(`project=${q(plan.publishedProject)}`);
		return "selective";
	}
	const pick = rng.below(5);
	if (pick === 0) return "all";
	if (pick === 1) {
		params.push(`device=${q(rng.pick(plan.devices))}`);
		return "device";
	}
	if (pick === 2) {
		params.push(`project=${q(rng.pick(plan.projects))}`);
		return "project";
	}
	if (pick === 3) {
		params.push(`device=${q(rng.pick(plan.devices))}`);
		params.push(`project=${q(rng.pick(plan.projects))}`);
		return "device+project";
	}
	params.push(`project=${q(plan.publishedProject)}`);
	return "selective";
}

function searchQuery(rng: Rng, plan: PlanMetadata): { path: string; tags: string[]; isNewest: boolean } {
	const selective = rng.chance(0.1);
	const { query, kind } = selective
		? { query: rng.pick(plan.commonWords.slice(0, 15)), kind: "selective" }
		: searchTerms(rng, plan);
	const params = [`q=${q(query)}`];
	const filter = searchFilters(rng, plan, params, selective);
	const isNewest = !rng.chance(0.35);
	const sort = isNewest ? "newest" : "relevance";
	if (!isNewest) params.push("sort=relevance");
	return { path: `search?${params.join("&")}`, tags: [`${kind} ${sort}`, `filter ${filter}`], isNewest };
}

function prefixQuery(rng: Rng, plan: PlanMetadata): { path: string; tags: string[] } {
	const { query, kind } = typedTerms(rng, plan);
	const params = [`q=${q(query)}`, "prefix=true"];
	const filter = searchFilters(rng, plan, params);
	const sort = rng.chance(0.35) ? (params.push("sort=relevance"), "relevance") : "newest";
	return { path: `search?${params.join("&")}`, tags: [`${kind} ${sort}`, `filter ${filter}`] };
}

function groupedQuery(rng: Rng, plan: PlanMetadata): { path: string; tags: string[] } {
	const isTyped = rng.chance(0.25);
	const { query, kind } = isTyped ? typedTerms(rng, plan) : searchTerms(rng, plan);
	const params = [`q=${q(query)}`, "group=session"];
	if (isTyped) params.push("prefix=true");
	if (plan.bigSessions.length > 0 && rng.chance(0.2)) {
		params.push(`exclude=${q(rng.pick(plan.bigSessions))}`);
	}
	const filter = searchFilters(rng, plan, params);
	const sort = rng.chance(0.5) ? (params.push("sort=relevance"), "relevance") : "newest";
	const taggedKind = isTyped ? `typed ${kind}` : kind;
	return { path: `search?${params.join("&")}`, tags: [`${taggedKind} ${sort}`, `filter ${filter}`] };
}

function publicOrAgentQuery(rng: Rng, plan: PlanMetadata): { path: string; tags: string[] } {
	const pick = rng.below(3);
	let query: string;
	let kind: string;
	if (pick === 0 && plan.scrubQueries.length > 0) {
		query = rng.pick(plan.scrubQueries);
		kind = "scrub";
	} else if (pick === 1 && plan.cjkQueries.length > 0) {
		query = rng.pick(plan.cjkQueries);
		kind = "cjk";
	} else {
		query = rng.pick(plan.commonWords.slice(0, 20));
		kind = "common";
	}
	const params = [`q=${q(query)}`];
	const sort = rng.chance(0.4) ? (params.push("sort=relevance"), "relevance") : "newest";
	return { path: `search?${params.join("&")}`, tags: [`${kind} ${sort}`] };
}

function dirBytes(path: string): number {
	if (!existsSync(path)) return 0;
	let total = 0;
	const stack = [path];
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
			if (e.isDirectory()) stack.push(full);
			else if (e.isFile()) {
				try {
					total += statSync(full).size;
				} catch {
					// ignore transient files
				}
			}
		}
	}
	return total;
}

function watchRss(pid: number): { stop: () => Promise<number> } {
	let stopped = false;
	let peakBytes = 0;
	let pending: Promise<void> = Promise.resolve();

	const poll = async (): Promise<void> => {
		while (!stopped) {
			await new Promise<void>((resolve) => {
				execFile("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }, (err, stdout) => {
					if (!err) {
						const kib = Number.parseInt(stdout.trim(), 10);
						if (Number.isFinite(kib) && kib > 0) {
							peakBytes = Math.max(peakBytes, kib * 1024);
						}
					}
					resolve();
				});
			});
			if (stopped) break;
			await new Promise((r) => setTimeout(r, 100));
		}
	};
	pending = poll();

	return {
		stop: async () => {
			stopped = true;
			await pending;
			return peakBytes;
		},
	};
}

export interface BenchOptions {
	readonly baseUrl: string;
	readonly planPath: string;
	readonly dataDir?: string;
	readonly pid?: number;
	readonly loadStatsPath?: string;
	readonly shapePath?: string;
	readonly only: readonly SectionName[];
	readonly samples: number;
	readonly warmup?: number;
	readonly allowPartial?: boolean;
	readonly agentToken?: string;
	readonly quiet?: boolean;
}

export interface BenchResult {
	readonly pass: boolean;
	readonly payload: Record<string, unknown>;
}

export async function runBench(options: BenchOptions): Promise<BenchResult> {
	const plan = JSON.parse(readFileSync(options.planPath, "utf8")) as PlanMetadata;
	const client = new Http11Client(options.baseUrl);
	const watcher = options.pid ? watchRss(options.pid) : null;
	const rng = new Rng(SEED);
	const failures: string[] = [];

	const runSection = (name: SectionName): boolean => options.only.length === 0 || options.only.includes(name);
	const samples = options.samples;
	const warmup = options.warmup ?? WARMUP;

	if ((options.only.length > 0 || samples < SAMPLES) && !options.allowPartial) {
		failures.push(`a partial run (${JSON.stringify(options.only)}, ${samples} samples) does not count`);
	}

	const list = new QueryClass("session list", 100.0);
	const detail = new QueryClass("5k session: sessions/:id", 200.0);
	const turns = new QueryClass("5k session: turns", 200.0);
	const entries = new QueryClass("5k session: entries", 200.0);
	const trace = new QueryClass("5k session: trace", 200.0);
	const hugeDetail = new QueryClass("20k session: sessions/:id", null);
	const hugeTurns = new QueryClass("20k session: turns", null);
	const hugeEntries = new QueryClass("20k session: entries", null);
	const hugeTrace = new QueryClass("20k session: trace", null);
	const search = new QueryClass("search", 300.0);
	const prefix = new QueryClass("prefix search", 300.0);
	const grouped = new QueryClass("grouped search", 300.0);
	const pubSearch = new QueryClass("public search", 300.0);
	const agentSearch = new QueryClass("agent search", 300.0);

	let traceSizes: Record<string, unknown> | null = null;
	let coldSearchMs: number | null = null;

	try {
		// 1. Session list
		const listIters = runSection("list") ? warmup + samples : 0;
		for (let i = 0; i < listIters; i++) {
			const { path, tags } = sessionListQuery(rng, plan);
			const reply = await client.getV1(path);
			const page = decodeReplyJson(reply) as { items?: unknown[]; nextCursor?: string | null };
			const measured = i >= warmup;
			if (measured) {
				const broad = (tags.length === 1 && tags[0] === "no filter") || (tags.length === 1 && tags[0] === "root");
				list.samples.push({ tags, ms: reply.elapsedMs });
				if (!Array.isArray(page.items) || page.items.length === 0) {
					list.empty += 1;
					if (broad) failures.push(`${path} returned no sessions`);
				}
			}
			if (typeof page.nextCursor === "string" && rng.chance(0.3)) {
				const p2 = await client.getV1(`${path}&cursor=${q(page.nextCursor)}`);
				if (measured) {
					list.samples.push({ tags: ["second page"], ms: p2.elapsedMs });
				}
			}
		}

		// 2. 5k & 20k session classes
		const sessionBundles = [
			{ ids: plan.bigSessions, expectedSize: plan.bigSize, isBig: true, d: detail, t: turns, e: entries, tr: trace, n: samples },
			{
				ids: plan.hugeSessions,
				expectedSize: plan.hugeSize,
				isBig: false,
				d: hugeDetail,
				t: hugeTurns,
				e: hugeEntries,
				tr: hugeTrace,
				n: Math.max(1, Math.floor(samples / 4)),
			},
		];
		for (const bundle of sessionBundles) {
			if (bundle.ids.length === 0) throw new Error("the plan names no large sessions");
			const sessionWarmup = Math.max(1, Math.floor(warmup / 4));
			const total = runSection("session") ? sessionWarmup + bundle.n : 0;
			for (let i = 0; i < total; i++) {
				const id = q(rng.pick(bundle.ids));
				const measured = i >= sessionWarmup;

				const rDetail = await client.getV1(`sessions/${id}`);
				if (measured) bundle.d.samples.push({ tags: [], ms: rDetail.elapsedMs });

				const rTurns = await client.getV1(`sessions/${id}/turns`);
				if (measured) {
					bundle.t.samples.push({ tags: [], ms: rTurns.elapsedMs });
					const body = decodeReplyJson(rTurns) as { items?: unknown[] };
					if (!Array.isArray(body.items) || body.items.length === 0) {
						bundle.t.empty += 1;
						failures.push(`sessions/${id}/turns returned no turns`);
					}
				}

				const rEntries = await client.getV1(`sessions/${id}/entries?from=0&limit=200`);
				if (measured) {
					bundle.e.samples.push({ tags: [], ms: rEntries.elapsedMs });
					const body = decodeReplyJson(rEntries) as { items?: unknown[]; truncatedByBudget?: boolean };
					const fallbackExpected = plan.sessions >= 200 ? (bundle.isBig ? 5_000 : 20_000) : bundle.isBig ? 60 : 120;
					const wantLen = Math.min(200, bundle.expectedSize ?? fallbackExpected);
					const budgetBounded = body.truncatedByBudget === true && Array.isArray(body.items) && body.items.length > 0;
					const badLen =
						!budgetBounded &&
						(bundle.expectedSize !== undefined
							? !Array.isArray(body.items) || body.items.length !== wantLen
							: !Array.isArray(body.items) ||
								(samples >= SAMPLES && plan.sessions >= 200 && body.items.length !== 200) ||
								body.items.length < wantLen);
					if (badLen) {
						bundle.e.empty += 1;
						failures.push(`sessions/${id}/entries returned ${body.items?.length ?? 0} entries, want ${wantLen}`);
					}
				}

				const rTrace = await client.getV1(`sessions/${id}/trace`, "Accept-Encoding: gzip\r\n");
				if (measured) bundle.tr.samples.push({ tags: [], ms: rTrace.elapsedMs });
			}
		}

		if (runSection("session")) {
			const id = q(plan.bigSessions[0]!);
			const gzipped = await client.getV1(`sessions/${id}/trace`, "Accept-Encoding: gzip\r\n");
			const raw = await client.getV1(`sessions/${id}/trace`);
			const parsed = decodeReplyJson(raw) as { records?: unknown[] };
			const records = Array.isArray(parsed.records) ? parsed.records.length : 0;
			if (records === 0) {
				failures.push(`sessions/${id}/trace returned no records`);
			}
			if (gzipped.body.length >= raw.body.length && raw.body.length > 512) {
				failures.push(`sessions/${id}/trace was not smaller when gzipped (${gzipped.body.length} >= ${raw.body.length})`);
			}
			traceSizes = { records, rawBytes: raw.body.length, gzipBytes: gzipped.body.length };
		}

		// 3. Search classes (RFC-003)
		if (runSection("search")) {
			const cold = await client.getV1(`search?q=${q(plan.commonWords[0] ?? "the")}&limit=20`);
			coldSearchMs = cold.elapsedMs;
		}

		const searchIters = runSection("search") ? warmup + samples : 0;
		for (let i = 0; i < searchIters; i++) {
			const { path, tags, isNewest } = searchQuery(rng, plan);
			const reply = await client.getV1(path);
			const body = decodeReplyJson(reply) as { items?: unknown[]; nextCursor?: string | null };
			const measured = i >= warmup;
			if (measured) {
				const broad = tags[0]!.startsWith("common") && tags[1] === "filter all";
				search.samples.push({ tags, ms: reply.elapsedMs });
				if (!Array.isArray(body.items) || body.items.length === 0) {
					search.empty += 1;
					if (broad) failures.push(`${path} found nothing`);
				}
			}
			if (isNewest && typeof body.nextCursor === "string" && rng.chance(0.25)) {
				const p2 = await client.getV1(`${path}&cursor=${q(body.nextCursor)}`);
				if (measured) {
					search.samples.push({ tags: ["cursor newest", tags[1]!], ms: p2.elapsedMs });
				}
			}
		}

		for (const [cls, mkQuery] of [
			[prefix, prefixQuery],
			[grouped, groupedQuery],
		] as const) {
			for (let i = 0; i < searchIters; i++) {
				const { path, tags } = mkQuery(rng, plan);
				const reply = await client.getV1(path);
				const body = decodeReplyJson(reply) as { items?: unknown[] };
				if (i >= warmup) {
					const broad = tags[0]!.startsWith("common") && tags[1] === "filter all";
					cls.samples.push({ tags, ms: reply.elapsedMs });
					if (!Array.isArray(body.items) || body.items.length === 0) {
						cls.empty += 1;
						if (broad) failures.push(`${path} found nothing`);
					}
				}
			}
		}

		const pubSamples = Math.max(1, Math.floor(samples / 4));
		const pubWarmup = Math.max(1, Math.floor(warmup / 4));
		const pubIters = runSection("search") ? pubWarmup + pubSamples : 0;
		for (let i = 0; i < pubIters; i++) {
			const { path, tags } = publicOrAgentQuery(rng, plan);
			const reply = await client.getPublicV1(path);
			const body = decodeReplyJson(reply) as { items?: Array<{ snippet?: string }> };
			if (i >= pubWarmup) {
				pubSearch.samples.push({ tags, ms: reply.elapsedMs });
				if (Array.isArray(body.items)) {
					for (const it of body.items) {
						if (it.snippet && /pko_[A-Za-z0-9_-]{43}/.test(it.snippet)) {
							failures.push(`public search leaked raw pko_ token in snippet`);
						}
					}
				}
			}
		}

		if (options.agentToken && runSection("search")) {
			for (let i = 0; i < pubIters; i++) {
				const { path, tags } = publicOrAgentQuery(rng, plan);
				const reply = await client.getAgentV1(path, options.agentToken);
				const body = decodeReplyJson(reply) as { items?: Array<{ snippet?: string }> };
				if (i >= pubWarmup) {
					agentSearch.samples.push({ tags, ms: reply.elapsedMs });
					if (Array.isArray(body.items)) {
						for (const it of body.items) {
							if (it.snippet && /pko_[A-Za-z0-9_-]{43}/.test(it.snippet)) {
								failures.push(`agent search leaked raw pko_ token in snippet`);
							}
						}
					}
				}
			}
		}
	} finally {
		client.close();
	}

	const peakRssBytes = watcher ? await watcher.stop() : 0;

	const allClasses = [
		list,
		detail,
		turns,
		entries,
		trace,
		hugeDetail,
		hugeTurns,
		hugeEntries,
		hugeTrace,
		search,
		prefix,
		grouped,
		pubSearch,
		agentSearch,
	].filter((c) => c.samples.length > 0);

	const summaries: Record<string, ClassSummary> = {};
	let pass = failures.length === 0;

	if (!options.quiet) {
		console.log("");
		console.log(
			`${"query class".padEnd(28)} ${"n".padStart(5)} ${"p50 ms".padStart(9)} ${"p95 ms".padStart(9)} ${"max ms".padStart(9)} ${"limit".padStart(9)}  result`,
		);
	}
	for (const cls of allClasses) {
		const s = cls.summary();
		summaries[cls.name] = s;
		if (!s.pass) pass = false;
		const limitStr = s.limitP95 === null ? "-" : `< ${s.limitP95.toFixed(0)}`;
		const resStr = s.limitP95 === null ? "info" : s.pass ? "ok" : "FAIL";
		if (!options.quiet) {
			console.log(
				`${cls.name.padEnd(28)} ${String(s.n).padStart(5)} ${s.p50.toFixed(1).padStart(9)} ${s.p95.toFixed(1).padStart(9)} ${s.max.toFixed(1).padStart(9)} ${limitStr.padStart(9)}  ${resStr}`,
			);
		}
	}

	if (!options.quiet) {
		console.log("");
		console.log(`${"subclass".padEnd(44)} ${"n".padStart(5)} ${"p50 ms".padStart(9)} ${"p95 ms".padStart(9)} ${"max ms".padStart(9)}`);
		for (const cls of [list, search, prefix, grouped, pubSearch, agentSearch]) {
			const s = summaries[cls.name];
			if (!s) continue;
			for (const [subName, sub] of Object.entries(s.subclasses)) {
				console.log(
					`${`${cls.name}: ${subName}`.padEnd(44)} ${String(sub.n).padStart(5)} ${sub.p50.toFixed(1).padStart(9)} ${sub.p95.toFixed(1).padStart(9)} ${sub.max.toFixed(1).padStart(9)}`,
				);
			}
		}
	}

	const readOptionalJson = (p?: string): unknown => {
		if (!p || !existsSync(p)) return null;
		try {
			return JSON.parse(readFileSync(p, "utf8"));
		} catch {
			return null;
		}
	};

	const loadStats = readOptionalJson(options.loadStatsPath) as Record<string, unknown> | null;
	const shape = readOptionalJson(options.shapePath);

	let dbBytes = 0;
	let objectsBytes = 0;
	let blobBytes = 0;
	if (options.dataDir) {
		dbBytes = dirBytes(join(options.dataDir, "users"));
		objectsBytes = dirBytes(join(options.dataDir, "objects"));
		blobBytes = dirBytes(join(options.dataDir, "blobs"));
	}

	const mib = (b: number): number => b / (1 << 20);
	if (!options.quiet) {
		console.log("");
		if (loadStats) {
			const sec = Number(loadStats.loadSeconds ?? 0);
			const eps = Number(loadStats.entriesPerSecond ?? 0);
			const lb = Number(loadStats.lineBytes ?? 0);
			console.log(`load: ${sec.toFixed(1)} s, ${String(loadStats.entries)} entries, ${eps.toFixed(0)} entries/s, ${mib(lb).toFixed(0)} MiB of lines`);
		}
		if (traceSizes) {
			console.log(
				`5k session trace: ${String(traceSizes.records)} records, ${(Number(traceSizes.rawBytes) / 1024).toFixed(0)} KiB raw, ${(Number(traceSizes.gzipBytes) / 1024).toFixed(0)} KiB gzipped`,
			);
		}
		if (coldSearchMs !== null) {
			console.log(`cold first search: ${coldSearchMs.toFixed(1)} ms`);
		}
		console.log(
			`database: ${mib(dbBytes).toFixed(0)} MiB, objects store: ${mib(objectsBytes).toFixed(0)} MiB, blob store: ${mib(blobBytes).toFixed(0)} MiB, server peak RSS: ${mib(peakRssBytes).toFixed(0)} MiB`,
		);
		for (const f of failures) {
			console.log(`FAIL: ${f}`);
		}
	}

	const payload = {
		pikaPerf: {
			pass,
			classes: summaries,
			load: loadStats,
			shape,
			traceSizes,
			coldSearchMs,
			dbBytes,
			objectsBytes,
			blobBytes,
			peakRssBytes,
			failures,
		},
	};
	if (!options.quiet) {
		console.log(JSON.stringify(payload));
	}
	return { pass, payload };
}
