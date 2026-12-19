// HTTP-only dataset shape verification for pika (zero node:sqlite or direct SQLite access).

import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { DAY_MS, DEVICES, MODELS, type PerfConfig, type PlanMetadata, TOOLS } from "./dataset.ts";

export interface CheckOptions {
	readonly baseUrl: string;
	readonly planPath: string;
	readonly shapePath: string;
	readonly config: PerfConfig;
	readonly full: boolean;
	readonly agentToken?: string;
}

interface HttpJsonReply {
	readonly status: number;
	readonly text: string;
}

function httpGet(urlStr: string, headers: Record<string, string> = {}): Promise<HttpJsonReply> {
	return new Promise((resolve, reject) => {
		const u = new URL(urlStr);
		const mod = u.protocol === "https:" ? https : http;
		const req = mod.request(
			{
				protocol: u.protocol,
				hostname: u.hostname,
				port: u.port || (u.protocol === "https:" ? 443 : 80),
				path: `${u.pathname}${u.search}`,
				method: "GET",
				headers: { Accept: "application/json", ...headers },
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
				});
			},
		);
		req.on("error", reject);
		req.setTimeout(120_000, () => {
			req.destroy(new Error(`GET ${urlStr} timed out`));
		});
		req.end();
	});
}

async function getJson<T>(baseUrl: string, path: string, headers: Record<string, string> = {}): Promise<T> {
	const url = `${baseUrl.replace(/\/+$/, "")}${path}`;
	let lastErr: unknown;
	for (let attempt = 0; attempt < 5; attempt++) {
		const res = await httpGet(url, headers);
		if (res.status === 200) {
			return JSON.parse(res.text) as T;
		}
		if (res.status === 503) {
			lastErr = new Error(`GET ${path}: HTTP 503 ${res.text}`);
			await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
			continue;
		}
		throw new Error(`GET ${path}: HTTP ${res.status} ${res.text}`);
	}
	throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function getText(baseUrl: string, path: string): Promise<string> {
	const url = `${baseUrl.replace(/\/+$/, "")}${path}`;
	const res = await httpGet(url);
	if (res.status !== 200) {
		throw new Error(`GET ${path}: HTTP ${res.status} ${res.text}`);
	}
	return res.text;
}

interface SessionSummaryDto {
	readonly id: string;
	readonly device: string;
	readonly project: string;
	readonly title: string;
	readonly startedAt: string | null;
	readonly lastAt: string | null;
	readonly entryCount: number;
	readonly models: string[];
	readonly parentSessionId?: string | null;
	readonly link?: { readonly workflowId?: string | null } | null;
	readonly herderRunId?: string | null;
}

interface EntriesDto {
	readonly items: Array<{
		readonly seq: number;
		readonly type: string;
		readonly raw: Record<string, unknown>;
		readonly requestId?: string;
	}>;
	readonly nextFrom?: number;
	readonly truncatedByBudget?: boolean;
}

interface TraceDto {
	readonly records: Array<{
		readonly kind: string;
		readonly sentAt?: number;
		readonly responseAt?: number;
		readonly firstTokenAt?: number;
	}>;
}

interface SearchPageDto {
	readonly items: Array<{
		readonly sessionId: string;
		readonly snippet?: string;
	}>;
	readonly nextCursor?: string | null;
}

export async function runCheck(options: CheckOptions): Promise<Record<string, number | boolean>> {
	const plan = JSON.parse(readFileSync(options.planPath, "utf8")) as PlanMetadata;
	const shape: Record<string, number | boolean> = {};
	const failures: string[] = [];

	const check = (name: string, value: number, ok: boolean, want: string): void => {
		shape[name] = value;
		if (!ok) {
			failures.push(`${name} = ${value}, want ${want}`);
		}
	};

	const checkBool = (name: string, ok: boolean, want: string): void => {
		shape[name] = ok;
		if (!ok) {
			failures.push(`${name} = false, want ${want}`);
		}
	};

	// 1. Health capability
	const health = await getJson<{ ok: boolean; features?: string[] }>(options.baseUrl, "/api/health");
	checkBool("healthOk", health.ok === true, "true");
	checkBool(
		"inlineTimingV1",
		Array.isArray(health.features) && health.features.includes("inline_timing_v1"),
		'features includes "inline_timing_v1"',
	);

	// 2. Facets
	const facets = await getJson<{ devices: unknown[]; projects: string[]; models: string[] }>(
		options.baseUrl,
		"/api/v1/facets",
	);
	check("devices", facets.devices.length, facets.devices.length === DEVICES.length, String(DEVICES.length));
	check(
		"projects",
		facets.projects.length,
		options.full ? facets.projects.length >= 35 && facets.projects.length <= 45 : facets.projects.length >= 1,
		options.full ? "about 40" : ">= 1",
	);
	const minModels = options.config.sessions < 100 ? 4 : MODELS.length;
	check("models", facets.models.length, facets.models.length >= minModels, `>= ${minModels}`);

	// 3. Paginated sessions
	const allSessions: SessionSummaryDto[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < 500; page++) {
		const qs: string = cursor
			? `/api/v1/sessions?limit=500&cursor=${encodeURIComponent(cursor)}`
			: "/api/v1/sessions?limit=500";
		const res: { items: SessionSummaryDto[]; nextCursor?: string | null } = await getJson(options.baseUrl, qs);
		allSessions.push(...res.items);
		if (!res.nextCursor) break;
		cursor = res.nextCursor;
	}

	const wantSessions = options.full ? 10_000 : options.config.sessions;
	check("sessions", allSessions.length, allSessions.length >= wantSessions, `>= ${wantSessions}`);

	let totalEntries = 0;
	let minStartedMs = Number.POSITIVE_INFINITY;
	let maxLastMs = Number.NEGATIVE_INFINITY;
	let bigCount = 0;
	let hugeCount = 0;
	let children = 0;
	let linkEntries = 0;
	let headerParents = 0;
	let workflowChildren = 0;
	let herderStepSessions = 0;
	let namedSessions = 0;

	const childIds = new Set<string>();
	for (const s of allSessions) {
		totalEntries += s.entryCount;
		if (s.startedAt) {
			const ms = Date.parse(s.startedAt);
			if (Number.isFinite(ms) && ms < minStartedMs) minStartedMs = ms;
		}
		if (s.lastAt) {
			const ms = Date.parse(s.lastAt);
			if (Number.isFinite(ms) && ms > maxLastMs) maxLastMs = ms;
		}
		if (s.entryCount === options.config.bigSize) bigCount += 1;
		if (s.entryCount === options.config.hugeSize) hugeCount += 1;
		if (s.parentSessionId) {
			children += 1;
			childIds.add(s.id);
			if (s.link) {
				linkEntries += 1;
				if (s.link.workflowId) workflowChildren += 1;
			} else {
				headerParents += 1;
			}
		}
		if (s.herderRunId) herderStepSessions += 1;
		if (s.title && s.title.trim().length > 0) namedSessions += 1;
	}

	let nestedChildren = 0;
	for (const s of allSessions) {
		if (s.parentSessionId && childIds.has(s.parentSessionId) && !s.herderRunId) {
			nestedChildren += 1;
		}
	}

	const wantEntries = options.full ? 2_500_000 : Math.floor((options.config.entries * 97) / 100);
	check("entries", totalEntries, totalEntries >= wantEntries, `>= ${wantEntries}`);
	const average = Math.floor(totalEntries / Math.max(1, allSessions.length));
	check("averageEntries", average, !options.full || (average >= 200 && average <= 300), "about 250");
	const spanDays =
		Number.isFinite(minStartedMs) && Number.isFinite(maxLastMs)
			? Math.floor((maxLastMs - minStartedMs) / DAY_MS)
			: 0;
	check(
		"days",
		spanDays,
		!options.full || (spanDays >= options.config.days - 5 && spanDays <= options.config.days + 30),
		`about ${options.config.days}`,
	);
	check("sessionsOf5000", bigCount, bigCount >= options.config.bigSessions, `>= ${options.config.bigSessions}`);
	check("sessionsOf20000", hugeCount, hugeCount >= options.config.hugeSessions, `>= ${options.config.hugeSessions}`);

	const childPercent = Math.floor((children * 100) / Math.max(1, allSessions.length));
	const childOk = options.config.sessions < 100 ? childPercent >= 20 && childPercent <= 40 : childPercent >= 27 && childPercent <= 33;
	check("childPercent", childPercent, childOk, "about 30");
	check("linkEntries", linkEntries, linkEntries * 100 >= children * 80, ">= 80% of children");
	check("headerParents", headerParents, headerParents > 0, "> 0");
	if (options.config.entries >= 50_000) {
		check("nestedChildren", nestedChildren, nestedChildren > 0, "> 0");
		check("workflowChildren", workflowChildren, workflowChildren > 0, "> 0");
	} else {
		shape.nestedChildren = nestedChildren;
		shape.workflowChildren = workflowChildren;
	}
	check("namedSessions", namedSessions, namedSessions > 0, "> 0");

	// 4. Statistics
	const stats = await getJson<{
		totals: { sessions: number };
		requestMetrics: { ttftCalls: number; rateCalls: number };
	}>(options.baseUrl, "/api/v1/statistics?days=all");
	check("statisticsSessions", stats.totals.sessions, stats.totals.sessions >= wantSessions, `>= ${wantSessions}`);
	check("ttftCalls", stats.requestMetrics.ttftCalls, stats.requestMetrics.ttftCalls > 0, "> 0");
	check("rateCalls", stats.requestMetrics.rateCalls, stats.requestMetrics.rateCalls > 0, "> 0");

	// 5. Herder runs & documents
	const runs: Array<{ runId: string }> = [];
	let runCursor: string | null = null;
	for (let page = 0; page < 50; page++) {
		const qs: string = runCursor
			? `/api/v1/herder/runs?limit=500&cursor=${encodeURIComponent(runCursor)}`
			: "/api/v1/herder/runs?limit=500";
		const res: { items: Array<{ runId: string }>; nextCursor?: string | null } = await getJson(options.baseUrl, qs);
		runs.push(...res.items);
		if (!res.nextCursor) break;
		runCursor = res.nextCursor;
	}
	check("herderRuns", runs.length, runs.length >= options.config.herderRuns, `>= ${options.config.herderRuns}`);
	let herderDocuments = 0;
	for (const run of runs.slice(0, 20)) {
		const detail = await getJson<{ goal?: string | null; plan?: string | null }>(
			options.baseUrl,
			`/api/v1/herder/runs/${encodeURIComponent(run.runId)}`,
		);
		if (detail.goal) herderDocuments += 1;
		if (detail.plan) herderDocuments += 1;
	}
	const expectedSampleDocs = Math.min(runs.length, 20) * 2;
	check("herderDocuments", herderDocuments, herderDocuments === expectedSampleDocs, String(expectedSampleDocs));
	check("herderStepSessions", herderStepSessions, herderStepSessions >= runs.length * 4, `>= ${runs.length * 4}`);

	// 6. Extension usage (tools)
	const extUsage = await getJson<{ tools: Array<{ name: string; calls: number }> }>(
		options.baseUrl,
		"/api/v1/extension-usage?days=3650",
	);
	const seenTools = new Set(extUsage.tools.filter((t) => t.calls > 0).map((t) => t.name));

	// 7. Sample entries, Step 0a timing/context-snapshot, trace, and export
	const seenTypes = new Set<string>();
	const seenRoles = new Set<string>();
	let timingCustomCount = 0;
	let contextSnapshotCount = 0;
	let leakedRequestIds = 0;
	let traceTimedRecords = 0;
	let exportLinesMatched = 0;
	const toolResultSizes: number[] = [];

	const sampleIds: string[] = [];
	if (plan.bigSessions.length > 0) sampleIds.push(plan.bigSessions[0]!);
	for (const tid of plan.timedSessionIds.slice(0, 5)) {
		if (!sampleIds.includes(tid)) sampleIds.push(tid);
	}
	for (const s of allSessions) {
		if (sampleIds.length >= 60) break;
		if (!sampleIds.includes(s.id) && s.entryCount >= 12) {
			sampleIds.push(s.id);
		}
	}

	const summaryById = new Map<string, SessionSummaryDto>();
	for (const s of allSessions) summaryById.set(s.id, s);

	const requiredTypes = ["message", "model_change", "compaction", "session_info", "custom", "custom_message", "usage", "label"];
	for (let idx = 0; idx < sampleIds.length; idx++) {
		const sid = sampleIds[idx]!;
		const isMandatory = idx === 0 || plan.timedSessionIds.slice(0, 5).includes(sid);
		if (!isMandatory && requiredTypes.every((t) => seenTypes.has(t)) && seenRoles.size >= 3) {
			continue;
		}
		const sum = summaryById.get(sid);
		const expectedCount = sum?.entryCount ?? 0;
		let from = 0;
		let fetchedEntries = 0;
		while (from < Math.max(1, expectedCount)) {
			const page = await getJson<EntriesDto>(
				options.baseUrl,
				`/api/v1/sessions/${encodeURIComponent(sid)}/entries?from=${from}&limit=1000`,
			);
			if (page.items.length === 0) break;
			for (const entry of page.items) {
				fetchedEntries += 1;
				seenTypes.add(entry.type);
				if (entry.requestId !== undefined) leakedRequestIds += 1;
				const raw = entry.raw;
				if (entry.type === "message" && raw.message && typeof raw.message === "object") {
					const msg = raw.message as { role?: string; content?: Array<{ type?: string; name?: string; text?: string }> };
					if (msg.role) seenRoles.add(msg.role);
					if (Array.isArray(msg.content)) {
						for (const block of msg.content) {
							if (block.type === "toolCall" && block.name) seenTools.add(block.name);
							if (msg.role === "toolResult" && block.type === "text" && typeof block.text === "string") {
								toolResultSizes.push(Buffer.byteLength(block.text, "utf8"));
							}
						}
					}
				}
				if (entry.type === "custom") {
					if (raw.customType === "pi-extensions.timing") timingCustomCount += 1;
					if (raw.customType === "pi-extensions.context-snapshot") contextSnapshotCount += 1;
				}
			}
			const hasMore = page.truncatedByBudget === true || page.items.length >= 1000;
			const last = page.items[page.items.length - 1];
			const nextFrom = page.nextFrom ?? (last ? last.seq + 1 : undefined);
			if (!hasMore || nextFrom === undefined || nextFrom <= from) break;
			from = nextFrom;
		}
		if (sid === plan.bigSessions[0] || plan.timedSessionIds.slice(0, 2).includes(sid)) {
			const trace = await getJson<TraceDto>(options.baseUrl, `/api/v1/sessions/${encodeURIComponent(sid)}/trace`);
			for (const rec of trace.records) {
				if (
					rec.kind === "llm" &&
					typeof rec.sentAt === "number" &&
					typeof rec.firstTokenAt === "number" &&
					rec.sentAt < rec.firstTokenAt
				) {
					traceTimedRecords += 1;
				}
			}
			const exported = await getText(options.baseUrl, `/api/v1/sessions/${encodeURIComponent(sid)}/export`);
			const lineCount = exported.split("\n").filter((l) => l.length > 0).length;
			if (lineCount === expectedCount && fetchedEntries === expectedCount) {
				exportLinesMatched += 1;
			}
		}
	}

	for (const ty of ["message", "model_change", "compaction", "session_info", "custom", "custom_message", "usage", "label"]) {
		const present = seenTypes.has(ty) || (options.config.entries < 50_000 && (ty === "usage" || ty === "label"));
		checkBool(`type:${ty}`, present, "observed in sampled entries");
	}
	for (const role of ["user", "assistant", "toolResult"]) {
		checkBool(`role:${role}`, seenRoles.has(role), "observed in sampled entries");
	}
	for (const tool of TOOLS) {
		const ok = seenTools.has(tool) || (tool === "Agent" && children > 0);
		checkBool(`tool:${tool}`, ok, "present in extension-usage or sampled calls");
	}
	check("timingCustomEntries", timingCustomCount, timingCustomCount > 0, "> 0");
	check("contextSnapshotEntries", contextSnapshotCount, contextSnapshotCount > 0, "> 0");
	check("leakedRequestIds", leakedRequestIds, leakedRequestIds === 0, "0");
	check("traceTimedRecords", traceTimedRecords, traceTimedRecords > 0, "> 0");
	check("exportLineParity", exportLinesMatched, exportLinesMatched >= 1, ">= 1");

	if (toolResultSizes.length > 0) {
		toolResultSizes.sort((a, b) => a - b);
		const median = toolResultSizes[Math.floor(toolResultSizes.length / 2)]!;
		shape.sampledToolResultMedianBytes = median;
	}

	// 8. Search & .pdc/response pko_ scrubbing checks
	const commonQ = plan.commonWords[0] ?? "the";
	const commonHits = await getJson<SearchPageDto>(
		options.baseUrl,
		`/api/v1/search?q=${encodeURIComponent(commonQ)}&limit=10`,
	);
	check("ownerCommonSearchHits", commonHits.items.length, commonHits.items.length > 0, "> 0");

	const cjkQ = plan.cjkQueries[0] ?? "数据库连接";
	const ownerCjkHits = await getJson<SearchPageDto>(
		options.baseUrl,
		`/api/v1/search?q=${encodeURIComponent(cjkQ)}&limit=10`,
	);
	check("ownerCjkSearchHits", ownerCjkHits.items.length, ownerCjkHits.items.length > 0, "> 0");

	const pubCjkHits = await getJson<SearchPageDto>(
		options.baseUrl,
		`/api/public/search?q=${encodeURIComponent(cjkQ)}&limit=10`,
	);
	check("publicCjkSearchHits", pubCjkHits.items.length, pubCjkHits.items.length > 0, "> 0");

	const pubSecret = plan.secretSessions.find((s) => s.published) ?? plan.secretSessions[0];
	if (pubSecret) {
		const ownerSecHits = await getJson<SearchPageDto>(
			options.baseUrl,
			`/api/v1/search?q=${encodeURIComponent(pubSecret.token)}&limit=10`,
		);
		check("ownerSecretTokenLeakHits", ownerSecHits.items.length, ownerSecHits.items.length === 0, "0");

		const ownerMarkerHits = await getJson<SearchPageDto>(
			options.baseUrl,
			`/api/v1/search?q=${encodeURIComponent(pubSecret.marker)}&limit=10`,
		);
		const ownerScrubbed =
			ownerMarkerHits.items.length >= 1 &&
			ownerMarkerHits.items.some((it) => (it.snippet ?? "").includes("[REDACTED:API_KEY]")) &&
			ownerMarkerHits.items.every((it) => !(it.snippet ?? "").includes(pubSecret.token));
		checkBool("ownerMarkerScrubbed", ownerScrubbed, "snippet contains [REDACTED:API_KEY] without raw pko_");

		let ownerRawPreserved = false;
		for (let rawFrom = 0; ;) {
			const ownerRawEntries = await getJson<EntriesDto>(
				options.baseUrl,
				`/api/v1/sessions/${encodeURIComponent(pubSecret.sessionId)}/entries?from=${rawFrom}&limit=500`,
			);
			if (ownerRawEntries.items.some((e) => JSON.stringify(e.raw).includes(pubSecret.token))) {
				ownerRawPreserved = true;
				break;
			}
			const hasMore = ownerRawEntries.truncatedByBudget === true || ownerRawEntries.items.length >= 500;
			const last = ownerRawEntries.items[ownerRawEntries.items.length - 1];
			const nextFrom = ownerRawEntries.nextFrom ?? (last ? last.seq + 1 : undefined);
			if (!hasMore || nextFrom === undefined || nextFrom <= rawFrom) break;
			rawFrom = nextFrom;
		}
		checkBool("ownerRawSecretPreserved", ownerRawPreserved, "owner raw session entries retain ingested pko_ token");

		const pubTokenHits = await getJson<SearchPageDto>(
			options.baseUrl,
			`/api/public/search?q=${encodeURIComponent(pubSecret.token)}&limit=10`,
		);
		check("publicSecretTokenLeakHits", pubTokenHits.items.length, pubTokenHits.items.length === 0, "0");

		const pubMarkerHits = await getJson<SearchPageDto>(
			options.baseUrl,
			`/api/public/search?q=${encodeURIComponent(pubSecret.marker)}&limit=10`,
		);
		const pubScrubbed =
			pubMarkerHits.items.length >= 1 &&
			pubMarkerHits.items.some((it) => (it.snippet ?? "").includes("[REDACTED:API_KEY]")) &&
			pubMarkerHits.items.every((it) => !(it.snippet ?? "").includes(pubSecret.token));
		checkBool("publicMarkerScrubbed", pubScrubbed, "snippet contains [REDACTED:API_KEY] without raw pko_");

		if (options.agentToken) {
			const agentTokenHits = await getJson<SearchPageDto>(
				options.baseUrl,
				`/api/node/agent/search?q=${encodeURIComponent(pubSecret.token)}&limit=10`,
				{ Authorization: `Bearer ${options.agentToken}` },
			);
			check("agentSecretTokenLeakHits", agentTokenHits.items.length, agentTokenHits.items.length === 0, "0");

			const agentMarkerHits = await getJson<SearchPageDto>(
				options.baseUrl,
				`/api/node/agent/search?q=${encodeURIComponent(pubSecret.marker)}&limit=10`,
				{ Authorization: `Bearer ${options.agentToken}` },
			);
			const agentScrubbed =
				agentMarkerHits.items.length >= 1 &&
				agentMarkerHits.items.some((it) => (it.snippet ?? "").includes("[REDACTED:API_KEY]")) &&
				agentMarkerHits.items.every((it) => !(it.snippet ?? "").includes(pubSecret.token));
			checkBool("agentMarkerScrubbed", agentScrubbed, "snippet contains [REDACTED:API_KEY] without raw pko_");
		}
	}

	writeFileSync(options.shapePath, JSON.stringify(shape));
	if (failures.length > 0) {
		console.error("perf: the dataset falls short of the required shape:");
		for (const f of failures) console.error(`  ${f}`);
		console.error(JSON.stringify(shape));
		throw new Error(`${failures.length} shape requirements failed`);
	}
	return shape;
}
