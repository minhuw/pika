/**
 * The pika nodes v1 wire contract (`docs/specs/NODE.md`): routing frames between nodes, browsers, and
 * the server; end-to-end channel bodies; inner messages; and the bridge socket. No imports, no I/O: the daemon,
 * the web UI, and tests share this file, and the bridge copies its socket subset.
 */

/** The end-to-end and inner protocol version (`hs1.v`, `welcome.protocolVersion`, bridge `hello`). */
export const PROTOCOL_VERSION = 1;
export const PROTOCOL_VERSIONS: readonly number[] = [1];

const KiB = 1024;
const MiB = 1024 * KiB;

export const LIMITS = {
	maxFrameBytes: 2 * MiB,
	maxRecordBytes: 1 * MiB,
	maxRecords: 2 ** 32,
	maxOutputChunkBytes: 64 * KiB,
	maxInputBytes: 64 * KiB,
	/** Scrollback is 1000 rows, oldest dropped to fit; full history is the raw log. */
	maxSnapshotBytes: 512 * KiB,
	/** Overflow drops the client's backlog and resyncs it with a snapshot; the PTY never pauses. */
	maxClientBacklogBytes: 1 * MiB,
	maxReadBytes: 512 * KiB,
	maxReadDirEntries: 5_000,
	/** `fs.list` / `git.status`: at most this many paths, whose UTF-8 bytes together stay under `maxListBytes` so the encrypted base64url WS frame stays under the 1 MiB server cap. */
	maxListEntries: 50_000,
	maxListBytes: 512 * KiB,
	/** `git.status`: at most this many entries, tracked changes before untracked files. */
	maxStatusEntries: 5_000,
	/** `checkouts.list` and `checkouts.changed`: at most this many checkouts, each with at most `maxWorktrees`. */
	maxCheckouts: 512,
	maxWorktrees: 256,
	/** `CheckoutSettings.setupScript`, in UTF-16 units. */
	maxSetupScript: 4_096,
	maxUploadBytes: 256 * MiB,
	maxUploadChunkBytes: 512 * KiB,
	maxWatchesPerChannel: 64,
	maxPendingEnrolments: 16,
	maxBridgeLineBytes: 1 * MiB,
	maxActivities: 128,
	maxActivityCount: 1_024,
	maxEnv: 64,
	maxArgv: 256,
	maxCols: 1_000,
	maxRows: 500,
	maxPathBytes: 4_096,
	maxHostWorkers: 32,
	maxAgents: 32,
	maxCatalogAgents: 512,
	maxEntryReadBytes: 512 * KiB,
	oversizedEntryThreshold: 256 * KiB,
	maxAgentPageLimit: 1_000,
	maxBrowserFrameBytes: 256 * KiB,
	maxDiagnosticsLogBytes: 64 * KiB,
	maxExitedAgents: 32,
	maxAgentRingEvents: 500,
	maxAgentRingBytes: 4 * MiB,
	maxAgentEventBytes: 768 * KiB,
	maxAgentCommandBytes: 512 * KiB,
	maxAgentImages: 16,
	maxAgentName: 120,
	maxAgentPendingRequests: 32,
	maxAgentInfoBytes: 32 * KiB,
	maxAvailableCommands: 256,
	maxBotMemoryBytes: 256 * KiB,
	maxBotWebhookBytes: 256 * KiB,
	maxBotAutomations: 128,
	maxBotPageLimit: 500,
	/** Shortest client fingerprint prefix `pika-node clients add` accepts, in hex characters. */
	minFingerprintPrefix: 20,
} as const;

/** Timings, mutable so tests can shorten them. */
export const timing = {
	heartbeatMs: 20_000,
	deadAfterMs: 45_000,
	helloTimeoutMs: 10_000,
	handshakeTimeoutMs: 10_000,
	pendingEnrolmentMs: 10 * 60_000,
	outputFlushMs: 16,
	watchCoalesceMs: 100,
	bridgeStatusMs: 100,
	uploadIdleMs: 60_000,
	foregroundPollMs: 2_000,
	agentExitedTtlMs: 60 * 60_000,
	agentStopGraceMs: 5_000,
	agentStartupTimeoutMs: 15_000,
	agentCommandTimeoutMs: 15_000,
};

// ---------------------------------------------------------------------------------------------------------------
// Codes & constants

export const CHANNEL_CLOSE_CODES = [
	"closed", "node_offline", "client_gone", "unknown_node", "too_many_channels", "handshake_timeout",
	"handshake_failed", "unsupported_version", "client_not_allowed", "client_removed", "node_key_changed",
	"replay", "out_of_order", "decrypt_failed", "rekey_required", "too_large", "protocol_error",
] as const;
export type ChannelCloseCode = typeof CHANNEL_CLOSE_CODES[number];

export const ERROR_CODES = [
	"invalid", "unsupported", "not_found", "exists", "conflict", "too_large", "permission_denied", "forbidden",
	"is_a_directory", "not_a_directory", "outside_roots", "exited", "busy", "busy_queued", "origin_unavailable",
	"limit", "io",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

/**
 * What a daemon offers, in `welcome.capabilities`. Past `terminal`, `files`, and `status`, each names requests, notices,
 * or fields a client may use only when listed (an older daemon answers `unsupported`, or drops a notice): `checkouts`
 * (`checkouts.list`, `checkout.*`, `worktree.*`, `checkouts.changed`, `term.placed`, `TerminalInfo.checkoutId` and
 * `worktreePath`), `term.rename`, `pane.unread`, `term.restart` (`term.restart`, `term.removed.replacedBy`), `agent`,
 * `models`, `browser`, `rtc`, `diagnostics`, `upgrade`, `conversation` (`conversation.spawn`,
 * `conversation.updateTools`, `AgentInfo.kind === "conversation"`, and `AgentInfo.conversationTools`),
 * `agent.telemetry` (`AgentInfo.telemetry` live HUD snapshot and tool execution `durationMs`),
 * `agent.service_tier` (`AgentInfo.serviceTier`, `agent.set_service_tier`, and `serviceTier` on spawn/model commands),
 * `agent.fast_spawn` (1-RTT `clientNonce`, `autoAttach`, deprecated `selfdrive`, `initialPrompt`, `deferHydration` on
 * `agent.spawn`/`conversation.spawn`, `clientNonce` on `agent.created`, and `availableCommands` on `agent.status`),
 * `agent.prewarm` (silent headroom-guarded typing pre-warm RPC `agent.prewarm`),
 * `agent.atomic_config` (optional `thinking` on `AgentCommand.set_model`), and
 * `bot` (Pika Bots: `bot.*` RPCs, `bot.updated`/`bot.run.updated`/`bot.need.updated` events,
 * `AgentInfo.kind === "bot"`, `AgentInfo.botId`, `AgentInfo.botPermissionMode`, and `AgentInfo.botTriggerKind`;
 * `docs/specs/BOTS.md`).
 */
export const CAPABILITIES = [
	"terminal", "files", "status", "checkouts", "term.rename", "pane.unread", "term.restart",
	"agent", "models", "browser", "rtc", "diagnostics", "upgrade", "conversation",
	"agent.telemetry", "agent.service_tier",
	"agent.fast_spawn", "agent.prewarm", "agent.atomic_config", "bot",
] as const;
export type Capability = typeof CAPABILITIES[number];

/** `TerminalInfo.role` of a setup script's terminal. */
export const SETUP_ROLE = "setup";
/** Environment of a `worktree.create` setup terminal. */
export const SETUP_ENV = { worktree: "PIKA_WORKTREE_PATH", checkout: "PIKA_CHECKOUT_PATH", branch: "PIKA_WORKTREE_BRANCH" } as const;
export const SERVICE_TIERS = ["standard", "fast", "flex"] as const;
export const AGENT_KINDS = ["agent", "conversation", "bot"] as const;
export const BOT_PERMISSION_MODES = ["read-only", "propose-only", "full-access"] as const;
export const BOT_TRIGGER_KINDS = [
	"chat", "cron", "interval", "once", "webhook", "chatroom", "look_around", "memory_upkeep",
] as const;
export const BOT_RUN_TRIGGER_KINDS = ["cron", "interval", "once", "look_around", "memory_upkeep"] as const;
export const BOT_RUN_STATUSES = ["queued", "running", "succeeded", "failed", "stopped"] as const;
export const BOT_NEED_KINDS = ["approval", "proposal", "suggestion", "question"] as const;
export const BOT_NEED_STATUSES = ["open", "resolved", "dismissed"] as const;
export const BOT_NEED_RESOLUTION_STATUSES = ["resolved", "dismissed"] as const;
export const BOT_WEBHOOK_PROVIDERS = ["generic", "github"] as const;
export const BOT_WEBHOOK_DELIVERY_STATUSES = ["buffered", "dispatched", "acked", "expired", "rejected"] as const;
export const STOP_TASK_KINDS = ["subagent", "herder_launch", "herder_run", "council", "worker"] as const;
export const ORCHESTRATION_CARD_STATUSES = ["todo", "doing", "blocked", "done", "failed", "dropped"] as const;
export const ORCHESTRATION_WORKER_KINDS = ["agent", "swarm", "herder", "council"] as const;
export const ORCHESTRATION_WORKER_STATUSES = ["queued", "running", "waiting", "blocked", "done", "failed", "stopped"] as const;
export const ORCHESTRATION_WORKTREE_STATUSES = ["active", "merged", "conflict", "kept", "cleaned"] as const;
export const ORCHESTRATION_HERDER_STOP_SCOPES = ["launch", "run"] as const;
export const ORCHESTRATION_COMMAND_ACTIONS = [
	"set_swarm", "set_selfdrive", "board_clear", "worker_steer", "worker_stop", "herder_stop", "council_stop",
] as const;
/** The longest name a user may give a terminal or a checkout, in UTF-16 units. */
export const TERMINAL_LABEL = 120;
export const CHECKOUT_NAME = 120;
export const SOCKET_ENV = "PIKA_NODE_SOCKET";
export const PANE_ENV = "PIKA_NODE_PANE_ID";
export const PROGRAM_STATUS_ENV = "PI_PROGRAM_STATUS";

// ---------------------------------------------------------------------------------------------------------------
// Schema combinator DSL (single source of truth for exported TS types + runtime validators)

type Check = (value: unknown) => boolean;
type Simplify<T> = T extends unknown ? { [K in keyof T]: T[K] } & {} : never;
type Schema<T = unknown> = { readonly _t?: T; readonly check: Check; readonly optional?: false };
type OptSchema<T = unknown> = { readonly _t?: T; readonly check: Check; readonly optional: true };
type FieldSchema = Schema<any> | OptSchema<any>;
type Shape = Record<string, FieldSchema>;
type ParseFields = (value: unknown, into?: Record<string, unknown>) => Record<string, unknown> | undefined;
type ObjSchema<T = Record<string, unknown>, S extends Shape = Shape> = Schema<T> & { readonly shape: S; readonly parseFields: ParseFields };
type Infer<S> = S extends { readonly _t?: infer T } ? T : never;
type RequiredKeys<S extends Shape> = { [K in keyof S]: S[K] extends OptSchema<any> ? never : K }[keyof S];
type OptionalKeys<S extends Shape> = { [K in keyof S]: S[K] extends OptSchema<any> ? K : never }[keyof S];
type InferShape<S extends Shape> = Simplify<{ [K in RequiredKeys<S>]: Infer<S[K]> } & { [K in OptionalKeys<S>]?: Infer<S[K]> }>;
type Tagged<Tag extends string, K extends string, V> = Simplify<{ [P in Tag]: K } & Infer<V>>;
type TaggedUnion<M extends Record<string, Schema<any>>, Tag extends string = "type"> = {
	[K in keyof M & string]: Tagged<Tag, K, M[K]>;
}[keyof M & string];

/** An own data property, never an accessor. */
export function data(value: unknown, key: string): unknown {
	if (!value || typeof value !== "object") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && "value" in descriptor ? descriptor.value : undefined;
}
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** UTF-8 length of a string without encoding it; lone surrogates count as U+FFFD (3 bytes). */
export function utf8Length(text: string): number {
	let length = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) length += 1;
		else if (code < 0x800) length += 2;
		else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { length += 4; i++; }
		else length += 3;
	}
	return length;
}

function parseShape(shape: Shape, value: unknown, into: Record<string, unknown> = {}): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	for (const key of Object.keys(shape)) {
		const fieldSchema = shape[key]!;
		const field = data(value, key);
		if (field === undefined) {
			if (fieldSchema.optional) continue;
			return undefined;
		}
		if (!fieldSchema.check(field)) return undefined;
		into[key] = field;
	}
	return into;
}

const makeSchema = <T>(check: Check): Schema<T> => ({ check });

function makeObj<S extends Shape, T = InferShape<S>>(
	shape: S,
	opts?: { exact?: boolean; refine?: (parsed: T) => boolean; rawCheck?: Check },
): ObjSchema<T, S> {
	const parseFields: ParseFields = (value, into = {}) => {
		if (!isRecord(value)) return undefined;
		if (opts?.rawCheck && !opts.rawCheck(value)) return undefined;
		if (opts?.exact && !Object.keys(value).every(key => Object.hasOwn(shape, key) || Object.hasOwn(into, key))) return undefined;
		const parsed = parseShape(shape, value, into);
		if (!parsed) return undefined;
		if (opts?.refine && !opts.refine(parsed as T)) return undefined;
		return parsed;
	};
	return { shape, parseFields, check: value => parseFields(value) !== undefined };
}

const s = {
	str: (check: Check = v => typeof v === "string"): Schema<string> => makeSchema(check),
	num: (check: Check): Schema<number> => makeSchema(check),
	bool: makeSchema<boolean>(v => typeof v === "boolean"),
	rec: (): Schema<Record<string, unknown>> => makeSchema(isRecord),
	record: (check: Check): Schema<Record<string, string>> => makeSchema(check),
	lit: <const T extends readonly (string | number | boolean)[]>(...values: T): Schema<T[number]> =>
		makeSchema(v => (values as readonly unknown[]).includes(v)),
	opt: <T>(schema: Schema<T>): OptSchema<T> => ({ check: schema.check, optional: true }),
	nullable: <T>(schema: Schema<T>): Schema<T | null> => makeSchema(v => v === null || schema.check(v)),
	arr: <T>(item: Schema<T>, max: number, min = 0): Schema<T[]> =>
		makeSchema(v => Array.isArray(v) && v.length >= min && v.length <= max && v.every(item.check)),
	union: <T extends readonly Schema<any>[]>(...members: T): Schema<Infer<T[number]>> =>
		makeSchema(v => members.some(m => m.check(v))),
	obj: <S extends Shape>(shape: S, opts?: { refine?: (parsed: InferShape<S>) => boolean; rawCheck?: Check }): ObjSchema<InferShape<S>, S> =>
		makeObj(shape, opts),
	exact: <S extends Shape>(shape: S, opts?: { refine?: (parsed: InferShape<S>) => boolean }): ObjSchema<InferShape<S>, S> =>
		makeObj(shape, { exact: true, ...opts }),
	openObj: <S extends Shape>(shape: S): ObjSchema<Record<string, unknown> & InferShape<S>, S> =>
		makeObj<S, Record<string, unknown> & InferShape<S>>(shape),
	empty: makeObj<Record<never, never>, Record<never, never>>({}),
	disc: <Tag extends string, M extends Record<string, Schema<any> & { readonly parseFields: ParseFields }>, F extends Schema<any> = Schema<never>>(
		tag: Tag,
		variants: M,
		fallback?: F,
	): Schema<TaggedUnion<M, Tag> | Infer<F>> & { readonly parseFields: ParseFields } => {
		const parseFields: ParseFields = (value, into = {}) => {
			const k = data(value, tag);
			if (typeof k === "string" && Object.hasOwn(variants, k)) return variants[k]!.parseFields(value, { ...into, [tag]: k });
			return undefined;
		};
		return {
			parseFields,
			check: value => {
				const k = data(value, tag);
				if (typeof k === "string" && Object.hasOwn(variants, k)) return variants[k]!.parseFields(value, { [tag]: k }) !== undefined;
				return fallback ? fallback.check(value) : false;
			},
		};
	},
	as: <U>(schema: Schema<any>): Schema<U> => schema,
	guard: <T>(schema: Schema<T>): ((value: unknown) => value is T) => schema.check as (value: unknown) => value is T,
};

/** A frame of a known type, an unknown type (ignored), or an invalid known one; `id` lets a node answer a request. */
export type Parsed<T> =
	| { ok: true; message: T }
	| { ok: false; reason: "unknown" | "invalid"; type?: string; id?: string };

function parser<T>(variants: Record<string, { readonly parseFields: ParseFields }>, tag = "type"): (value: unknown) => Parsed<T> {
	return value => {
		const type = data(value, tag);
		const rawId = data(value, "id");
		const reqId = typeof rawId === "string" && REQUEST_ID.test(rawId) ? rawId : undefined;
		if (typeof type !== "string" || !Object.hasOwn(variants, type)) {
			return { ok: false, reason: "unknown", ...(typeof type === "string" ? { type } : {}), ...(reqId ? { id: reqId } : {}) };
		}
		const message = variants[type]!.parseFields(value, { [tag]: type });
		if (!message) return { ok: false, reason: "invalid", type, ...(reqId ? { id: reqId } : {}) };
		return { ok: true, message: message as T };
	};
}

const withId = (schema: ObjSchema<any, any>): { readonly parseFields: ParseFields } => ({
	parseFields: (value, into = {}) => {
		if (!isRecord(value)) return undefined;
		const reqId = data(value, "id");
		if (reqId === undefined || !requestId.check(reqId)) return undefined;
		into.id = reqId;
		return schema.parseFields(value, into);
	},
});

// ---------------------------------------------------------------------------------------------------------------
// Leaf field validators

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SOURCE = /^[A-Za-z0-9_.-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const B64URL = /^[A-Za-z0-9_-]*$/;
const B64_ANY = /^[A-Za-z0-9+/_-]*={0,2}$/;
const DTLS_COLON_SHA256 = /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){31}$/;
const DTLS_HEX_SHA256 = /^[0-9a-fA-F]{64}$/;
const CHECKOUT_ID = /^[0-9a-f]{32}$/;
const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const AGENT_IDENT = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const AGENT_MODEL_ID = /^[A-Za-z0-9~@][A-Za-z0-9._:/@~+-]{0,255}$/;
const SLASH_COMMAND_NAME = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/;
const BROWSER_TAG = /^[a-z][a-z0-9:._-]{0,63}$/;
const BOT_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ISO_TIMESTAMP = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const str = (maxBytes: number) => s.str(v => typeof v === "string" && (v.length <= maxBytes / 3 || utf8Length(v) <= maxBytes));
const anyStr = s.str();
/** Nonblank single-line text of at most `max` UTF-16 units. */
const label = (max: number) => s.str(v => typeof v === "string" && v.trim().length > 0 && v.length <= max && !CONTROL.test(v));
/** Single-line text (may be empty) of at most `max` UTF-16 units with no control characters. */
const singleLineStr = (max: number) => s.str(v => typeof v === "string" && v.length <= max && !CONTROL.test(v));
const regexStr = (re: RegExp) => s.str(v => typeof v === "string" && re.test(v));
const id = regexStr(ID);
const requestId = regexStr(REQUEST_ID);
const safeId = s.str(v => typeof v === "string" && SAFE_ID.test(v) && !v.includes(".."));
export const isSafeId = s.guard(safeId);
const botSlug = regexStr(BOT_SLUG);
export const isBotSlug = s.guard(botSlug);
const isoTime = s.str(v => typeof v === "string" && ISO_TIMESTAMP.test(v) && !Number.isNaN(Date.parse(v)));
export const isIsoTimestamp = s.guard(isoTime);
const int = (min: number, max = Number.MAX_SAFE_INTEGER) => s.num(v => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max);
const finiteNum = s.num(v => typeof v === "number" && Number.isFinite(v));
const nonNegNum = s.num(v => typeof v === "number" && Number.isFinite(v) && v >= 0);
const unitRatio = s.num(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1);
const time = int(0);
const hex64 = regexStr(HEX64);
const absPath = s.str(v => typeof v === "string" && v.startsWith("/") && !v.includes("\0") && str(LIMITS.maxPathBytes).check(v));
export const isAbsolutePath: Check = absPath.check;
/** A file name: no slash, not `.` or `..`. */
const baseName = s.str(v => label(255).check(v) && !(v as string).includes("/") && v !== "." && v !== "..");
/** Unpadded base64url or standard/URL-safe base64 (optionally padded) whose decoded length lies in [min, max] bytes. */
const b64Bytes = (min: number, max: number, re: RegExp, allowPad = false) => s.str(v => {
	if (typeof v !== "string" || !re.test(v)) return false;
	const trimmed = allowPad ? v.replace(/=+$/, "") : v;
	if (trimmed.length % 4 === 1) return false;
	const bytes = Math.floor(trimmed.length * 3 / 4);
	return bytes >= min && bytes <= max;
});
const b64url = (min: number, max: number) => b64Bytes(min, max, B64URL);
const b64Any = (min: number, max: number) => b64Bytes(min, max, B64_ANY, true);
const dtlsSha256 = s.str(v => typeof v === "string" && (DTLS_COLON_SHA256.test(v) || DTLS_HEX_SHA256.test(v)));
const normalizeSha256 = (value: string): string | undefined =>
	DTLS_COLON_SHA256.test(value) ? value.replace(/:/g, "").toLowerCase()
		: DTLS_HEX_SHA256.test(value) ? value.toLowerCase() : undefined;

/**
 * RFC-005 §3.1.2 single-fingerprint SDP check: requires at least one `a=fingerprint:` attribute and ensures
 * every session- and media-level `a=fingerprint:` attribute uses `sha-256` matching `expectedSha256`.
 */
export function verifySdpSingleFingerprint(sdp: string, expectedSha256: string): boolean {
	const expected = normalizeSha256(expectedSha256);
	if (!expected || typeof sdp !== "string" || sdp.length === 0) return false;
	let count = 0;
	for (const rawLine of sdp.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.toLowerCase().startsWith("a=fingerprint:")) continue;
		const match = /^a=fingerprint:(\S+)\s+(\S+)$/i.exec(line);
		if (!match || match[1]!.toLowerCase() !== "sha-256" || !DTLS_COLON_SHA256.test(match[2]!)) return false;
		if (match[2]!.replace(/:/g, "").toLowerCase() !== expected) return false;
		count++;
	}
	return count > 0;
}

const checkoutIdSchema = regexStr(CHECKOUT_ID);
const checkoutNameSchema = label(CHECKOUT_NAME);
export const isCheckoutId: Check = checkoutIdSchema.check;
export const isCheckoutName: Check = checkoutNameSchema.check;
/** Text from the node's disk (folder and branch names), shown sanitized: nonempty, at most `max` UTF-16 units. */
const text = (max: number) => s.str(v => typeof v === "string" && v.length > 0 && v.length <= max);
/** A shell command: nonblank, may span lines, no control characters but newline and tab. */
const script = s.str(v => typeof v === "string" && v.trim().length > 0 && v.length <= LIMITS.maxSetupScript && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(v));
const repositoryUrl = s.str(v => typeof v === "string" && /^https?:\/\/[^/\s]+\/\S/.test(v) && str(2_048).check(v));
const cols = int(1, LIMITS.maxCols);
const rows = int(1, LIMITS.maxRows);
const env = s.record(v => isRecord(v) && Object.keys(v).length <= LIMITS.maxEnv
	&& Object.keys(v).every(k => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) && str(32 * KiB).check(data(v, k)) && !String(data(v, k)).includes("\0")));
const agentIdent = regexStr(AGENT_IDENT);
const agentModelId = s.str(v => typeof v === "string" && AGENT_MODEL_ID.test(v) && !v.includes(".."));
export const isAgentModelId = s.guard(agentModelId);
const nonEmptyBounded = (maxBytes: number) => s.str(v => typeof v === "string" && v.length > 0 && str(maxBytes).check(v));
const nonBlankString = (maxBytes: number) => s.str(v => typeof v === "string" && v.trim().length > 0 && str(maxBytes).check(v));
const projectKey = s.str(v => label(2_048).check(v) && !/\s/.test(v as string));
const httpUrl = s.str(v => typeof v === "string" && /^https?:\/\/[^/\s]+/.test(v) && str(2_048).check(v) && !CONTROL.test(v));
const webhookIngestUrl = s.str(v =>
	typeof v === "string" && str(2_048).check(v) && !CONTROL.test(v)
	&& (httpUrl.check(v) || (v.startsWith("/") && !/\s/.test(v))),
);
const webhookHeaders = s.record(v => isRecord(v) && Object.keys(v).length <= 64
	&& Object.keys(v).every(k => /^[A-Za-z0-9_-]{1,128}$/.test(k) && str(4 * KiB).check(data(v, k))));
const safeBranch = s.str(v => label(255).check(v) && !(v as string).startsWith("-"));
export const isSafeBranch = s.guard(safeBranch);
const slashCommandName = regexStr(SLASH_COMMAND_NAME);
const browserTagName = regexStr(BROWSER_TAG);
const browserClassName = s.str(v => label(128).check(v) && !/\s/.test(v as string));
const rtcUrl = s.str(v => typeof v === "string" && /^(?:stuns?|turns?):[^\s]+$/i.test(v) && str(2_048).check(v) && !CONTROL.test(v));
const spki = b64url(64, 200);
const anyObj = s.rec();
const exitCode = s.nullable(int(-(2 ** 31), 2 ** 31));
const exitSignal = s.nullable(label(32));
const exitStatus = s.obj({ code: exitCode, signal: exitSignal });

/**
 * Validates a `checkout.clone` URL (RFC-004 §3.3.3): allows `https://` (no embedded userinfo), `ssh://`
 * (no embedded password), or SCP-style `[user@]host:path` (no `:` in user); rejects leading `-`, `ext::`,
 * `file://`, whitespace, and control characters.
 */
export const isCloneUrl: Check = value => {
	if (typeof value !== "string" || value.length === 0 || !str(2_048).check(value)) return false;
	if (CONTROL.test(value) || /\s/.test(value) || value.startsWith("-")) return false;
	const lower = value.toLowerCase();
	if (lower.startsWith("ext::") || lower.startsWith("file://")) return false;
	if (lower.startsWith("https://") || lower.startsWith("ssh://")) {
		try {
			const parsed = new URL(value);
			const isHttps = lower.startsWith("https://");
			if (parsed.protocol !== (isHttps ? "https:" : "ssh:") || !parsed.hostname) return false;
			if (parsed.password !== "" || (isHttps ? parsed.username !== "" : parsed.username.includes(":"))) return false;
			return parsed.pathname.length > 1;
		} catch { return false; }
	}
	const scp = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]+):([^\s:@]+)$/.exec(value);
	if (!scp) return false;
	const [, user, host, repoPath] = scp;
	if (user?.startsWith("-")) return false;
	if (!host || host.startsWith("-") || host.startsWith(".") || (!user && !host.includes("."))) return false;
	return Boolean(repoPath && !repoPath.startsWith("-") && !repoPath.startsWith("//"));
};
const cloneUrl = s.str(isCloneUrl);

// ---------------------------------------------------------------------------------------------------------------
// 1–2. Routing frames (node ↔ server, client ↔ server)

/** Outer WS transport version (`?v=2` client-initiated ping); decoupled from inner E2E `PROTOCOL_VERSION = 1`. */
const transportVersion = s.lit(1, 2);
export type TransportVersion = Infer<typeof transportVersion>;
/** A channel body as the server sees it: an object it forwards without reading. */
export type Body = Record<string, unknown>;

const limitsSchema = s.obj({ heartbeatSeconds: int(1), maxFrameBytes: int(1), maxChannels: int(1) });
export type Limits = Infer<typeof limitsSchema>;

const routeFrameSchema = s.obj({ channel: id, body: anyObj });
const routeCloseSchema = s.obj({ channel: id, code: label(64), reason: s.opt(label(200)) });
const pingSchema = s.obj({ at: time });
const nodeHelloSchema = s.obj({ host: label(255), version: label(64), protocolVersions: s.arr(int(1), 16, 1), publicKey: spki });
const nodeWelcomeSchema = s.obj({ node: id, nodeName: label(64), serverVersion: label(64), limits: limitsSchema, transportVersion: s.opt(transportVersion) });
const routeOpenSchema = s.obj({ channel: id, client: s.obj({ session: label(64), userAgent: s.opt(label(512)), ip: s.opt(label(64)) }) });
const nodeInfoSchema = s.obj({
	id, name: label(64), host: s.opt(label(255)), online: s.bool, version: s.opt(label(64)),
	publicKey: s.opt(spki), connectedAt: s.opt(time), lastSeenAt: s.opt(time),
});
const clientWelcomeSchema = s.obj({ serverVersion: label(64), limits: limitsSchema, transportVersion: s.opt(transportVersion) });
const nodesFrameSchema = s.obj({ items: s.arr(nodeInfoSchema, 1_000) });
const clientOpenSchema = s.obj({ ref: requestId, node: id });
const openedSchema = s.obj({ ref: requestId, channel: id, node: id });
const refusedSchema = s.obj({ ref: requestId, code: s.lit("unknown_node", "node_offline", "too_many_channels") });

export type RouteFrame = Tagged<"type", "frame", typeof routeFrameSchema>;
export type RouteClose = Tagged<"type", "close", typeof routeCloseSchema>;
export type Ping = Tagged<"type", "ping", typeof pingSchema>;
/** Outer WS v2 client/node-initiated constant ping (`{"type":"ping"}`) matched by DO WebSocket auto-response. */
export type ClientPing = Tagged<"type", "ping", typeof s.empty>;
export type Pong = Tagged<"type", "pong", typeof s.empty>;
export type NodeHello = Tagged<"type", "hello", typeof nodeHelloSchema>;
export type NodeWelcome = Tagged<"type", "welcome", typeof nodeWelcomeSchema>;
export type RouteOpen = Tagged<"type", "open", typeof routeOpenSchema>;
export type NodeInfo = Infer<typeof nodeInfoSchema>;
export type ClientWelcome = Tagged<"type", "welcome", typeof clientWelcomeSchema>;
export type NodesFrame = Tagged<"type", "nodes", typeof nodesFrameSchema>;
export type ClientOpen = Tagged<"type", "open", typeof clientOpenSchema>;
export type Opened = Tagged<"type", "opened", typeof openedSchema>;
export type Refused = Tagged<"type", "refused", typeof refusedSchema>;

const nodeToServerSchemas = { hello: nodeHelloSchema, frame: routeFrameSchema, close: routeCloseSchema, ping: s.empty, pong: s.empty };
const serverToNodeSchemas = { welcome: nodeWelcomeSchema, open: routeOpenSchema, frame: routeFrameSchema, close: routeCloseSchema, ping: pingSchema, pong: s.empty };
const clientToServerSchemas = { open: clientOpenSchema, frame: routeFrameSchema, close: routeCloseSchema, ping: s.empty, pong: s.empty };
const serverToClientSchemas = { welcome: clientWelcomeSchema, nodes: nodesFrameSchema, opened: openedSchema, refused: refusedSchema, frame: routeFrameSchema, close: routeCloseSchema, ping: pingSchema, pong: s.empty };

export type NodeToServer = TaggedUnion<typeof nodeToServerSchemas>;
export type ServerToNode = TaggedUnion<typeof serverToNodeSchemas>;
export type ClientToServer = TaggedUnion<typeof clientToServerSchemas>;
export type ServerToClient = TaggedUnion<typeof serverToClientSchemas>;

export const parseNodeToServer = parser<NodeToServer>(nodeToServerSchemas);
export const parseServerToNode = parser<ServerToNode>(serverToNodeSchemas);
export const parseClientToServer = parser<ClientToServer>(clientToServerSchemas);
export const parseServerToClient = parser<ServerToClient>(serverToClientSchemas);

// ---------------------------------------------------------------------------------------------------------------
// 3. End-to-end channel bodies & client keys

const P256_RAW = 65;
const SIGNATURE = 64;
const channelBodySchemas = {
	hs1: s.obj({ v: int(1), clientKey: spki, eph: b64url(P256_RAW, P256_RAW), label: s.opt(label(64)) }),
	hs2: s.obj({ v: int(1), nodeKey: spki, eph: b64url(P256_RAW, P256_RAW), sig: b64url(SIGNATURE, SIGNATURE) }),
	hs3: s.obj({ sig: b64url(SIGNATURE, SIGNATURE) }),
	hs_error: s.obj({ code: label(64), fingerprint: s.opt(hex64) }),
	// The ciphertext is the plaintext plus a 16-byte tag.
	rec: s.obj({ n: int(0, LIMITS.maxRecords - 1), ct: b64url(16, LIMITS.maxRecordBytes + 16) }),
};
export type Hs1 = Tagged<"t", "hs1", typeof channelBodySchemas.hs1>;
export type Hs2 = Tagged<"t", "hs2", typeof channelBodySchemas.hs2>;
export type Hs3 = Tagged<"t", "hs3", typeof channelBodySchemas.hs3>;
export type HsError = Tagged<"t", "hs_error", typeof channelBodySchemas.hs_error>;
export type Rec = Tagged<"t", "rec", typeof channelBodySchemas.rec>;
export type ChannelBody = TaggedUnion<typeof channelBodySchemas, "t">;
export const parseChannelBody = parser<ChannelBody>(channelBodySchemas, "t");

const clientRole = s.lit("admin", "member");
export type ClientRole = Infer<typeof clientRole>;
/** `clients.json` and `pending.json` on a node. */
export interface ClientKey { fingerprint: string; publicKey: string; label: string; addedAt: number; role?: ClientRole }
export interface ClientsFile { version: 1; clients: ClientKey[] }
export interface PendingClient { fingerprint: string; publicKey: string; label: string; at: number }

// ---------------------------------------------------------------------------------------------------------------
// 4. Inner domain schemas & types

const paneState = s.lit("idle", "busy", "waiting");
export type PaneState = Infer<typeof paneState>;
const programState = s.lit("idle", "working", "blocked", "done", "error");
export type ProgramState = Infer<typeof programState>;

const activitySchema = s.obj({
	source: regexStr(SOURCE), id: label(160), label: label(240),
	kind: s.opt(s.lit("agent", "workflow", "step")), state: s.opt(s.lit("running", "waiting")),
	startedAt: s.opt(time), model: s.opt(label(240)),
	progress: s.opt(s.obj({ completed: int(0), total: int(1) }, { refine: p => p.completed <= p.total })),
});
export type Activity = Infer<typeof activitySchema>;

const paneSessionSchema = s.obj({ id: label(160), name: s.opt(label(240)), cwd: absPath, file: s.opt(absPath) });
export type PaneSession = Infer<typeof paneSessionSchema>;

const bridgeStatusSchema = s.obj(
	{
		state: paneState, activities: s.arr(activitySchema, LIMITS.maxActivities),
		activityCount: int(0, LIMITS.maxActivityCount), session: s.opt(paneSessionSchema), model: s.opt(label(240)), updatedAt: time,
	},
	{ refine: st => new Set(st.activities.map(r => `${r.source}:${r.id}`)).size === st.activities.length && st.activityCount >= st.activities.length },
);
export type BridgeStatus = Infer<typeof bridgeStatusSchema>;
export const isBridgeStatus: Check = bridgeStatusSchema.check;

const programStatusSchema = s.obj({
	state: programState, app: label(64), kind: s.opt(s.lit("question", "permission", "auth")), message: s.opt(label(240)), at: time,
});
export type ProgramStatus = Infer<typeof programStatusSchema>;

const paneViewSchema = s.obj({
	state: paneState, program: s.opt(programStatusSchema), bridge: s.opt(bridgeStatusSchema), bridgeConnected: s.bool, unread: s.bool,
});
export type PaneView = Infer<typeof paneViewSchema>;

const snapshotSchema = s.obj({ data: str(LIMITS.maxSnapshotBytes), cols, rows, outputSequence: int(0) });
export type Snapshot = Infer<typeof snapshotSchema>;

const terminalInfoSchema = s.obj({
	terminalId: id, title: str(4 * KiB), cwd: absPath, cols, rows, pid: int(0), createdAt: time,
	argv: s.arr(anyStr, LIMITS.maxArgv + 2, 1), exited: s.opt(exitStatus), status: s.opt(paneViewSchema),
	label: s.opt(label(TERMINAL_LABEL)), checkoutId: s.opt(checkoutIdSchema), worktreePath: s.opt(absPath), role: s.opt(label(32)),
});
export type TerminalInfo = Infer<typeof terminalInfoSchema>;

const statSchema = s.obj({ size: time, mtimeMs: time, hash: s.opt(hex64) });
export type Stat = Infer<typeof statSchema>;
export interface DirEntry { name: string; kind: "file" | "dir" | "symlink" | "other"; size: number; mtimeMs: number }

/** Per-checkout settings (`checkout.update`), kept in `config.json` by checkout id. */
const checkoutSettingsSchema = s.exact({ worktreeLocation: s.opt(absPath), worktreeBase: s.opt(label(255)), setupScript: s.opt(script) });
export type CheckoutSettings = Infer<typeof checkoutSettingsSchema>;
export const isCheckoutSettings: Check = checkoutSettingsSchema.check;

/** One entry of `git worktree list --porcelain -z`, in git's order (the main worktree first). */
const worktreeSchema = s.obj({
	path: absPath, branch: s.opt(text(1_024)), head: s.opt(regexStr(COMMIT)),
	isMain: s.bool, prunable: s.bool, locked: s.bool, detached: s.bool,
});
export type Worktree = Infer<typeof worktreeSchema>;
export const isWorktree: Check = worktreeSchema.check;

/** One copy of a repository on the node (by git common dir), or a plain folder. */
const checkoutSchema = s.obj(
	{
		id: checkoutIdSchema, kind: s.lit("git", "folder"), path: absPath, commonDir: s.opt(absPath), repository: s.opt(repositoryUrl),
		project: text(1_024), name: text(1_024), named: s.opt(s.lit(true)), source: s.lit("configured", "discovered", "terminal"),
		settings: checkoutSettingsSchema, worktrees: s.arr(worktreeSchema, LIMITS.maxWorktrees), truncated: s.opt(s.lit(true)),
	},
	{ refine: c => c.kind === "git" ? c.commonDir !== undefined : c.commonDir === undefined && c.repository === undefined && c.worktrees.length === 0 },
);
export type Checkout = Infer<typeof checkoutSchema>;
export const isCheckout: Check = checkoutSchema.check;

export interface BranchRemoval { name: string; deleted: boolean; message?: string }
const expectedSchema = s.union(s.obj({ hash: hex64 }), s.obj({ mtimeMs: time, size: time }), s.obj({ absent: s.lit(true) }));
export type Expected = Infer<typeof expectedSchema>;
const encodingSchema = s.lit("utf8", "base64");
export type Encoding = Infer<typeof encodingSchema>;
const gitRefSchema = s.lit("HEAD", "index");
export type GitRef = Infer<typeof gitRefSchema>;
const signalSchema = s.lit("SIGTERM", "SIGHUP", "SIGINT", "SIGKILL");
export type Signal = Infer<typeof signalSchema>;

export interface GitStatusEntry { path: string; x: string; y: string; from?: string; conflict?: true; submodule?: true; indexHash?: string }
export interface GitStatus { top: string; branch?: string; entries: GitStatusEntry[]; truncated: boolean }

// Agent & conversation domain schemas
const agentRunState = s.lit("idle", "running", "waiting_input", "waiting_approval", "interrupted", "hibernated", "queued");
export type AgentRunState = Infer<typeof agentRunState>;
const agentSignal = s.lit("SIGTERM", "SIGKILL");
export type AgentSignal = Infer<typeof agentSignal>;
const agentThinkingLevel = s.lit("off", "minimal", "low", "medium", "high", "xhigh", "max");
export type AgentThinkingLevel = Infer<typeof agentThinkingLevel>;
export const isAgentThinkingLevel = s.guard(agentThinkingLevel);
const serviceTierSchema = s.lit(...SERVICE_TIERS);
export type ServiceTier = Infer<typeof serviceTierSchema>;
export const isServiceTier = s.guard(serviceTierSchema);
const agentKindSchema = s.lit(...AGENT_KINDS);
export type AgentKind = Infer<typeof agentKindSchema>;
export const isAgentKind = s.guard(agentKindSchema);

const conversationToolsSchema = s.exact({ browser: s.bool, mcp: s.bool, memory: s.bool, web: s.bool });
export type ConversationTools = Infer<typeof conversationToolsSchema>;
export const isConversationTools = s.guard(conversationToolsSchema);
export const DEFAULT_CONVERSATION_TOOLS: Readonly<ConversationTools> = { browser: false, mcp: false, memory: true, web: false };

// Bot domain schemas (`docs/specs/BOTS.md`)
const botPermissionModeSchema = s.lit(...BOT_PERMISSION_MODES);
export type BotPermissionMode = Infer<typeof botPermissionModeSchema>;
export const isBotPermissionMode = s.guard(botPermissionModeSchema);

const botTriggerKindSchema = s.lit(...BOT_TRIGGER_KINDS);
export type BotTriggerKind = Infer<typeof botTriggerKindSchema>;
export const isBotTriggerKind = s.guard(botTriggerKindSchema);

const botRunTriggerKindSchema = s.lit(...BOT_RUN_TRIGGER_KINDS);
export type BotRunTriggerKind = Infer<typeof botRunTriggerKindSchema>;
export const isBotRunTriggerKind = s.guard(botRunTriggerKindSchema);

const botRunStatusSchema = s.lit(...BOT_RUN_STATUSES);
export type BotRunStatus = Infer<typeof botRunStatusSchema>;
export const isBotRunStatus = s.guard(botRunStatusSchema);

const botNeedKindSchema = s.lit(...BOT_NEED_KINDS);
export type BotNeedKind = Infer<typeof botNeedKindSchema>;
export const isBotNeedKind = s.guard(botNeedKindSchema);

const botNeedStatusSchema = s.lit(...BOT_NEED_STATUSES);
export type BotNeedStatus = Infer<typeof botNeedStatusSchema>;
export const isBotNeedStatus = s.guard(botNeedStatusSchema);

const botNeedResolutionStatusSchema = s.lit(...BOT_NEED_RESOLUTION_STATUSES);
export type BotNeedResolutionStatus = Infer<typeof botNeedResolutionStatusSchema>;

const botWebhookProviderSchema = s.lit(...BOT_WEBHOOK_PROVIDERS);
export type BotWebhookProvider = Infer<typeof botWebhookProviderSchema>;
export const isBotWebhookProvider = s.guard(botWebhookProviderSchema);

const botWebhookDeliveryStatusSchema = s.lit(...BOT_WEBHOOK_DELIVERY_STATUSES);
export type BotWebhookDeliveryStatus = Infer<typeof botWebhookDeliveryStatusSchema>;
export const isBotWebhookDeliveryStatus = s.guard(botWebhookDeliveryStatusSchema);

const botToolsSchema = s.obj({
	browser: s.opt(s.bool),
	desktop: s.opt(s.bool),
	mcp: s.opt(s.bool),
	memory: s.opt(s.bool),
	web: s.opt(s.bool),
});
export type BotToolsConfig = Infer<typeof botToolsSchema>;
export const isBotToolsConfig = s.guard(botToolsSchema);

const botEventFilterSchema = s.obj({
	events: s.opt(s.arr(label(128), 64)),
	actions: s.opt(s.arr(label(128), 64)),
	repos: s.opt(s.arr(label(256), 64)),
	rooms: s.opt(s.arr(label(128), 64)),
});
export type BotEventFilter = Infer<typeof botEventFilterSchema>;
export const isBotEventFilter = s.guard(botEventFilterSchema);

const botLookAroundConfigSchema = s.obj({
	enabled: s.opt(s.bool),
	intervalMinutes: s.opt(int(1, 43_200)),
	scheduleSpec: s.opt(singleLineStr(256)),
	timezone: s.opt(label(128)),
	prompt: s.opt(str(16 * KiB)),
	targets: s.opt(s.arr(nonBlankString(512), 64)),
	maxProposalsPerDay: s.opt(int(0, 100)),
	permissionMode: s.opt(s.nullable(botPermissionModeSchema)),
	lastRunAt: s.opt(s.nullable(isoTime)),
});
export type BotLookAroundConfig = Infer<typeof botLookAroundConfigSchema>;
export const isBotLookAroundConfig = s.guard(botLookAroundConfigSchema);
export const DEFAULT_BOT_LOOK_AROUND_CONFIG: Readonly<{ enabled: boolean; intervalMinutes: number }> = {
	enabled: false,
	intervalMinutes: 240,
};

const botMemoryUpkeepConfigSchema = s.obj({
	enabled: s.opt(s.bool),
	scheduleSpec: s.opt(singleLineStr(256)),
	timezone: s.opt(label(128)),
	hourUtc: s.opt(int(0, 23)),
	maxMemoryBytes: s.opt(int(1_024, LIMITS.maxBotMemoryBytes)),
	prompt: s.opt(str(16 * KiB)),
	lastRunAt: s.opt(s.nullable(isoTime)),
});
export type BotMemoryUpkeepConfig = Infer<typeof botMemoryUpkeepConfigSchema>;
export const isBotMemoryUpkeepConfig = s.guard(botMemoryUpkeepConfigSchema);
export const DEFAULT_BOT_MEMORY_UPKEEP_CONFIG: Readonly<{ enabled: boolean; scheduleSpec: string; timezone: string }> = {
	enabled: true,
	scheduleSpec: "0 3 * * *",
	timezone: "UTC",
};

const botAutomationSchema = s.obj({
	id: safeId,
	botId: safeId,
	name: label(120),
	prompt: str(64 * KiB),
	triggerKind: botTriggerKindSchema,
	scheduleSpec: s.opt(singleLineStr(256)),
	timezone: s.opt(label(128)),
	eventFilter: s.opt(botEventFilterSchema),
	permissionMode: s.opt(s.nullable(botPermissionModeSchema)),
	cwd: s.opt(s.nullable(absPath)),
	enabled: s.bool,
	missedRunGraceMin: s.opt(int(0, 43_200)),
	maxTurns: s.opt(int(1, 500)),
	lastRunAt: s.opt(s.nullable(isoTime)),
	lastStatus: s.opt(s.nullable(botRunStatusSchema)),
	createdAt: isoTime,
	updatedAt: isoTime,
});
export type BotAutomation = Infer<typeof botAutomationSchema>;
export const isBotAutomation = s.guard(botAutomationSchema);

const botRecordSchema = s.obj(
	{
		id: safeId,
		slug: botSlug,
		name: label(120),
		description: s.opt(str(4 * KiB)),
		avatar: s.opt(singleLineStr(512)),
		hostNodeId: s.opt(s.nullable(safeId)),
		hostGeneration: int(1),
		previousHostNodeId: s.opt(s.nullable(safeId)),
		hostMovedAt: s.opt(s.nullable(isoTime)),
		soulMd: s.opt(str(LIMITS.maxBotMemoryBytes)),
		memoryMd: s.opt(str(LIMITS.maxBotMemoryBytes)),
		hasUndo: s.opt(s.bool),
		permissionMode: botPermissionModeSchema,
		defaultModel: s.opt(s.nullable(agentModelId)),
		defaultThinking: s.opt(s.nullable(agentThinkingLevel)),
		defaultCwd: s.opt(s.nullable(absPath)),
		tools: s.opt(botToolsSchema),
		chatrooms: s.opt(s.arr(label(128), 64)),
		lookAround: s.opt(botLookAroundConfigSchema),
		memoryUpkeep: s.opt(botMemoryUpkeepConfigSchema),
		enabled: s.bool,
		revision: int(1),
		createdAt: isoTime,
		updatedAt: isoTime,
		openNeedsCount: s.opt(int(0)),
		automationsCount: s.opt(int(0)),
		webhooksCount: s.opt(int(0)),
		automations: s.opt(s.arr(botAutomationSchema, LIMITS.maxBotAutomations)),
	},
	{ refine: bot => utf8Length(JSON.stringify(bot)) <= LIMITS.maxAgentEventBytes },
);
export type BotRecord = Infer<typeof botRecordSchema>;
export const isBotRecord = s.guard(botRecordSchema);

const botRunRecordSchema = s.obj({
	id: safeId,
	botId: safeId,
	automationId: s.opt(s.nullable(safeId)),
	hostNodeId: s.opt(s.nullable(safeId)),
	triggerKind: botTriggerKindSchema,
	triggerRef: s.opt(s.nullable(label(256))),
	permissionMode: botPermissionModeSchema,
	status: botRunStatusSchema,
	sessionId: s.opt(s.nullable(safeId)),
	workerBranch: s.opt(s.nullable(safeBranch)),
	summary: s.opt(s.nullable(str(16 * KiB))),
	error: s.opt(s.nullable(str(16 * KiB))),
	startedAt: isoTime,
	finishedAt: s.opt(s.nullable(isoTime)),
});
export type BotRunRecord = Infer<typeof botRunRecordSchema>;
export const isBotRunRecord = s.guard(botRunRecordSchema);

const botNeedMetadataSchema = makeSchema<Record<string, unknown>>(v => {
	if (!isRecord(v)) return false;
	try { return utf8Length(JSON.stringify(v)) <= 32 * KiB; }
	catch { return false; }
});
const botNeedRecordSchema = s.obj({
	id: safeId,
	botId: safeId,
	runId: s.opt(s.nullable(safeId)),
	hostNodeId: s.opt(s.nullable(safeId)),
	kind: botNeedKindSchema,
	title: label(256),
	body: s.opt(str(64 * KiB)),
	metadata: s.opt(botNeedMetadataSchema),
	status: botNeedStatusSchema,
	resolution: s.opt(s.nullable(str(16 * KiB))),
	createdAt: isoTime,
	resolvedAt: s.opt(s.nullable(isoTime)),
});
export type BotNeedRecord = Infer<typeof botNeedRecordSchema>;
export const isBotNeedRecord = s.guard(botNeedRecordSchema);

const FORBIDDEN_BOT_WEBHOOK_KEYS = ["secretEnc", "secret_enc"] as const;
const botWebhookRecordSchema = s.obj(
	{
		id: safeId,
		botId: safeId,
		automationId: s.opt(s.nullable(safeId)),
		name: label(120),
		provider: botWebhookProviderSchema,
		secretPreview: s.opt(singleLineStr(128)),
		ingestUrl: s.opt(webhookIngestUrl),
		eventFilter: s.opt(botEventFilterSchema),
		enabled: s.bool,
		createdAt: isoTime,
		updatedAt: isoTime,
		lastDeliveryAt: s.opt(s.nullable(isoTime)),
	},
	{ rawCheck: v => FORBIDDEN_BOT_WEBHOOK_KEYS.every(k => !Object.hasOwn(v as object, k)) },
);
export type BotWebhookRecord = Infer<typeof botWebhookRecordSchema>;
export const isBotWebhookRecord = s.guard(botWebhookRecordSchema);

const botWebhookPayloadSchema = makeSchema<Record<string, unknown> | string>(v => {
	if (typeof v === "string") return str(LIMITS.maxBotWebhookBytes).check(v);
	if (!isRecord(v)) return false;
	try { return utf8Length(JSON.stringify(v)) <= LIMITS.maxBotWebhookBytes; }
	catch { return false; }
});
const botWebhookDeliveryRecordSchema = s.obj({
	id: safeId,
	webhookId: safeId,
	botId: safeId,
	automationId: s.opt(s.nullable(safeId)),
	targetNodeId: s.opt(s.nullable(safeId)),
	provider: botWebhookProviderSchema,
	eventName: s.opt(singleLineStr(256)),
	deliveryId: s.opt(singleLineStr(256)),
	headers: s.opt(webhookHeaders),
	payload: s.opt(botWebhookPayloadSchema),
	status: botWebhookDeliveryStatusSchema,
	error: s.opt(s.nullable(str(16 * KiB))),
	receivedAt: isoTime,
	expiresAt: isoTime,
	dispatchedAt: s.opt(s.nullable(isoTime)),
	ackedAt: s.opt(s.nullable(isoTime)),
});
export type BotWebhookDeliveryRecord = Infer<typeof botWebhookDeliveryRecordSchema>;
export const isBotWebhookDeliveryRecord = s.guard(botWebhookDeliveryRecordSchema);

const botMemorySnapshotSchema = s.obj({
	soulMd: str(LIMITS.maxBotMemoryBytes),
	memoryMd: str(LIMITS.maxBotMemoryBytes),
	hasUndo: s.bool,
});
export type BotMemorySnapshot = Infer<typeof botMemorySnapshotSchema>;
export const isBotMemorySnapshot = s.guard(botMemorySnapshotSchema);

const botMemoryUndoResultSchema = s.obj({
	memoryMd: str(LIMITS.maxBotMemoryBytes),
	hasUndo: s.bool,
});
export type BotMemoryUndoResult = Infer<typeof botMemoryUndoResultSchema>;
export const isBotMemoryUndoResult = s.guard(botMemoryUndoResultSchema);

const stopTaskScope = s.lit(...STOP_TASK_KINDS);
const stopTaskTargetSchema = s.disc("kind", {
	subagent: s.exact({ subagentId: safeId }),
	herder_launch: s.exact({ runId: safeId }),
	herder_run: s.exact({ runId: safeId }),
	council: s.exact({ councilId: safeId }),
	worker: s.exact({ workerId: safeId }),
});
export type StopTaskTarget = Infer<typeof stopTaskTargetSchema>;
export const isStopTaskTarget = s.guard(stopTaskTargetSchema);

const agentStopTaskResultSchema = s.obj({ stopped: s.bool, scope: stopTaskScope, abortedIds: s.opt(s.arr(safeId, 1_024)) });
export type AgentStopTaskResult = Infer<typeof agentStopTaskResultSchema>;
export const isAgentStopTaskResult = s.guard(agentStopTaskResultSchema);

const orchestrationBoardCardStatusSchema = s.lit(...ORCHESTRATION_CARD_STATUSES);
export type OrchestrationBoardCardStatus = Infer<typeof orchestrationBoardCardStatusSchema>;
const orchestrationBoardCardSchema = s.obj({
	id: label(128), title: nonBlankString(1_024), status: orchestrationBoardCardStatusSchema,
	workerId: s.opt(label(160)), agent: s.opt(label(256)), note: s.opt(str(8 * KiB)),
	createdBy: s.opt(label(256)), updatedBy: s.opt(label(256)), createdAt: s.opt(time), updatedAt: s.opt(time),
});
export type OrchestrationBoardCard = Infer<typeof orchestrationBoardCardSchema>;

const orchestrationBoardSchema = s.obj({
	version: s.lit(1), sessionId: s.opt(safeId), updatedAt: s.opt(time), cards: s.arr(orchestrationBoardCardSchema, 512),
});
export type OrchestrationBoard = Infer<typeof orchestrationBoardSchema>;

const orchestrationWorktreeStatusSchema = s.lit(...ORCHESTRATION_WORKTREE_STATUSES);
export type OrchestrationWorktreeStatus = Infer<typeof orchestrationWorktreeStatusSchema>;
const orchestrationWorkerWorktreeSchema = s.obj({
	path: absPath, branch: label(255), baseHead: s.opt(label(128)), status: orchestrationWorktreeStatusSchema,
	conflictFiles: s.opt(s.arr(nonEmptyBounded(LIMITS.maxPathBytes), 512)), diffStat: s.opt(str(16 * KiB)),
});
export type OrchestrationWorkerWorktree = Infer<typeof orchestrationWorkerWorktreeSchema>;

const orchestrationWorkerKindSchema = s.lit(...ORCHESTRATION_WORKER_KINDS);
export type OrchestrationWorkerKind = Infer<typeof orchestrationWorkerKindSchema>;
const orchestrationWorkerStatusSchema = s.lit(...ORCHESTRATION_WORKER_STATUSES);
export type OrchestrationWorkerStatus = Infer<typeof orchestrationWorkerStatusSchema>;
const orchestrationWorkerSchema = s.obj({
	id: label(160), parentId: s.opt(label(160)), kind: orchestrationWorkerKindSchema, role: label(128),
	description: s.opt(str(4 * KiB)), status: orchestrationWorkerStatusSchema, model: s.opt(label(256)),
	sessionId: s.opt(safeId), sessionFile: s.opt(absPath), activeTool: s.opt(label(128)),
	output: s.opt(str(64 * KiB)), error: s.opt(str(16 * KiB)),
	cardId: s.opt(label(128)), runId: s.opt(safeId), stepId: s.opt(label(160)), councilId: s.opt(safeId),
	worktree: s.opt(orchestrationWorkerWorktreeSchema),
	startedAt: s.opt(time), updatedAt: s.opt(time), finishedAt: s.opt(time),
});
export type OrchestrationWorker = Infer<typeof orchestrationWorkerSchema>;

const orchestrationHerderStepSchema = s.obj({
	stepId: label(160), label: label(256), role: s.opt(label(128)), status: label(64), running: s.bool,
	attempt: s.opt(int(0)), workerId: s.opt(label(160)), sessionId: s.opt(safeId),
	summary: s.opt(str(8 * KiB)), worktreeBranch: s.opt(label(255)),
});
export type OrchestrationHerderStep = Infer<typeof orchestrationHerderStepSchema>;

const orchestrationHerderRunSchema = s.obj(
	{
		runId: safeId, title: label(256), status: label(64), running: s.bool, launchActive: s.bool,
		goal: s.opt(str(16 * KiB)), planSummary: s.opt(str(16 * KiB)),
		completedSteps: s.opt(int(0)), totalSteps: s.opt(int(0)),
		steps: s.arr(orchestrationHerderStepSchema, 256),
	},
	{ refine: r => r.completedSteps === undefined || r.totalSteps === undefined || r.completedSteps <= r.totalSteps },
);
export type OrchestrationHerderRun = Infer<typeof orchestrationHerderRunSchema>;

const orchestrationCouncilAdvisorSchema = s.obj({
	advisorId: label(160), label: label(256), role: s.opt(label(128)), model: s.opt(label(256)),
	status: label(64), running: s.bool, workerId: s.opt(label(160)), sessionId: s.opt(safeId), summary: s.opt(str(8 * KiB)),
});
export type OrchestrationCouncilAdvisor = Infer<typeof orchestrationCouncilAdvisorSchema>;

const orchestrationCouncilSchema = s.obj({
	councilId: safeId, title: label(256), status: label(64), running: s.bool, phase: s.opt(label(128)),
	advisors: s.arr(orchestrationCouncilAdvisorSchema, 64),
});
export type OrchestrationCouncil = Infer<typeof orchestrationCouncilSchema>;

const orchestrationStateSnapshotSchema = s.obj(
	{
		version: s.lit(1), sessionId: safeId, updatedAt: time, swarmActive: s.bool,
		board: orchestrationBoardSchema, workers: s.arr(orchestrationWorkerSchema, 256),
		herderRuns: s.arr(orchestrationHerderRunSchema, 64), councils: s.arr(orchestrationCouncilSchema, 64),
	},
	{ refine: snap => utf8Length(JSON.stringify(snap)) <= LIMITS.maxAgentEventBytes },
);
export type OrchestrationStateSnapshot = Infer<typeof orchestrationStateSnapshotSchema>;
export const isOrchestrationStateSnapshot = s.guard(orchestrationStateSnapshotSchema);

const diffReviewPayload = s.obj({
	path: str(LIMITS.maxPathBytes), before: str(512 * KiB), after: str(512 * KiB), tool: s.opt(s.lit("edit", "write")),
	existed: s.opt(s.bool), diff: s.opt(str(512 * KiB)), findings: s.opt(s.arr(anyObj, 256)), lintError: s.opt(str(16 * KiB)),
});
export type DiffReviewPayload = Infer<typeof diffReviewPayload>;

const findingsPickerItem = s.obj({
	id: label(64), title: str(1_024), summary: str(16 * KiB), kind: s.opt(str(128)), effort: s.opt(str(64)),
	risk: s.opt(str(64)), confidence: s.opt(str(64)), evidence: s.opt(str(4 * KiB)),
	recommended: s.opt(s.bool), dependsOn: s.opt(s.arr(label(64), 128)),
});
export type FindingsPickerItem = Infer<typeof findingsPickerItem>;

const findingsPickerPayload = s.obj({ title: s.opt(str(1_024)), findings: s.arr(findingsPickerItem, 256, 1) });
export type FindingsPickerPayload = Infer<typeof findingsPickerPayload>;

const herderReviewPayload = s.obj({
	kind: s.opt(s.lit("goal", "delivery", "confirm")), markdown: s.opt(str(256 * KiB)), body: s.opt(str(256 * KiB)),
	summary: s.opt(str(256 * KiB)), footerNote: s.opt(str(4 * KiB)), allowNote: s.opt(s.bool),
});
export type HerderReviewPayload = Infer<typeof herderReviewPayload>;

const uiReqBase = { id: requestId, title: str(16 * KiB), createdAt: time };
const uiReqTimed = { ...uiReqBase, timeout: s.opt(int(0)) };
const pendingAgentUIRequest = s.disc("method", {
	select: s.obj({ ...uiReqTimed, options: s.arr(str(4 * KiB), 512) }),
	confirm: s.obj({ ...uiReqTimed, message: str(64 * KiB) }),
	input: s.obj({ ...uiReqTimed, placeholder: s.opt(str(4 * KiB)) }),
	editor: s.obj({ ...uiReqBase, prefill: s.opt(str(256 * KiB)) }),
	diff_review: s.obj({ ...uiReqTimed, payload: diffReviewPayload }),
	findings_picker: s.obj({ ...uiReqTimed, payload: findingsPickerPayload }),
	herder_review: s.obj({ ...uiReqTimed, payload: herderReviewPayload }),
});
export type PendingAgentUIRequest = Infer<typeof pendingAgentUIRequest>;

const agentContextUsageSchema = s.obj({ tokens: int(0), contextWindow: int(1), percent: int(0, 100) });
export type AgentContextUsage = Infer<typeof agentContextUsageSchema>;
export const isAgentContextUsage: Check = agentContextUsageSchema.check;

const agentTurnTelemetrySchema = s.obj({
	id: nonEmptyBounded(128), turnIndex: int(0), ttftMs: nonNegNum, thinkingMs: nonNegNum, outputMs: nonNegNum, toolMs: nonNegNum,
	tokensPerSec: s.opt(nonNegNum), thinkingTokens: s.opt(int(0)), outputTokens: s.opt(int(0)),
	toolCount: int(0), costUsd: s.opt(nonNegNum), detail: s.opt(str(1_024)),
});
export type AgentTurnTelemetry = Infer<typeof agentTurnTelemetrySchema>;
export const isAgentTurnTelemetry = s.guard(agentTurnTelemetrySchema);

const agentToolStatEntrySchema = s.obj({ name: nonEmptyBounded(256), calls: int(0), errors: int(0), totalMs: nonNegNum });
export type AgentToolStatEntry = Infer<typeof agentToolStatEntrySchema>;
export const isAgentToolStatEntry = s.guard(agentToolStatEntrySchema);

const agentToolHotspotSchema = s.obj({
	callId: nonEmptyBounded(256), name: nonEmptyBounded(256), summary: str(1_024), durationMs: nonNegNum, isError: s.opt(s.bool),
});
export type AgentToolHotspot = Infer<typeof agentToolHotspotSchema>;
export const isAgentToolHotspot = s.guard(agentToolHotspotSchema);

const agentChatroomSummarySchema = s.obj({
	room: nonEmptyBounded(256), unread: int(0), peerCount: int(0),
	lastSender: s.opt(str(256)), lastPreview: s.opt(str(1_024)), lastAt: s.opt(time), isRep: s.opt(s.bool),
});
export type AgentChatroomSummary = Infer<typeof agentChatroomSummarySchema>;
export const isAgentChatroomSummary = s.guard(agentChatroomSummarySchema);

const agentUsageTelemetrySchema = s.obj({
	input: int(0), output: int(0), thinking: int(0), cacheRead: int(0), cacheWrite: int(0), totalTokens: int(0),
	costUsd: s.opt(nonNegNum), cacheSavedUsd: s.opt(nonNegNum),
});
export type AgentUsageTelemetry = Infer<typeof agentUsageTelemetrySchema>;

const agentContextBreakdownSchema = s.obj({
	system: int(0), cacheRead: int(0), input: int(0), thinking: int(0), output: int(0), window: int(0),
	systemPrompt: s.opt(int(0)), toolDefinitions: s.opt(int(0)), userMessages: s.opt(int(0)),
	assistantText: s.opt(int(0)), toolCalls: s.opt(int(0)), toolResults: s.opt(int(0)),
});
export type AgentContextBreakdown = Infer<typeof agentContextBreakdownSchema>;

const agentToolStatsSchema = s.obj({
	totalCalls: int(0), errorCount: int(0), totalDurationMs: nonNegNum,
	byTool: s.arr(agentToolStatEntrySchema, 256), hotspots: s.arr(agentToolHotspotSchema, 64),
});
export type AgentToolStats = Infer<typeof agentToolStatsSchema>;

const agentTelemetrySnapshotSchema = s.obj({
	tokensPerSec: s.opt(nonNegNum), sparkline: s.opt(s.arr(nonNegNum, 64)), ttftMs: s.opt(nonNegNum),
	usage: s.opt(agentUsageTelemetrySchema), contextBreakdown: s.opt(agentContextBreakdownSchema),
	turns: s.opt(s.arr(agentTurnTelemetrySchema, 64)), toolStats: s.opt(agentToolStatsSchema),
	chatrooms: s.opt(s.arr(agentChatroomSummarySchema, 64)),
});
export type AgentTelemetrySnapshot = Infer<typeof agentTelemetrySnapshotSchema>;
export const isAgentTelemetrySnapshot = s.guard(agentTelemetrySnapshotSchema);

const agentSlashCommandSchema = s.obj({
	name: slashCommandName, description: s.opt(str(1_024)), source: s.opt(s.lit("builtin", "extension", "prompt", "skill")),
});
export type AgentSlashCommand = Infer<typeof agentSlashCommandSchema>;
export const isAgentSlashCommand: Check = agentSlashCommandSchema.check;

const agentModelCostSchema = s.obj({ input: nonNegNum, output: nonNegNum, cacheRead: s.opt(nonNegNum), cacheWrite: s.opt(nonNegNum) });
export type AgentModelCost = Infer<typeof agentModelCostSchema>;

const agentModelOptionSchema = s.obj({
	id: label(256), name: s.opt(label(256)), reasoning: s.opt(s.bool), contextWindow: s.opt(int(1)), cost: s.opt(agentModelCostSchema),
});
export type AgentModelOption = Infer<typeof agentModelOptionSchema>;
export const isAgentModelOption: Check = agentModelOptionSchema.check;

const FORBIDDEN_MODEL_CATALOG_KEYS = [
	"authTypes", "activeType", "source", "expiresAt", "apiKey", "token", "key", "secret", "credentials", "credential", "env",
] as const;
const agentModelProviderCatalogSchema = s.obj(
	{ providerId: label(256), name: label(256), configured: s.bool, models: s.arr(agentModelOptionSchema, 4_096) },
	{ rawCheck: v => FORBIDDEN_MODEL_CATALOG_KEYS.every(k => data(v, k) === undefined) },
);
export type AgentModelProviderCatalog = Infer<typeof agentModelProviderCatalogSchema>;
export const isAgentModelProviderCatalog: Check = agentModelProviderCatalogSchema.check;

const agentModelsResultSchema = s.obj({ providers: s.arr(agentModelProviderCatalogSchema, 512) });
export const isAgentModelsResult: Check = agentModelsResultSchema.check;

const agentInfoSchema = s.obj(
	{
		agentId: id, sessionId: safeId, rootSessionId: safeId, cwd: absPath, name: s.opt(label(LIMITS.maxAgentName)),
		runState: agentRunState, archived: s.bool, pinned: s.bool, generation: int(0), leafId: s.nullable(safeId),
		pendingRequests: s.arr(pendingAgentUIRequest, 128), pid: s.opt(int(0)), createdAt: s.opt(time), updatedAt: s.opt(time),
		provider: s.opt(label(256)), model: s.opt(label(256)), thinking: s.opt(label(256)), serviceTier: s.opt(serviceTierSchema),
		sessionFile: s.opt(absPath), exited: s.opt(exitStatus), checkoutId: s.opt(checkoutIdSchema), worktreePath: s.opt(absPath),
		contextUsage: s.opt(agentContextUsageSchema), telemetry: s.opt(agentTelemetrySnapshotSchema),
		sessionModes: s.opt(s.arr(label(64), 64)), kind: s.opt(agentKindSchema), workspaceId: s.opt(safeId),
		projectKey: s.opt(projectKey), projectName: s.opt(label(1_024)), projectRoot: s.opt(absPath),
		conversationTools: s.opt(conversationToolsSchema), activeDescendants: s.opt(int(0)),
		botId: s.opt(safeId), botPermissionMode: s.opt(botPermissionModeSchema), botTriggerKind: s.opt(botTriggerKindSchema),
	},
	{
		refine: info => {
			if (utf8Length(JSON.stringify(info)) > LIMITS.maxAgentEventBytes) return false;
			if (info.kind === "conversation") {
				return info.workspaceId === undefined && info.projectKey === undefined && info.projectName === undefined
					&& info.projectRoot === undefined && info.botId === undefined && info.botPermissionMode === undefined
					&& info.botTriggerKind === undefined;
			}
			if (info.kind === "bot") {
				return info.conversationTools === undefined;
			}
			return info.conversationTools === undefined && info.botId === undefined && info.botPermissionMode === undefined
				&& info.botTriggerKind === undefined;
		},
	},
);
export type AgentInfo = Infer<typeof agentInfoSchema>;
export const isAgentInfo: Check = agentInfoSchema.check;

/** Validates an oversized `SessionEntry` stub (`> 256 KiB`) returned by `agent.attach` / `agent.entries`. */
const oversizedSessionEntryStubSchema = s.obj({
	id: safeId, type: label(64), parentId: s.nullable(safeId), oversized: s.lit(true), byteLength: int(1), preview: str(16 * KiB),
});
export type OversizedSessionEntryStub = Infer<typeof oversizedSessionEntryStubSchema>;
export const isOversizedSessionEntryStub: Check = oversizedSessionEntryStubSchema.check;

const sessionEntryRecordSchema = s.openObj({ id: safeId, type: label(64), parentId: s.opt(s.nullable(safeId)) });
export type SessionEntryRecord = Infer<typeof sessionEntryRecordSchema>;
const agentAttachEntrySchema = s.union(oversizedSessionEntryStubSchema, sessionEntryRecordSchema);
export type AgentAttachEntry = Infer<typeof agentAttachEntrySchema>;

const agentAttachResultSchema = s.obj({
	generation: int(0), sessionId: safeId, leafId: s.nullable(safeId), entries: s.arr(agentAttachEntrySchema, 100_000),
	hasMoreBefore: s.bool, resync: s.bool, inflight: s.opt(anyObj), runState: agentRunState,
	pendingRequests: s.arr(pendingAgentUIRequest, 128), agent: s.opt(agentInfoSchema),
	availableCommands: s.opt(s.arr(agentSlashCommandSchema, LIMITS.maxAvailableCommands)),
});
export const isAgentAttachResult: Check = agentAttachResultSchema.check;

const agentImageSchema = s.obj({ type: s.lit("image"), data: nonEmptyBounded(LIMITS.maxAgentCommandBytes), mimeType: label(128) });
export type AgentImage = Infer<typeof agentImageSchema>;
const agentInitialPromptSchema = s.obj({ message: nonEmptyBounded(LIMITS.maxAgentCommandBytes), images: s.opt(s.arr(agentImageSchema, LIMITS.maxAgentImages)) });
export type AgentInitialPrompt = Infer<typeof agentInitialPromptSchema>;
const agentPrewarmStatusSchema = s.lit("already_warm", "hydrating", "skipped_headroom", "skipped_state");
export type AgentPrewarmStatus = Infer<typeof agentPrewarmStatusSchema>;
const agentPrewarmResultSchema = s.obj({ status: agentPrewarmStatusSchema, agentId: id });
export const isAgentPrewarmResult: Check = agentPrewarmResultSchema.check;

const orchestrationHerderStopScopeSchema = s.lit(...ORCHESTRATION_HERDER_STOP_SCOPES);
export type OrchestrationHerderStopScope = Infer<typeof orchestrationHerderStopScopeSchema>;

const orchestrationCommandSchema = s.disc("action", {
	set_swarm: s.obj({ enabled: s.bool }),
	set_selfdrive: s.obj({ enabled: s.bool }),
	board_clear: s.empty,
	worker_steer: s.obj({ workerId: safeId, message: nonBlankString(LIMITS.maxAgentCommandBytes) }),
	worker_stop: s.obj({ workerId: safeId }),
	herder_stop: s.obj({ runId: safeId, scope: s.opt(orchestrationHerderStopScopeSchema) }),
	council_stop: s.obj({ councilId: safeId }),
});
export type OrchestrationCommandAction = Infer<typeof orchestrationCommandSchema>["action"];
export type OrchestrationControlCommand =
	| { type?: "orchestration"; action: "set_swarm"; enabled: boolean }
	| { type?: "orchestration"; action: "set_selfdrive"; enabled: boolean }
	| { type?: "orchestration"; action: "board_clear" }
	| { type?: "orchestration"; action: "worker_steer"; workerId: string; message: string }
	| { type?: "orchestration"; action: "worker_stop"; workerId: string }
	| { type?: "orchestration"; action: "herder_stop"; runId: string; scope?: OrchestrationHerderStopScope }
	| { type?: "orchestration"; action: "council_stop"; councilId: string };

const agentMsgBase = { message: nonEmptyBounded(LIMITS.maxAgentCommandBytes), images: s.opt(s.arr(agentImageSchema, LIMITS.maxAgentImages)) };
const agentCommandSchema = s.disc("type", {
	prompt: s.obj({ ...agentMsgBase, streamingBehavior: s.opt(s.lit("steer", "followUp")) }),
	steer: s.obj(agentMsgBase),
	follow_up: s.obj(agentMsgBase),
	abort: s.empty,
	set_model: s.obj({ provider: agentIdent, modelId: agentModelId, thinking: s.opt(agentThinkingLevel), serviceTier: s.opt(serviceTierSchema) }),
	set_thinking_level: s.obj({ level: agentThinkingLevel }),
	set_service_tier: s.obj({ serviceTier: serviceTierSchema }),
	compact: s.obj({ customInstructions: s.opt(str(64 * KiB)) }),
	new_session: s.obj({ parentSession: s.opt(safeId) }),
	fork: s.obj({ entryId: safeId }),
	navigate_tree: s.obj({
		targetId: safeId, summarize: s.opt(s.bool), customInstructions: s.opt(str(64 * KiB)),
		replaceInstructions: s.opt(s.bool), label: s.opt(label(256)),
	}),
	orchestration: orchestrationCommandSchema,
});
export type AgentCommand = Infer<typeof agentCommandSchema>;
export type AgentOrchestrationCommand = Extract<AgentCommand, { type: "orchestration" }>;
export const isAgentOrchestrationCommand = (value: unknown): value is AgentOrchestrationCommand =>
	data(value, "type") === "orchestration" && orchestrationCommandSchema.check(value);

const agentUiResponseSchema = s.union(
	s.exact({ value: str(LIMITS.maxAgentCommandBytes) }),
	s.exact({ confirmed: s.bool }),
	s.exact({ cancelled: s.lit(true) }),
	s.exact({ choice: s.lit("apply", "approve", "reject"), note: s.opt(str(64 * KiB)) }),
	s.exact({ selected: s.arr(label(64), 256), note: s.opt(str(64 * KiB)) }),
);
export type AgentUIResponse = Infer<typeof agentUiResponseSchema>;
export interface AgentCommandResponse { command: string; data?: Record<string, unknown> }

const agentEventVariants = {
	message_update: s.obj(
		{ agentId: id, messageId: safeId, contentIndex: int(0), kind: label(64), delta: str(LIMITS.maxAgentEventBytes) },
		// Delta-only invariant (RFC-004 §3.2): forbid full `message` echoes.
		{ rawCheck: v => data(v, "message") === undefined },
	),
	bash_execution_update: s.obj({
		agentId: id, toolCallId: s.opt(label(128)), command: s.opt(str(16 * KiB)),
		delta: str(LIMITS.maxAgentEventBytes), stream: s.opt(s.lit("stdout", "stderr")),
	}),
	host_exit: s.obj({ agentId: id, code: exitCode, signal: exitSignal, lostRun: s.bool }),
	subagents_telemetry: s.obj({ agentId: id, payload: anyObj }),
	herder_run: s.obj({ agentId: id, runId: safeId, payload: anyObj }),
	processes_state: s.obj({ agentId: id, processes: s.arr(anyObj, 256) }),
	orchestration_state: s.obj({ agentId: id, snapshot: orchestrationStateSnapshotSchema }),
	extension_ui_request: s.obj({ agentId: id, request: pendingAgentUIRequest }),
};
export type AgentMessageUpdateEvent = Tagged<"type", "message_update", typeof agentEventVariants.message_update>;
export type AgentBashExecutionUpdateEvent = Tagged<"type", "bash_execution_update", typeof agentEventVariants.bash_execution_update>;
export type AgentHostExitEvent = Tagged<"type", "host_exit", typeof agentEventVariants.host_exit>;
export type AgentSubagentsTelemetryEvent = Tagged<"type", "subagents_telemetry", typeof agentEventVariants.subagents_telemetry>;
export type AgentHerderRunEvent = Tagged<"type", "herder_run", typeof agentEventVariants.herder_run>;
export type AgentProcessesStateEvent = Tagged<"type", "processes_state", typeof agentEventVariants.processes_state>;
export type AgentOrchestrationStateEvent = Tagged<"type", "orchestration_state", typeof agentEventVariants.orchestration_state>;
export type AgentExtensionUIRequestEvent = Tagged<"type", "extension_ui_request", typeof agentEventVariants.extension_ui_request>;
const agentEventPayloadSchema = s.disc("type", agentEventVariants, s.openObj({ type: label(128) }));
export type AgentEventPayload = Infer<typeof agentEventPayloadSchema>;

// Models, diagnostics, upgrade
const modelAuthType = s.lit("api_key", "oauth");
export type ModelAuthType = Infer<typeof modelAuthType>;
export interface ModelProviderStatus {
	providerId: string; name: string; authTypes: ModelAuthType[]; configured: boolean;
	activeType?: ModelAuthType; source?: string; expiresAt?: number; models?: AgentModelOption[];
}
const modelAuthInfoLink = s.obj({ url: httpUrl, label: s.opt(label(256)) });
export type ModelAuthInfoLink = Infer<typeof modelAuthInfoLink>;
const modelLoginEventPayload = s.disc("type", {
	info: s.obj({ message: str(8 * KiB), links: s.opt(s.arr(modelAuthInfoLink, 16)) }),
	auth_url: s.obj({ url: httpUrl, instructions: s.opt(str(8 * KiB)) }),
	device_code: s.obj({
		userCode: label(128), verificationUri: httpUrl, openBrowserOnConfirm: s.opt(s.bool),
		copyCodeOnConfirm: s.opt(s.bool), intervalSeconds: s.opt(int(1, 3_600)), expiresInSeconds: s.opt(int(1, 86_400)),
	}),
	progress: s.obj({ message: str(4 * KiB) }),
	complete: s.obj({ providerId: agentIdent, authType: modelAuthType }),
	error: s.obj({ code: s.opt(label(64)), message: str(4 * KiB) }),
	cancelled: s.obj({ reason: s.opt(str(1_024)) }),
});
export type ModelLoginEventPayload = Infer<typeof modelLoginEventPayload>;

const modelAuthPromptOption = s.obj({ id: label(128), label: label(256), description: s.opt(str(1_024)) });
export type ModelAuthPromptOption = Infer<typeof modelAuthPromptOption>;
const textPromptSpec = s.obj({ message: str(4 * KiB), placeholder: s.opt(str(512)) });
const modelLoginPromptSpec = s.disc("type", {
	text: textPromptSpec, secret: textPromptSpec, manual_code: textPromptSpec,
	select: s.obj({ message: str(4 * KiB), options: s.arr(modelAuthPromptOption, 128, 1) }),
});
export type ModelLoginPromptSpec = Infer<typeof modelLoginPromptSpec>;

export interface NodeDiskUsage { path: string; freeBytes: number; totalBytes: number; freePercent: number; lowSpace: boolean }
export interface NodeWorkerDiagnostic {
	agentId?: string; rootSessionId: string; pid: number; rssBytes: number; heapUsedBytes?: number; runState: AgentRunState; uptimeMs: number;
}
export interface NodeDiagnosticsResult {
	os: string; arch: string; nodeVersion: string; daemonVersion: string; uptimeMs: number; daemonRssBytes: number;
	disks: NodeDiskUsage[]; workers: NodeWorkerDiagnostic[]; activeProcessesCount: number;
	rttMs?: number; iceCandidateType?: string; rtcP2pBytes?: number; rtcTurnBytes?: number; rawSdkDeltas?: number; coalescedWsFrames?: number;
	logs?: { daemonLog?: string; workerStderr?: Record<string, string>; truncated: boolean; byteLength: number };
}
export interface NodeUpgradeResult {
	status: "upgrading" | "up_to_date" | "drained" | "aborted";
	currentVersion: string; targetVersion?: string; buildNumber?: number; activeRuns?: number; message?: string;
}

// Browser & RTC
const controlMode = s.lit("view_only", "interactive");
export type ControlMode = Infer<typeof controlMode>;
const browserInputEvent = s.disc("kind", {
	mouse: s.obj({
		action: s.lit("move", "down", "up", "click"), x: finiteNum, y: finiteNum,
		button: s.opt(s.lit("left", "middle", "right")), clickCount: s.opt(int(1, 10)), modifiers: s.opt(int(0, 63)),
	}),
	wheel: s.obj({ x: finiteNum, y: finiteNum, deltaX: finiteNum, deltaY: finiteNum, modifiers: s.opt(int(0, 63)) }),
	key: s.obj({
		action: s.lit("down", "up", "char"), key: nonEmptyBounded(128),
		code: s.opt(label(64)), text: s.opt(str(256)), modifiers: s.opt(int(0, 63)),
	}),
	navigate: s.obj({ action: s.lit("goto", "back", "forward", "reload"), url: s.opt(httpUrl) }, { refine: e => e.action !== "goto" || e.url !== undefined }),
});
export type BrowserInputEvent = Infer<typeof browserInputEvent>;

const browserInspectBoxSchema = s.obj({ x: unitRatio, y: unitRatio, width: unitRatio, height: unitRatio });
export type BrowserInspectBox = Infer<typeof browserInspectBoxSchema>;
export const isBrowserInspectBox: Check = browserInspectBoxSchema.check;

const browserInspectResultSchema = s.obj(
	{
		found: s.bool, selector: s.opt(label(256)), tagName: s.opt(browserTagName), id: s.opt(label(128)),
		classes: s.opt(s.arr(browserClassName, 8)), text: s.opt(label(200)), ariaLabel: s.opt(label(160)), box: s.opt(browserInspectBoxSchema),
	},
	{
		refine: r => r.found || (
			r.selector === undefined && r.tagName === undefined && r.id === undefined
			&& r.classes === undefined && r.text === undefined && r.ariaLabel === undefined && r.box === undefined
		),
	},
);
export type BrowserInspectResult = Infer<typeof browserInspectResultSchema>;
export const isBrowserInspectResult: Check = browserInspectResultSchema.check;

const rtcIceServer = s.obj({ urls: s.union(rtcUrl, s.arr(rtcUrl, 16, 1)), username: s.opt(str(512)), credential: s.opt(str(2_048)) });
export type RtcIceServer = Infer<typeof rtcIceServer>;
const rtcTargetKind = s.lit("terminal", "browser", "desktop", "port", "fs");
export type RtcTargetKind = Infer<typeof rtcTargetKind>;
const rtcTarget = s.obj({ kind: rtcTargetKind, id: s.opt(safeId) });
export type RtcTarget = Infer<typeof rtcTarget>;
const rtcSessionState = s.lit("opening", "connecting", "connected", "suspended", "closed", "failed");
export type RtcSessionState = Infer<typeof rtcSessionState>;
export type DesktopCapability = "off" | "view" | "control";

const rtcOfferAnswer = s.obj({ rtcId: id, sdp: nonEmptyBounded(256 * KiB), dtlsSha256 });
const rtcIce = s.obj({ rtcId: id, candidate: str(4 * KiB), sdpMid: s.opt(s.nullable(label(64))), sdpMLineIndex: s.opt(s.nullable(int(0, 1_024))) });

// ---------------------------------------------------------------------------------------------------------------
// 4b. Client Requests, Notices, Results, Replies, and Node Events

const spawnBase = {
	name: s.opt(label(LIMITS.maxAgentName)), provider: s.opt(agentIdent), model: s.opt(agentModelId),
	thinking: s.opt(agentIdent), serviceTier: s.opt(serviceTierSchema), clientNonce: s.opt(safeId),
	autoAttach: s.opt(s.bool), initialPrompt: s.opt(agentInitialPromptSchema), deferHydration: s.opt(s.bool),
};
const providerRequiresModel = (m: { provider?: string; model?: string }) => m.provider === undefined || m.model !== undefined;
const byTermId = s.obj({ terminalId: id });
const byAgentId = s.obj({ agentId: id });
const byBotId = s.obj({ botId: safeId });
const bySessionId = s.obj({ sessionId: safeId });
const byPath = s.obj({ path: absPath });
const byCheckoutId = s.obj({ checkoutId: checkoutIdSchema });

const requestSchemas = {
	"term.create": s.obj({ cols, rows, cwd: s.opt(absPath), argv: s.opt(s.arr(label(4_096), LIMITS.maxArgv, 1)), env: s.opt(env) }),
	"term.list": s.empty,
	"term.attach": byTermId,
	"term.detach": byTermId,
	"term.kill": s.obj({ terminalId: id, signal: s.opt(signalSchema) }),
	"term.cwd": byTermId,
	"term.rename": s.obj({ terminalId: id, label: s.nullable(label(TERMINAL_LABEL)) }),
	"term.restart": byTermId,
	"clients.list": s.empty,
	"clients.allow": s.obj({ fingerprint: hex64, role: s.opt(clientRole), label: s.opt(label(64)) }),
	"clients.remove": s.obj({ fingerprint: hex64 }),
	"agent.list": s.obj({ includeArchived: s.opt(s.bool) }),
	"agent.spawn": s.obj(
		{
			cwd: absPath,
			...spawnBase,
			/** @deprecated Retired in favor of Bots (`docs/specs/BOTS.md`); retained for N/N-1 wire tolerance and ignored by newer daemons. */
			selfdrive: s.opt(s.bool),
		},
		{ refine: providerRequiresModel },
	),
	"agent.prewarm": byAgentId,
	"agent.attach": s.obj({ agentId: id, afterEntryId: s.opt(safeId), limit: s.opt(int(1, LIMITS.maxAgentPageLimit)) }),
	"agent.entries": s.obj({ agentId: id, beforeEntryId: safeId, limit: int(1, LIMITS.maxAgentPageLimit) }),
	"agent.entry_read": s.obj({ agentId: id, entryId: safeId, offset: int(0), length: int(1, LIMITS.maxEntryReadBytes) }),
	"agent.detach": byAgentId,
	"agent.command": s.obj({ agentId: id, command: agentCommandSchema }),
	"agent.set_service_tier": s.obj({ agentId: id, serviceTier: serviceTierSchema }),
	"agent.respond": s.obj({ agentId: id, requestId, response: agentUiResponseSchema }),
	"agent.archive": s.obj({ agentId: id, archived: s.bool, pinned: s.opt(s.bool) }),
	"agent.resume": bySessionId,
	"agent.delete": bySessionId,
	"agent.stop": s.obj({ agentId: id, signal: s.opt(agentSignal) }),
	"agent.stopTask": s.obj({ agentId: id, target: stopTaskTargetSchema }),
	"agent.models": s.empty,
	"conversation.spawn": s.obj({ ...spawnBase, conversationTools: s.opt(conversationToolsSchema) }, { refine: providerRequiresModel }),
	"conversation.updateTools": s.obj({ agentId: id, conversationTools: conversationToolsSchema }),
	"bot.list": s.empty,
	"bot.sync": s.obj({ botId: s.opt(safeId) }),
	"bot.chat.spawn": s.obj(
		{
			botId: safeId,
			message: s.opt(nonEmptyBounded(LIMITS.maxAgentCommandBytes)),
			images: s.opt(s.arr(agentImageSchema, LIMITS.maxAgentImages)),
			provider: s.opt(agentIdent),
			model: s.opt(agentModelId),
			thinking: s.opt(agentThinkingLevel),
			serviceTier: s.opt(serviceTierSchema),
			clientNonce: s.opt(safeId),
		},
		{ refine: providerRequiresModel },
	),
	"bot.run.trigger": s.obj({
		botId: safeId,
		automationId: s.opt(safeId),
		triggerKind: s.opt(botRunTriggerKindSchema),
		prompt: s.opt(nonBlankString(LIMITS.maxAgentCommandBytes)),
	}),
	"bot.run.stop": s.obj({ botId: safeId, runId: safeId }),
	"bot.runs.list": s.obj({ botId: safeId, limit: s.opt(int(1, LIMITS.maxBotPageLimit)) }),
	"bot.needs.list": s.obj({ botId: s.opt(safeId), status: s.opt(botNeedStatusSchema) }),
	"bot.needs.resolve": s.obj({
		botId: safeId,
		needId: safeId,
		status: botNeedResolutionStatusSchema,
		resolution: s.opt(str(16 * KiB)),
	}),
	"bot.memory.read": byBotId,
	"bot.memory.write": s.obj(
		{ botId: safeId, soulMd: s.opt(str(LIMITS.maxBotMemoryBytes)), memoryMd: s.opt(str(LIMITS.maxBotMemoryBytes)) },
		{ refine: m => m.soulMd !== undefined || m.memoryMd !== undefined },
	),
	"bot.memory.undo": byBotId,
	"models.status": s.empty,
	"models.login_start": s.obj({ providerId: agentIdent, authType: modelAuthType }),
	"models.login_respond": s.obj(
		{ loginId: id, promptId: requestId, value: s.opt(str(16 * KiB)), cancelled: s.opt(s.lit(true)) },
		{ refine: m => (m.value !== undefined) !== (m.cancelled === true) },
	),
	"models.login_cancel": s.obj({ loginId: id }),
	"models.logout": s.obj({ providerId: agentIdent }),
	"models.sync_magpie": s.obj({ providerId: s.opt(agentIdent), apiKey: nonBlankString(16 * KiB), baseUrl: s.opt(httpUrl), env: s.opt(env) }),
	"node.upgrade": s.obj({ version: s.opt(agentIdent), force: s.opt(s.bool), drainTimeoutSec: s.opt(int(0, 3_600)) }),
	"node.diagnostics": s.obj({ includeLogs: s.opt(s.bool) }),
	"browser.attach": s.obj({ agentId: id, maxWidth: s.opt(int(64, 4_096)), maxHeight: s.opt(int(64, 4_096)), quality: s.opt(int(1, 100)) }),
	"browser.detach": byAgentId,
	"browser.control": s.obj({ agentId: id, mode: controlMode, pauseRun: s.opt(s.bool) }),
	"browser.inspect": s.obj({ agentId: id, x: unitRatio, y: unitRatio }),
	"rtc.open": s.obj({ iceServers: s.opt(s.arr(rtcIceServer, 16)), targets: s.arr(rtcTarget, 32, 1), desktopMode: s.opt(controlMode) }),
	"rtc.close": s.obj({ rtcId: id, reason: s.opt(str(512)) }),
	"rtc.control": s.obj({ rtcId: id, mode: controlMode, pauseRun: s.opt(s.bool), displayId: s.opt(label(64)) }),
	"rtc.clipboard": s.obj({ rtcId: id, text: str(LIMITS.maxInputBytes) }),
	"checkouts.list": s.empty,
	"checkout.add": byPath,
	"checkout.clone": s.obj({ url: cloneUrl, targetPath: absPath, branch: s.opt(safeBranch) }),
	"checkout.create": s.obj({ targetPath: absPath, name: s.opt(checkoutNameSchema), initGit: s.opt(s.bool) }),
	"checkout.hide": byCheckoutId,
	"checkout.unhide": byCheckoutId,
	"checkout.update": s.obj({ checkoutId: checkoutIdSchema, name: s.opt(s.nullable(checkoutNameSchema)), settings: s.opt(checkoutSettingsSchema) }),
	"worktree.create": s.obj({ checkoutId: checkoutIdSchema, name: label(255), base: s.opt(label(255)), cols: s.opt(cols), rows: s.opt(rows) }),
	"worktree.remove": s.obj({ checkoutId: checkoutIdSchema, path: absPath, deleteBranch: s.opt(s.bool), force: s.opt(s.bool) }),
	"fs.readDir": byPath,
	"fs.read": byPath,
	"fs.write": s.obj(
		{ path: absPath, encoding: encodingSchema, data: anyStr, expected: expectedSchema, mode: s.opt(int(0, 0o7777)) },
		{ refine: m => m.encoding === "utf8" ? utf8Length(m.data) <= LIMITS.maxReadBytes : b64url(0, LIMITS.maxReadBytes).check(m.data) },
	),
	"fs.watch": byPath,
	"fs.unwatch": s.obj({ watch: id }),
	"fs.gitShow": s.obj({ path: absPath, ref: gitRefSchema }),
	"fs.list": s.obj({ root: absPath, limit: s.opt(int(1, LIMITS.maxListEntries)) }),
	"git.status": s.obj({ root: absPath }),
	"fs.uploadStart": s.obj({ name: baseName, size: int(0, LIMITS.maxUploadBytes), dir: s.opt(absPath) }),
	"fs.uploadChunk": s.obj({ upload: id, offset: int(0, LIMITS.maxUploadBytes), data: b64url(1, LIMITS.maxUploadChunkBytes) }),
	"fs.uploadFinish": s.obj({ upload: id, hash: hex64 }),
	"fs.uploadCancel": s.obj({ upload: id }),
};

/** Client requests that carry an `id` and get exactly one `reply`. */
export type Requests = { [K in keyof typeof requestSchemas]: Infer<(typeof requestSchemas)[K]> };
export type RequestType = keyof Requests;
export type Request<K extends RequestType = RequestType> = K extends RequestType ? { type: K; id: string } & Requests[K] : never;

const noticeSchemas = {
	"term.input": s.obj(
		{ terminalId: id, data: str(LIMITS.maxInputBytes), writerEpoch: s.opt(int(0)), inSeq: s.opt(int(0)) },
		{ refine: m => (m.writerEpoch === undefined) === (m.inSeq === undefined) },
	),
	"term.resize": s.obj({ terminalId: id, cols, rows, claim: s.opt(s.bool) }),
	"pane.seen": byTermId,
	"pane.unread": byTermId,
	"browser.ack": s.obj({ agentId: id, frameSeq: int(1) }),
	"browser.input": s.obj({ agentId: id, event: browserInputEvent }),
	"rtc.offer": rtcOfferAnswer,
	"rtc.answer": rtcOfferAnswer,
	"rtc.ice": rtcIce,
};
/** Client messages without a reply. */
export type Notice = TaggedUnion<typeof noticeSchemas>;
export type ClientMessage = Request | Notice;

const clientSpecs: Record<string, { readonly parseFields: ParseFields }> = { ...noticeSchemas };
for (const [key, schema] of Object.entries(requestSchemas)) clientSpecs[key] = withId(schema);
export const parseClientMessage = parser<ClientMessage>(clientSpecs);

export type AgentSpawnResult = {
	agent: AgentInfo;
	clientNonce?: string;
	attached?: boolean;
	promptAccepted?: boolean;
	availableCommands?: AgentSlashCommand[];
};
type Empty = Record<never, never>;

export interface Results {
	"term.create": { terminal: TerminalInfo };
	"term.list": { terminals: TerminalInfo[] };
	"term.attach": { terminal: TerminalInfo; snapshot: Snapshot; writerEpoch?: number };
	"term.detach": Empty;
	"term.kill": Empty;
	"term.cwd": { cwd: string };
	"term.rename": { terminal: TerminalInfo };
	"term.restart": { terminal: TerminalInfo };
	"clients.list": { clients: ClientKey[]; pending: PendingClient[] };
	"clients.allow": { client: ClientKey };
	"clients.remove": { removed?: boolean };
	"agent.list": { agents: AgentInfo[]; truncated?: boolean };
	"agent.spawn": AgentSpawnResult;
	"agent.prewarm": Infer<typeof agentPrewarmResultSchema>;
	"agent.attach": Infer<typeof agentAttachResultSchema>;
	"agent.entries": { generation: number; sessionId: string; entries: AgentAttachEntry[]; hasMoreBefore: boolean };
	"agent.entry_read": { entryId: string; offset: number; byteLength: number; data: string; encoding?: Encoding; eof: boolean };
	"agent.detach": Empty;
	"agent.command": { response: AgentCommandResponse };
	"agent.set_service_tier": { agent: AgentInfo };
	"agent.respond": { agent: AgentInfo };
	"agent.archive": { agent: AgentInfo };
	"agent.resume": { agent: AgentInfo };
	"agent.delete": { sessionId: string; deleted: boolean; deletedFiles?: number };
	"agent.stop": Empty;
	"agent.stopTask": AgentStopTaskResult;
	"agent.models": Infer<typeof agentModelsResultSchema>;
	"conversation.spawn": AgentSpawnResult;
	"conversation.updateTools": { agent: AgentInfo };
	"bot.list": { bots: BotRecord[] };
	"bot.sync": { synced: number };
	"bot.chat.spawn": AgentSpawnResult;
	"bot.run.trigger": { run: BotRunRecord };
	"bot.run.stop": { ok: true };
	"bot.runs.list": { runs: BotRunRecord[] };
	"bot.needs.list": { needs: BotNeedRecord[] };
	"bot.needs.resolve": { need: BotNeedRecord };
	"bot.memory.read": BotMemorySnapshot;
	"bot.memory.write": BotMemorySnapshot;
	"bot.memory.undo": BotMemoryUndoResult;
	"models.status": { providers: ModelProviderStatus[] };
	"models.login_start": { loginId: string; providerId: string; authType: ModelAuthType };
	"models.login_respond": Empty;
	"models.login_cancel": Empty;
	"models.logout": Empty;
	"models.sync_magpie": { providerId: string; synced: boolean; modelCount?: number; effectiveBaseUrl?: string; error?: string };
	"node.upgrade": NodeUpgradeResult;
	"node.diagnostics": NodeDiagnosticsResult;
	"browser.attach": {
		agentId: string; attached: boolean; mode: ControlMode; width?: number; height?: number;
		url?: string; title?: string; leaseActive?: boolean; leaseHeldBySelf?: boolean;
	};
	"browser.detach": Empty;
	"browser.control": { agentId: string; mode: ControlMode; leaseHolder?: string; expiresAt?: number };
	"browser.inspect": BrowserInspectResult;
	"rtc.open": { rtcId: string; generation: number; permittedTargets: RtcTarget[]; desktopCapability?: DesktopCapability };
	"rtc.close": Empty;
	"rtc.control": { rtcId: string; mode: ControlMode; leaseHolder?: string; expiresAt?: number };
	"rtc.clipboard": Empty;
	"checkouts.list": { checkouts: Checkout[]; truncated: boolean };
	"checkout.add": { checkout: Checkout };
	"checkout.clone": { checkout: Checkout };
	"checkout.create": { checkout: Checkout };
	"checkout.hide": Empty;
	"checkout.unhide": { checkout: Checkout };
	"checkout.update": { checkout: Checkout };
	"worktree.create": { checkout: Checkout; worktree: Worktree; setupTerminal?: TerminalInfo };
	"worktree.remove": { checkout: Checkout; branch?: BranchRemoval };
	"fs.readDir": { entries: DirEntry[]; truncated: boolean };
	"fs.read": { encoding: Encoding; data: string; stat: Stat };
	"fs.write": { stat: Stat };
	"fs.watch": { watch: string };
	"fs.unwatch": Empty;
	"fs.gitShow": { encoding: Encoding; data: string };
	"fs.list": { paths: string[]; truncated: boolean; source: "git" | "walk" };
	"git.status": GitStatus;
	"fs.uploadStart": { upload: string; path: string };
	"fs.uploadChunk": { received: number };
	"fs.uploadFinish": { path: string; stat: Stat };
	"fs.uploadCancel": Empty;
}

const replyErrorSchema = s.obj({ code: s.as<ErrorCode | string>(label(64)), message: str(4 * KiB), current: s.opt(statSchema) });
export type ReplyError = Infer<typeof replyErrorSchema>;
export type Reply<K extends RequestType = RequestType> =
	| { type: "reply"; id: string; result: Results[K]; error?: undefined }
	| { type: "reply"; id: string; error: ReplyError; result?: undefined };

const welcomeLimitsSchema = s.obj({
	maxRecordBytes: int(1), maxSnapshotBytes: int(1), maxReadBytes: int(1), maxUploadBytes: int(1), maxUploadChunkBytes: int(1),
});

const nodeEventSchemas = {
	welcome: s.obj({
		node: id, name: label(64), host: label(255), home: absPath, version: label(64),
		buildNumber: s.opt(int(1)), activeRuns: s.opt(int(0)), protocolVersion: int(1),
		role: s.opt(clientRole), capabilities: s.arr(label(64), 64), limits: welcomeLimitsSchema,
	}),
	error: s.obj({ code: label(64), message: str(4 * KiB), terminalId: s.opt(id) }),
	"term.created": s.obj({ terminal: terminalInfoSchema }),
	"term.removed": s.obj({ terminalId: id, replacedBy: s.opt(id) }),
	"term.output": s.obj({ terminalId: id, seq: int(1), data: str(LIMITS.maxOutputChunkBytes) }),
	"term.input_ack": s.obj({ terminalId: id, writerEpoch: int(0), upToInSeq: int(0) }),
	"term.snapshot": s.obj({ terminalId: id, snapshot: snapshotSchema }),
	"term.resized": s.obj({ terminalId: id, cols, rows, owned: s.bool }),
	"term.title": s.obj({ terminalId: id, title: str(4 * KiB) }),
	"term.renamed": s.obj({ terminalId: id, label: s.nullable(label(TERMINAL_LABEL)) }),
	"checkouts.changed": s.obj({ checkouts: s.arr(checkoutSchema, LIMITS.maxCheckouts), truncated: s.bool }),
	"term.placed": s.obj({ terminalId: id, checkoutId: s.nullable(checkoutIdSchema), worktreePath: s.nullable(absPath) }),
	"term.exit": s.obj({ terminalId: id, code: exitCode, signal: exitSignal }),
	"fs.changed": s.obj({ watch: id, path: absPath, kind: s.lit("change", "rename", "gone") }),
	"pane.status": s.obj({ terminalId: id, status: s.nullable(paneViewSchema) }),
	"pane.open": s.obj({ terminalId: id, path: absPath, line: s.opt(int(1)), column: s.opt(int(1)) }),
	"pane.diff": s.obj({ terminalId: id, path: absPath, staged: s.bool }),
	"agent.created": s.obj({ agent: agentInfoSchema, clientNonce: s.opt(safeId) }),
	"agent.status": s.obj({ agent: agentInfoSchema, availableCommands: s.opt(s.arr(agentSlashCommandSchema, LIMITS.maxAvailableCommands)) }),
	"agent.removed": byAgentId,
	"agent.event": s.obj(
		{ agentId: id, generation: s.opt(int(0)), seq: s.opt(int(1)), event: agentEventPayloadSchema },
		{ refine: m => { const evId = data(m.event, "agentId"); return evId === undefined || evId === m.agentId; } },
	),
	"models.login_event": s.obj({ loginId: id, event: modelLoginEventPayload }),
	"models.login_prompt": s.obj({ loginId: id, promptId: requestId, prompt: modelLoginPromptSpec, timeoutMs: s.opt(int(1)) }),
	"models.login_prompt_cancel": s.obj({ loginId: id, promptId: requestId, reason: s.opt(str(1_024)) }),
	"browser.frame": s.obj({
		agentId: id, frameSeq: int(1), mimeType: s.lit("image/jpeg", "image/png", "image/webp"),
		data: b64Any(1, LIMITS.maxBrowserFrameBytes), width: int(1, 8_192), height: int(1, 8_192),
		timestamp: time, url: s.opt(str(4 * KiB)), title: s.opt(str(1_024)),
	}),
	"browser.lease_state": s.obj({
		agentId: id, mode: controlMode, active: s.bool,
		holderFingerprint: s.opt(hex64), holderLabel: s.opt(label(64)), expiresAt: s.opt(time), reason: s.opt(str(512)),
	}),
	"rtc.offer": rtcOfferAnswer,
	"rtc.answer": rtcOfferAnswer,
	"rtc.ice": rtcIce,
	"rtc.close": s.obj({ rtcId: id, reason: s.opt(str(512)) }),
	"rtc.state": s.obj({
		rtcId: id, state: rtcSessionState, transport: s.opt(s.lit("p2p", "relay", "unknown")),
		desktopMode: s.opt(controlMode), leaseActive: s.opt(s.bool), reason: s.opt(str(512)),
		p2pBytes: s.opt(int(0)), turnBytes: s.opt(int(0)),
	}),
	"bot.updated": s.obj({ bot: botRecordSchema }),
	"bot.run.updated": s.obj({ run: botRunRecordSchema }),
	"bot.need.updated": s.obj({ need: botNeedRecordSchema }),
};

export type Welcome = Tagged<"type", "welcome", typeof nodeEventSchemas.welcome>;
export type NodeEvent = TaggedUnion<typeof nodeEventSchemas>;
export type NodeMessage = Reply | NodeEvent;

/** Validates node messages; `reply.result` is checked only for being an object, its shape is the request's. */
export const parseNodeMessage = parser<NodeMessage>({
	reply: s.obj(
		{ id: requestId, result: s.opt(anyObj), error: s.opt(replyErrorSchema) },
		{ refine: m => (m.result === undefined) !== (m.error === undefined) },
	),
	...nodeEventSchemas,
});

// ---------------------------------------------------------------------------------------------------------------
// 5–6. Bridge socket (NDJSON) and `pika-node attach`

const socketHelloSchema = s.disc("role", {
	bridge: s.obj({ paneId: id, pid: int(1), version: label(64), protocolVersion: int(1) }),
	client: s.obj({ version: label(64), protocolVersion: int(1) }),
});
const bridgeMessageSchemas = {
	hello: socketHelloSchema,
	status: s.obj({ status: bridgeStatusSchema }),
	open: s.obj({ id: requestId, path: absPath, line: s.opt(int(1)), column: s.opt(int(1)) }),
	diff: s.obj({ id: requestId, path: absPath, staged: s.opt(s.bool) }),
};
export type SocketHello = Tagged<"type", "hello", typeof socketHelloSchema>;
export type BridgeMessage = TaggedUnion<typeof bridgeMessageSchemas>;
export const parseBridgeMessage = parser<BridgeMessage>(bridgeMessageSchemas);

export type DaemonToBridge =
	| { type: "welcome"; version: string; protocolVersion: number }
	| { type: "reply"; id: string; result: { delivered: number }; error?: undefined }
	| { type: "reply"; id: string; error: { code: string; message?: string }; result?: undefined };

export const parseDaemonToBridge = parser<DaemonToBridge>({
	welcome: s.obj({ version: label(64), protocolVersion: int(1) }),
	reply: s.obj(
		{ id: requestId, result: s.opt(s.obj({ delivered: int(0) })), error: s.opt(s.obj({ code: label(64), message: s.opt(str(4 * KiB)) })) },
		{ refine: m => (m.result === undefined) !== (m.error === undefined) },
	),
});

// ---------------------------------------------------------------------------------------------------------------
// Pane status

const PROGRAM_STATES = new Set(["idle", "working", "blocked", "done", "error", "clear"]);
const PROGRAM_KINDS = new Set(["question", "permission", "auth"]);

/**
 * The payload of an OSC 7501 sequence after `7501;`, e.g. `state=blocked:app=pi:kind=question:msg=<base64>`.
 * `clear` drops the program status; undefined means the payload is not a status (the `?` query, or malformed).
 */
export function parseProgramStatus(payload: string, at: number): ProgramStatus | "clear" | undefined {
	if (payload.length > 4 * KiB) return undefined;
	const pairs = new Map<string, string>();
	for (const part of payload.split(":")) {
		const eq = part.indexOf("=");
		if (eq <= 0) return undefined;
		const key = part.slice(0, eq);
		if (pairs.has(key)) return undefined;
		pairs.set(key, part.slice(eq + 1));
	}
	const state = pairs.get("state");
	const app = pairs.get("app");
	if (!state || !PROGRAM_STATES.has(state) || !app || !label(64).check(app)) return undefined;
	if (state === "clear") return "clear";
	const status: ProgramStatus = { state: state as ProgramState, app, at };
	const kind = pairs.get("kind");
	if (kind !== undefined && PROGRAM_KINDS.has(kind)) status.kind = kind as ProgramStatus["kind"];
	const msg = pairs.get("msg");
	if (msg !== undefined) {
		const message = decodeBase64Text(msg);
		const clean = message === undefined ? "" : sanitize(message).replace(/\s+/g, " ").trim().slice(0, 240);
		if (clean) status.message = clean;
	}
	return status;
}

/** The merged pane state (NODE.md, "Pane status"): program status first, bridge activities keep it busy, waiting wins. */
export function mergeState(program: ProgramStatus | undefined, bridge: BridgeStatus | undefined): PaneState {
	const root: PaneState = program
		? program.state === "blocked" ? "waiting" : program.state === "working" ? "busy" : "idle"
		: bridge?.state ?? "idle";
	if (root === "waiting" || bridge?.state === "waiting" || bridge?.activities.some(row => row.state === "waiting")) return "waiting";
	if (root === "busy" || (bridge?.activityCount ?? 0) > 0) return "busy";
	return "idle";
}

/** Whether a state change sets the daemon's unread ("done") flag. */
export const becameDone = (previous: PaneState, next: PaneState): boolean => previous !== "idle" && next === "idle";

// ---------------------------------------------------------------------------------------------------------------
// Encoding helpers

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;

/** Unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
	let out = "";
	let i = 0;
	for (; i + 2 < bytes.length; i += 3) {
		const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
		out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]! + ALPHABET[n & 63]!;
	}
	if (i + 1 === bytes.length) {
		const n = bytes[i]! << 16;
		out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]!;
	} else if (i + 2 === bytes.length) {
		const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
		out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]!;
	}
	return out;
}

/** Decodes unpadded base64url; undefined for any other alphabet, padding, a bad length, or non-zero trailing bits. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
	return decode64(text, DECODE);
}

const DECODE_STD = new Int16Array(128).fill(-1);
for (let i = 0; i < 62; i++) DECODE_STD[ALPHABET.charCodeAt(i)] = i;
DECODE_STD["+".charCodeAt(0)] = 62;
DECODE_STD["/".charCodeAt(0)] = 63;

function decode64(text: string, table: Int16Array): Uint8Array<ArrayBuffer> | undefined {
	if (text.length % 4 === 1) return undefined;
	const out = new Uint8Array(Math.floor(text.length * 3 / 4));
	let bits = 0;
	let value = 0;
	let o = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const digit = code < 128 ? table[code]! : -1;
		if (digit < 0) return undefined;
		value = (value << 6) | digit;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[o++] = (value >> bits) & 0xff;
		}
	}
	if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return undefined;
	return out;
}

/** Standard or URL-safe base64, padded or not, as UTF-8 text (OSC 7501 `msg`); undefined when malformed. */
function decodeBase64Text(text: string): string | undefined {
	const bytes = decode64(text.replace(/=+$/, ""), text.includes("-") || text.includes("_") ? DECODE : DECODE_STD);
	if (!bytes) return undefined;
	try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
	catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------------------------
// Fingerprints

/** `ab12 cd34 …`: the first 32 hex characters of a fingerprint in groups of 4. */
export const displayFingerprint = (fingerprint: string): string => fingerprint.slice(0, 32).match(/.{1,4}/g)?.join(" ") ?? "";

/** The fingerprints that start with `prefix` (spaces and case ignored); none when the prefix is shorter than the minimum. */
export function matchFingerprint(prefix: string, fingerprints: readonly string[]): string[] {
	const normalized = prefix.replace(/\s+/g, "").toLowerCase();
	if (normalized.length < LIMITS.minFingerprintPrefix || !/^[0-9a-f]+$/.test(normalized)) return [];
	return fingerprints.filter(fingerprint => fingerprint.startsWith(normalized));
}

// ---------------------------------------------------------------------------------------------------------------
// NDJSON

export class LineTooLong extends Error {
	readonly validLines: string[];
	readonly remainder: string;
	readonly hasNewline: boolean;
	constructor(message?: string, validLines: string[] = [], remainder = "", hasNewline = false) {
		super(message);
		this.validLines = validLines;
		this.remainder = remainder;
		this.hasNewline = hasNewline;
	}
}

/** Splits a UTF-8 text stream into lines; throws `LineTooLong` when a line passes `maxBytes`. */
export class LineDecoder {
	#chunks: string[] = [];
	#pendingBytes = 0;
	#lastChar = 0;
	#maxBytes: number;
	constructor(maxBytes: number = LIMITS.maxBridgeLineBytes) { this.#maxBytes = maxBytes; }
	#reset() { this.#chunks.length = 0; this.#pendingBytes = 0; this.#lastChar = 0; }
	#surrogateAdj(part: string): number {
		if (this.#pendingBytes === 0 || part.length === 0) return 0;
		const first = part.charCodeAt(0);
		return this.#lastChar >= 0xd800 && this.#lastChar <= 0xdbff && (first & 0xfc00) === 0xdc00 ? -2 : 0;
	}
	push(chunk: string): string[] {
		const lines: string[] = [];
		let start = 0;
		for (;;) {
			const nl = chunk.indexOf("\n", start);
			if (nl === -1) break;
			const part = chunk.slice(start, nl);
			const totalBytes = this.#pendingBytes + utf8Length(part) + this.#surrogateAdj(part);
			if (totalBytes > this.#maxBytes) {
				this.#reset();
				throw new LineTooLong(`line over ${this.#maxBytes} bytes`, lines, chunk.slice(nl + 1), true);
			}
			const line = this.#chunks.length > 0 ? `${this.#chunks.join("")}${part}` : part;
			this.#reset();
			if (line.trim().length > 0) lines.push(line);
			start = nl + 1;
		}
		if (start < chunk.length) {
			const tail = start === 0 ? chunk : chunk.slice(start);
			this.#pendingBytes += utf8Length(tail) + this.#surrogateAdj(tail);
			if (this.#pendingBytes > this.#maxBytes) {
				this.#reset();
				throw new LineTooLong(`line over ${this.#maxBytes} bytes`, lines, "", false);
			}
			this.#chunks.push(tail);
			this.#lastChar = tail.charCodeAt(tail.length - 1);
		}
		return lines;
	}
}

/** One NDJSON line; JSON.stringify escapes every newline inside strings. */
export const encodeLine = (message: unknown): string => `${JSON.stringify(message)}\n`;

/** Parses JSON without throwing. */
export function parseJson(text: string): unknown {
	try { return JSON.parse(text) as unknown; }
	catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------------------------
// Untrusted text (the same rules as relay's `sanitize`)

const SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Text without terminal sequences or control characters other than newline and tab. */
export const sanitize = (text: unknown): string => typeof text === "string" ? text.replace(SEQUENCES, "").replace(CONTROLS, "") : "";
