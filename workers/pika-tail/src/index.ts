/**
 * Non-recursive Cloudflare Tail Worker for Pika (RFC-006 §3.1.3).
 *
 * IMPORTANT: Never emit any outbound runtime log calls from this worker so tail
 * ingestion remains strictly non-recursive.
 */

export interface TraceLog {
	timestamp: number;
	level: string;
	message: unknown;
}

export interface TraceException {
	timestamp: number;
	name: string;
	message: string;
}

export interface TraceRequestEvent {
	request?: {
		url?: string;
		method?: string;
		headers?: Record<string, string>;
	};
	queue?: string;
	cron?: string;
	scheduledTime?: number;
}

export interface TraceItem {
	scriptName?: string | null;
	entrypoint?: string | null;
	outcome: string;
	eventTimestamp?: number | null;
	cpuTime?: number | null;
	wallTime?: number | null;
	logs?: TraceLog[];
	exceptions?: TraceException[];
	event?: TraceRequestEvent | null;
}

export interface ServiceFetcher {
	fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface TailEnv {
	PIKA_EDGE?: ServiceFetcher;
	PIKA_TAIL_INGEST_SECRET?: string;
	PIKA_SINGLE_USER?: string;
}

export interface StructuredLogEnvelope {
	uid?: string;
	req_id?: string;
	entry?: string;
}

export type TailAnomalyKind = "oom_128mb" | "cpu_exceeded" | "exception";

export interface EntrypointSummary {
	entry: string;
	invocations: number;
	cpu_time_ms: number;
	wall_time_ms: number;
	ok_count: number;
	error_count: number;
	oom_count: number;
	cpu_exceeded_count: number;
	exception_count: number;
}

export interface TailAnomaly {
	at_ms: number;
	kind: TailAnomalyKind;
	entry: string;
	uid: string;
	req_id?: string;
	cf_ray?: string;
	outcome: string;
	cpu_ms: number;
	wall_ms: number;
	exception_name?: string;
}

export interface UserTailSummary {
	entrypoints: EntrypointSummary[];
	anomalies: TailAnomaly[];
}

export interface TailIngestBatch {
	version: 1;
	at_ms: number;
	tail_invocations: number;
	events_processed: number;
	entrypoints: EntrypointSummary[];
	anomalies: TailAnomaly[];
	by_uid: Record<string, UserTailSummary>;
}

export const TAIL_INGEST_URL = "http://internal/__internal/tail-ingest";
export const TAIL_INGEST_PATH = "/__internal/tail-ingest";
export const TAIL_SECRET_HEADER = "X-Pika-Tail-Secret";
export const TAIL_SELF_ENTRYPOINT = "pika-tail";

const MAX_ANOMALIES_PER_BATCH = 64;
const REQ_ID_RE = /^[A-Za-z0-9_-]{8,24}$/;
const ENTRY_RE = /^[A-Za-z0-9_.:/-]{1,64}$/;
const UID_RE = /^[A-Za-z0-9_.:@-]{1,64}$/;
const SAFE_IDENT_RE = /^[A-Za-z0-9_.:-]{1,48}$/;

function sanitizeUid(value: unknown, fallback: string): string {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (UID_RE.test(trimmed)) {
			return trimmed;
		}
	}
	return fallback;
}

function sanitizeReqId(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (REQ_ID_RE.test(trimmed)) {
			return trimmed;
		}
	}
	return undefined;
}

function sanitizeEntry(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (ENTRY_RE.test(trimmed)) {
			return trimmed;
		}
	}
	return undefined;
}

function sanitizeSafeIdent(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (SAFE_IDENT_RE.test(trimmed)) {
			return trimmed;
		}
	}
	return undefined;
}

function finiteNonNegative(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		return value;
	}
	return 0;
}

function parseEnvelopeCandidate(candidate: unknown): StructuredLogEnvelope | null {
	let obj: unknown = candidate;
	if (typeof candidate === "string") {
		const trimmed = candidate.trim();
		if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
			return null;
		}
		try {
			obj = JSON.parse(trimmed);
		} catch {
			return null;
		}
	}
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
		return null;
	}
	const record = obj as Record<string, unknown>;
	const uid = typeof record.uid === "string" ? record.uid : undefined;
	const req_id = typeof record.req_id === "string" ? record.req_id : undefined;
	const entry = typeof record.entry === "string" ? record.entry : undefined;
	if (uid === undefined && req_id === undefined && entry === undefined) {
		return null;
	}
	return { uid, req_id, entry };
}

/**
 * Extract the last pre-emitted structured `{ uid, req_id, entry }` log envelope
 * from a Cloudflare `TraceItem`'s log entries.
 */
export function extractLogEnvelope(item: TraceItem): StructuredLogEnvelope {
	const merged: StructuredLogEnvelope = {};
	const logs = Array.isArray(item.logs) ? item.logs : [];
	for (const log of logs) {
		const candidates = Array.isArray(log.message) ? log.message : [log.message];
		for (const candidate of candidates) {
			const parsed = parseEnvelopeCandidate(candidate);
			if (!parsed) continue;
			if (parsed.uid !== undefined) merged.uid = parsed.uid;
			if (parsed.req_id !== undefined) merged.req_id = parsed.req_id;
			if (parsed.entry !== undefined) merged.entry = parsed.entry;
		}
	}
	return merged;
}

function getHeaderCaseInsensitive(headers: Record<string, string> | undefined, target: string): string | undefined {
	if (!headers) return undefined;
	const lower = target.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) {
			return value;
		}
	}
	return undefined;
}

/**
 * Classify fatal Cloudflare trace outcomes per RFC-006 §3.1.3.
 */
export function classifyOutcome(item: TraceItem): TailAnomalyKind | null {
	switch (item.outcome) {
		case "exceededMemory":
			return "oom_128mb";
		case "exceededCpu":
			return "cpu_exceeded";
		case "exception":
			return "exception";
		default:
			return null;
	}
}

function resolveEntrypoint(item: TraceItem, envelope: StructuredLogEnvelope): string {
	const fromEnvelope = sanitizeEntry(envelope.entry);
	if (fromEnvelope) return fromEnvelope;

	const fromEntrypoint = sanitizeEntry(item.entrypoint);
	if (fromEntrypoint) return fromEntrypoint;

	if (item.event?.queue) {
		const queueTag = sanitizeEntry(`queue:${item.event.queue}`);
		if (queueTag) return queueTag;
	}

	if (item.event?.cron) {
		return "cron";
	}

	const fromScript = sanitizeEntry(item.scriptName);
	if (fromScript) return fromScript;

	return "worker";
}

function getOrCreateEntrySummary(map: Map<string, EntrypointSummary>, entry: string): EntrypointSummary {
	let summary = map.get(entry);
	if (!summary) {
		summary = {
			entry,
			invocations: 0,
			cpu_time_ms: 0,
			wall_time_ms: 0,
			ok_count: 0,
			error_count: 0,
			oom_count: 0,
			cpu_exceeded_count: 0,
			exception_count: 0,
		};
		map.set(entry, summary);
	}
	return summary;
}

/**
 * Detect TraceItems produced by `pika-tail` itself posting to `pika-edge`'s
 * `/__internal/tail-ingest` endpoint. Filtering these prevents an infinite
 * `pika-edge -> pika-tail -> POST /__internal/tail-ingest -> pika-tail` storm.
 */
export function isRecursiveTailEvent(item: TraceItem): boolean {
	if (item.scriptName === TAIL_SELF_ENTRYPOINT) {
		return true;
	}
	const req = item.event?.request;
	if (req) {
		if (getHeaderCaseInsensitive(req.headers, TAIL_SECRET_HEADER) !== undefined) {
			return true;
		}
		if (typeof req.url === "string" && req.url.length > 0) {
			try {
				const pathname = new URL(req.url).pathname.replace(/\/+$/, "");
				if (pathname === TAIL_INGEST_PATH || pathname.endsWith(TAIL_INGEST_PATH)) {
					return true;
				}
			} catch {
				if (req.url.includes(TAIL_INGEST_PATH)) {
					return true;
				}
			}
		}
	}
	const envelope = extractLogEnvelope(item);
	if (envelope.entry === TAIL_SELF_ENTRYPOINT || envelope.entry === "tail_ingest") {
		return true;
	}
	return false;
}

/**
 * Aggregate Cloudflare `TraceItem` events into a compact batched summary,
 * including `pika-tail`'s own invocation count.
 */
export function aggregateTraceEvents(events: readonly TraceItem[], defaultUid = "default", nowMs = Date.now()): TailIngestBatch {
	const filteredEvents = events.filter((item) => !isRecursiveTailEvent(item));
	const safeDefaultUid = sanitizeUid(defaultUid, "default");
	const globalEntries = new Map<string, EntrypointSummary>();
	const perUidEntries = new Map<string, Map<string, EntrypointSummary>>();
	const perUidAnomalies = new Map<string, TailAnomaly[]>();
	const globalAnomalies: TailAnomaly[] = [];

	// Account for this tail worker's own invocation so tail overhead is visible in telemetry.
	const selfGlobal = getOrCreateEntrySummary(globalEntries, TAIL_SELF_ENTRYPOINT);
	selfGlobal.invocations = 1;
	selfGlobal.ok_count = 1;

	const ensureUidBucket = (uid: string): { entries: Map<string, EntrypointSummary>; anomalies: TailAnomaly[] } => {
		let entries = perUidEntries.get(uid);
		if (!entries) {
			entries = new Map<string, EntrypointSummary>();
			perUidEntries.set(uid, entries);
		}
		let anomalies = perUidAnomalies.get(uid);
		if (!anomalies) {
			anomalies = [];
			perUidAnomalies.set(uid, anomalies);
		}
		return { entries, anomalies };
	};

	const defaultBucket = ensureUidBucket(safeDefaultUid);
	const selfUid = getOrCreateEntrySummary(defaultBucket.entries, TAIL_SELF_ENTRYPOINT);
	selfUid.invocations = 1;
	selfUid.ok_count = 1;

	for (const item of filteredEvents) {
		const envelope = extractLogEnvelope(item);
		const uid = sanitizeUid(envelope.uid, safeDefaultUid);
		const entry = resolveEntrypoint(item, envelope);
		const cpuMs = finiteNonNegative(item.cpuTime);
		const wallMs = finiteNonNegative(item.wallTime);
		const anomalyKind = classifyOutcome(item);
		const isOk = item.outcome === "ok";

		const applyStats = (target: EntrypointSummary): void => {
			target.invocations += 1;
			target.cpu_time_ms += cpuMs;
			target.wall_time_ms += wallMs;
			if (isOk) {
				target.ok_count += 1;
			} else {
				target.error_count += 1;
			}
			if (anomalyKind === "oom_128mb") {
				target.oom_count += 1;
			} else if (anomalyKind === "cpu_exceeded") {
				target.cpu_exceeded_count += 1;
			} else if (anomalyKind === "exception") {
				target.exception_count += 1;
			}
		};

		applyStats(getOrCreateEntrySummary(globalEntries, entry));
		const uidBucket = ensureUidBucket(uid);
		applyStats(getOrCreateEntrySummary(uidBucket.entries, entry));

		if (anomalyKind !== null && globalAnomalies.length < MAX_ANOMALIES_PER_BATCH) {
			const headers = item.event?.request?.headers;
			const reqId = sanitizeReqId(envelope.req_id) ?? sanitizeReqId(getHeaderCaseInsensitive(headers, "x-pika-req-id"));
			const cfRay = sanitizeSafeIdent(getHeaderCaseInsensitive(headers, "cf-ray"));
			const firstExc = Array.isArray(item.exceptions) && item.exceptions.length > 0 ? item.exceptions[0] : undefined;
			const excName = anomalyKind === "exception" ? sanitizeSafeIdent(firstExc?.name) : undefined;
			const atMs =
				typeof item.eventTimestamp === "number" && Number.isFinite(item.eventTimestamp) && item.eventTimestamp > 0
					? Math.trunc(item.eventTimestamp)
					: nowMs;

			const anomaly: TailAnomaly = {
				at_ms: atMs,
				kind: anomalyKind,
				entry,
				uid,
				outcome: item.outcome,
				cpu_ms: cpuMs,
				wall_ms: wallMs,
			};
			if (reqId) anomaly.req_id = reqId;
			if (cfRay) anomaly.cf_ray = cfRay;
			if (excName) anomaly.exception_name = excName;

			globalAnomalies.push(anomaly);
			uidBucket.anomalies.push(anomaly);
		}
	}

	const byUid: Record<string, UserTailSummary> = {};
	for (const [uid, entries] of perUidEntries.entries()) {
		byUid[uid] = {
			entrypoints: Array.from(entries.values()),
			anomalies: perUidAnomalies.get(uid) ?? [],
		};
	}

	return {
		version: 1,
		at_ms: nowMs,
		tail_invocations: 1,
		events_processed: filteredEvents.length,
		entrypoints: Array.from(globalEntries.values()),
		anomalies: globalAnomalies,
		by_uid: byUid,
	};
}

/**
 * Cloudflare Workers `tail(events, env)` entrypoint.
 *
 * Strictly zero logging and filters out `/__internal/tail-ingest` self-events
 * to prevent recursive tail invocations.
 */
export async function tail(events: TraceItem[], env: TailEnv): Promise<void> {
	if (!Array.isArray(events) || events.length === 0) {
		return;
	}
	const nonRecursive = events.filter((item) => !isRecursiveTailEvent(item));
	if (nonRecursive.length === 0) {
		return;
	}
	if (!env?.PIKA_EDGE || typeof env.PIKA_EDGE.fetch !== "function") {
		return;
	}
	const secret = typeof env.PIKA_TAIL_INGEST_SECRET === "string" ? env.PIKA_TAIL_INGEST_SECRET.trim() : "";
	if (!secret) {
		return;
	}

	const batch = aggregateTraceEvents(nonRecursive, env.PIKA_SINGLE_USER ?? "default");
	try {
		await env.PIKA_EDGE.fetch(TAIL_INGEST_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				[TAIL_SECRET_HEADER]: secret,
			},
			body: JSON.stringify(batch),
		});
	} catch {
		// Swallow transport errors without logging to preserve non-recursive guarantees.
	}
}

export default {
	tail,
};
