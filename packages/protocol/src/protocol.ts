/**
 * The pika nodes v1 wire contract (`docs/specs/NODE.md`): routing frames between nodes, browsers, and
 * the server; end-to-end channel bodies; inner messages; and the local daemon attach socket. No imports,
 * no I/O: the daemon, the web UI, and tests share this file.
 */

/** The end-to-end and inner protocol version (`hs1.v`, `welcome.protocolVersion`, local socket `hello`). */
export const PROTOCOL_VERSION = 1;
export const PROTOCOL_VERSIONS: readonly number[] = [1];

const KiB = 1024;
const MiB = 1024 * KiB;

export const LIMITS = {
	/** Legacy outer WS payload limit kept at 2 MiB for backward compatibility; shipped servers enforce `1 MiB` (`NODE_MAX_FRAME_BYTES`) advertised in `welcome.limits.maxFrameBytes`. */
	maxFrameBytes: 2 * MiB,
	maxRecordBytes: 1 * MiB,
	/** Default pre-seal inner UTF-8 JSON ceiling for `1 MiB` server frames (`778,240` B; dynamic ceiling is `maxInnerJsonForFrame`). */
	maxChannelJsonBytes: 760 * KiB,
	/** Default serialized inner UTF-8 JSON budget for daemon producers (`716,800` B; dynamic budget is `producerJsonBudgetForFrame`). */
	maxProducerJsonBytes: 700 * KiB,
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
	/** `fs.search`: hard caps on matched lines and matched files per request. */
	maxSearchResults: 5_000,
	maxSearchFiles: 1_000,
	/** `fs.replace`: maximum explicit file paths or skip paths per request. */
	maxReplacePaths: 1_000,
	/** `git.status`: at most this many entries, tracked changes before untracked files. */
	maxStatusEntries: 5_000,
	/** `git.log`: at most this many commits per page (default 50). */
	maxGitLogLimit: 200,
	/** Local post-HEAD draft snapshots: per-file ring size, wire-safe single snapshot bytes, node-wide store bytes, and tracked-file cap. */
	maxDraftSnapshotsPerFile: 100,
	/** Raw snapshot cap matching `maxReadBytes`; the node also enforces the serialized `fs.draftRead` reply fits `producerJsonBudgetForFrame()`. */
	maxDraftSnapshotBytes: 512 * KiB,
	maxDraftStoreBytes: 32 * MiB,
	maxDraftTrackedFiles: 500,
	/** `checkouts.list` and `checkouts.changed`: at most this many checkouts, each with at most `maxWorktrees`. */
	maxCheckouts: 512,
	maxWorktrees: 256,
	/** `CheckoutSettings.setupScript`, in UTF-16 units. */
	maxSetupScript: 4_096,
	maxUploadBytes: 256 * MiB,
	maxUploadChunkBytes: 512 * KiB,
	maxWatchesPerChannel: 64,
	maxPendingEnrolments: 16,
	maxActivePairTokens: 8,
	maxBridgeLineBytes: 1 * MiB,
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
	maxBotFailureDeliveries: 50,
	/** Shortest client fingerprint prefix `pika-node clients add` accepts, in hex characters. */
	minFingerprintPrefix: 20,
} as const;

/** Default and maximum `git.log` page sizes, and the largest accepted cursor offset. */
export const GIT_LOG_DEFAULT_LIMIT = 50;
export const GIT_LOG_MAX_LIMIT = LIMITS.maxGitLogLimit;
export const GIT_LOG_MAX_OFFSET = 1_000_000;

/**
 * Maximum inner UTF-8 JSON byte length that can be sealed as an AES-256-GCM `rec` body (16-byte tag,
 * unpadded base64url) inside a worst-case 135-byte outer routing frame while staying safely below
 * `maxFrameBytes` (default `1 MiB` = `1_048_576` B → `778_122` B).
 */
export function maxInnerJsonForFrame(maxFrameBytes: number = 1 * MiB): number {
	const frameBytes = Number.isFinite(maxFrameBytes) ? maxFrameBytes : 1 * MiB;
	return Math.min(LIMITS.maxRecordBytes, Math.max(64 * KiB, Math.floor(((frameBytes - 135) * 3) / 4) - 16 - 8_192));
}

/**
 * Target serialized inner UTF-8 JSON byte budget for daemon producers, leaving `60 KiB` of envelope
 * headroom below `maxInnerJsonForFrame(maxFrameBytes)` and capped at `LIMITS.maxProducerJsonBytes`.
 */
export function producerJsonBudgetForFrame(maxFrameBytes: number = 1 * MiB): number {
	return Math.min(LIMITS.maxProducerJsonBytes, maxInnerJsonForFrame(maxFrameBytes) - 60 * KiB);
}

/** Timings, mutable so tests can shorten them. */
export const timing = {
	heartbeatMs: 20_000,
	deadAfterMs: 45_000,
	helloTimeoutMs: 10_000,
	handshakeTimeoutMs: 10_000,
	pendingEnrolmentMs: 10 * 60_000,
	pairTokenTtlMs: 5 * 60_000,
	pairTokenRetentionMs: 5 * 60_000,
	outputFlushMs: 16,
	watchCoalesceMs: 100,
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
	"node_key_mismatch", "pair_token_invalid", "pair_token_expired", "pair_token_used", "pair_token_conflict", "pair_denied",
	"replay", "out_of_order", "decrypt_failed", "rekey_required", "too_large", "protocol_error",
] as const;
export type ChannelCloseCode = typeof CHANNEL_CLOSE_CODES[number];

export const ERROR_CODES = [
	"invalid", "unsupported", "not_found", "exists", "conflict", "too_large", "permission_denied", "forbidden",
	"is_a_directory", "not_a_directory", "outside_roots", "exited", "busy", "busy_queued", "origin_unavailable",
	"limit", "io", "magpie_unconfigured", "quota_unavailable",
	"upgrade_activation_pending", "controller_active_takeover_required", "cloud_control_disabled",
	"stale_controller", "model_unavailable",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

/**
 * What a daemon offers, in `welcome.capabilities`: core (`terminal`, `files`, `agent`) and optional
 * (`browser`, `desktop`, `rtc`, `lsp`, `search`, `magpie-quota`, `safe-write`, `dismiss-interruption`,
 * `file-review`, `fs-read-bytes`, `review-folder`, `magpie-images`, `file-history`) capability flags.
 *
 * `safe-write`: `fs.write` keeps a symbolic link, and of two writes from the same content it accepts one. A client saves
 * a file by itself, without a key press of the owner, only where this is offered.
 *
 * `dismiss-interruption`: the node answers `agent.dismiss_interruption`.
 *
 * `file-review`: Review of local Markdown files. Older nodes have only Direct.
 *
 * `fs-read-bytes`: the node answers ranged binary `fs.readBytes`.
 *
 * `review-folder`: Review of local LaTeX, Typst, and web folders.
 *
 * `web-page-read`: `fs.readBytes` enforces the strict web-page allowlist (`webPage: true`) and `fs.list` returns `realRoot`.
 *
 * `documents`: agents on this node have the document tools (`document_read`, `document_edit`, `document_script`, `document_create`) and can answer document comments.
 *
 * `message-id`: `agent.command` (`prompt`, `steer`, `follow_up`) and `agent.spawn` (`initialPrompt`) accept an optional ASCII `messageId` (1..64 printable ASCII chars) for at-most-once execution, reserving in-flight IDs and persisting the last 64 answers per agent.
 *
 * `cloud_agent_v1`: the node supports RFC-015 Cloud-to-Node core `Agent` control (`node.cloud_control_status`, `node.cloud_control_set`, `agent.take_over`, and `AgentInfo.controller`).
 *
 * `node-gc`: the node supports owner-only E2E Node GC (`node.gc_scan` and `node.gc_run`). Advertised ONLY in owner E2E `welcome.capabilities`.
 *
 * `magpie-images`: the node has a configured Magpie gateway connection and answers `images.listModels`, `images.generate`,
 * `images.read`, and `images.release` without exposing its credentials.
 *
 * `process-control`: the node answers `agent.process` (`stop`, `restart`, and a bounded, redacted `logs` tail) for a
 * managed process owned by the target agent's current session or one of its active child sessions.
 *
 * `file-history`: the node answers read-only `git.log`, accepts commit refs in `fs.gitShow`, and keeps ephemeral
 * post-HEAD draft snapshots (`fs.draftList`, `fs.draftSnapshot`, `fs.draftRead`).
 */
export const DOCUMENTS_CAPABILITY = "documents";
export const MESSAGE_ID_CAPABILITY = "message-id";
export const FS_READ_BYTES_CAPABILITY = "fs-read-bytes";
export const REVIEW_FOLDER_CAPABILITY = "review-folder";
export const WEB_PAGE_READ_CAPABILITY = "web-page-read";
export const CLOUD_AGENT_CAPABILITY = "cloud_agent_v1";
/** Offered besides `CAPABILITIES` while a Magpie gateway connection is configured on this node. */
export const MAGPIE_IMAGES_CAPABILITY = "magpie-images";
/** Offered by nodes that answer capability-gated `agent.process` (`stop` / `restart` / bounded `logs`). */
export const PROCESS_CONTROL_CAPABILITY = "process-control";
/** Offered by nodes that answer `git.log`, commit-ref `fs.gitShow`, and post-HEAD draft snapshots. */
export const FILE_HISTORY_CAPABILITY = "file-history";
/** Advertised ONLY in owner E2E `welcome.capabilities` (never over `/api/node/ws` or Cloud control). */
export const NODE_GC_CAPABILITY = "node-gc";
export const CAPABILITIES = [
	"terminal", "files", "agent", "browser", "desktop", "rtc", "lsp", "search", "magpie-quota", "safe-write", "dismiss-interruption", "file-review", FS_READ_BYTES_CAPABILITY, REVIEW_FOLDER_CAPABILITY, WEB_PAGE_READ_CAPABILITY, "pair-v2", DOCUMENTS_CAPABILITY, MESSAGE_ID_CAPABILITY, "sandbox", CLOUD_AGENT_CAPABILITY, NODE_GC_CAPABILITY, PROCESS_CONTROL_CAPABILITY, FILE_HISTORY_CAPABILITY,
] as const;
export type Capability = typeof CAPABILITIES[number];

/** Offered besides `CAPABILITIES`, only on machines the LaTeX engine exists for. `latex.status` tells whether it can run there. */
export const LATEX_CAPABILITY = "latex";
/** Offered alongside `LATEX_CAPABILITY` when the daemon supports compiling a LaTeX folder directly (`latex.compileFolder`). */
export const LATEX_FOLDER_CAPABILITY = "latex-folder";
export const LATEX_LIMITS = {
	files: 500,
	fileBytes: 20 * MiB,
	documentBytes: 200 * MiB,
	pdfBytes: 50 * MiB,
	chunkBytes: 384 * KiB,
	logChars: 16 * KiB,
} as const;

/** `TerminalInfo.role` of a setup script's terminal. */
export const SETUP_ROLE = "setup";
/** Environment of a `worktree.create` setup terminal. */
export const SETUP_ENV = { worktree: "PIKA_WORKTREE_PATH", checkout: "PIKA_CHECKOUT_PATH", branch: "PIKA_WORKTREE_BRANCH" } as const;
export const SERVICE_TIERS = ["standard", "fast", "flex"] as const;
export const AGENT_KINDS = ["agent", "conversation"] as const;
export const BOT_PERMISSION_MODES = ["read-only", "propose-only", "full-access"] as const;
export const BOT_TRIGGER_KINDS = [
	"chat", "cron", "interval", "once", "webhook", "chatroom", "look_around", "memory_upkeep",
] as const;
export const BOT_RUN_TRIGGER_KINDS = ["cron", "interval", "once", "look_around", "memory_upkeep"] as const;
export const BOT_RUN_STATUSES = ["queued", "running", "succeeded", "failed", "stopped"] as const;
export const BOT_NEED_KINDS = ["approval", "proposal", "suggestion", "question"] as const;
export const BOT_NEED_STATUSES = ["open", "resolved", "dismissed"] as const;
export const BOT_NEED_RESOLUTION_STATUSES = ["resolved", "dismissed"] as const;
export const ATTENTION_ITEM_KINDS = [
	"host_approval",
	"bot_question",
	"bot_need",
	"bot_memory_proposal",
	"isolated_quota_full",
	"bot_paused",
	"bot_failure",
	"node_offline",
	"doc_proposal",
	"doc_mention",
	"agent_question",
] as const;
export const ATTENTION_ITEM_STATES = [
	"open",
	"approved",
	"executing",
	"completed",
	"denied",
	"expired",
	"cancelled",
	"unknown",
	"resolved",
	"dismissed",
	"with_bot",
	"answered",
] as const;
export const ATTENTION_ITEM_SOURCES = ["conv", "pika", "docs", "node"] as const;
export const ATTENTION_ITEM_PRIORITIES = ["normal", "high"] as const;
export const ATTENTION_RESOLVE_ACTIONS = ["approve", "deny", "resolve", "dismiss", "answer"] as const;
export const BOT_WEBHOOK_PROVIDERS = ["generic", "github"] as const;
export const BOT_WEBHOOK_DELIVERY_STATUSES = ["buffered", "dispatched", "acked", "expired", "rejected"] as const;
export const STOP_TASK_KINDS = ["herder_launch", "herder_run", "council", "worker"] as const;
export const ORCHESTRATION_CARD_STATUSES = ["todo", "doing", "blocked", "done", "failed", "dropped"] as const;
export const ORCHESTRATION_WORKER_KINDS = ["agent", "swarm", "herder", "council"] as const;
export const ORCHESTRATION_WORKER_STATUSES = ["queued", "running", "waiting", "blocked", "done", "failed", "stopped"] as const;
export const ORCHESTRATION_WORKTREE_STATUSES = ["active", "merged", "conflict", "kept", "cleaned"] as const;
export const ORCHESTRATION_HERDER_STOP_SCOPES = ["launch", "run"] as const;
export const ORCHESTRATION_COMMAND_ACTIONS = [
	"set_swarm", "board_clear", "worker_steer", "worker_stop", "herder_stop", "council_stop", "stop",
] as const;
/** The longest name a user may give a terminal or a checkout, in UTF-16 units. */
export const TERMINAL_LABEL = 120;
export const CHECKOUT_NAME = 120;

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
	opts?: { exact?: boolean; open?: boolean; refine?: (parsed: T) => boolean; rawCheck?: Check },
): ObjSchema<T, S> {
	const parseFields: ParseFields = (value, into = {}) => {
		if (!isRecord(value)) return undefined;
		if (opts?.rawCheck && !opts.rawCheck(value)) return undefined;
		if (opts?.exact && !Object.keys(value).every(key => Object.hasOwn(shape, key) || Object.hasOwn(into, key))) return undefined;
		const parsed = parseShape(shape, value, into);
		if (!parsed) return undefined;
		if (opts?.open) {
			for (const key of Object.keys(value)) {
				if (Object.hasOwn(parsed, key)) continue;
				const field = data(value, key);
				if (field !== undefined) parsed[key] = field;
			}
		}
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
	openObj: <S extends Shape>(shape: S, opts?: { refine?: (parsed: Record<string, unknown> & InferShape<S>) => boolean; rawCheck?: Check }): ObjSchema<Record<string, unknown> & InferShape<S>, S> =>
		makeObj<S, Record<string, unknown> & InferShape<S>>(shape, { open: true, ...opts }),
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
const MESSAGE_ID = /^[\x21-\x7E]{1,64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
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

const str = (maxBytes: number) => s.str(v => typeof v === "string" && (v.length <= maxBytes / 3 || utf8Length(v) <= maxBytes));
const anyStr = s.str();
/** Nonblank single-line text of at most `max` UTF-16 units. */
const label = (max: number) => s.str(v => typeof v === "string" && v.trim().length > 0 && v.length <= max && !CONTROL.test(v));
/** Single-line text (may be empty) of at most `max` UTF-16 units with no control characters. */
const singleLineStr = (max: number) => s.str(v => typeof v === "string" && v.length <= max && !CONTROL.test(v));
const regexStr = (re: RegExp) => s.str(v => typeof v === "string" && re.test(v));
const id = regexStr(ID);
const requestId = regexStr(REQUEST_ID);
const messageIdSchema = regexStr(MESSAGE_ID);
export const isMessageId = s.guard(messageIdSchema);
const safeId = s.str(v => typeof v === "string" && SAFE_ID.test(v) && !v.includes(".."));
export const isSafeId = s.guard(safeId);
const projectIdSchema = s.str(v => typeof v === "string" && PROJECT_ID.test(v) && !v.includes(".."));
export const isProjectId = s.guard(projectIdSchema);
const botSlug = regexStr(BOT_SLUG);
export const isBotSlug = s.guard(botSlug);
const int = (min: number, max = Number.MAX_SAFE_INTEGER) => s.num(v => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max);
const finiteNum = s.num(v => typeof v === "number" && Number.isFinite(v));
const nonNegNum = s.num(v => typeof v === "number" && Number.isFinite(v) && v >= 0);
const unitRatio = s.num(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1);
const time = int(0);
export const isUnixMs = s.guard(time);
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

/** Outer WS transport version (`WS /api/node/ws` client-initiated ping); decoupled from inner E2E `PROTOCOL_VERSION = 1`. */
const transportVersion = s.lit(2);
export type TransportVersion = Infer<typeof transportVersion>;
/** A channel body as the server sees it: an object it forwards without reading. */
export type Body = Record<string, unknown>;

const limitsSchema = s.obj({ heartbeatSeconds: int(1), maxFrameBytes: int(1), maxChannels: int(1) });
export type Limits = Infer<typeof limitsSchema>;

const routeFrameSchema = s.obj({ channel: id, body: anyObj });
const routeCloseSchema = s.obj({ channel: id, code: label(64), reason: s.opt(label(200)) });
const nodeHelloSchema = s.obj({ host: label(255), version: label(64), protocolVersions: s.arr(int(1), 16, 1), publicKey: spki });
const nodeWelcomeSchema = s.obj({
	node: id,
	nodeName: label(64),
	serverVersion: label(64),
	limits: limitsSchema,
	transportVersion,
});
const routeOpenSchema = s.obj({ channel: id, client: s.obj({ session: label(64), userAgent: s.opt(label(512)), ip: s.opt(label(64)) }) });
const nodeInfoSchema = s.obj({
	id, name: label(64), host: s.opt(label(255)), online: s.bool, version: s.opt(label(64)),
	publicKey: s.opt(spki), connectedAt: s.opt(time), lastSeenAt: s.opt(time),
	/** Whether the agents of this node may use documents. Absent on an older server. */
	documentAccess: s.opt(s.bool),
});
const clientWelcomeSchema = s.obj({
	serverVersion: label(64),
	limits: limitsSchema,
	transportVersion,
	attentionSeq: s.opt(int(0)),
});
const nodesFrameSchema = s.obj({ items: s.arr(nodeInfoSchema, 1_000) });
const clientOpenSchema = s.obj({ ref: requestId, node: id });
const openedSchema = s.obj({ ref: requestId, channel: id, node: id });
const refusedSchema = s.obj({ ref: requestId, code: s.lit("unknown_node", "node_offline", "too_many_channels", "nodes_disabled") });
const cloudConvStatusSchema = s.obj({
	conversationId: safeId,
	status: label(64),
	archiveState: s.opt(label(64)),
	updatedAt: s.opt(time),
});
const attentionUpdatedSchema = s.obj({
	attentionSeq: int(0),
	itemId: label(256),
	kind: label(64),
	state: label(64),
	convId: s.opt(label(128)),
	botId: s.opt(label(128)),
	updatedAt: time,
});
const roomUpdatedSchema = s.obj({
	room: label(65),
});
const botItemsUpdatedSchema = s.obj({ botId: label(128) });

export type RouteFrame = Tagged<"type", "frame", typeof routeFrameSchema>;
export type RouteClose = Tagged<"type", "close", typeof routeCloseSchema>;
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
export type CloudConvStatus = Tagged<"type", "cloud_conv_status", typeof cloudConvStatusSchema>;
export type AttentionUpdated = Tagged<"type", "attention_updated", typeof attentionUpdatedSchema>;
export type AttentionUpdatedFrame = AttentionUpdated;
export type RoomUpdated = Tagged<"type", "room_updated", typeof roomUpdatedSchema>;
export type BotItemsUpdated = Tagged<"type", "bot_items_updated", typeof botItemsUpdatedSchema>;

const clientToServerSchemas = { open: clientOpenSchema, frame: routeFrameSchema, close: routeCloseSchema, ping: s.empty, pong: s.empty };
const serverToClientSchemas = {
	welcome: clientWelcomeSchema,
	nodes: nodesFrameSchema,
	opened: openedSchema,
	refused: refusedSchema,
	frame: routeFrameSchema,
	close: routeCloseSchema,
	pong: s.empty,
	cloud_conv_status: cloudConvStatusSchema,
	attention_updated: attentionUpdatedSchema,
	room_updated: roomUpdatedSchema,
	bot_items_updated: botItemsUpdatedSchema,
};

export type ClientToServer = TaggedUnion<typeof clientToServerSchemas>;
export type ServerToClient = TaggedUnion<typeof serverToClientSchemas>;

export const parseClientToServer = parser<ClientToServer>(clientToServerSchemas);
export const parseServerToClient = parser<ServerToClient>(serverToClientSchemas);

// ---------------------------------------------------------------------------------------------------------------
// 3. End-to-end channel bodies & client keys

const P256_RAW = 65;
const SIGNATURE = 64;
const pairPid = b64url(6, 16);
const pairProof = b64url(32, 32);
const pairCheckCode = regexStr(/^[0-9]{4}$/);
const pairTokenModeSchema = s.lit("direct", "confirm_on_approver");
export type PairTokenMode = Infer<typeof pairTokenModeSchema>;
const pairResolvedOutcomeSchema = s.lit("approved", "denied", "conflict", "expired", "cancelled");
export type PairResolvedOutcome = Infer<typeof pairResolvedOutcomeSchema>;
const hs3PairProofSchema = s.obj({ pid: pairPid, proof: pairProof });
export type Hs3PairProof = Infer<typeof hs3PairProofSchema>;

const channelBodySchemas = {
	hs1: s.obj({ v: int(1), clientKey: spki, eph: b64url(P256_RAW, P256_RAW), label: s.opt(label(64)) }),
	hs2: s.obj({ v: int(1), nodeKey: spki, eph: b64url(P256_RAW, P256_RAW), sig: b64url(SIGNATURE, SIGNATURE) }),
	hs3: s.obj({ sig: b64url(SIGNATURE, SIGNATURE), pair: s.opt(hs3PairProofSchema) }),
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
export interface ClientKey { fingerprint: string; publicKey: string; label: string; addedAt: number; role: ClientRole }
export interface ClientsFile { version: 1; clients: ClientKey[] }
export interface PendingClient { fingerprint: string; publicKey: string; label: string; at: number }
/** A pending `confirm_on_approver` pairing request waiting for 4-digit check-code approval on an authorized browser. */
export interface PendingPairRequest { pid: string; label: string; checkCode: string; remainingMs?: number; expiresAt?: number; createdAt?: number }

// ---------------------------------------------------------------------------------------------------------------
// 4. Inner domain schemas & types

const snapshotSchema = s.obj({ data: str(LIMITS.maxSnapshotBytes), cols, rows, outputSequence: int(0) });
export type Snapshot = Infer<typeof snapshotSchema>;

const terminalInfoSchema = s.obj({
	terminalId: id, title: str(4 * KiB), cwd: absPath, cols, rows, pid: int(0), createdAt: time,
	argv: s.arr(anyStr, LIMITS.maxArgv + 2, 1), exited: s.opt(exitStatus),
	label: s.opt(label(TERMINAL_LABEL)), checkoutId: s.opt(checkoutIdSchema), worktreePath: s.opt(absPath), role: s.opt(label(32)),
});
export type TerminalInfo = Infer<typeof terminalInfoSchema>;

/** `ctimeMs` also changes when a program puts a file back with its old `mtimeMs`. `fs.read` and `fs.write` tell it. */
const statSchema = s.obj({ size: time, mtimeMs: time, ctimeMs: s.opt(time), hash: s.opt(hex64) });
export type Stat = Infer<typeof statSchema>;
export interface DirEntry { name: string; kind: "file" | "dir" | "symlink" | "other"; size: number; mtimeMs: number }

/** Per-checkout settings (`checkout.update`), kept in `config.json` by checkout id. */
const checkoutSettingsSchema = s.exact({ worktreeBase: s.opt(label(255)), setupScript: s.opt(script) });
/** Tolerant inbound checkout settings reader preserving N-1 compatibility with `0.11.0` nodes that still emit legacy `worktreeLocation`. */
const tolerantCheckoutSettingsSchema = s.obj({ worktreeBase: s.opt(label(255)), setupScript: s.opt(script) });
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
		settings: tolerantCheckoutSettingsSchema, worktrees: s.arr(worktreeSchema, LIMITS.maxWorktrees), truncated: s.opt(s.lit(true)),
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
const COMMIT_FULL = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const gitCommitSchema = regexStr(/^[0-9a-fA-F]{7,40}$/);
export const isGitCommit: Check = gitCommitSchema.check;
const gitLogCursorSchema = s.str(v => typeof v === "string" && parseGitLogCursor(v) !== undefined);
export const isGitLogCursor: Check = gitLogCursorSchema.check;
/** Repository-relative path with `/` separators: never absolute, empty, `.` or `..`. */
const gitRelPathSchema = s.str(v =>
	typeof v === "string" && v.length > 0 && str(LIMITS.maxPathBytes).check(v) && !v.includes("\0") && !v.startsWith("/") &&
	v.split("/").every(part => part !== "" && part !== "." && part !== ".."),
);
/** `fs.gitShow.pathAtCommit`: additionally rejects leading `-` options and `:` object-spec injection. */
const gitShowPathAtCommitSchema = s.str(v =>
	gitRelPathSchema.check(v) && !(v as string).startsWith("-") && !(v as string).includes(":"),
);
const draftIdSchema = regexStr(/^[0-9a-f]{16}$/);

/** Formats a `git.log` cursor pinned to `headCommit` and `offset`. */
export function formatGitLogCursor(headCommit: string, offset: number): string {
	if (!COMMIT_FULL.test(headCommit) || !Number.isSafeInteger(offset) || offset < 0 || offset > GIT_LOG_MAX_OFFSET) {
		throw new RangeError("invalid git.log cursor");
	}
	return `${headCommit}:${offset}`;
}

/** Parses a `git.log` cursor strictly; undefined when malformed or out of bounds. */
export function parseGitLogCursor(cursor: string): { headCommit: string; offset: number } | undefined {
	if (typeof cursor !== "string") return undefined;
	const match = /^((?:[0-9a-f]{40}|[0-9a-f]{64})):(0|[1-9][0-9]*)$/.exec(cursor);
	if (!match) return undefined;
	const offset = Number(match[2]);
	if (!Number.isSafeInteger(offset) || offset > GIT_LOG_MAX_OFFSET) return undefined;
	return { headCommit: match[1]!, offset };
}
const signalSchema = s.lit("SIGTERM", "SIGHUP", "SIGINT", "SIGKILL");
export type Signal = Infer<typeof signalSchema>;

export interface GitStatusEntry { path: string; x: string; y: string; from?: string; conflict?: true; submodule?: true; indexHash?: string }
/** `head` is the commit that is checked out without a branch. */
export interface GitStatus { top: string; branch?: string; head?: string; entries: GitStatusEntry[]; truncated: boolean }

/** One read-only Git history row; `timestamp` is Unix milliseconds and `path` is the path at that commit. */
export interface GitLogEntry { commit: string; timestamp: number; author: string; subject: string; path: string }
/** `ok` is always `true`: a path outside a Git work tree answers `inRepo: false` with no entries. */
export interface GitLogResult { ok: true; inRepo: boolean; headCommit: string | null; entries: GitLogEntry[]; nextCursor?: string }
/** One ephemeral post-HEAD draft snapshot. */
export interface DraftEntry { id: string; timestamp: number; size: number; sha256: string; summary?: string; actor?: string }
export interface DraftListResult { headCommit: string | null; drafts: DraftEntry[] }
export interface DraftSnapshotResult { recorded: boolean; headCommit: string | null; draft?: DraftEntry }
export interface DraftReadResult { content: string; timestamp: number; sha256: string; summary?: string; actor?: string }

const gitLogEntrySchema = s.obj({
	commit: regexStr(COMMIT_FULL), timestamp: time, author: singleLineStr(256), subject: singleLineStr(2048), path: gitRelPathSchema,
});
export const gitLogResultSchema = s.obj({
	ok: s.lit(true), inRepo: s.bool, headCommit: s.nullable(regexStr(COMMIT_FULL)),
	entries: s.arr(gitLogEntrySchema, LIMITS.maxGitLogLimit), nextCursor: s.opt(gitLogCursorSchema),
});
export const isGitLogResult: Check = gitLogResultSchema.check;
export const draftEntrySchema = s.obj({
	id: draftIdSchema, timestamp: time, size: int(0, LIMITS.maxDraftSnapshotBytes), sha256: hex64,
	summary: s.opt(singleLineStr(200)), actor: s.opt(singleLineStr(120)),
});
export const draftListResultSchema = s.obj({
	headCommit: s.nullable(regexStr(COMMIT_FULL)), drafts: s.arr(draftEntrySchema, LIMITS.maxDraftSnapshotsPerFile),
});
export const draftSnapshotResultSchema = s.obj({
	recorded: s.bool, headCommit: s.nullable(regexStr(COMMIT_FULL)), draft: s.opt(draftEntrySchema),
});
export const draftReadResultSchema = s.obj({
	content: str(LIMITS.maxDraftSnapshotBytes), timestamp: time, sha256: hex64,
	summary: s.opt(singleLineStr(200)), actor: s.opt(singleLineStr(120)),
});
export const isDraftListResult: Check = draftListResultSchema.check;
export const isDraftSnapshotResult: Check = draftSnapshotResultSchema.check;
export const isDraftReadResult: Check = draftReadResultSchema.check;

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
/** Validates and trims an agent response language name (mirrors `packages/agent-modules/language/index.ts`). */
export function normalizeAgentLanguage(value: unknown): string | undefined {
	if (typeof value !== "string" || /\p{Cc}/u.test(value)) return undefined;
	const name = value.trim();
	const length = [...name].length;
	return length >= 1 && length <= 40 && !/^(?:reset|default)$/i.test(name) ? name : undefined;
}
const agentLanguageName = s.str((v): v is string => normalizeAgentLanguage(v) !== undefined);
export const isAgentLanguage = s.guard(agentLanguageName);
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
	lastRunAt: s.opt(s.nullable(time)),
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
	lastRunAt: s.opt(s.nullable(time)),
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
	lastRunAt: s.opt(s.nullable(time)),
	lastStatus: s.opt(s.nullable(botRunStatusSchema)),
	createdAt: time,
	updatedAt: time,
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
		hostMovedAt: s.opt(s.nullable(time)),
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
		createdAt: time,
		updatedAt: time,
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
	startedAt: time,
	finishedAt: s.opt(s.nullable(time)),
});
export type BotRunRecord = Infer<typeof botRunRecordSchema>;
export const isBotRunRecord = s.guard(botRunRecordSchema);

/**
 * The longest answer that a run's summary holds whole. It is a little less than the field takes, so that a cut summary
 * is always longer than a whole one: the server keeps no field of a run that it does not know, so the length is the sign.
 */
const MAX_WHOLE_SUMMARY_BYTES = 16 * KiB - 14;

export function botRunSummary(answer: string): string {
	if (utf8Length(answer) <= MAX_WHOLE_SUMMARY_BYTES) return answer;
	const bytes = new TextEncoder().encode(answer);
	let end = MAX_WHOLE_SUMMARY_BYTES;
	// Not inside a character.
	while ((bytes[end]! & 0xc0) === 0x80) end--;
	return `${new TextDecoder().decode(bytes.subarray(0, end))}\n…`;
}

/** Whether `summary` is only the start of the answer. Older nodes cut it at the field's end, which is longer still. */
export const isBotRunSummaryCut = ({ summary }: Pick<BotRunRecord, "summary">): boolean => utf8Length(summary ?? "") > MAX_WHOLE_SUMMARY_BYTES;


/** Limits shared by the Bot `bot_ask` tool and a Bot-controlled Agent's `ask_user` tool. */
export const BOT_ASK_LIMITS = {
	minQuestions: 1,
	maxQuestions: 3,
	minOptions: 2,
	maxOptions: 4,
	questionChars: 1_000,
	labelChars: 80,
	detailChars: 160,
} as const;

export const QUESTION_DELIVERIES = ["pending", "held", "delivered", "failed"] as const;
const questionDeliverySchema = s.lit(...QUESTION_DELIVERIES);
export type QuestionDelivery = Infer<typeof questionDeliverySchema>;
export const isQuestionDelivery = s.guard(questionDeliverySchema);

const questionOptionSchema = s.obj({
	label: str(1 * KiB),
	detail: s.opt(str(1 * KiB)),
});
export type QuestionOption = Infer<typeof questionOptionSchema>;
export const isQuestionOption = s.guard(questionOptionSchema);

const questionSchema = s.obj({
	question: str(8 * KiB),
	options: s.arr(questionOptionSchema, 16),
});
export type Question = Infer<typeof questionSchema>;
export const isQuestion = s.guard(questionSchema);
const questionItemSchema = s.obj({ no: int(1), title: s.opt(str(1 * KiB)) });
export type QuestionItem = Infer<typeof questionItemSchema>;
export const isQuestionItem = s.guard(questionItemSchema);
const questionAgentSchema = s.obj({
	nodeId: label(256),
	agentId: label(256),
	requestId: label(256),
	name: s.opt(str(1 * KiB)),
	online: s.bool,
});
export type QuestionAgent = Infer<typeof questionAgentSchema>;
export const isQuestionAgent = s.guard(questionAgentSchema);
const questionUnusedSchema = s.obj({
	answers: s.arr(str(32 * KiB), 8),
	from: s.opt(label(64)),
});
export type QuestionUnused = Infer<typeof questionUnusedSchema>;
export const isQuestionUnused = s.guard(questionUnusedSchema);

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
	createdAt: time,
	resolvedAt: s.opt(s.nullable(time)),
	questions: s.opt(s.arr(questionSchema, 8)),
	answers: s.opt(s.arr(str(32 * KiB), 8)),
	answeredFrom: s.opt(label(64)),
});
export type BotNeedRecord = Infer<typeof botNeedRecordSchema>;
export const isBotNeedRecord = s.guard(botNeedRecordSchema);

const botNeedFailureSchema = s.obj({
	kind: s.lit("failed", "missed"),
	/** The automation's id, the key of a built-in job, or `webhook:` and the id of the automation or the webhook. */
	task: nonBlankString(256),
	/** A `webhook` is run again only by `bot.webhook.run_again`: `bot.run.trigger` would run without its payload. */
	triggerKind: s.lit(...BOT_RUN_TRIGGER_KINDS, "webhook"),
	automationId: s.opt(safeId),
	count: int(1),
	/** When the newest failure happened, or the newest missed run was due. */
	lastAt: time,
	/**
	 * Of a webhook: the failed deliveries that can run again, the newest first, and until when the server keeps their
	 * payloads. `count` may be higher, as only the newest are listed. Never anything of a payload.
	 */
	deliveries: s.opt(s.arr(s.obj({ id: safeId, expiresAt: time }), LIMITS.maxBotFailureDeliveries)),
	/** The newest run that `bot.webhook.run_again` started for it. While it works, no other can start. */
	againRunId: s.opt(safeId),
});
export type BotNeedFailure = Infer<typeof botNeedFailureSchema>;
const isBotNeedFailure = s.guard(botNeedFailureSchema);
/**
 * What a need says about a scheduled task that failed or was missed. It stands in `metadata.failure` of a `suggestion`
 * and is no kind of its own: the server refuses kinds it does not know, and an older app shows title and text as they are.
 */
export function botNeedFailure(need: Pick<BotNeedRecord, "metadata">): BotNeedFailure | undefined {
	const failure = need.metadata?.failure;
	return isBotNeedFailure(failure) ? failure : undefined;
}

// Unified Attention / Needs-you domain schemas (`docs/specs/DOMAIN.md`, RFC-016 Phase C)
const attentionItemKindSchema = s.lit(...ATTENTION_ITEM_KINDS);
export type AttentionItemKind = Infer<typeof attentionItemKindSchema>;
export const isAttentionItemKind = s.guard(attentionItemKindSchema);

const attentionItemStateSchema = s.lit(...ATTENTION_ITEM_STATES);
export type AttentionItemState = Infer<typeof attentionItemStateSchema>;
export const isAttentionItemState = s.guard(attentionItemStateSchema);

const attentionItemSourceSchema = s.lit(...ATTENTION_ITEM_SOURCES);
export type AttentionItemSource = Infer<typeof attentionItemSourceSchema>;
export const isAttentionItemSource = s.guard(attentionItemSourceSchema);

const attentionItemPrioritySchema = s.lit(...ATTENTION_ITEM_PRIORITIES);
export type AttentionItemPriority = Infer<typeof attentionItemPrioritySchema>;
export const isAttentionItemPriority = s.guard(attentionItemPrioritySchema);

const attentionResolveActionSchema = s.lit(...ATTENTION_RESOLVE_ACTIONS);
export type AttentionResolveAction = Infer<typeof attentionResolveActionSchema>;
export const isAttentionResolveAction = s.guard(attentionResolveActionSchema);

export const attentionItemSchema = s.obj({
	id: label(256),
	itemId: label(256),
	kind: attentionItemKindSchema,
	source: attentionItemSourceSchema,
	state: attentionItemStateSchema,
	status: s.opt(attentionItemStateSchema),
	priority: attentionItemPrioritySchema,
	attentionSeq: int(0),
	projRev: int(1),
	convId: s.opt(s.nullable(label(128))),
	botId: s.opt(s.nullable(label(128))),
	nodeId: s.opt(s.nullable(label(128))),
	docId: s.opt(s.nullable(label(128))),
	toolName: s.opt(s.nullable(label(128))),
	title: s.opt(s.nullable(str(1_024))),
	body: s.opt(s.nullable(str(64 * KiB))),
	targetSummary: s.opt(s.nullable(str(2 * KiB))),
	frozenPolicyTarget: s.opt(s.nullable(anyObj)),
	metadata: s.opt(s.nullable(anyObj)),
	resolution: s.opt(s.nullable(str(16 * KiB))),
	expiresAt: s.opt(s.nullable(time)),
	createdAt: time,
	updatedAt: time,
	resolvedAt: s.opt(s.nullable(time)),
	questions: s.opt(s.arr(questionSchema, 8)),
	answers: s.opt(s.arr(str(32 * KiB), 8)),
	answeredFrom: s.opt(label(64)),
	delivery: s.opt(questionDeliverySchema),
	item: s.opt(questionItemSchema),
	agent: s.opt(questionAgentSchema),
	unused: s.opt(questionUnusedSchema),
});
export type AttentionItem = Infer<typeof attentionItemSchema>;
export const isAttentionItem = s.guard(attentionItemSchema);
/** The question fields of an `AttentionItemView` for a `bot_question` or `agent_question`. */
export type QuestionView = Pick<
	AttentionItem,
	"questions" | "answers" | "answeredFrom" | "delivery" | "item" | "agent" | "unused"
>;

export const attentionClosedEntrySchema = s.obj({
	itemId: label(256),
	kind: attentionItemKindSchema,
	convId: s.opt(s.nullable(label(128))),
	botId: s.opt(s.nullable(label(128))),
	closedState: attentionItemStateSchema,
	attentionSeq: int(0),
	closedAt: time,
});
export type AttentionClosedEntry = Infer<typeof attentionClosedEntrySchema>;
export const isAttentionClosedEntry = s.guard(attentionClosedEntrySchema);

export const attentionListResponseSchema = s.obj({
	attentionSeq: int(0),
	items: s.arr(attentionItemSchema, 1_000),
	closed: s.opt(s.arr(attentionClosedEntrySchema, 1_000)),
	hasMore: s.opt(s.bool),
});
export type AttentionListResponse = Infer<typeof attentionListResponseSchema>;
export const isAttentionListResponse = s.guard(attentionListResponseSchema);

export const attentionResolveRequestSchema = s.obj({
	action: attentionResolveActionSchema,
	reason: s.opt(str(4 * KiB)),
	answers: s.opt(s.arr(str(32 * KiB), 8)),
	from: s.opt(label(64)),
	resolution: s.opt(str(16 * KiB)),
});
export type AttentionResolveRequest = Infer<typeof attentionResolveRequestSchema>;
export const isAttentionResolveRequest = s.guard(attentionResolveRequestSchema);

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
		createdAt: time,
		updatedAt: time,
		lastDeliveryAt: s.opt(s.nullable(time)),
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
	receivedAt: time,
	expiresAt: time,
	dispatchedAt: s.opt(s.nullable(time)),
	ackedAt: s.opt(s.nullable(time)),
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

// Unified outer Node WS (`WS /api/node/ws`) framing: E2E tunnel + sync pushes + relay/catalog/board/rooms.
const nodeToServerSchemas = {
	hello: nodeHelloSchema,
	frame: routeFrameSchema,
	close: routeCloseSchema,
	ping: s.empty,
	pong: s.empty,
	pending_deletes_ack: s.obj({ sessionIds: s.arr(safeId, 1_000) }),
	"agent.sync": s.obj({ agents: s.arr(anyObj, LIMITS.maxCatalogAgents), pruneMissing: s.opt(s.bool) }),
	"agent.upsert": s.openObj(
		{ agent: s.opt(anyObj), agentId: s.opt(safeId) },
		{ refine: m => m.agent !== undefined || m.agentId !== undefined },
	),
	"agent.remove": s.obj({ agentId: safeId }),
	"session.upsert": s.openObj(
		{ sessions: s.opt(s.arr(anyObj, LIMITS.maxCatalogAgents)), sessionId: s.opt(safeId) },
		{ refine: m => m.sessions !== undefined || m.sessionId !== undefined },
	),
	"session.remove": s.obj(
		{ sessionIds: s.opt(s.arr(safeId, LIMITS.maxCatalogAgents)), sessionId: s.opt(safeId) },
		{ refine: m => m.sessionIds !== undefined || m.sessionId !== undefined },
	),
	send: s.openObj({
		fromSessionId: s.opt(safeId), toSessionId: s.opt(safeId), to: s.opt(safeId),
		room: s.opt(singleLineStr(128)), text: s.opt(str(64 * KiB)), payload: s.opt(anyObj),
		clientId: s.opt(safeId), urgent: s.opt(s.bool), replyTo: s.opt(safeId),
		hops: s.opt(int(0, 64)), mentions: s.opt(s.arr(label(128), 64)),
	}),
	ack: s.obj(
		{ messageId: s.opt(safeId), id: s.opt(safeId), sessionId: s.opt(safeId), fromSessionId: s.opt(safeId) },
		{ refine: m => m.messageId !== undefined || m.id !== undefined },
	),
	state: s.obj({
		sessionId: s.opt(safeId), fromSessionId: s.opt(safeId), state: s.opt(label(64)),
		name: s.opt(str(200)), title: s.opt(str(200)), model: s.opt(str(200)),
	}),
	board_update: s.obj({
		sessionId: s.opt(safeId), fromSessionId: s.opt(safeId),
		cards: s.opt(s.arr(orchestrationBoardCardSchema, 512)),
		data: s.opt(s.union(anyObj, s.arr(anyObj, 512))),
	}),
	"room.join": s.obj({ room: label(128), sessionId: safeId }),
	"room.leave": s.obj({ room: label(128), sessionId: safeId }),
};

const relayInboundMessageSchema = s.openObj({
	id: s.opt(safeId), messageId: s.opt(safeId), toSessionId: s.opt(safeId), sessionId: s.opt(safeId),
	fromSessionId: s.opt(s.nullable(safeId)), from: s.opt(anyObj), room: s.opt(s.nullable(singleLineStr(128))),
	mention: s.opt(s.bool), text: s.opt(str(64 * KiB)), payload: s.opt(anyObj),
	urgent: s.opt(s.bool), replyTo: s.opt(s.nullable(safeId)), hops: s.opt(int(0)),
	sentAt: s.opt(time), ts: s.opt(time),
});

const serverToNodeSchemas = {
	welcome: nodeWelcomeSchema,
	open: routeOpenSchema,
	frame: routeFrameSchema,
	close: routeCloseSchema,
	pong: s.empty,
	pending_deletes: s.obj({ sessionIds: s.arr(safeId, 1_000) }),
	settings_sync: s.obj({ scope: label(64), revision: int(0) }),
	"agent.sync.ok": s.openObj({
		assignments: s.opt(s.arr(anyObj, LIMITS.maxCatalogAgents)),
		rooms: s.opt(s.arr(anyObj, 512)),
	}),
	"agent.upsert.ok": s.openObj({
		agentId: s.opt(safeId), workspaceId: s.opt(s.nullable(safeId)), projectKey: s.opt(s.nullable(projectKey)),
		rooms: s.opt(s.arr(singleLineStr(128), 128)), assignments: s.opt(s.arr(anyObj, 16)), skipped: s.opt(s.bool),
	}),
	"agent.remove.ok": s.obj({ removed: s.bool }),
	"session.upsert.ok": s.obj({ count: int(0), total: int(0) }),
	"session.remove.ok": s.obj({ count: int(0) }),
	deliver: relayInboundMessageSchema,
	message: relayInboundMessageSchema,
	sent: s.openObj({
		clientId: s.opt(safeId), id: s.opt(safeId), status: label(64), reason: s.opt(label(64)),
		room: s.opt(singleLineStr(128)), to: s.opt(anyObj),
		notified: s.opt(s.arr(anyObj, 512)), unmatched: s.opt(s.arr(anyStr, 512)),
	}),
	send_ack: s.openObj({
		clientId: s.opt(safeId), id: s.opt(safeId), status: s.opt(label(64)), reason: s.opt(label(64)),
	}),
	board_update: s.openObj({
		fromSessionId: s.opt(s.nullable(safeId)), sessionId: s.opt(safeId),
		data: s.opt(s.union(anyObj, s.arr(anyObj, 512))), cards: s.opt(s.arr(anyObj, 512)), ts: s.opt(time),
	}),
	room: s.openObj({ room: s.opt(singleLineStr(128)), action: s.opt(label(64)) }),
	status: s.openObj({ status: s.opt(label(64)) }),
	"workspace.sync": s.openObj({
		agentId: s.opt(safeId), workspaceId: s.opt(s.nullable(safeId)), rooms: s.opt(s.arr(singleLineStr(128), 128)),
		assignments: s.opt(s.arr(anyObj, LIMITS.maxCatalogAgents)), updates: s.opt(s.arr(anyObj, LIMITS.maxCatalogAgents)),
	}),
	error: s.openObj({ code: label(64), message: s.opt(str(4 * KiB)) }),
};

export type NodeToServer = TaggedUnion<typeof nodeToServerSchemas>;
export type ServerToNode = TaggedUnion<typeof serverToNodeSchemas>;

export const parseNodeToServer = parser<NodeToServer>(nodeToServerSchemas);
export const parseServerToNode = parser<ServerToNode>(serverToNodeSchemas);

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

const askUserOptionSchema = s.obj({
	id: label(64), label: str(512), description: s.opt(str(2 * KiB)),
	badge: s.opt(label(64)), recommended: s.opt(s.bool),
});
export type AskUserOption = Infer<typeof askUserOptionSchema>;

const askUserQuestionSchema = s.obj({
	id: label(64), prompt: str(4 * KiB), header: s.opt(label(64)), description: s.opt(str(4 * KiB)),
	kind: s.opt(s.lit("single", "multi", "text")), options: s.opt(s.arr(askUserOptionSchema, 16)),
	allowOther: s.opt(s.bool), placeholder: s.opt(str(512)), required: s.opt(s.bool),
});
export type AskUserQuestion = Infer<typeof askUserQuestionSchema>;

const askUserPayload = s.obj({
	title: s.opt(str(1_024)), description: s.opt(str(4 * KiB)),
	questions: s.arr(askUserQuestionSchema, 8, 1), submitLabel: s.opt(label(64)),
});
export type AskUserPayload = Infer<typeof askUserPayload>;

const askUserAnswerSchema = s.obj({
	questionId: label(64), selected: s.opt(s.arr(label(64), 16)), otherText: s.opt(str(8 * KiB)),
});
export type AskUserAnswer = Infer<typeof askUserAnswerSchema>;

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
	ask_user: s.obj({ ...uiReqTimed, payload: askUserPayload }),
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
	window: int(0), systemPrompt: int(0), toolDefinitions: int(0), userMessages: int(0),
	assistantText: int(0), toolCalls: int(0), toolResults: int(0), thinking: int(0),
});
export type AgentContextBreakdown = Infer<typeof agentContextBreakdownSchema>;

export const AGENT_CONTEXT_CATEGORIES = [
	"systemPrompt",
	"toolDefinitions",
	"userMessages",
	"assistantText",
	"toolCalls",
	"toolResults",
	"thinking",
] as const;
const agentContextCategorySchema = s.lit(...AGENT_CONTEXT_CATEGORIES);
export type AgentContextCategory = Infer<typeof agentContextCategorySchema>;
export const isAgentContextCategory = s.guard(agentContextCategorySchema);

export interface AgentContextSystemSection {
	title: string;
	text: string;
	tokens: number;
	truncated?: boolean;
}

export interface AgentContextToolDefinition {
	name: string;
	description?: string;
	parameters?: unknown;
	tokens: number;
	truncated?: boolean;
}

export interface AgentContextMessageItem {
	index: number;
	role: string;
	label?: string;
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	text: string;
	chars: number;
	tokens: number;
	truncated?: boolean;
	/** Companion payload paired by `toolCallId` (response text when viewing `toolCalls`, call arguments when viewing `toolResults`). */
	pairedText?: string;
	pairedChars?: number;
	pairedTokens?: number;
	pairedTruncated?: boolean;
	pairedIsError?: boolean;
}

export interface AgentContextDetailsResult {
	agentId: string;
	sessionId: string;
	source: "live" | "snapshot";
	category?: AgentContextCategory;
	provider?: string;
	model?: string;
	window: number;
	breakdown: AgentContextBreakdown;
	systemPrompt?: {
		text: string;
		chars: number;
		tokens: number;
		sections?: AgentContextSystemSection[];
		truncated?: boolean;
	};
	toolDefinitions?: {
		count: number;
		tokens: number;
		tools: AgentContextToolDefinition[];
		truncated?: boolean;
	};
	items?: {
		category: Exclude<AgentContextCategory, "systemPrompt" | "toolDefinitions">;
		totalCount: number;
		tokens: number;
		entries: AgentContextMessageItem[];
		truncated?: boolean;
	};
}

const agentToolStatsSchema = s.obj({
	totalCalls: int(0), errorCount: int(0), totalDurationMs: nonNegNum,
	byTool: s.arr(agentToolStatEntrySchema, 256), hotspots: s.arr(agentToolHotspotSchema, 64),
});
export type AgentToolStats = Infer<typeof agentToolStatsSchema>;

const agentRecentStepSchema = s.obj({
	kind: label(24),
	what: s.opt(label(64)),
	at: time,
	live: s.opt(s.bool),
	n: s.opt(int(1)),
	bad: s.opt(s.bool),
});
export type AgentRecentStep = Infer<typeof agentRecentStepSchema>;
export const isAgentRecentStep = s.guard(agentRecentStepSchema);

const agentTelemetrySnapshotSchema = s.obj({
	tokensPerSec: s.opt(nonNegNum), sparkline: s.opt(s.arr(nonNegNum, 64)), ttftMs: s.opt(nonNegNum),
	usage: s.opt(agentUsageTelemetrySchema), contextBreakdown: s.opt(agentContextBreakdownSchema),
	turns: s.opt(s.arr(agentTurnTelemetrySchema, 64)), toolStats: s.opt(agentToolStatsSchema),
	chatrooms: s.opt(s.arr(agentChatroomSummarySchema, 64)),
	recent: s.opt(s.arr(agentRecentStepSchema, 8)),
	compactions: s.opt(int(0)),
	models: s.opt(s.arr(label(160), 8)),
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
	id: label(256), name: s.opt(label(256)), reasoning: s.opt(s.bool), thinkingLevels: s.opt(s.arr(agentThinkingLevel, 8)), contextWindow: s.opt(int(1)), cost: s.opt(agentModelCostSchema),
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

const FORBIDDEN_QUOTA_KEYS = [
	"apiKey", "token", "key", "secret", "credentials", "credential", "env", "pin", "email", "user", "authorization",
] as const;
const noForbiddenQuotaKeys: Check = v => isRecord(v) && FORBIDDEN_QUOTA_KEYS.every(k => data(v, k) === undefined);
const percentNum = s.num(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);

const magpieQuotaWindowSchema = s.obj(
	{
		label: label(256),
		remaining: s.opt(percentNum),
		resetsAt: s.opt(time),
		credits: s.opt(s.bool),
		unlimited: s.opt(s.bool),
	},
	{ rawCheck: noForbiddenQuotaKeys },
);
export type MagpieQuotaWindow = Infer<typeof magpieQuotaWindowSchema>;
export const isMagpieQuotaWindow = s.guard(magpieQuotaWindowSchema);

const magpieQuotaCardSchema = s.obj(
	{
		label: label(256),
		windows: s.arr(magpieQuotaWindowSchema, 32),
	},
	{ rawCheck: noForbiddenQuotaKeys },
);
export type MagpieQuotaCard = Infer<typeof magpieQuotaCardSchema>;
export const isMagpieQuotaCard = s.guard(magpieQuotaCardSchema);

const magpieQuotaGroupSchema = s.obj(
	{
		provider: label(256),
		models: s.arr(label(256), 2_048),
		catalogModelIds: s.opt(s.arr(label(256), 2_048)),
		selected: s.opt(s.bool),
		note: s.opt(singleLineStr(512)),
		shared: s.opt(s.bool),
		uncertain: s.opt(s.bool),
		cards: s.arr(magpieQuotaCardSchema, 64),
	},
	{ rawCheck: noForbiddenQuotaKeys },
);
export type MagpieQuotaGroup = Infer<typeof magpieQuotaGroupSchema>;
export const isMagpieQuotaGroup = s.guard(magpieQuotaGroupSchema);

const magpieQuotaReportSchema = s.obj(
	{
		fetchedAt: time,
		groups: s.arr(magpieQuotaGroupSchema, 128),
	},
	{ rawCheck: noForbiddenQuotaKeys },
);
export type MagpieQuotaReport = Infer<typeof magpieQuotaReportSchema>;
export const isMagpieQuotaReport = s.guard(magpieQuotaReportSchema);

const magpieQuotaResultSchema = s.obj(
	{
		report: magpieQuotaReportSchema,
	},
	{ rawCheck: noForbiddenQuotaKeys },
);
export type MagpieQuotaResult = Infer<typeof magpieQuotaResultSchema>;
export const isMagpieQuotaResult = s.guard(magpieQuotaResultSchema);

const magpieImageModelSchema = s.obj({
	id: label(160),
	name: s.opt(label(160)),
	ownedBy: s.opt(label(160)),
	label: s.opt(label(160)),
});
export type MagpieImageModel = Infer<typeof magpieImageModelSchema>;
export const isMagpieImageModel = s.guard(magpieImageModelSchema);

const imagesListModelsResultSchema = s.obj({ models: s.arr(magpieImageModelSchema, 512) });
export type ImagesListModelsResult = Infer<typeof imagesListModelsResultSchema>;
export const isImagesListModelsResult = s.guard(imagesListModelsResultSchema);

const imagesGenerateResultSchema = s.obj({
	jobId: id,
	status: label(24),
	totalBytes: s.opt(int(0)),
	mimeType: s.opt(label(128)),
	model: s.opt(label(256)),
	error: s.opt(singleLineStr(512)),
});
export type ImagesGenerateResult = Infer<typeof imagesGenerateResultSchema>;
export const isImagesGenerateResult = s.guard(imagesGenerateResultSchema);

const imagesReadResultSchema = s.obj({
	data: str(512 * KiB),
	offset: int(0),
	totalBytes: int(0),
	eof: s.bool,
});
export type ImagesReadResult = Infer<typeof imagesReadResultSchema>;
export const isImagesReadResult = s.guard(imagesReadResultSchema);

/**
 * A restart of the node cut the agent off while it worked or waited for the owner (`runState: "interrupted"`). `at` is
 * its last sign of life, `doing` one line for the owner. `restart` is the same for all `agents` that one restart cut
 * off, and `agents` says how many they are. A client that does not know the note shows a plain interruption.
 */
const interruptedByRestartSchema = s.obj({
	at: time, doing: s.opt(label(256)), restart: s.opt(s.obj({ id, agents: int(1) })),
});
export type InterruptedByRestart = Infer<typeof interruptedByRestartSchema>;

/**
 * The last finished turn (`completedTurn`) that ended with an error, and why in a fixed sentence when that is known. It
 * stays when later turns succeed: a client shows the failure until the owner has read that far.
 */
const failedTurnSchema = s.obj({ turn: int(1), reason: s.opt(label(256)), kind: s.opt(label(24)) });
export type FailedTurn = Infer<typeof failedTurnSchema>;

const sandboxBackendSchema = s.lit("seatbelt", "bubblewrap", "unsupported");
const sandboxSwitchSourceSchema = s.lit("default", "config", "sandbox_json", "user", "fork", "exec_floor", "legacy");
export interface AgentSandboxState {
	enabled: boolean;
	source: "default" | "config" | "sandbox_json" | "user" | "fork" | "exec_floor" | "legacy";
	backend: "seatbelt" | "bubblewrap" | "unsupported";
	locked?: boolean;
	blocked?: boolean;
	reason?: string;
}
const agentSandboxStateSchema = s.obj({
	enabled: s.bool, source: sandboxSwitchSourceSchema, backend: sandboxBackendSchema,
	locked: s.opt(s.bool), blocked: s.opt(s.bool), reason: s.opt(str(512)),
});
export const isAgentSandboxState = s.guard(agentSandboxStateSchema);
export interface NodeSandboxDiagnostic {
	platformSupported: boolean;
	backend: "seatbelt" | "bubblewrap" | "unsupported";
	defaultEnabled: boolean;
	defaultSource: "platform" | "config.json" | "sandbox.json" | "invalid";
	probeStatus: "ok" | "failed" | "skipped" | "unsupported";
	probeCheckedAt?: number;
	binaryPath?: string;
	binaryVersion?: string;
	error?: string;
	installHint?: string;
}
const nodeSandboxDiagnosticSchema = s.obj({
	platformSupported: s.bool, backend: sandboxBackendSchema, defaultEnabled: s.bool,
	defaultSource: s.lit("platform", "config.json", "sandbox.json", "invalid"),
	probeStatus: s.lit("ok", "failed", "skipped", "unsupported"),
	probeCheckedAt: s.opt(time), binaryPath: s.opt(str(256)), binaryVersion: s.opt(str(128)),
	error: s.opt(str(512)), installHint: s.opt(str(512)),
});
export const isNodeSandboxDiagnostic = s.guard(nodeSandboxDiagnosticSchema);
export interface NodeSandboxStatusResult {
	diagnostic: NodeSandboxDiagnostic;
	overrideFilePath?: string;
	overrideFilePresent: boolean;
}
const nodeSandboxStatusResultSchema = s.obj({
	diagnostic: nodeSandboxDiagnosticSchema, overrideFilePath: s.opt(absPath), overrideFilePresent: s.bool,
});
export const isNodeSandboxStatusResult = s.guard(nodeSandboxStatusResultSchema);

export const NODE_CLOUD_CONTROL_MODES = ["off", "propose-only", "full"] as const;
const nodeCloudControlModeSchema = s.lit(...NODE_CLOUD_CONTROL_MODES);
export type NodeCloudControlMode = Infer<typeof nodeCloudControlModeSchema>;
export const isNodeCloudControlMode = s.guard(nodeCloudControlModeSchema);

export type NodeCloudControlSource = "config" | "default";
export interface NodeCloudControlStatusResult {
	mode: NodeCloudControlMode;
	source: NodeCloudControlSource;
}
export interface NodeCloudControlSetResult {
	mode: NodeCloudControlMode;
	source: "config";
}

export const GC_LIMITS = { defaultScanLimit: 25, maxScanLimit: 50, maxRunCandidates: 16 } as const;

export const GC_KINDS = [
	"worktree",
	"agent_scratch",
	"agent_tmp",
	"upload",
	"tectonic_cache",
	"lsp_cache",
	"runtime_release",
	"orphan_log",
] as const;
const gcKindSchema = s.lit(...GC_KINDS);
export type GcKind = (typeof GC_KINDS)[number];
export const isGcKind = s.guard(gcKindSchema);

export const GC_STATES = ["clean_stale", "dirty_stale", "active_protected"] as const;
const gcStateSchema = s.lit(...GC_STATES);
export type GcState = (typeof GC_STATES)[number];
export const isGcState = s.guard(gcStateSchema);

export const GC_REASONS = [
	"session",
	"controller",
	"process",
	"recent",
	"unverified",
	"git_unknown",
	"locked",
	"recovery",
] as const;
const gcReasonSchema = s.lit(...GC_REASONS);
export type GcReason = (typeof GC_REASONS)[number];
export const isGcReason = s.guard(gcReasonSchema);

export const GC_RUN_STATUSES = ["removed", "already_gone", "protected", "needs_force", "failed"] as const;
const gcRunStatusSchema = s.lit(...GC_RUN_STATUSES);
export type GcRunStatus = (typeof GC_RUN_STATUSES)[number];
export const isGcRunStatus = s.guard(gcRunStatusSchema);

export interface GcCandidateOwner {
	agentId?: string;
	sessionId?: string;
	botId?: string;
	conversationId?: string;
}

export interface GcCandidateGit {
	head: string;
	branch?: string;
	dirty: boolean;
	untracked: boolean;
	ignored: boolean;
	unpushed: boolean;
}

export interface GcCandidate {
	candidateId: string;
	kind: GcKind;
	purpose?: "cloud" | "user";
	path: string;
	state: GcState;
	reason?: GcReason;
	bytes: number | null;
	lastActivityMs: number | null;
	ageMs: number | null;
	owner?: GcCandidateOwner;
	git?: GcCandidateGit;
}

export interface GcSummary {
	totalBytes: number;
	cleanBytes: number;
	dirtyBytes: number;
	protectedBytes: number;
}

export interface NodeGcScanResult {
	asOfMs: number;
	summary: GcSummary;
	items: GcCandidate[];
	nextCursor?: string;
	expiresAtMs: number;
}

export interface NodeGcRunItemResult {
	candidateId: string;
	status: GcRunStatus;
	reason?: GcReason;
	reclaimedBytes?: number;
	message?: string;
}

export interface NodeGcRunResult {
	results: NodeGcRunItemResult[];
}

export const AGENT_EXEC_FLOORS = ["read-only", "propose-only", "full"] as const;
const agentExecFloorSchema = s.lit(...AGENT_EXEC_FLOORS);
export type AgentExecFloor = Infer<typeof agentExecFloorSchema>;
export const isAgentExecFloor = s.guard(agentExecFloorSchema);

const agentControllerActorKindSchema = s.lit("human", "bot");
export type AgentControllerActorKind = Infer<typeof agentControllerActorKindSchema>;

const agentControllerConversationId = s.str(v => label(256).check(v) && !/\s/.test(v as string));
const agentControllerInfoSchema = s.obj({
	actor: label(256),
	actorKind: agentControllerActorKindSchema,
	botId: s.opt(safeId),
	conversationId: s.opt(agentControllerConversationId),
	controllerGeneration: int(0),
	botEpoch: s.opt(int(0)),
	execFloor: s.opt(agentExecFloorSchema),
	scratchRestricted: s.opt(s.bool),
});
export type AgentControllerInfo = Infer<typeof agentControllerInfoSchema>;
export const isAgentControllerInfo = s.guard(agentControllerInfoSchema);

export interface AgentTakeOverResult {
	agentId: string;
	sessionId: string;
	controllerGeneration: number;
	controllerActor: "actor:human:owner";
	handedOff: true;
}

const agentInfoSchema = s.obj(
	{
		agentId: id, sessionId: safeId, rootSessionId: safeId, cwd: absPath, name: s.opt(label(LIMITS.maxAgentName)),
		runState: agentRunState, archived: s.bool, pinned: s.bool, generation: int(0), leafId: s.nullable(safeId),
		/** Finished runs of this conversation since read tracking was installed. Older nodes omit it. */
		completedTurn: s.opt(int(0)),
		pendingRequests: s.arr(pendingAgentUIRequest, 128), pid: s.opt(int(0)), createdAt: s.opt(time), updatedAt: s.opt(time),
		provider: s.opt(label(256)), model: s.opt(label(256)), thinking: s.opt(label(256)), serviceTier: s.opt(serviceTierSchema),
		sessionFile: s.opt(absPath), exited: s.opt(exitStatus), checkoutId: s.opt(checkoutIdSchema), worktreePath: s.opt(absPath),
		contextUsage: s.opt(agentContextUsageSchema), telemetry: s.opt(agentTelemetrySnapshotSchema),
		sessionModes: s.opt(s.arr(label(64), 64)), kind: s.opt(agentKindSchema), workspaceId: s.opt(safeId),
		projectId: s.opt(s.nullable(projectIdSchema)),
		projectKey: s.opt(projectKey), projectName: s.opt(label(1_024)), projectRoot: s.opt(absPath),
		conversationTools: s.opt(conversationToolsSchema), activeDescendants: s.opt(int(0)), subagents: s.opt(int(0)),
		face: s.opt(int(0, 24)),
		interruptedByRestart: s.opt(interruptedByRestartSchema), failedTurn: s.opt(failedTurnSchema), sandbox: s.opt(agentSandboxStateSchema),
		controller: s.opt(agentControllerInfoSchema),
	},
	{
		refine: info => {
			if (utf8Length(JSON.stringify(info)) > LIMITS.maxAgentEventBytes) return false;
			if (info.kind === "conversation") {
				return info.workspaceId === undefined && info.projectId === undefined && info.projectKey === undefined && info.projectName === undefined
					&& info.projectRoot === undefined;
			}
			return info.conversationTools === undefined;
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
const agentInitialPromptSchema = s.obj({
	message: nonEmptyBounded(LIMITS.maxAgentCommandBytes),
	images: s.opt(s.arr(agentImageSchema, LIMITS.maxAgentImages)),
	messageId: s.opt(messageIdSchema),
});
export type AgentInitialPrompt = Infer<typeof agentInitialPromptSchema>;
const agentPrewarmStatusSchema = s.lit("already_warm", "hydrating", "skipped_headroom", "skipped_state");
export type AgentPrewarmStatus = Infer<typeof agentPrewarmStatusSchema>;
const agentPrewarmResultSchema = s.obj({ status: agentPrewarmStatusSchema, agentId: id });
export const isAgentPrewarmResult: Check = agentPrewarmResultSchema.check;

const orchestrationHerderStopScopeSchema = s.lit(...ORCHESTRATION_HERDER_STOP_SCOPES);
export type OrchestrationHerderStopScope = Infer<typeof orchestrationHerderStopScopeSchema>;

const orchestrationCommandSchema = s.disc("action", {
	set_swarm: s.obj({ enabled: s.bool }),
	board_clear: s.empty,
	worker_steer: s.obj({ workerId: safeId, message: nonBlankString(LIMITS.maxAgentCommandBytes) }),
	worker_stop: s.obj({ workerId: safeId }),
	herder_stop: s.obj({ runId: safeId, scope: s.opt(orchestrationHerderStopScopeSchema) }),
	council_stop: s.obj({ councilId: safeId }),
	stop: s.obj({ target: stopTaskTargetSchema }),
});
export type OrchestrationCommandAction = Infer<typeof orchestrationCommandSchema>["action"];
export type OrchestrationControlCommand =
	| { type?: "orchestration"; action: "set_swarm"; enabled: boolean }
	| { type?: "orchestration"; action: "board_clear" }
	| { type?: "orchestration"; action: "worker_steer"; workerId: string; message: string }
	| { type?: "orchestration"; action: "worker_stop"; workerId: string }
	| { type?: "orchestration"; action: "herder_stop"; runId: string; scope?: OrchestrationHerderStopScope }
	| { type?: "orchestration"; action: "council_stop"; councilId: string }
	| { type?: "orchestration"; action: "stop"; target: StopTaskTarget };

const agentMsgBase = {
	message: nonEmptyBounded(LIMITS.maxAgentCommandBytes),
	images: s.opt(s.arr(agentImageSchema, LIMITS.maxAgentImages)),
	messageId: s.opt(messageIdSchema),
};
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
	set_sandbox: s.obj({ enabled: s.bool }),
	sandbox_allow: s.obj({ path: absPath, scope: s.lit("project", "session"), kind: s.opt(s.lit("file", "directory")), createIfMissing: s.opt(s.bool) }),
	sandbox_deny: s.obj({ path: absPath }),
	sandbox_status: s.empty,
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
	s.exact({ answers: s.arr(askUserAnswerSchema, 8), note: s.opt(str(64 * KiB)) }),
);
export type AgentUIResponse = Infer<typeof agentUiResponseSchema>;
export interface AgentCommandResponse { command: string; data?: Record<string, unknown> }

/** Actions accepted by capability-gated `agent.process`. */
export const PROCESS_CONTROL_ACTIONS = ["stop", "restart", "logs"] as const;
export type ProcessControlAction = typeof PROCESS_CONTROL_ACTIONS[number];
export const PROCESS_CONTROL_DEFAULT_TAIL_BYTES = 16_384;
export const PROCESS_CONTROL_MAX_TAIL_BYTES = 65_536;

const processControlActionSchema = s.lit(...PROCESS_CONTROL_ACTIONS);

/** Bounded, host-path-free projection of a managed process returned by `agent.process`. */
const agentProcessInfoSchema = s.obj({
	id: text(128), name: text(128), command: text(2_048), cwd: text(1_024), owner: text(128),
	status: text(24), kind: s.lit("service", "task"), urls: s.arr(text(1_024), 4),
	startedAt: time, restarts: int(0),
	pid: s.opt(int(0)),
	readyAt: s.opt(time), endedAt: s.opt(time), exitCode: s.opt(exitCode), signal: s.opt(exitSignal),
	logBytes: s.opt(int(0)),
});
export type AgentProcessInfo = Infer<typeof agentProcessInfoSchema>;
export const isAgentProcessInfo = s.guard(agentProcessInfoSchema);

const agentProcessControlResultSchema = s.obj({
	ok: s.lit(true),
	process: s.opt(agentProcessInfoSchema),
	logs: s.opt(str(PROCESS_CONTROL_MAX_TAIL_BYTES)),
	truncated: s.opt(s.bool),
	nextCursor: s.opt(int(0)),
});
export type AgentProcessControlResult = Infer<typeof agentProcessControlResultSchema>;
export const isAgentProcessControlResult = s.guard(agentProcessControlResultSchema);

const agentEventVariants = {
	message_update: s.obj(
		{ agentId: id, messageId: safeId, contentIndex: int(0), kind: label(64), delta: str(LIMITS.maxAgentEventBytes), toolName: s.opt(label(128)) },
		// Delta-only invariant (RFC-004 §3.2): forbid full `message` echoes.
		{ rawCheck: v => data(v, "message") === undefined },
	),
	bash_execution_update: s.obj({
		agentId: id, toolCallId: s.opt(label(128)), command: s.opt(str(16 * KiB)),
		delta: str(LIMITS.maxAgentEventBytes), stream: s.opt(s.lit("stdout", "stderr")),
	}),
	host_exit: s.obj({ agentId: id, code: exitCode, signal: exitSignal, lostRun: s.bool }),
	processes_state: s.obj({ agentId: id, processes: s.arr(anyObj, 256) }),
	orchestration_state: s.obj({ agentId: id, snapshot: orchestrationStateSnapshotSchema }),
	extension_ui_request: s.obj({ agentId: id, request: pendingAgentUIRequest }),
};
export type AgentMessageUpdateEvent = Tagged<"type", "message_update", typeof agentEventVariants.message_update>;
export type AgentBashExecutionUpdateEvent = Tagged<"type", "bash_execution_update", typeof agentEventVariants.bash_execution_update>;
export type AgentHostExitEvent = Tagged<"type", "host_exit", typeof agentEventVariants.host_exit>;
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
	lingerStatus?: "enabled" | "disabled" | "unknown" | "not_applicable";
	hostTotalMemBytes?: number; hostFreeMemBytes?: number; cpuCount?: number; cpuModel?: string; loadAvg?: [number, number, number]; hostUptimeSec?: number;
	logs?: { daemonLog?: string; workerStderr?: Record<string, string>; truncated: boolean; byteLength: number };
	sandbox?: NodeSandboxDiagnostic;
}
export interface NodeUpgradeResult {
	status: "upgrading" | "up_to_date" | "drained" | "aborted";
	currentVersion: string; targetVersion?: string; buildNumber?: number; activeRuns?: number; message?: string;
}
export interface NodeUpgradeLastResult {
	status: string;
	targetVersion?: string;
	targetBuildNumber?: number;
	reason?: string;
	at?: number;
}
export interface NodeUpgradeStatusResult {
	currentVersion: string;
	currentBuildNumber: number;
	managedRuntime: boolean;
	autoUpgradeEnabled: boolean;
	checkIntervalMinutes: number;
	state: "idle" | "checking" | "available" | "staged" | "upgrading" | "error";
	availableVersion?: string;
	availableBuildNumber?: number;
	stagedVersion?: string;
	stagedBuildNumber?: number;
	lastCheckedAt?: number;
	lastError?: string;
	lastFailedBuildNumber?: number;
	lastResult?: NodeUpgradeLastResult;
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
// 4a-lsp. RFC-011 Language Server Protocol (LSP) wire schemas, types, and runtime reply validators

export const LSP_LIMITS = {
	maxOpenChangeJsonBytes: 640 * KiB,
	maxReplyJsonBytes: 256 * KiB,
	maxDiagnosticsJsonBytes: 128 * KiB,
	maxRequestJsonBytes: 64 * KiB,
	maxRawTextBytes: 512 * KiB,
	maxDiagnosticsPerEvent: 200,
	maxCompletionItems: 200,
	maxLocations: 200,
	maxCodeActions: 32,
	maxCodeActionEdits: 64,
	maxTriggerCharacters: 32,
	maxReadTargetLines: 5_000,
} as const;

const lspInstallPolicySchema = s.lit("prompt", "auto", "manual");
export type LspInstallPolicy = Infer<typeof lspInstallPolicySchema>;

const lspRootTrustEntrySchema = s.obj({ serverId: safeId, trustRequired: s.bool, trusted: s.bool });
const lspRootTrustStatusSchema = s.obj({ projectRoot: absPath, entries: s.arr(lspRootTrustEntrySchema, 16) });
export type LspRootTrustStatus = Infer<typeof lspRootTrustStatusSchema>;

const lspPositionSchema = s.obj({ line: int(0), character: int(0) });
export type LspPosition = Infer<typeof lspPositionSchema>;

const lspRangeSchema = s.obj({ start: lspPositionSchema, end: lspPositionSchema });
export type LspRange = Infer<typeof lspRangeSchema>;

const lspContentChangeSchema = s.obj({ range: lspRangeSchema, text: str(512 * KiB) });
export type LspContentChange = Infer<typeof lspContentChangeSchema>;

const lspRelatedInformationSchema = s.obj({
	filePath: absPath,
	range: lspRangeSchema,
	message: str(512),
	readOnlyTarget: s.opt(s.bool),
});
export type LspDiagnosticRelatedInformation = Infer<typeof lspRelatedInformationSchema>;

const lspDiagnosticSchema = s.obj({
	range: lspRangeSchema,
	severity: int(1, 4),
	code: s.opt(str(64)),
	source: s.opt(str(64)),
	message: str(4_096),
	tags: s.opt(s.arr(int(1, 2), 4)),
	relatedInformation: s.opt(s.arr(lspRelatedInformationSchema, 8)),
});
export type LspDiagnostic = Infer<typeof lspDiagnosticSchema>;

const lspTextEditSchema = s.obj({ range: lspRangeSchema, newText: str(64 * KiB) });
export type LspTextEdit = Infer<typeof lspTextEditSchema>;

const lspInsertReplaceEditSchema = s.obj({ insert: lspRangeSchema, replace: lspRangeSchema, newText: str(16 * KiB) });
export type LspInsertReplaceEdit = Infer<typeof lspInsertReplaceEditSchema>;

const lspCompletionItemSchema = s.obj({
	label: str(256),
	kind: s.opt(int(1, 25)),
	detail: s.opt(str(1_024)),
	documentation: s.opt(str(8 * KiB)),
	sortText: s.opt(str(256)),
	filterText: s.opt(str(256)),
	insertText: s.opt(str(16 * KiB)),
	insertTextFormat: s.opt(s.lit("plain", "snippet")),
	textEdit: s.opt(lspTextEditSchema),
	insertReplaceEdit: s.opt(lspInsertReplaceEditSchema),
	resolveToken: s.opt(safeId),
});
export type LspCompletionItem = Infer<typeof lspCompletionItemSchema>;

const lspSignatureParameterSchema = s.obj({
	label: s.union(str(256), s.arr(int(0), 2, 2)),
	documentation: s.opt(str(4 * KiB)),
});
export type LspSignatureParameter = Infer<typeof lspSignatureParameterSchema>;

const lspSignatureInfoSchema = s.obj({
	label: str(1_024),
	documentation: s.opt(str(8 * KiB)),
	parameters: s.opt(s.arr(lspSignatureParameterSchema, 32)),
	activeParameter: s.opt(int(0)),
});
export type LspSignatureInfo = Infer<typeof lspSignatureInfoSchema>;

const lspCodeActionSchema = s.obj({
	title: str(256),
	kind: s.opt(label(64)),
	isPreferred: s.opt(s.bool),
	edits: s.arr(lspTextEditSchema, 64),
});
export type LspCodeAction = Infer<typeof lspCodeActionSchema>;

const lspLocationSchema = s.obj({
	filePath: absPath,
	targetRange: lspRangeSchema,
	targetSelectionRange: lspRangeSchema,
	originSelectionRange: s.opt(lspRangeSchema),
	readOnlyTarget: s.opt(s.bool),
});
export type LspLocation = Infer<typeof lspLocationSchema>;

const lspServerStatusSchema = s.obj({
	serverId: safeId,
	projectRoot: s.opt(absPath),
	state: label(64),
	source: s.opt(label(64)),
	version: s.opt(label(64)),
	sdkVersion: s.opt(label(64)),
	updateAvailable: s.opt(s.bool),
	openDocs: int(0),
	pid: s.opt(int(1)),
	error: s.opt(str(1_024)),
	completionTriggerCharacters: s.opt(s.arr(str(4), 32)),
	signatureTriggerCharacters: s.opt(s.arr(str(4), 32)),
});
export type LspServerStatus = Infer<typeof lspServerStatusSchema>;

const lspCatalogEntrySchema = s.obj({
	serverId: safeId,
	displayName: label(64),
	languageIds: s.arr(label(64), 16),
	pinnedVersion: label(64),
	trustRequired: s.bool,
	installSupported: s.bool,
	installedVersion: s.opt(label(64)),
	hostDetected: s.bool,
});
export type LspCatalogEntry = Infer<typeof lspCatalogEntrySchema>;

const lspCompletionContextSchema = s.obj({ triggerKind: int(1, 3), triggerCharacter: s.opt(str(4)) });
const lspCompletionResolveContextSchema = s.obj({ resolveToken: safeId });
const lspSignatureHelpContextSchema = s.obj({
	triggerKind: int(1, 3),
	triggerCharacter: s.opt(str(4)),
	isRetrigger: s.opt(s.bool),
});
const lspReferencesContextSchema = s.obj({ includeDeclaration: s.opt(s.bool) });
const lspCodeActionContextSchema = s.obj({
	only: s.opt(s.arr(label(64), 8)),
	diagnostics: s.opt(s.arr(lspDiagnosticSchema, 16)),
});
const lspRequestContextSchema = s.union(
	lspCompletionContextSchema,
	lspCompletionResolveContextSchema,
	lspSignatureHelpContextSchema,
	lspReferencesContextSchema,
	lspCodeActionContextSchema,
	s.rec(),
);
export type LspCompletionContext = Infer<typeof lspCompletionContextSchema>;
export type LspCompletionResolveContext = Infer<typeof lspCompletionResolveContextSchema>;
export type LspSignatureHelpContext = Infer<typeof lspSignatureHelpContextSchema>;
export type LspReferencesContext = Infer<typeof lspReferencesContextSchema>;
export type LspCodeActionContext = Infer<typeof lspCodeActionContextSchema>;
export type LspRequestContext =
	| LspCompletionContext
	| LspCompletionResolveContext
	| LspSignatureHelpContext
	| LspReferencesContext
	| LspCodeActionContext
	| Record<string, unknown>;

function validateLspRequestContext(method: string, context: unknown): boolean {
	switch (method) {
		case "completion":
			return lspCompletionContextSchema.check(context);
		case "completionResolve":
			return lspCompletionResolveContextSchema.check(context);
		case "signatureHelp":
			return lspSignatureHelpContextSchema.check(context);
		case "references":
			return lspReferencesContextSchema.check(context);
		case "codeAction":
			return lspCodeActionContextSchema.check(context);
		default:
			return isRecord(context);
	}
}

export const lspHoverResultSchema = s.nullable(s.obj({ contents: str(32 * KiB), range: s.opt(lspRangeSchema) }));
export const lspLocationsResultSchema = s.obj({ locations: s.arr(lspLocationSchema, 200) });
export const lspCompletionResultSchema = s.obj({ isIncomplete: s.bool, items: s.arr(lspCompletionItemSchema, 200) });
export const lspCompletionResolveResultSchema = s.obj({ detail: s.opt(str(1_024)), documentation: s.opt(str(8 * KiB)) });
export const lspSignatureHelpResultSchema = s.nullable(
	s.obj({
		signatures: s.arr(lspSignatureInfoSchema, 32),
		activeSignature: s.opt(int(0)),
		activeParameter: s.opt(int(0)),
	}),
);
export const lspCodeActionResultSchema = s.obj({ actions: s.arr(lspCodeActionSchema, 32) });

export type LspHoverResult = Infer<typeof lspHoverResultSchema>;
export type LspLocationsResult = Infer<typeof lspLocationsResultSchema>;
export type LspCompletionResult = Infer<typeof lspCompletionResultSchema>;
export type LspCompletionResolveResult = Infer<typeof lspCompletionResolveResultSchema>;
export type LspSignatureHelpResult = Infer<typeof lspSignatureHelpResultSchema>;
export type LspCodeActionResult = Infer<typeof lspCodeActionResultSchema>;

export interface LspMethodResults {
	hover: LspHoverResult;
	definition: LspLocationsResult;
	typeDefinition: LspLocationsResult;
	references: LspLocationsResult;
	completion: LspCompletionResult;
	completionResolve: LspCompletionResolveResult;
	signatureHelp: LspSignatureHelpResult;
	codeAction: LspCodeActionResult;
}
export type LspRequestMethod = keyof LspMethodResults;
export type LspTypedResult = LspMethodResults[LspRequestMethod];

const lspMethodResultSchemas: { [M in LspRequestMethod]: Schema<LspMethodResults[M]> } = {
	hover: lspHoverResultSchema,
	definition: lspLocationsResultSchema,
	typeDefinition: lspLocationsResultSchema,
	references: lspLocationsResultSchema,
	completion: lspCompletionResultSchema,
	completionResolve: lspCompletionResolveResultSchema,
	signatureHelp: lspSignatureHelpResultSchema,
	codeAction: lspCodeActionResultSchema,
};

/** Runtime-validates the typed `result` payload of an `lsp.request` `{ ok: true, result }` reply. */
export function parseLspMethodResult<M extends LspRequestMethod>(
	method: M,
	value: unknown,
): { ok: true; value: LspMethodResults[M] } | { ok: false } {
	const schema = lspMethodResultSchemas[method];
	if (!schema || !schema.check(value)) return { ok: false };
	return { ok: true, value: value as LspMethodResults[M] };
}

export interface FsSearchSubmatch {
	/** 0-based UTF-16 offset within `lineText`. */
	start: number;
	/** 0-based exclusive UTF-16 end offset within `lineText`. */
	end: number;
	/** Exact matched text (UTF-16 string). */
	match: string;
}

export interface FsSearchLineMatch {
	/** 1-based line number. */
	line: number;
	/** 1-based UTF-16 column of the first match on this line. */
	column: number;
	/** Display snippet of the line (bounded for minified lines). */
	lineText: string;
	/** UTF-16 character offset sliced off the left of the original line (0 when not windowed). */
	lineOffset: number;
	/** All submatches within `lineText` (0-based UTF-16 offsets relative to `lineText`). */
	submatches: FsSearchSubmatch[];
}

export interface FsSearchFileResult {
	/** Absolute path on the node. */
	path: string;
	/** Path relative to `root` (POSIX `/`-separated). */
	relativePath: string;
	/** Matching lines in ascending line order. */
	matches: FsSearchLineMatch[];
	/** Total matches in this file included in the result. */
	matchCount: number;
}

export type FsSearchEngine = "rg" | "fff" | "walk";

export interface FsSearchResult {
	files: FsSearchFileResult[];
	totalMatches: number;
	totalFiles: number;
	truncated: boolean;
	engine: FsSearchEngine;
	durationMs: number;
}

export interface FsReplaceFileSummary {
	path: string;
	replacements: number;
}

export interface FsReplaceSkipped {
	path: string;
	reason: string;
}

export interface FsReplaceResult {
	files: FsReplaceFileSummary[];
	totalReplacements: number;
	totalFiles: number;
	skipped: FsReplaceSkipped[];
}

const fsReplaceTargetSchema = s.obj({
	path: absPath,
	line: int(1),
	column: int(1),
	length: int(0, 16 * KiB),
});
export type FsReplaceTarget = Infer<typeof fsReplaceTargetSchema>;

const lspStatusResultSchema = s.obj({
	provisioningSupported: s.bool,
	supportedMethods: s.arr(label(64), 32),
	policy: label(64),
	servers: s.arr(lspServerStatusSchema, 128),
	serversTruncated: s.opt(s.bool),
	catalog: s.arr(lspCatalogEntrySchema, 32),
	rootTrust: s.opt(lspRootTrustStatusSchema),
});
export type LspStatusResult = Infer<typeof lspStatusResultSchema>;

const lspOpenResultSchema = s.obj({
	status: label(64),
	serverId: s.nullable(safeId),
	projectRoot: s.opt(absPath),
	canonicalFilePath: s.opt(absPath),
	docInstanceId: s.opt(int(1)),
	serverDocVersion: s.opt(int(1)),
	isOwner: s.opt(s.bool),
	inSync: s.opt(s.bool),
	currentDiskHash: s.opt(hex64),
	currentBufHash: s.opt(hex64),
	retryAfterMs: s.opt(int(0)),
	state: label(64),
	source: s.opt(label(64)),
	version: s.opt(label(64)),
	sdkVersion: s.opt(label(64)),
	completionTriggerCharacters: s.opt(s.arr(str(4), 32)),
	signatureTriggerCharacters: s.opt(s.arr(str(4), 32)),
	installAvailable: s.opt(s.bool),
	catalogEntry: s.opt(lspCatalogEntrySchema),
});
export type LspOpenResult = Infer<typeof lspOpenResultSchema>;

const lspChangeResultSchema = s.obj({
	synced: s.bool,
	isOwner: s.bool,
	inSync: s.bool,
	serverDocVersion: s.opt(int(1)),
	divergent: s.opt(s.bool),
	stale: s.opt(s.bool),
	resyncRequired: s.opt(s.bool),
	tooLarge: s.opt(s.bool),
});
export type LspChangeResult = Infer<typeof lspChangeResultSchema>;

const lspSaveResultSchema = s.obj({ notified: s.bool, reason: s.opt(label(64)) });
export type LspSaveResult = Infer<typeof lspSaveResultSchema>;

const lspRequestReplySchema = s.union(
	s.obj({
		ok: s.lit(true),
		result: s.union(
			lspHoverResultSchema,
			lspLocationsResultSchema,
			lspCompletionResultSchema,
			lspCompletionResolveResultSchema,
			lspSignatureHelpResultSchema,
			lspCodeActionResultSchema,
		),
		truncated: s.opt(s.bool),
	}),
	s.obj({ ok: s.lit(false), reason: label(64) }),
);
export type LspRequestReply =
	| { ok: true; result: LspTypedResult; truncated?: boolean }
	| { ok: false; reason: string };

const lspReadTargetResultSchema = s.obj({
	path: absPath,
	startLine: int(1),
	endLine: int(0),
	totalLines: s.opt(int(0)),
	text: str(512 * KiB),
	truncated: s.bool,
	lineTruncated: s.opt(s.bool),
	generationId: s.opt(safeId),
	readOnly: s.lit(true),
});
export type LspReadTargetResult = Infer<typeof lspReadTargetResultSchema>;

const lspRestartResultSchema = s.obj({ server: lspServerStatusSchema });
export type LspRestartResult = Infer<typeof lspRestartResultSchema>;

const lspTrustRootResultSchema = s.obj({ projectRoot: absPath, serverId: safeId, trusted: s.bool });
export type LspTrustRootResult = Infer<typeof lspTrustRootResultSchema>;

const lspConfigSetResultSchema = s.obj({
	updated: s.lit(true),
	policy: label(64),
	idleMinutes: int(1, 120),
	maxServers: int(1, 16),
	disabledServers: s.arr(safeId, 64),
});
export type LspConfigSetResult = Infer<typeof lspConfigSetResultSchema>;

const lspInstallResultSchema = s.obj({ serverId: safeId, state: label(64), version: s.opt(label(64)) });
export type LspInstallResult = Infer<typeof lspInstallResultSchema>;

const lspInstallCancelResultSchema = s.obj({ cancelled: s.bool });
export type LspInstallCancelResult = Infer<typeof lspInstallCancelResultSchema>;

const lspUninstallResultSchema = s.obj({
	removed: s.bool,
	deferredCleanup: s.opt(s.bool),
	reason: s.opt(label(64)),
});
export type LspUninstallResult = Infer<typeof lspUninstallResultSchema>;

export type LspRequestType =
	| "lsp.status"
	| "lsp.open"
	| "lsp.change"
	| "lsp.save"
	| "lsp.close"
	| "lsp.request"
	| "lsp.read_target"
	| "lsp.restart"
	| "lsp.trust_root"
	| "lsp.config_set"
	| "lsp.install"
	| "lsp.install_cancel"
	| "lsp.uninstall";

const lspReplySchemas: { [K in LspRequestType]: Schema<unknown> } = {
	"lsp.status": lspStatusResultSchema,
	"lsp.open": lspOpenResultSchema,
	"lsp.change": lspChangeResultSchema,
	"lsp.save": lspSaveResultSchema,
	"lsp.close": s.empty,
	"lsp.request": lspRequestReplySchema,
	"lsp.read_target": lspReadTargetResultSchema,
	"lsp.restart": lspRestartResultSchema,
	"lsp.trust_root": lspTrustRootResultSchema,
	"lsp.config_set": lspConfigSetResultSchema,
	"lsp.install": lspInstallResultSchema,
	"lsp.install_cancel": lspInstallCancelResultSchema,
	"lsp.uninstall": lspUninstallResultSchema,
};

/** Runtime-validates any `lsp.*` RPC reply result received over `NodeChannel`. */
export function parseLspReply<K extends LspRequestType>(
	type: K,
	value: unknown,
): { ok: true; value: Results[K] } | { ok: false } {
	const schema = lspReplySchemas[type];
	if (!schema || !schema.check(value)) return { ok: false };
	return { ok: true, value: value as Results[K] };
}

// ---------------------------------------------------------------------------------------------------------------
// 4b. Client Requests, Notices, Results, Replies, and Node Events

const agentSpawnProfileSchema = s.disc("kind", {
	coding: s.obj({ cwd: absPath }),
	conversation: s.obj({ tools: s.opt(conversationToolsSchema) }),
});
export type AgentSpawnProfile = Infer<typeof agentSpawnProfileSchema>;
export const isAgentSpawnProfile = s.guard(agentSpawnProfileSchema);

const spawnBase = {
	agentId: s.opt(id),
	name: s.opt(label(LIMITS.maxAgentName)), provider: s.opt(agentIdent), model: s.opt(agentModelId),
	thinking: s.opt(agentThinkingLevel), serviceTier: s.opt(serviceTierSchema), language: s.opt(agentLanguageName),
	projectId: s.opt(s.nullable(projectIdSchema)),
	clientNonce: s.opt(safeId),
	autoAttach: s.opt(s.bool), initialPrompt: s.opt(agentInitialPromptSchema), deferHydration: s.opt(s.bool), sandbox: s.opt(s.bool),
};
const providerRequiresModel = (m: { provider?: string; model?: string }) => m.provider === undefined || m.model !== undefined;
const byTermId = s.obj({ terminalId: id });
const byAgentId = s.obj({ agentId: id });
const bySessionId = s.obj({ sessionId: safeId });
const byPath = s.obj({ path: absPath });
const byCheckoutId = s.obj({ checkoutId: checkoutIdSchema });

// LaTeX. Files travel by SHA-256, so that an unchanged figure is sent once. `document` only names the working
// directory on the node: it keeps the intermediate files that make the next compilation fast.
/** Relative, with "/" between the parts; no part is empty, "." or "..". */
const latexPath = s.str(v => singleLineStr(200).check(v) && !(v as string).includes("\\") && (v as string).split("/").every(part => part !== "" && part !== "." && part !== ".."));
const latexFileSchema = s.obj({ path: latexPath, hash: hex64, size: int(0, LATEX_LIMITS.fileBytes) });
export type LatexFile = Infer<typeof latexFileSchema>;
const latexOverlaySchema = s.obj({ path: latexPath, text: str(LIMITS.maxReadBytes) });
export type LatexOverlay = Infer<typeof latexOverlaySchema>;
export interface LatexDiagnostic {
	severity: "error" | "warning";
	message: string;
	hints: string[];
	file?: string;
	/** From 1. */
	line?: number;
}
export interface LatexOutput { hash: string; size: number }
export interface LatexCompiledFile { path: string; hash: string }
export interface LatexSkippedFile { path: string; reason: string }
export type LatexCompileResult =
	/** Send these with `latex.put`, then ask again. */
	| { state: "missing"; hashes: string[] }
	/** A newer request for the same document took over. */
	| { state: "superseded" }
	| {
			state: "done"; ok: boolean; milliseconds: number; diagnostics: LatexDiagnostic[]; /** The end of the engine's output. */ log: string; pdf?: LatexOutput; synctex?: LatexOutput;
			/** Only after `quick`: references, citations or page numbers may be old. Ask again without it. */
			provisional?: boolean;
			/** Actual files placed in the working directory for this compile (`latex.compileFolder`). */
			files?: LatexCompiledFile[];
			/** Files in the folder left out of compilation, with plain-English reasons (`latex.compileFolder`). */
			skipped?: LatexSkippedFile[];
			/** Git-ignored files inside `root` pulled in on demand when the compiler asked for them (`latex.compileFolder`). */
			rescued?: string[];
	  };
export interface LatexStatusResult {
	/** `absent`: the first compilation installs it. `unavailable`: it cannot run here, for `reason`. */
	state: "unavailable" | "absent" | "installing" | "ready";
	reason?: string;
	engine: string;
}

const requestSchemas = {
	"latex.status": s.empty,
	"latex.put": s.obj({ document: safeId, hash: hex64, size: int(0, LATEX_LIMITS.fileBytes), offset: int(0, LATEX_LIMITS.fileBytes), data: b64url(0, LATEX_LIMITS.chunkBytes) }),
	/** `quick` allows a result after one pass, marked `provisional`. A node that does not know it does all passes. */
	"latex.compile": s.obj({ document: safeId, main: latexPath, files: s.arr(latexFileSchema, LATEX_LIMITS.files, 1), quick: s.opt(s.bool), client: s.opt(safeId) }),
	/** Compiles a LaTeX folder on disk directly, applying optional unsaved text overlays only in the engine's working copy. */
	"latex.compileFolder": s.obj(
		{
			document: safeId,
			root: absPath,
			main: latexPath,
			quick: s.opt(s.bool),
			overlays: s.opt(s.arr(latexOverlaySchema, 64)),
			client: s.opt(safeId),
		},
		{ refine: m => !m.overlays || new Set(m.overlays.map(o => o.path)).size === m.overlays.length },
	),
	/** Reads an output of the last compilation. */
	"latex.read": s.obj({ document: safeId, hash: hex64, offset: int(0, LATEX_LIMITS.pdfBytes) }),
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
	"clients.pair_create": s.empty,
	"clients.pair_cancel": s.obj({ pid: pairPid }),
	"clients.pair_approve": s.obj({ pid: pairPid, checkCode: pairCheckCode }),
	"clients.pair_deny": s.obj({ pid: pairPid }),
	"agent.list": s.obj({ includeArchived: s.opt(s.bool) }),
	"agent.spawn": s.obj(
		{
			profile: agentSpawnProfileSchema,
			...spawnBase,
		},
		{ refine: providerRequiresModel },
	),
	"agent.prewarm": byAgentId,
	"agent.attach": s.obj({ agentId: id, afterEntryId: s.opt(safeId), limit: s.opt(int(1, LIMITS.maxAgentPageLimit)) }),
	"agent.entries": s.obj({ agentId: id, beforeEntryId: safeId, limit: int(1, LIMITS.maxAgentPageLimit) }),
	"agent.entry_read": s.obj({ agentId: id, entryId: safeId, offset: int(0), length: int(1, LIMITS.maxEntryReadBytes) }),
	"agent.context_details": s.obj({ agentId: id, category: s.opt(agentContextCategorySchema) }),
	"agent.detach": byAgentId,
	"agent.command": s.obj({ agentId: id, command: agentCommandSchema }),
	"agent.process": s.obj({
		agentId: id,
		processId: label(128),
		action: processControlActionSchema,
		tailBytes: s.opt(int(1, PROCESS_CONTROL_MAX_TAIL_BYTES)),
	}),
	"agent.respond": s.obj({ agentId: id, requestId, response: agentUiResponseSchema }),
	"agent.archive": s.obj({ agentId: id, archived: s.bool, pinned: s.opt(s.bool) }),
	"agent.dismiss_interruption": byAgentId,
	"agent.resume": bySessionId,
	"agent.delete": bySessionId,
	"agent.stop": s.obj({ agentId: id, signal: s.opt(agentSignal) }),
	"agent.take_over": s.obj(
		{ agentId: s.opt(id), sessionId: s.opt(safeId) },
		{ refine: m => m.agentId !== undefined || m.sessionId !== undefined },
	),
	"agent.models": s.empty,
	"conversation.updateTools": s.obj({ agentId: id, conversationTools: conversationToolsSchema }),
	"models.status": s.empty,
	"models.login_start": s.obj({ providerId: agentIdent, authType: modelAuthType }),
	"models.login_respond": s.obj(
		{ loginId: id, promptId: requestId, value: s.opt(str(16 * KiB)), cancelled: s.opt(s.lit(true)) },
		{ refine: m => (m.value !== undefined) !== (m.cancelled === true) },
	),
	"models.login_cancel": s.obj({ loginId: id }),
	"models.logout": s.obj({ providerId: agentIdent }),
	"models.sync_magpie": s.obj({ providerId: s.opt(agentIdent), apiKey: nonBlankString(16 * KiB), baseUrl: s.opt(httpUrl), env: s.opt(env) }),
	"magpie.quota": s.obj({ selectedModelId: s.opt(agentModelId), refreshCatalog: s.opt(s.bool) }),
	"images.listModels": s.empty,
	"images.generate": s.obj({
		jobId: id,
		model: s.opt(agentModelId),
		prompt: nonBlankString(16 * KiB),
		size: s.opt(label(32)),
	}),
	"images.read": s.obj({ jobId: id, offset: int(0), length: s.opt(int(1, 256 * KiB)) }),
	"images.release": s.obj({ jobId: id }),
	"node.upgrade": s.obj({ version: s.opt(agentIdent), force: s.opt(s.bool), drainTimeoutSec: s.opt(int(0, 3_600)) }),
	"node.upgrade_status": s.obj({ checkNow: s.opt(s.bool) }),
	"node.upgrade_config": s.obj({ autoUpgrade: s.opt(s.bool), checkIntervalMinutes: s.opt(int(15, 10_080)) }),
	"node.diagnostics": s.obj({ includeLogs: s.opt(s.bool) }),
	"node.sandbox_status": s.obj({ refreshProbe: s.opt(s.bool) }),
	"node.sandbox_config": s.obj({ enabled: s.opt(s.nullable(s.bool)), clearOverrideFile: s.opt(s.bool) }),
	"node.cloud_control_status": s.empty,
	"node.cloud_control_set": s.obj({ mode: nodeCloudControlModeSchema }),
	"node.gc_scan": s.obj({ cursor: s.opt(regexStr(/^[A-Za-z0-9._:-]{1,128}$/)), limit: s.opt(int(1, GC_LIMITS.maxScanLimit)) }),
	"node.gc_run": s.obj(
		{ candidateIds: s.arr(regexStr(/^[A-Za-z0-9_-]{1,128}$/), GC_LIMITS.maxRunCandidates, 1), forceDirty: s.opt(s.bool) },
		{ refine: m => new Set(m.candidateIds).size === m.candidateIds.length && (m.forceDirty !== true || m.candidateIds.length === 1) },
	),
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
	"review.list": s.obj({ path: s.opt(absPath) }),
	"review.set": s.obj({
		path: absPath,
		change: s.disc("kind", {
			mode: s.exact({ mode: s.lit("direct", "review") }),
			// Supply the agentId of the forthcoming spawn to start the agent in the copy.
			prepare: s.exact({ agentId: id, sessionId: s.opt(safeId) }),
			// Forget the receipt, leaving even a damaged or unrecognisable checkout on disk.
			discard: s.exact({ proposalId: id, remove: s.opt(s.bool) }),
			reset: s.exact({}),
			// Only when the proposal advertises pictureReceipts. No file is written by this request.
			preparePictures: s.exact({ proposalId: id, baseHash: hex64, copyHash: hex64, ownerHash: hex64, textHash: hex64, data: b64url(0, LIMITS.maxReadBytes) }),
			// The app saves an acceptance by ordinary safe-write first. Advance only its base here.
			accept: s.exact({ proposalId: id, file: s.opt(latexPath), baseHash: hex64, copyHash: hex64, savedHash: hex64, data: b64url(0, LIMITS.maxReadBytes) }),
			reject: s.exact({ proposalId: id, file: s.opt(latexPath), baseHash: hex64, copyHash: hex64, data: b64url(0, LIMITS.maxReadBytes) }),
		}),
	}),
	"fs.read": byPath,
	"fs.readBytes": s.obj({
		path: absPath,
		offset: int(0, LATEX_LIMITS.fileBytes),
		length: s.opt(int(1, LATEX_LIMITS.chunkBytes)),
		root: s.opt(absPath),
		webPage: s.opt(s.bool),
	}),
	"fs.write": s.obj(
		{ path: absPath, encoding: encodingSchema, data: anyStr, expected: expectedSchema, mode: s.opt(int(0, 0o7777)) },
		{ refine: m => m.encoding === "utf8" ? utf8Length(m.data) <= LIMITS.maxReadBytes : b64url(0, LIMITS.maxReadBytes).check(m.data) },
	),
	"fs.watch": byPath,
	"fs.unwatch": s.obj({ watch: id }),
	"fs.gitShow": s.obj(
		{ path: absPath, ref: s.opt(gitRefSchema), commit: s.opt(gitCommitSchema), pathAtCommit: s.opt(gitShowPathAtCommitSchema) },
		{ refine: m => !(m.commit !== undefined && m.ref !== undefined) && (m.pathAtCommit === undefined || m.commit !== undefined) },
	),
	"git.log": s.obj({ path: absPath, cursor: s.opt(gitLogCursorSchema), limit: s.opt(int(1, LIMITS.maxGitLogLimit)) }),
	"fs.draftList": s.obj({ path: absPath }),
	"fs.draftSnapshot": s.obj({
		path: absPath,
		content: s.opt(str(LIMITS.maxDraftSnapshotBytes)),
		summary: s.opt(singleLineStr(200)),
		actor: s.opt(singleLineStr(120)),
	}),
	"fs.draftRead": s.obj({ path: absPath, draftId: draftIdSchema }),
	"fs.list": s.obj({ root: absPath, limit: s.opt(int(1, LIMITS.maxListEntries)) }),
	"fs.search": s.obj({
		root: absPath,
		query: nonEmptyBounded(4 * KiB),
		caseSensitive: s.opt(s.bool),
		wholeWord: s.opt(s.bool),
		regex: s.opt(s.bool),
		include: s.opt(str(2 * KiB)),
		exclude: s.opt(str(2 * KiB)),
		useIgnoreFiles: s.opt(s.bool),
		hidden: s.opt(s.bool),
		maxResults: s.opt(int(1, LIMITS.maxSearchResults)),
		maxFiles: s.opt(int(1, LIMITS.maxSearchFiles)),
	}),
	"fs.replace": s.obj({
		root: absPath,
		query: nonEmptyBounded(4 * KiB),
		replacement: str(16 * KiB),
		caseSensitive: s.opt(s.bool),
		wholeWord: s.opt(s.bool),
		regex: s.opt(s.bool),
		preserveCase: s.opt(s.bool),
		include: s.opt(str(2 * KiB)),
		exclude: s.opt(str(2 * KiB)),
		useIgnoreFiles: s.opt(s.bool),
		hidden: s.opt(s.bool),
		paths: s.opt(s.arr(absPath, LIMITS.maxReplacePaths)),
		excludePaths: s.opt(s.arr(absPath, LIMITS.maxReplacePaths)),
		target: s.opt(fsReplaceTargetSchema),
	}),
	"git.status": s.obj({ root: absPath }),
	"fs.uploadStart": s.obj({ name: baseName, size: int(0, LIMITS.maxUploadBytes), dir: s.opt(absPath) }),
	"fs.uploadChunk": s.obj({ upload: id, offset: int(0, LIMITS.maxUploadBytes), data: b64url(1, LIMITS.maxUploadChunkBytes) }),
	"fs.uploadFinish": s.obj({ upload: id, hash: hex64 }),
	"fs.uploadCancel": s.obj({ upload: id }),
	"lsp.status": s.obj({ rootPath: s.opt(absPath) }),
	"lsp.open": s.obj(
		{
			rootPath: s.opt(absPath),
			filePath: absPath,
			languageId: label(64),
			bindingId: safeId,
			docVersion: int(1),
			bufHash: hex64,
			expectedDiskHash: s.opt(hex64),
			text: s.opt(str(512 * KiB)),
			visible: s.opt(s.bool),
		},
		{
			refine: m =>
				(m.expectedDiskHash !== undefined) !== (m.text !== undefined) &&
				utf8Length(JSON.stringify(m)) <= LSP_LIMITS.maxOpenChangeJsonBytes,
		},
	),
	"lsp.change": s.obj(
		{
			projectRoot: absPath,
			filePath: absPath,
			bindingId: safeId,
			docVersion: int(1),
			claimOwnership: s.opt(s.bool),
			baseHash: s.opt(hex64),
			changes: s.opt(s.arr(lspContentChangeSchema, 256, 1)),
			text: s.opt(str(512 * KiB)),
			recheck: s.opt(s.bool),
			resultHash: hex64,
		},
		{
			refine: m => {
				const isText = m.text !== undefined && m.changes === undefined && m.recheck !== true;
				const isIncremental =
					m.text === undefined &&
					m.baseHash !== undefined &&
					m.changes !== undefined &&
					m.changes.length > 0 &&
					m.recheck !== true;
				const isRecheck =
					m.recheck === true &&
					m.text === undefined &&
					m.changes === undefined &&
					m.claimOwnership === undefined &&
					m.baseHash !== undefined &&
					m.baseHash === m.resultHash;
				return (isText || isIncremental || isRecheck) && utf8Length(JSON.stringify(m)) <= LSP_LIMITS.maxOpenChangeJsonBytes;
			},
		},
	),
	"lsp.save": s.obj({
		projectRoot: absPath,
		filePath: absPath,
		bindingId: safeId,
		savedDocVersion: int(1),
		savedBufHash: hex64,
		skipDidSave: s.opt(s.bool),
	}),
	"lsp.close": s.obj({ bindingId: safeId, projectRoot: s.opt(absPath), filePath: s.opt(absPath) }),
	"lsp.request": s.obj(
		{
			projectRoot: absPath,
			filePath: absPath,
			bindingId: safeId,
			docVersion: int(1),
			method: label(64),
			position: s.opt(lspPositionSchema),
			range: s.opt(lspRangeSchema),
			context: s.opt(lspRequestContextSchema),
		},
		{
			refine: m => {
				if (m.context !== undefined && !validateLspRequestContext(m.method, m.context)) return false;
				return utf8Length(JSON.stringify(m)) <= LSP_LIMITS.maxRequestJsonBytes;
			},
		},
	),
	"lsp.read_target": s.obj({ path: absPath, startLine: s.opt(int(1)), maxLines: s.opt(int(1, 5_000)) }),
	"lsp.restart": s.obj({ projectRoot: absPath, serverId: safeId }),
	"lsp.trust_root": s.obj({ projectRoot: absPath, serverId: safeId, trusted: s.bool }),
	"lsp.config_set": s.obj({
		installPolicy: s.opt(lspInstallPolicySchema),
		idleMinutes: s.opt(int(1, 120)),
		maxServers: s.opt(int(1, 16)),
		disabledServers: s.opt(s.arr(safeId, 64)),
	}),
	"lsp.install": s.obj({ serverId: safeId }),
	"lsp.install_cancel": s.obj({ serverId: safeId }),
	"lsp.uninstall": s.obj({ serverId: safeId, forceClearQuarantine: s.opt(s.bool) }),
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
	"browser.ack": s.obj({ agentId: id, frameSeq: int(1) }),
	"browser.input": s.obj({ agentId: id, event: browserInputEvent }),
	"rtc.offer": rtcOfferAnswer,
	"rtc.answer": rtcOfferAnswer,
	"rtc.ice": rtcIce,
	"lsp.focus": s.obj({ bindingId: safeId, projectRoot: s.opt(absPath), filePath: s.opt(absPath), visible: s.bool }),
	"lsp.cancel": s.obj({ requestId: requestId }),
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

/** Sentinel SHA-256 hex digest representing an absent file in folder Review (`added` base or `deleted` copy). */
export const REVIEW_ABSENT_HASH = "0".repeat(64);

/** One changed file inside a folder Review proposal (`FileProposal.kind === "folder"`). */
export interface FileProposalFile {
	/** Relative path inside the reviewed folder root (`/`-separated). */
	path: string;
	/** Absent for newly added files. */
	basePath?: string;
	/** Absent for deleted files. */
	copyPath?: string;
	/** Absolute path in the owner's checkout. */
	ownerPath: string;
	kind: "modified" | "added" | "deleted";
}

/** Read basePath and copyPath separately with fs.read. Two full documents need not fit one reply. */
export interface FileProposal {
	id: string;
	/** `"folder"` for folder Review proposals; omitted or `"file"` for single-file Markdown Review. */
	kind?: "file" | "folder";
	/** Changed text files inside a folder Review proposal (present when `kind === "folder"`). */
	files?: FileProposalFile[];
	/** An empty copy can still be the working directory of a conversation. It has no card. */
	state: "open" | "settled";
	agentId: string;
	name?: string;
	sessionId?: string;
	turnId?: string;
	createdAt: number;
	updatedAt: number;
	tree: string;
	basePath: string;
	copyPath: string;
	/** Repository-relative names. Work outside the proposal is retained in tree. */
	otherFiles?: string[];
	/** The list of names is bounded even when the agent built a whole project. */
	otherFileCount?: number;
	headChanged?: boolean;
	pictures?: { path: string; issue?: string }[];
	/** The node can record the exact pictures selected before the app saves. */
	pictureReceipts?: true;
	/** Missing file, changed branch, or unavailable copy. Do not save an acceptance. */
	issue?: string;
}
export interface FileReview {
	/** A failed ownership check on discard leaves the folder for manual recovery. */
	retainedTree?: string;
	backup?: string;
	path: string;
	mode: "direct" | "review";
	/** When present, Review cannot be started here. Direct and existing proposals remain available. */
	issue?: string;
	proposals: FileProposal[];
	/** Includes collisions that happened between the list and the actual save. */
	pictureIssues?: { path: string; issue: string }[];
}

export interface Results {
	"latex.status": LatexStatusResult;
	"latex.put": { received: number };
	"latex.compile": LatexCompileResult;
	"latex.compileFolder": LatexCompileResult;
	"latex.read": { data: string; eof: boolean };
	"term.create": { terminal: TerminalInfo };
	"term.list": { terminals: TerminalInfo[]; truncated?: boolean };
	"term.attach": { terminal: TerminalInfo; snapshot: Snapshot; writerEpoch?: number };
	"term.detach": Empty;
	"term.kill": Empty;
	"term.cwd": { cwd: string };
	"term.rename": { terminal: TerminalInfo };
	"term.restart": { terminal: TerminalInfo };
	"clients.list": { clients: ClientKey[]; pending: PendingClient[]; pairRequests?: PendingPairRequest[] };
	"clients.allow": { client: ClientKey };
	"clients.remove": { removed?: boolean };
	"clients.pair_create": { pid: string; secret: string; nodeFingerprint: string; remainingMs: number; expiresAt?: number };
	"clients.pair_cancel": { cancelled?: boolean };
	"clients.pair_approve": { client: ClientKey };
	"clients.pair_deny": { denied?: boolean };
	"agent.list": { agents: AgentInfo[]; truncated?: boolean };
	"agent.spawn": AgentSpawnResult;
	"agent.prewarm": Infer<typeof agentPrewarmResultSchema>;
	"agent.attach": Infer<typeof agentAttachResultSchema>;
	"agent.entries": { generation: number; sessionId: string; entries: AgentAttachEntry[]; hasMoreBefore: boolean };
	"agent.entry_read": { entryId: string; offset: number; byteLength: number; data: string; encoding?: Encoding; eof: boolean };
	"agent.context_details": AgentContextDetailsResult;
	"agent.detach": Empty;
	"agent.command": { response: AgentCommandResponse; agent?: AgentInfo };
	"agent.process": AgentProcessControlResult;
	"agent.respond": { agent: AgentInfo };
	"agent.archive": { agent: AgentInfo };
	"agent.dismiss_interruption": { agent: AgentInfo };
	"agent.resume": { agent: AgentInfo };
	"agent.delete": { sessionId: string; deleted: boolean; deletedFiles?: number };
	"agent.stop": Empty;
	"agent.take_over": AgentTakeOverResult;
	"agent.models": Infer<typeof agentModelsResultSchema>;
	"conversation.updateTools": { agent: AgentInfo };
	"models.status": { providers: ModelProviderStatus[] };
	"models.login_start": { loginId: string; providerId: string; authType: ModelAuthType };
	"models.login_respond": Empty;
	"models.login_cancel": Empty;
	"models.logout": Empty;
	"models.sync_magpie": { providerId: string; synced: boolean; modelCount?: number; effectiveBaseUrl?: string; error?: string };
	"magpie.quota": MagpieQuotaResult;
	"images.listModels": ImagesListModelsResult;
	"images.generate": ImagesGenerateResult;
	"images.read": ImagesReadResult;
	"images.release": Empty;
	"node.upgrade": NodeUpgradeResult;
	"node.upgrade_status": NodeUpgradeStatusResult;
	"node.upgrade_config": NodeUpgradeStatusResult;
	"node.diagnostics": NodeDiagnosticsResult;
	"node.sandbox_status": NodeSandboxStatusResult;
	"node.sandbox_config": NodeSandboxStatusResult;
	"node.cloud_control_status": NodeCloudControlStatusResult;
	"node.cloud_control_set": NodeCloudControlSetResult;
	"node.gc_scan": NodeGcScanResult;
	"node.gc_run": NodeGcRunResult;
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
	/** `realPath` is there when the path leads through a symbolic link: two paths may name one file. */
	"review.list": FileReview | { documents: FileReview[] };
	"review.set": FileReview;
	"fs.read": { encoding: Encoding; data: string; stat: Stat; realPath?: string };
	"fs.readBytes": { data: string; offset: number; size: number; eof: boolean; stat: Stat };
	"fs.write": { stat: Stat };
	"fs.watch": { watch: string };
	"fs.unwatch": Empty;
	"fs.gitShow": { encoding: Encoding; data: string };
	"git.log": GitLogResult;
	"fs.draftList": DraftListResult;
	"fs.draftSnapshot": DraftSnapshotResult;
	"fs.draftRead": DraftReadResult;
	"fs.list": { paths: string[]; truncated: boolean; source: "git" | "walk"; realRoot?: string };
	"fs.search": FsSearchResult;
	"fs.replace": FsReplaceResult;
	"git.status": GitStatus;
	"fs.uploadStart": { upload: string; path: string };
	"fs.uploadChunk": { received: number };
	"fs.uploadFinish": { path: string; stat: Stat };
	"fs.uploadCancel": Empty;
	"lsp.status": LspStatusResult;
	"lsp.open": LspOpenResult;
	"lsp.change": LspChangeResult;
	"lsp.save": LspSaveResult;
	"lsp.close": Empty;
	"lsp.request": LspRequestReply;
	"lsp.read_target": LspReadTargetResult;
	"lsp.restart": LspRestartResult;
	"lsp.trust_root": LspTrustRootResult;
	"lsp.config_set": LspConfigSetResult;
	"lsp.install": LspInstallResult;
	"lsp.install_cancel": LspInstallCancelResult;
	"lsp.uninstall": LspUninstallResult;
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
	/** To the clients that wait for a compilation. `step` is engine, packages, format (at installation), fetch, or compile. */
	"latex.progress": s.obj({ document: safeId, step: label(64), done: s.opt(int(0)), total: s.opt(int(0)), name: s.opt(label(255)) }),
	welcome: s.obj({
		node: id, name: label(64), host: label(255), home: absPath, version: label(64),
		buildNumber: int(1), activeRuns: int(0), protocolVersion: int(1),
		role: clientRole, capabilities: s.arr(label(64), 64), limits: welcomeLimitsSchema,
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
	"review.changed": s.obj({ path: absPath }),
	"fs.changed": s.obj({ watch: id, path: absPath, kind: s.lit("change", "rename", "gone") }),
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
	/** Sent ONLY inside an AES-256-GCM encrypted record after the node accepts `hs3` for a `confirm_on_approver` token. */
	hs_wait: s.obj({ pid: pairPid, checkCode: pairCheckCode, remainingMs: s.opt(int(0)), expiresAt: s.opt(time) }),
	/** Additive signal sent to open authorized channels whenever the node's allowlist or pending clients change. */
	"clients.changed": s.empty,
	"clients.pair_requested": s.obj({ pid: pairPid, label: label(64), checkCode: pairCheckCode, remainingMs: s.opt(int(0)), expiresAt: s.opt(time) }),
	"clients.pair_resolved": s.obj({ pid: pairPid, outcome: pairResolvedOutcomeSchema }),
	"lsp.state": s.obj({
		serverId: safeId,
		projectRoot: s.opt(absPath),
		state: label(64),
		source: s.opt(label(64)),
		version: s.opt(label(64)),
		sdkVersion: s.opt(label(64)),
		retryAfterMs: s.opt(int(0)),
		completionTriggerCharacters: s.opt(s.arr(str(4), 32)),
		signatureTriggerCharacters: s.opt(s.arr(str(4), 32)),
		progress: s.opt(s.obj({ phase: label(64), bytesDone: s.opt(int(0)), bytesTotal: s.opt(int(0)) })),
		openDocs: s.opt(int(0)),
		pid: s.opt(int(1)),
		error: s.opt(str(1_024)),
	}),
	"lsp.diagnostics": s.obj({
		projectRoot: absPath,
		filePath: absPath,
		serverId: safeId,
		docInstanceId: int(1),
		serverDocVersion: int(1),
		diagPubSeq: int(1),
		docHash: hex64,
		unversioned: s.opt(s.bool),
		diagnostics: s.arr(lspDiagnosticSchema, 200),
		totalCount: int(0),
		truncated: s.bool,
	}),
	"lsp.doc_state": s.obj({
		projectRoot: absPath,
		filePath: absPath,
		bindingId: safeId,
		docInstanceId: s.opt(int(1)),
		serverDocVersion: s.opt(int(1)),
		isOwner: s.bool,
		inSync: s.bool,
		currentBufHash: s.opt(hex64),
		reason: label(64),
	}),
};

export type Welcome = Tagged<"type", "welcome", typeof nodeEventSchemas.welcome>;
export type HsWait = Tagged<"type", "hs_wait", typeof nodeEventSchemas.hs_wait>;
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
// 5–6. Local daemon socket (NDJSON, `pika-node attach` & idle probe)

const socketHelloSchema = s.obj({ role: s.lit("client"), version: label(64), protocolVersion: int(1) });
export type SocketHello = Tagged<"type", "hello", typeof socketHelloSchema>;
export const parseSocketHello = parser<SocketHello>({ hello: socketHelloSchema });

// ---------------------------------------------------------------------------------------------------------------
// Encoding helpers

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

interface NodeBufferLike {
	from(buf: ArrayBufferLike, byteOffset?: number, length?: number): {
		toString(encoding: "base64url"): string;
		write(str: string, offset: number, length: number, encoding: "base64url"): number;
	};
}

const nodeBuffer: NodeBufferLike | undefined = (() => {
	const ctor = (globalThis as { Buffer?: unknown }).Buffer;
	if (typeof ctor === "function" && typeof (ctor as { from?: unknown }).from === "function") {
		return ctor as unknown as NodeBufferLike;
	}
	return undefined;
})();

/** Unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
	if (bytes.length === 0) return "";
	if (nodeBuffer) {
		return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
	}
	const chunks: string[] = [];
	let i = 0;
	for (; i + 2 < bytes.length; i += 3) {
		const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
		chunks.push(ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]! + ALPHABET[n & 63]!);
	}
	if (i + 1 === bytes.length) {
		const n = bytes[i]! << 16;
		chunks.push(ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]!);
	} else if (i + 2 === bytes.length) {
		const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
		chunks.push(ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]!);
	}
	return chunks.join("");
}

/** Decodes unpadded base64url; undefined for any other alphabet, padding, a bad length, or non-zero trailing bits. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
	const rem = text.length % 4;
	if (rem === 1) return undefined;
	if (text.length === 0) return new Uint8Array(0);
	if (nodeBuffer) {
		if (!BASE64URL_RE.test(text)) return undefined;
		if (rem === 2) {
			const last = DECODE[text.charCodeAt(text.length - 1)]!;
			if ((last & 0x0f) !== 0) return undefined;
		} else if (rem === 3) {
			const last = DECODE[text.charCodeAt(text.length - 1)]!;
			if ((last & 0x03) !== 0) return undefined;
		}
		const byteLen = Math.floor((text.length * 3) / 4);
		const out = new Uint8Array(byteLen);
		nodeBuffer.from(out.buffer).write(text, 0, byteLen, "base64url");
		return out;
	}
	const out = new Uint8Array(Math.floor(text.length * 3 / 4));
	let bits = 0;
	let value = 0;
	let o = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const digit = code < 128 ? DECODE[code]! : -1;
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

/** Converts a 64-char hex SHA-256 fingerprint into its 43-char unpadded base64url encoding. */
export function fingerprintHexToBase64Url(hexFp: string): string | undefined {
	if (!HEX64.test(hexFp)) return undefined;
	const bytes = new Uint8Array(32);
	for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(hexFp.slice(i * 2, i * 2 + 2), 16);
	return toBase64Url(bytes);
}

/** Converts a 43-char unpadded base64url SHA-256 fingerprint into its 64-char lowercase hex encoding. */
export function fingerprintBase64UrlToHex(b64Fp: string): string | undefined {
	const bytes = fromBase64Url(b64Fp);
	if (!bytes || bytes.length !== 32) return undefined;
	let out = "";
	for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
	return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Pair links (format, parse, redact)

export interface ParsedPairLink {
	nodeId: string;
	pid: string;
	secret: string;
	nodeFingerprintB64: string;
	nodeFingerprintHex: string;
	/** Advisory client-side expiry (ms since epoch) if encoded in the fragment; never trusted over the node's own clock. */
	expiresAt?: number;
	/** Advisory pre-click wording hint if encoded in the fragment; the node enforces token mode authoritatively. */
	modeHint?: PairTokenMode;
}

/** Formats a one-time pair link (`https://<origin><basePath>/pair/<nodeId>#<pid>.<S>.<nodeFpB64>[.<expSec>][.c]`). */
export function formatPairLink(params: {
	origin?: string;
	basePath?: string;
	nodeId: string;
	pid: string;
	secret: string;
	nodeFingerprintB64: string;
	expiresAt?: number;
	mode?: PairTokenMode;
}): string {
	const parts = [params.pid, params.secret, params.nodeFingerprintB64];
	if (typeof params.expiresAt === "number" && Number.isFinite(params.expiresAt) && params.expiresAt > 0) {
		parts.push(String(Math.floor(params.expiresAt / 1000)));
	}
	if (params.mode === "confirm_on_approver") parts.push("c");
	const fragment = parts.join(".");
	if (!params.origin) return `${params.nodeId}#${fragment}`;
	const cleanOrigin = params.origin.replace(/\/+$/, "");
	const cleanBase = (params.basePath ?? "").replace(/\/+$/, "");
	return `${cleanOrigin}${cleanBase}/pair/${params.nodeId}#${fragment}`;
}

/**
 * Parses a pair link from a full URL (`https://.../pair/<nodeId>#...`), a relative path (`/pair/<nodeId>#...`),
 * a compact `<nodeId>#<pid>.<S>.<nodeFpB64>` string, or a bare fragment `#<pid>.<S>.<nodeFpB64>` when `fallbackNodeId` is given.
 */
export function parsePairLink(input: string, fallbackNodeId?: string): ParsedPairLink | undefined {
	if (typeof input !== "string") return undefined;
	const trimmed = input.trim();
	if (trimmed.length === 0 || trimmed.length > 2_048 || CONTROL.test(trimmed)) return undefined;

	let nodeId: string | undefined;
	let fragment: string | undefined;

	const hashIdx = trimmed.indexOf("#");
	if (hashIdx >= 0) {
		const before = trimmed.slice(0, hashIdx);
		fragment = trimmed.slice(hashIdx + 1);
		if (before.length === 0) {
			nodeId = fallbackNodeId;
		} else {
			const pairMatch = /(?:^|\/)pair\/([^/?#]+)$/.exec(before);
			if (pairMatch) {
				nodeId = pairMatch[1];
			} else if (ID.test(before)) {
				nodeId = before;
			} else {
				try {
					const parsed = new URL(trimmed);
					const pathMatch = /(?:^|\/)pair\/([^/?#]+)$/.exec(parsed.pathname);
					if (pathMatch) nodeId = pathMatch[1];
				} catch {
					return undefined;
				}
			}
		}
	} else if (fallbackNodeId) {
		nodeId = fallbackNodeId;
		fragment = trimmed;
	} else {
		return undefined;
	}

	if (!nodeId || !ID.test(nodeId) || !fragment || fragment.includes("#")) return undefined;
	const segments = fragment.split(".");
	if (segments.length < 3 || segments.length > 5) return undefined;
	const [pid, secret, nodeFingerprintB64, expSecRaw, modeRaw] = segments;
	if (!pid || !secret || !nodeFingerprintB64) return undefined;
	const pidBytes = fromBase64Url(pid);
	const secretBytes = fromBase64Url(secret);
	const nodeFingerprintHex = fingerprintBase64UrlToHex(nodeFingerprintB64);
	if (!pidBytes || pidBytes.length < 6 || pidBytes.length > 16) return undefined;
	if (!secretBytes || secretBytes.length < 16 || secretBytes.length > 32) return undefined;
	if (!nodeFingerprintHex) return undefined;

	let expiresAt: number | undefined;
	let modeHint: PairTokenMode | undefined;
	if (expSecRaw !== undefined) {
		if ((expSecRaw === "c" || expSecRaw === "d") && modeRaw === undefined) {
			modeHint = expSecRaw === "c" ? "confirm_on_approver" : "direct";
		} else {
			if (!/^[1-9][0-9]{8,12}$/.test(expSecRaw)) return undefined;
			const expSec = Number(expSecRaw);
			if (!Number.isSafeInteger(expSec)) return undefined;
			expiresAt = expSec * 1000;
			if (modeRaw !== undefined) {
				if (modeRaw === "c") modeHint = "confirm_on_approver";
				else if (modeRaw === "d") modeHint = "direct";
				else return undefined;
			}
		}
	}

	return {
		nodeId,
		pid,
		secret,
		nodeFingerprintB64,
		nodeFingerprintHex,
		...(expiresAt !== undefined ? { expiresAt } : {}),
		...(modeHint !== undefined ? { modeHint } : {}),
	};
}

const PAIR_LINK_RE =
	/(?:(?<![A-Za-z0-9_\\-])|(?<=%23|%2523|\\u0023|\\\\|\\[nrtbf]))[A-Za-z0-9_-]{8}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?:\.\d{9,13})?(?:\.[cd])?(?![A-Za-z0-9_-])/g;
const REDACTED_TOKEN_STR = "[REDACTED]";
const REDACTED_TOKEN_BYTES = new TextEncoder().encode(REDACTED_TOKEN_STR);
const LATIN1_DECODER = new TextDecoder("latin1");

/**
 * Redacts pair fragments `<pid>.<secret>.<fp>[.<expSec>][.<c|d>]` directly on raw bytes,
 * overwriting each match with a same-length ASCII mark so upload byte offsets stay unchanged.
 */
export function redactPairLinksBytes(input: Uint8Array): Uint8Array {
	if (input.length < 75) return input;
	const firstDot = input.indexOf(0x2e);
	if (firstDot < 0 || input.indexOf(0x2e, firstDot + 1) < 0) return input;
	const view = LATIN1_DECODER.decode(input);
	PAIR_LINK_RE.lastIndex = 0;
	let match = PAIR_LINK_RE.exec(view);
	if (!match) return input;
	const out = new Uint8Array(input);
	while (match) {
		const start = match.index;
		const len = match[0].length;
		out.set(REDACTED_TOKEN_BYTES, start);
		out.fill(0x20, start + REDACTED_TOKEN_BYTES.length, start + len);
		match = PAIR_LINK_RE.exec(view);
	}
	return out;
}

/**
 * Redacts pair fragments `<pid>.<secret>.<fp>[.<expSec>][.<c|d>]` in a string with a
 * same-length ASCII mark so UTF-8 byte lengths stay unchanged for upload offsets.
 */
export function redactPairLinks(text: string): string {
	if (text.length < 75) return text;
	const firstDot = text.indexOf(".");
	if (firstDot < 0 || text.indexOf(".", firstDot + 1) < 0) return text;
	return text.replace(PAIR_LINK_RE, (m) => REDACTED_TOKEN_STR + " ".repeat(m.length - REDACTED_TOKEN_STR.length));
}

/** Maximum rendered length of a browser/client name in Unicode code points. */
export const MAX_CLIENT_LABEL_CHARS = 40;
const BIDI_AND_INVISIBLE = /\u034f|[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|\p{Cf}/gu;
const UNICODE_WS = /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g;

/**
 * Strips terminal sequences, control characters, Unicode bidi overrides/isolates, and invisible format characters
 * from a browser label, collapses whitespace, and caps the result at 40 code points.
 */
export function sanitizeClientLabel(raw: unknown, fallback = "Browser"): string {
	if (typeof raw !== "string") return fallback;
	const cleaned = sanitize(raw)
		.replace(BIDI_AND_INVISIBLE, "")
		.replace(UNICODE_WS, " ")
		.trim();
	if (!cleaned) return fallback;
	const chars = [...cleaned];
	return (chars.length > MAX_CLIENT_LABEL_CHARS ? chars.slice(0, MAX_CLIENT_LABEL_CHARS).join("") : cleaned).trim() || fallback;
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
