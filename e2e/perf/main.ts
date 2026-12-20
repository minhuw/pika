// CLI entrypoint and loopback self-check for e2e/perf.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { runBench, SECTIONS, SAMPLES, WARMUP, type SectionName } from "./bench.ts";
import { runCheck } from "./check.ts";
import {
	DEVICES,
	type PerfConfig,
	buildPlan,
	configFull,
	configScaled,
	configSelfCheck,
	generateFamily,
} from "./dataset.ts";
import { resolveDeviceTokens, runLoad } from "./load.ts";
import { Rng } from "./rng.ts";
import { Vocab, makePkoToken } from "./text.ts";

interface CliFlags {
	readonly subcommand: "load" | "check" | "bench" | "all" | "self-check";
	readonly url?: string;
	readonly addr?: string;
	readonly basePath: string;
	readonly dataDir?: string;
	readonly bin?: string;
	readonly tokensFile?: string;
	readonly tokens?: string;
	readonly pid?: number;
	readonly plan?: string;
	readonly stats?: string;
	readonly shape?: string;
	readonly scale?: number;
	readonly only: SectionName[];
	readonly samples: number;
	readonly warmup: number;
	readonly settleMs: number;
	readonly allowPartial: boolean;
	readonly json: boolean;
}

function usage(): never {
	console.error(
		`Usage:
  main.ts load --url <url> [--data-dir <dir>] [--tokens-file <json> | --tokens <json> | --bin <pika>] [--plan <p>] [--stats <s.json>] [--scale <f>] [--settle-ms <ms> | --no-settle]
  main.ts check --url <url> [--plan <p>] [--shape <s.json>] [--scale <f>] [--tokens-file <json>]
  main.ts bench --url <url> [--plan <p>] [--data-dir <dir>] [--pid <pid>] [--load-stats <s.json>] [--shape <s.json>] [--only list,session,search] [--samples <n>] [--warmup <n>] [--allow-partial]
  main.ts all --url <url> [--data-dir <dir>] [--pid <pid>] [--tokens-file <json> | --bin <pika>] [--scale <f>] ...
  main.ts --self-check [--json]`,
	);
	process.exit(2);
}

function parseArgs(argv: readonly string[]): CliFlags {
	let subcommand: CliFlags["subcommand"] | null = null;
	let url: string | undefined;
	let addr: string | undefined;
	let basePath = "/";
	let dataDir: string | undefined;
	let bin: string | undefined;
	let tokensFile: string | undefined;
	let tokens: string | undefined;
	let pid: number | undefined;
	let plan: string | undefined;
	let stats: string | undefined;
	let shape: string | undefined;
	let scale: number | undefined;
	const only: SectionName[] = [];
	let samples = SAMPLES;
	let warmup = WARMUP;
	let settleMs = 120_000;
	let allowPartial = false;
	let json = false;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const nextVal = (): string => {
			if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
			i += 1;
			return argv[i]!;
		};
		if (arg === "--self-check") {
			subcommand = "self-check";
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--no-settle") {
			settleMs = 0;
		} else if (arg === "--allow-partial") {
			allowPartial = true;
		} else if (arg === "--help" || arg === "-h") {
			usage();
		} else if (!arg.startsWith("-") && subcommand === null) {
			if (arg === "load" || arg === "check" || arg === "bench" || arg === "all") {
				subcommand = arg;
			} else {
				throw new Error(`unknown subcommand: ${arg}`);
			}
		} else if (arg === "--url" || arg.startsWith("--url=")) {
			url = arg.includes("=") ? arg.slice("--url=".length) : nextVal();
		} else if (arg === "--addr" || arg.startsWith("--addr=")) {
			addr = arg.includes("=") ? arg.slice("--addr=".length) : nextVal();
		} else if (arg === "--base-path" || arg.startsWith("--base-path=")) {
			basePath = arg.includes("=") ? arg.slice("--base-path=".length) : nextVal();
		} else if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
			dataDir = arg.includes("=") ? arg.slice("--data-dir=".length) : nextVal();
		} else if (arg === "--bin" || arg.startsWith("--bin=")) {
			bin = arg.includes("=") ? arg.slice("--bin=".length) : nextVal();
		} else if (arg === "--tokens-file" || arg.startsWith("--tokens-file=")) {
			tokensFile = arg.includes("=") ? arg.slice("--tokens-file=".length) : nextVal();
		} else if (arg === "--tokens" || arg.startsWith("--tokens=")) {
			tokens = arg.includes("=") ? arg.slice("--tokens=".length) : nextVal();
		} else if (arg === "--pid" || arg.startsWith("--pid=")) {
			pid = Number(arg.includes("=") ? arg.slice("--pid=".length) : nextVal());
		} else if (arg === "--plan" || arg.startsWith("--plan=")) {
			plan = arg.includes("=") ? arg.slice("--plan=".length) : nextVal();
		} else if (arg === "--stats" || arg.startsWith("--stats=")) {
			stats = arg.includes("=") ? arg.slice("--stats=".length) : nextVal();
		} else if (arg === "--load-stats" || arg.startsWith("--load-stats=")) {
			stats = arg.includes("=") ? arg.slice("--load-stats=".length) : nextVal();
		} else if (arg === "--shape" || arg.startsWith("--shape=")) {
			shape = arg.includes("=") ? arg.slice("--shape=".length) : nextVal();
		} else if (arg === "--scale" || arg.startsWith("--scale=")) {
			scale = Number(arg.includes("=") ? arg.slice("--scale=".length) : nextVal());
		} else if (arg === "--settle-ms" || arg.startsWith("--settle-ms=")) {
			settleMs = Number(arg.includes("=") ? arg.slice("--settle-ms=".length) : nextVal());
		} else if (arg === "--samples" || arg.startsWith("--samples=")) {
			samples = Number(arg.includes("=") ? arg.slice("--samples=".length) : nextVal());
		} else if (arg === "--warmup" || arg.startsWith("--warmup=")) {
			warmup = Number(arg.includes("=") ? arg.slice("--warmup=".length) : nextVal());
		} else if (arg === "--only" || arg.startsWith("--only=")) {
			const raw = arg.includes("=") ? arg.slice("--only=".length) : nextVal();
			for (const item of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
				if (!SECTIONS.includes(item as SectionName)) {
					throw new Error(`invalid --only section: ${item}`);
				}
				only.push(item as SectionName);
			}
		} else {
			throw new Error(`unknown flag: ${arg}`);
		}
	}

	if (subcommand === null) {
		usage();
	}

	return {
		subcommand,
		url,
		addr,
		basePath,
		dataDir,
		bin,
		tokensFile,
		tokens,
		pid,
		plan,
		stats,
		shape,
		scale,
		only,
		samples,
		warmup,
		settleMs,
		allowPartial,
		json,
	};
}

function buildBaseUrl(flags: CliFlags): string {
	if (flags.url) {
		return flags.url.replace(/\/+$/, "");
	}
	if (flags.addr) {
		const bp = flags.basePath === "/" ? "" : `/${flags.basePath.replace(/^\/+|\/+$/g, "")}`;
		return `http://${flags.addr}${bp}`;
	}
	throw new Error("missing --url or --addr");
}

function getConfig(scale: number | undefined): PerfConfig {
	return scale === undefined ? configFull() : configScaled(scale);
}

// ---------- In-process loopback mock server for --self-check ----------

interface StoredEntry {
	readonly seq: number;
	readonly id: string;
	readonly parentId: string | null;
	readonly type: string;
	readonly timestamp: string;
	readonly tsMs: number;
	readonly raw: Record<string, unknown>;
}

interface StoredSession {
	readonly id: string;
	readonly rootId: string;
	readonly device: string;
	readonly project: string;
	readonly cwd: string;
	title: string;
	startedAt: string | null;
	lastAt: string | null;
	startedMs: number;
	lastMs: number;
	readonly models: Set<string>;
	parentSessionId: string | null;
	link: Record<string, unknown> | null;
	herderRunId: string | null;
	readonly entries: StoredEntry[];
	readonly rawLines: string[];
	offset: number;
	readonly timingByTarget: Map<string, Record<string, unknown>>;
	readonly llmRecords: Array<Record<string, unknown>>;
	turnsCount: number;
}

interface IndexedDoc {
	readonly docId: number;
	readonly sid: number;
	readonly sessionId: string;
	readonly rootId: string;
	readonly device: string;
	readonly project: string;
	readonly seq: number;
	readonly entryId: string;
	readonly kind: string;
	readonly text: string;
	readonly at: string;
	readonly atMs: number;
}

const PKO_RE = /pko_[A-Za-z0-9_-]{43}/g;

function scrubText(text: string): string {
	return text.replace(PKO_RE, "[REDACTED:API_KEY]");
}

function isCjkChar(ch: string): boolean {
	const cp = ch.codePointAt(0) ?? 0;
	return (
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x3040 && cp <= 0x30ff) ||
		(cp >= 0xac00 && cp <= 0xd7af)
	);
}

function tokenizeQuery(qStr: string, prefix: boolean): Array<{ term: string; isPrefix: boolean }> {
	const cleaned = qStr.replace(/"/g, " ").trim();
	if (!cleaned) return [];
	const rawParts = cleaned.split(/\s+/).filter(Boolean);
	const tokens: string[] = [];
	for (const part of rawParts) {
		const chars = Array.from(part);
		let buf = "";
		let cjkRun = "";
		const flushAscii = (): void => {
			if (buf.length > 0) {
				tokens.push(buf.toLowerCase());
				buf = "";
			}
		};
		const flushCjk = (): void => {
			const cChars = Array.from(cjkRun);
			if (cChars.length === 1) {
				tokens.push(cChars[0]!);
			} else {
				for (let i = 0; i + 1 < cChars.length; i++) {
					tokens.push(cChars[i]! + cChars[i + 1]!);
				}
			}
			cjkRun = "";
		};
		for (const ch of chars) {
			if (isCjkChar(ch)) {
				flushAscii();
				cjkRun += ch;
			} else if (/[\p{L}\p{N}_]/u.test(ch)) {
				flushCjk();
				buf += ch;
			} else {
				flushAscii();
				flushCjk();
			}
		}
		flushAscii();
		flushCjk();
	}
	if (tokens.length === 0) return [];
	return tokens.map((term, idx) => {
		if (!prefix || idx !== tokens.length - 1) return { term, isPrefix: false };
		const tChars = Array.from(term);
		const allCjk = tChars.every(isCjkChar);
		const allowPrefix = allCjk ? tChars.length >= 2 : tChars.length >= 3;
		return { term, isPrefix: allowPrefix };
	});
}

async function startSelfCheckServer(tokens: Record<string, string>): Promise<{
	url: string;
	close: () => Promise<void>;
}> {
	const tokenToDevice = new Map<string, string>();
	for (const [dev, tok] of Object.entries(tokens)) {
		tokenToDevice.set(createHash("sha256").update(tok).digest("hex"), dev);
	}

	const sessions = new Map<string, StoredSession>();
	const sidMap = new Map<string, number>();
	let nextSid = 1;
	const docs: IndexedDoc[] = [];
	const toolCounts = new Map<string, number>();
	const documents = new Map<string, { key: string; kind: string; runId: string; content: string }>();
	const herderJournals = new Map<string, string[]>();
	const publishedProjects = new Set<string>();
	let searchBusySimulated = false;

	const extractText = (raw: Record<string, unknown>): string => {
		const parts: string[] = [];
		const walk = (v: unknown): void => {
			if (typeof v === "string") {
				parts.push(v);
			} else if (Array.isArray(v)) {
				for (const item of v) walk(item);
			} else if (v && typeof v === "object") {
				for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
					if (k === "thinkingSignature" || k === "data") continue;
					walk(val);
				}
			}
		};
		walk(raw);
		return parts.join(" ");
	};

	const readReqBody = (req: IncomingMessage): Promise<Buffer> =>
		new Promise((resolveBody, rejectBody) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => resolveBody(Buffer.concat(chunks)));
			req.on("error", rejectBody);
		});

	const sendJson = (res: ServerResponse, status: number, body: unknown, acceptGzip = false): void => {
		const raw = Buffer.from(JSON.stringify(body), "utf8");
		if (acceptGzip) {
			const gz = gzipSync(raw);
			res.writeHead(status, {
				"Content-Type": "application/json",
				"Content-Encoding": "gzip",
				"Content-Length": String(gz.length),
			});
			res.end(gz);
			return;
		}
		res.writeHead(status, {
			"Content-Type": "application/json",
			"Content-Length": String(raw.length),
		});
		res.end(raw);
	};

	const server = http.createServer(async (req, res) => {
		const method = req.method ?? "GET";
		const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
		const path = parsedUrl.pathname;
		const acceptGzip = (req.headers["accept-encoding"] ?? "").toLowerCase().includes("gzip");

		if (method === "GET" && path === "/api/health") {
			sendJson(res, 200, { ok: true, version: "2.0.0-selfcheck", features: ["relay", "agent", "nodes", "inline_timing_v1"] });
			return;
		}

		if (method === "POST" && path === "/api/node/ingest/batch") {
			const auth = req.headers.authorization ?? "";
			const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
			const dev = tokenToDevice.get(createHash("sha256").update(bearer).digest("hex"));
			if (!dev) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			const rawBody = await readReqBody(req);
			const isGz = (req.headers["content-encoding"] ?? "").toLowerCase().includes("gzip");
			const decoded = isGz ? gunzipSync(rawBody) : rawBody;
			const batch = JSON.parse(decoded.toString("utf8")) as {
				streams?: Array<{
					key: string;
					kind: string;
					offset: number;
					lines: string[];
					path?: string;
					goalMd?: string;
					planMd?: string;
				}>;
			};

			let totalLines = 0;
			for (const s of batch.streams ?? []) totalLines += s.lines.length;
			if (totalLines > 4096) {
				sendJson(res, 413, { error: "payload_too_large" });
				return;
			}

			const streamsResp: Record<string, { length: number }> = {};
			for (const st of batch.streams ?? []) {
				if (st.kind === "herder-journal") {
					const runId = st.key.replace(/^herder:/, "");
					if (typeof st.goalMd === "string") {
						documents.set(`herder:${runId}:goal.md`, { key: `herder:${runId}:goal.md`, kind: "herder-goal", runId, content: st.goalMd });
					}
					if (typeof st.planMd === "string") {
						documents.set(`herder:${runId}:plan.md`, { key: `herder:${runId}:plan.md`, kind: "herder-plan", runId, content: st.planMd });
					}
					const arr = herderJournals.get(st.key) ?? [];
					let off = 0;
					for (const l of arr) off += Buffer.byteLength(l, "utf8") + 1;
					if (st.offset !== off) {
						sendJson(res, 409, { error: "conflict", details: { key: st.key, length: off } });
						return;
					}
					for (const l of st.lines) {
						arr.push(l);
						off += Buffer.byteLength(l, "utf8") + 1;
					}
					herderJournals.set(st.key, arr);
					streamsResp[st.key] = { length: off };
					continue;
				}

				const sidStr = st.key.replace(/^session:/, "");
				let sess = sessions.get(sidStr);
				if (!sess) {
					if (st.offset !== 0) {
						sendJson(res, 409, { error: "conflict", details: { key: st.key, length: 0 } });
						return;
					}
					const headerLine = st.lines[0] ? (JSON.parse(st.lines[0]) as { cwd?: string; parentSession?: string; timestamp?: string }) : {};
					const cwd = headerLine.cwd ?? `/Users/minh/code/default`;
					const project = cwd.includes("/.git/herder/worktrees/")
						? cwd.split("/.git/herder/worktrees/")[0]!.split("/").pop() ?? "default"
						: cwd.split("/").pop() ?? "default";
					let parentSessionId: string | null = null;
					if (headerLine.parentSession) {
						const m = headerLine.parentSession.match(/([0-9a-f-]{36})\.jsonl$/);
						if (m) parentSessionId = m[1]!;
					}
					sess = {
						id: sidStr,
						rootId: sidStr,
						device: dev,
						project,
						cwd,
						title: "",
						startedAt: headerLine.timestamp ?? null,
						lastAt: headerLine.timestamp ?? null,
						startedMs: headerLine.timestamp ? Date.parse(headerLine.timestamp) : 0,
						lastMs: headerLine.timestamp ? Date.parse(headerLine.timestamp) : 0,
						models: new Set(),
						parentSessionId,
						link: null,
						herderRunId: null,
						entries: [],
						rawLines: [],
						offset: 0,
						timingByTarget: new Map(),
						llmRecords: [],
						turnsCount: 0,
					};
					sessions.set(sidStr, sess);
					sidMap.set(sidStr, nextSid++);
				}

				if (st.offset !== sess.offset) {
					sendJson(res, 409, { error: "conflict", details: { key: st.key, length: sess.offset } });
					return;
				}

				const numericSid = sidMap.get(sidStr)!;
				for (const line of st.lines) {
					const seq = sess.entries.length;
					const parsed = JSON.parse(line) as Record<string, unknown>;
					const ty = String(parsed.type ?? "unknown");
					const ts = typeof parsed.timestamp === "string" ? parsed.timestamp : "";
					const tsMs = ts ? Date.parse(ts) : sess.lastMs;
					if (ts && (!sess.startedAt || tsMs < sess.startedMs)) {
						sess.startedAt = ts;
						sess.startedMs = tsMs;
					}
					if (ts && tsMs >= sess.lastMs) {
						sess.lastAt = ts;
						sess.lastMs = tsMs;
					}
					if (ty === "model_change" && typeof parsed.modelId === "string") {
						sess.models.add(parsed.modelId);
					} else if (ty === "session_info" && typeof parsed.name === "string") {
						sess.title = parsed.name;
					} else if (ty === "custom" && parsed.customType === "pi-extensions.session-link" && parsed.data && typeof parsed.data === "object") {
						const linkData = parsed.data as Record<string, unknown>;
						sess.link = linkData;
						if (typeof linkData.parentSessionId === "string") {
							sess.parentSessionId = linkData.parentSessionId;
						}
						if (linkData.herder && typeof linkData.herder === "object") {
							const hr = linkData.herder as Record<string, unknown>;
							if (typeof hr.runId === "string") sess.herderRunId = hr.runId;
						}
					} else if (ty === "custom" && parsed.customType === "pi-extensions.timing" && parsed.data && typeof parsed.data === "object") {
						const td = parsed.data as Record<string, unknown>;
						const targetId = String(td.targetEntryId ?? "");
						if (targetId) {
							sess.timingByTarget.set(targetId, td);
							const rec = sess.llmRecords.find((r) => r._entryId === targetId);
							if (rec) {
								rec.sentAt = td.sentAt;
								rec.responseAt = td.responseAt;
								rec.firstTokenAt = td.firstTokenAt;
							}
						}
					} else if (ty === "message" && parsed.message && typeof parsed.message === "object") {
						const msg = parsed.message as {
							role?: string;
							content?: Array<{ type?: string; name?: string }>;
							model?: string;
							timestamp?: unknown;
							usage?: { output?: unknown };
							stopReason?: unknown;
							errorMessage?: unknown;
						};
						if (msg.role === "user") sess.turnsCount += 1;
						if (msg.role === "assistant") {
							if (msg.model) sess.models.add(msg.model);
							const eid = String(parsed.id ?? "");
							const td = sess.timingByTarget.get(eid);
							const startAt = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? Math.trunc(msg.timestamp) : null;
							const endAt = ts ? tsMs : null;
							const output = typeof msg.usage?.output === "number" ? msg.usage.output : 0;
							const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : null;
							const errorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : null;
							sess.llmRecords.push({
								_entryId: eid,
								_startAt: startAt,
								_endAt: endAt,
								_output: output,
								_stopReason: stopReason,
								_errorMessage: errorMessage,
								kind: "llm",
								seq,
								sentAt: td?.sentAt,
								responseAt: td?.responseAt,
								firstTokenAt: td?.firstTokenAt,
							});
							if (Array.isArray(msg.content)) {
								for (const b of msg.content) {
									if (b.type === "toolCall" && b.name) {
										toolCounts.set(b.name, (toolCounts.get(b.name) ?? 0) + 1);
									}
								}
							}
						}
					}

					const entryId = String(parsed.id ?? `e-${seq}`);
					sess.entries.push({
						seq,
						id: entryId,
						parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
						type: ty,
						timestamp: ts,
						tsMs,
						raw: parsed,
					});
					sess.rawLines.push(line);
					sess.offset += Buffer.byteLength(line, "utf8") + 1;

					if (ty === "message" || ty === "custom_message" || ty === "compaction") {
						const txt = scrubText(extractText(parsed));
						if (txt.length > 0) {
							docs.push({
								docId: docs.length + 1,
								sid: numericSid,
								sessionId: sess.id,
								rootId: sess.rootId,
								device: sess.device,
								project: sess.project,
								seq,
								entryId,
								kind: ty,
								text: txt,
								at: ts,
								atMs: tsMs,
							});
						}
					}
				}
				streamsResp[st.key] = { length: sess.offset };
			}
			sendJson(res, 200, { streams: streamsResp, missingBlobs: [] });
			return;
		}

		if (method === "GET" && path === "/api/v1/settings/publishing") {
			const counts = new Map<string, number>();
			for (const s of sessions.values()) counts.set(s.project, (counts.get(s.project) ?? 0) + 1);
			sendJson(res, 200, {
				projects: [...counts.entries()].map(([project, sessionCount]) => ({
					project,
					projectKey: `repo:https://example.test/${project}`,
					sessionCount,
					hiddenCount: 0,
					published: publishedProjects.has(project),
				})),
			});
			return;
		}

		if (method === "PATCH" && path === "/api/v1/settings/publishing") {
			const raw = await readReqBody(req);
			const body = JSON.parse(raw.toString("utf8")) as { projectKey: string; published: boolean };
			const project = body.projectKey.replace(/^repo:https:\/\/example\.test\//, "");
			if (body.published) publishedProjects.add(project);
			else publishedProjects.delete(project);
			sendJson(res, 200, {
				projects: [...publishedProjects].map((p) => ({
					project: p,
					projectKey: `repo:https://example.test/${p}`,
					published: true,
				})),
			});
			return;
		}

		if (method === "GET" && path === "/api/v1/facets") {
			const projs = new Set<string>();
			const mods = new Set<string>();
			for (const s of sessions.values()) {
				projs.add(s.project);
				for (const m of s.models) mods.add(m);
			}
			sendJson(res, 200, {
				devices: DEVICES.map((d) => ({ id: d, name: d })),
				projects: [...projs],
				models: [...mods],
			});
			return;
		}

		if (method === "GET" && path === "/api/v1/statistics") {
			let ttftCalls = 0;
			let rateCalls = 0;
			for (const sess of sessions.values()) {
				for (const rec of sess.llmRecords) {
					const startAt = typeof rec._startAt === "number" ? rec._startAt : null;
					const endAt = typeof rec._endAt === "number" ? rec._endAt : null;
					const rawSent = typeof rec.sentAt === "number" && Number.isInteger(rec.sentAt) ? rec.sentAt : null;
					const rawFirst = typeof rec.firstTokenAt === "number" && Number.isInteger(rec.firstTokenAt) ? rec.firstTokenAt : null;
					const isPlausible = (col: number | null): col is number =>
						col !== null &&
						col >= 0 &&
						(startAt === null || startAt <= 60_000 || col >= startAt - 60_000) &&
						(endAt === null || col <= endAt + 1_000);
					const reqAt = isPlausible(rawSent) ? rawSent : startAt;
					const firstAt = isPlausible(rawFirst) ? rawFirst : null;
					const stopReason = typeof rec._stopReason === "string" ? rec._stopReason : null;
					const errorMessage = typeof rec._errorMessage === "string" ? rec._errorMessage : null;
					const isFailedOrAborted =
						stopReason === "aborted" ||
						stopReason === "error" ||
						(errorMessage !== null && errorMessage.trim().length > 0);
					const output = typeof rec._output === "number" ? rec._output : 0;
					if (
						reqAt !== null &&
						firstAt !== null &&
						firstAt >= reqAt &&
						(endAt === null || endAt >= firstAt)
					) {
						ttftCalls += 1;
					}
					if (
						!isFailedOrAborted &&
						output > 0 &&
						reqAt !== null &&
						endAt !== null &&
						endAt > reqAt
					) {
						rateCalls += 1;
					}
				}
			}
			sendJson(res, 200, {
				totals: { sessions: sessions.size },
				requestMetrics: { ttftCalls, rateCalls },
			});
			return;
		}

		if (method === "GET" && path === "/api/v1/extension-usage") {
			const tools = [...toolCounts.entries()].map(([name, calls]) => ({ name, calls }));
			sendJson(res, 200, { days: 3650, since: 0, tools, commands: [] });
			return;
		}

		if (method === "GET" && path === "/api/v1/herder/runs") {
			const items = [...herderJournals.entries()].map(([k, lines]) => {
				const runId = k.replace(/^herder:/, "");
				const first = lines[0] ? (JSON.parse(lines[0]) as { repo?: string; title?: string; sessionId?: string }) : {};
				return { runId, repo: first.repo ?? "", title: first.title ?? "", sessionId: first.sessionId ?? "" };
			});
			sendJson(res, 200, { items, nextCursor: null });
			return;
		}

		if (method === "GET" && path.startsWith("/api/v1/herder/runs/")) {
			const runId = decodeURIComponent(path.slice("/api/v1/herder/runs/".length));
			const goal = documents.get(`herder:${runId}:goal.md`)?.content ?? null;
			const planDoc = documents.get(`herder:${runId}:plan.md`)?.content ?? null;
			sendJson(res, 200, { run: { runId }, goal, plan: planDoc, events: [], steps: [], totalEvents: 0 });
			return;
		}

		if (method === "GET" && path === "/api/v1/sessions") {
			const qParams = parsedUrl.searchParams;
			const limit = Math.min(500, Number(qParams.get("limit") ?? "50"));
			const offset = Number(qParams.get("cursor") ?? "0");
			const rootOnly = qParams.get("root") === "true";
			const device = qParams.get("device");
			const project = qParams.get("project");
			const model = qParams.get("model");
			const filtered = [...sessions.values()]
				.filter((s) => {
					if (rootOnly && s.parentSessionId !== null) return false;
					if (device && s.device !== device) return false;
					if (project && s.project !== project) return false;
					if (model && !s.models.has(model)) return false;
					return true;
				})
				.sort((a, b) => b.lastMs - a.lastMs || a.id.localeCompare(b.id));
			const slice = filtered.slice(offset, offset + limit).map((s) => ({
				id: s.id,
				device: s.device,
				deviceName: s.device,
				project: s.project,
				cwd: s.cwd,
				title: s.title,
				startedAt: s.startedAt,
				lastAt: s.lastAt,
				entryCount: s.entries.length,
				models: [...s.models],
				parentSessionId: s.parentSessionId,
				link: s.link,
				herderRunId: s.herderRunId,
			}));
			const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
			sendJson(res, 200, { items: slice, nextCursor });
			return;
		}

		if (method === "GET" && path.startsWith("/api/v1/sessions/")) {
			const rest = path.slice("/api/v1/sessions/".length);
			const parts = rest.split("/");
			const sid = decodeURIComponent(parts[0]!);
			const sess = sessions.get(sid);
			if (!sess) {
				sendJson(res, 404, { error: "not_found" });
				return;
			}
			const sub = parts[1];
			if (!sub) {
				sendJson(res, 200, {
					id: sess.id,
					device: sess.device,
					project: sess.project,
					title: sess.title,
					entryCount: sess.entries.length,
					models: [...sess.models],
					children: [],
				});
				return;
			}
			if (sub === "turns") {
				const items = Array.from({ length: Math.max(1, sess.turnsCount) }, (_, idx) => ({ index: idx }));
				sendJson(res, 200, { items });
				return;
			}
			if (sub === "entries") {
				const from = Number(parsedUrl.searchParams.get("from") ?? "0");
				const limit = Number(parsedUrl.searchParams.get("limit") ?? "200");
				const items = sess.entries.slice(from, from + limit).map((e) => ({
					seq: e.seq,
					type: e.type,
					raw: e.raw,
				}));
				sendJson(res, 200, { items });
				return;
			}
			if (sub === "trace") {
				const recs = sess.llmRecords.map(
					({ _entryId: _e, _startAt: _s, _endAt: _n, _output: _o, _stopReason: _sr, _errorMessage: _em, ...r }) => r,
				);
				sendJson(res, 200, { sessionId: sess.id, records: recs }, acceptGzip);
				return;
			}
			if (sub === "export") {
				const ndjson = `${sess.rawLines.join("\n")}\n`;
				res.writeHead(200, {
					"Content-Type": "application/x-ndjson; charset=utf-8",
					"Content-Length": String(Buffer.byteLength(ndjson)),
				});
				res.end(ndjson);
				return;
			}
		}

		const isOwnerSearch = path === "/api/v1/search";
		const isPublicSearch = path === "/api/public/search";
		const isAgentSearch = path === "/api/node/agent/search";
		if (method === "GET" && (isOwnerSearch || isPublicSearch || isAgentSearch)) {
			if (isOwnerSearch && !searchBusySimulated) {
				searchBusySimulated = true;
				sendJson(res, 503, { error: "search_busy" });
				return;
			}
			if (isAgentSearch) {
				const auth = req.headers.authorization ?? "";
				const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
				if (!tokenToDevice.has(createHash("sha256").update(bearer).digest("hex"))) {
					sendJson(res, 401, { error: "unauthorized" });
					return;
				}
			}
			const qParams = parsedUrl.searchParams;
			const qStr = qParams.get("q") ?? "";
			const isPrefix = qParams.get("prefix") === "true";
			const group = qParams.get("group") ?? "entry";
			const exclude = qParams.get("exclude");
			const device = qParams.get("device");
			const project = qParams.get("project");
			const limit = Math.min(100, Number(qParams.get("limit") ?? "20"));
			const cursorRaw = qParams.get("cursor");
			let offset = 0;
			if (cursorRaw && cursorRaw.startsWith("cur:")) {
				offset = Number(Buffer.from(cursorRaw.slice(4), "base64url").toString("utf8")) || 0;
			}
			const redact = isPublicSearch || isAgentSearch;
			const clauses = tokenizeQuery(qStr, isPrefix);
			if (clauses.length === 0) {
				sendJson(res, 200, { items: [], nextCursor: null });
				return;
			}

			const matched: IndexedDoc[] = [];
			for (let i = docs.length - 1; i >= 0; i--) {
				const d = docs[i]!;
				if (isPublicSearch && !publishedProjects.has(d.project)) continue;
				if (device && d.device !== device) continue;
				if (project && d.project !== project) continue;
				if (exclude && d.sessionId === exclude) continue;
				const haystack = (redact ? scrubText(d.text) : d.text).toLowerCase();
				let ok = true;
				for (const c of clauses) {
					if (!haystack.includes(c.term)) {
						ok = false;
						break;
					}
				}
				if (ok) matched.push(d);
			}

			if (group === "session") {
				const groups = new Map<string, IndexedDoc[]>();
				for (const m of matched) {
					const arr = groups.get(m.rootId) ?? [];
					arr.push(m);
					groups.set(m.rootId, arr);
				}
				const items = [...groups.entries()].slice(0, limit).map(([sid, hits]) => ({
					sessionId: sid,
					matches: hits.length,
					hits: hits.slice(0, 3).map((h) => ({
						sessionId: h.sessionId,
						seq: h.seq,
						snippet: (redact ? scrubText(h.text) : h.text).slice(0, 160),
					})),
				}));
				sendJson(res, 200, { items, nextCursor: null });
				return;
			}

			const pageSlice = matched.slice(offset, offset + limit).map((h) => ({
				sessionId: h.sessionId,
				seq: h.seq,
				entryId: h.entryId,
				kind: h.kind,
				snippet: (redact ? scrubText(h.text) : h.text).slice(0, 160),
				at: h.at,
			}));
			const nextCursor =
				offset + limit < matched.length
					? `cur:${Buffer.from(String(offset + limit), "utf8").toString("base64url")}`
					: null;
			sendJson(res, 200, { items: pageSlice, nextCursor });
			return;
		}

		sendJson(res, 404, { error: "not_found" });
	});

	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
	const addr = server.address();
	if (!addr || typeof addr === "string") {
		throw new Error("failed to bind self-check server");
	}
	return {
		url: `http://127.0.0.1:${addr.port}`,
		close: () =>
			new Promise<void>((resolveClose) => {
				server.closeAllConnections();
				server.close(() => resolveClose());
			}),
	};
}

async function runSelfCheck(asJson: boolean): Promise<boolean> {
	const perfDir = dirname(fileURLToPath(import.meta.url));
	const errors: string[] = [];
	const checks: Record<string, boolean> = {};

	// 1. Self-containment scan
	const tsFiles = readdirSync(perfDir).filter((f) => f.endsWith(".ts"));
	const forbiddenPatterns = [
		/from\s+["']node:sqlite["']/,
		/from\s+["']\.\.\//,
		/services\/pika\/src/,
		/crates\/pika-core/,
		/extensions\/pika/,
		/DatabaseSync/,
	];
	let selfContained = true;
	for (const file of tsFiles) {
		const content = readFileSync(join(perfDir, file), "utf8");
		// Skip scanning the pattern array itself in main.ts
		if (file === "main.ts") continue;
		for (const re of forbiddenPatterns) {
			if (re.test(content)) {
				selfContained = false;
				errors.push(`forbidden import/pattern ${String(re)} found in ${file}`);
			}
		}
	}
	checks.selfContained = selfContained;

	// 2. Determinism & Step 0a + pko_ checks
	const r1 = new Rng(0x7069_6b61_7065_7266n);
	const r2 = new Rng(0x7069_6b61_7065_7266n);
	const pko1 = makePkoToken(r1);
	const pko2 = makePkoToken(r2);
	checks.determinism = pko1 === pko2 && /^pko_[A-Za-z0-9_-]{43}$/.test(pko1);
	if (!checks.determinism) errors.push(`pko_ determinism failed: ${pko1} vs ${pko2}`);

	const vocab = new Vocab();
	const scaledCfg = configScaled(0.05);
	const scaledPlan = buildPlan(scaledCfg, vocab);
	const bigMatches = scaledPlan.sessions.filter((s) => s.size === 5_000).length;
	const hugeMatches = scaledPlan.sessions.filter((s) => s.size === 20_000).length;
	checks.scaledSpecialsPreserved = bigMatches === 5 && hugeMatches === 2;
	if (!checks.scaledSpecialsPreserved) errors.push(`scaled(0.05) specials mismatch: big=${bigMatches}, huge=${hugeMatches}`);

	const scCfg = configSelfCheck();
	const scPlan = buildPlan(scCfg, vocab);
	let hasSnapshot = false;
	let hasTiming = false;
	for (const fam of scPlan.families) {
		const out = generateFamily(scPlan, vocab, fam);
		for (const st of out.streams) {
			for (const l of st.lines) {
				if (l.includes("pi-extensions.context-snapshot")) hasSnapshot = true;
				if (l.includes("pi-extensions.timing")) hasTiming = true;
			}
		}
	}
	checks.step0aEntries = hasSnapshot && hasTiming;
	if (!checks.step0aEntries) errors.push("Step 0a entries missing in generated families");

	// 3. Loopback HTTP ingest -> check -> bench
	const tokens: Record<string, string> = {};
	const tokRng = new Rng(0x1234_5678n);
	for (const dev of DEVICES) {
		tokens[dev] = makePkoToken(tokRng).replace(/^pko_/, "pkn_");
	}
	const srv = await startSelfCheckServer(tokens);
	const baseTmp = process.env.PIKA_PERF_TMP || tmpdir();
	const workDir = mkdtempSync(join(baseTmp, "pika-perf-selfcheck-"));
	let loadStats: unknown = null;
	let shape: unknown = null;
	let benchPass = false;

	try {
		const planPath = join(workDir, "plan.json");
		const statsPath = join(workDir, "load.json");
		const shapePath = join(workDir, "shape.json");

		loadStats = await runLoad({
			baseUrl: srv.url,
			tokens,
			planPath,
			statsPath,
			config: scCfg,
			settleMs: 5_000,
			quiet: asJson,
		});
		checks.loadOk = true;

		shape = await runCheck({
			baseUrl: srv.url,
			planPath,
			shapePath,
			config: scCfg,
			full: false,
			agentToken: tokens.laptop,
		});
		const shapeRecord = shape as Record<string, unknown>;
		for (const k of ["ownerSecretTokenLeakHits", "publicSecretTokenLeakHits", "agentSecretTokenLeakHits"]) {
			if (shapeRecord[k] !== 0) {
				errors.push(`self-check expected ${k} === 0, got ${String(shapeRecord[k])}`);
			}
		}
		for (const k of ["ownerMarkerScrubbed", "ownerRawSecretPreserved", "publicMarkerScrubbed", "agentMarkerScrubbed"]) {
			if (shapeRecord[k] !== true) {
				errors.push(`self-check expected ${k} === true, got ${String(shapeRecord[k])}`);
			}
		}
		checks.shapeOk = true;

		const benchRes = await runBench({
			baseUrl: srv.url,
			planPath,
			loadStatsPath: statsPath,
			shapePath,
			only: [],
			samples: 10,
			warmup: 2,
			allowPartial: true,
			agentToken: tokens.laptop,
			quiet: asJson,
		});
		benchPass = benchRes.pass;
		checks.benchOk = benchPass;
		if (!benchPass) {
			errors.push("self-check bench failed");
		}
	} catch (err) {
		errors.push(err instanceof Error ? err.message : String(err));
	} finally {
		await srv.close();
		rmSync(workDir, { recursive: true, force: true });
	}

	const ok = errors.length === 0 && Object.values(checks).every(Boolean);
	if (asJson) {
		console.log(JSON.stringify({ ok, checks, errors, loadStats, shape, benchPass }));
	} else {
		console.error(`perf self-check: ${ok ? "PASSED" : "FAILED"}`, checks, errors);
	}
	return ok;
}

async function main(): Promise<void> {
	const flags = parseArgs(process.argv.slice(2));
	if (flags.subcommand === "self-check") {
		const ok = await runSelfCheck(flags.json);
		process.exit(ok ? 0 : 1);
	}

	const baseUrl = buildBaseUrl(flags);
	const cfg = getConfig(flags.scale);
	const defaultBase = flags.dataDir ? resolve(flags.dataDir) : process.cwd();
	const planPath = flags.plan ?? join(defaultBase, "plan.json");
	const statsPath = flags.stats ?? join(defaultBase, "load.json");
	const shapePath = flags.shape ?? join(defaultBase, "shape.json");

	let resolvedTokens: Record<string, string> | undefined;
	if (flags.tokens || flags.tokensFile || (flags.bin && flags.dataDir)) {
		resolvedTokens = resolveDeviceTokens({
			tokensJson: flags.tokens,
			tokensFile: flags.tokensFile,
			bin: flags.bin,
			dataDir: flags.dataDir,
		});
	}

	if (flags.subcommand === "load" || flags.subcommand === "all") {
		if (!resolvedTokens) {
			throw new Error("load requires --tokens, --tokens-file, or --bin + --data-dir");
		}
		await runLoad({
			baseUrl,
			tokens: resolvedTokens,
			planPath,
			statsPath,
			config: cfg,
			dataDir: flags.dataDir,
			settleMs: flags.settleMs,
		});
	}

	if (flags.subcommand === "check" || flags.subcommand === "all") {
		const shape = await runCheck({
			baseUrl,
			planPath,
			shapePath,
			config: cfg,
			full: flags.scale === undefined,
			agentToken: resolvedTokens?.laptop,
		});
		console.error(`perf: dataset shape ok: ${JSON.stringify(shape)}`);
	}

	if (flags.subcommand === "bench" || flags.subcommand === "all") {
		const res = await runBench({
			baseUrl,
			planPath,
			dataDir: flags.dataDir,
			pid: flags.pid,
			loadStatsPath: statsPath,
			shapePath,
			only: flags.only,
			samples: flags.samples,
			warmup: flags.warmup,
			allowPartial: flags.allowPartial,
			agentToken: resolvedTokens?.laptop,
		});
		if (!res.pass) {
			console.error("perf: a limit was exceeded");
			process.exit(1);
		}
	}
}

void main().catch((err) => {
	console.error(`perf: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
