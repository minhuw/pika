import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { Models } from "@earendil-works/pi-ai";
import {
	type CommitObservation,
	type Conversation,
	createRegistry,
	Harness,
	InboxDoc,
	LiveDoc,
	type LiveState,
	ROOT_CONVERSATION_ID,
	type ToolRegistration,
	type UserInput,
	UsageDoc,
	type Wake,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
	AdmissionError,
	admitInternalAtomically,
	admitMessageAtomically,
	admitPauseRecoveryContinue,
	assertFitsContextWindowTokens,
	availableContextTokens,
	availableInputContextWindowWithReserve,
	CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS,
	checkBotFirstTurnPromptBudget,
	computeByteAwareKeepRecentTokens,
	deriveBotCompactionPolicy,
	estimateActiveContextBytes,
	estimateActiveContextTokens,
	estimateInboxItemsTokens,
	estimatePendingInboxContextBytes,
	estimatePromptTokens,
	evaluateBotContextWindowBudget,
	fenceBotInboxAndInspectRun,
	formatPinnedMemoryBlock,
	HOST_INTERNAL_RECEIPTS_SCHEMA,
	hasCompactableCut,
	makeInternalReceiptDocKey,
	normalizeInternalAdmitBody,
	normalizePostMessageBody,
	PikaAdmissionDoc,
	PikaInternalReceiptDoc,
} from "./admission.ts";
import { handleApprovalCall } from "./approval-call.ts";
import {
	ApprovalStateError,
	cancelApprovalForDestinationTx,
	cancelOpenApprovalsTx,
	claimApprovalForExecutionTx,
	completeApprovalTx,
	computeApprovalAlarmTerm,
	computeApprovalIntentKey,
	countExecutingApprovals,
	countOpenOrExecutingApprovals,
	denyApprovalTx,
	ensureApprovalsSchema,
	evaluateApprovalClaim,
	HOST_APPROVALS_SCHEMA_STATEMENTS,
	inspectApprovalsForRelease,
	listPendingApprovalResultDeliveries,
	markApprovalResultDeliveredTx,
	markExecutingApprovalsForRecoveryTx,
	openOrReuseApprovalTx,
	postAttentionProjectionToEdge,
	reconcileApprovalsOnAlarm,
	recordExternalReceiptTx,
	settleApprovalUnknownTx,
	syncDirtyApprovalProjections,
} from "./approvals.ts";
import { buildEdgeInternalUrl, resolveSecret, signCloudConvHeaders, utf8ByteLength } from "./auth.ts";
import { executeApprovedCloudAgentTool, executeWaitRpc, isCloudAgentApprovalTool } from "./cloud-agents.ts";
import {
	type ApprovalDestinationRecord,
	type DestinationTarget,
	destinationConfigFrom,
	isDestinationTool,
	parseDestinationRecord,
	resolveApprovalDestination,
	sameDestination,
} from "./destination.ts";
import { DOCUMENT_TOOL_NAMES, documentsAvailable, executeApprovedDocumentTool } from "./documents.ts";
import {
	evictedTo,
	HISTORY_COLUMNS,
	HISTORY_DDL,
	HISTORY_GET_TIMEOUT_MS,
	HISTORY_MAX_CONSECUTIVE_FAILURES,
	HISTORY_PUT_TIMEOUT_MS,
	type HistoryBucket,
	HistoryReader,
	HistoryUnavailableError,
	HistoryWriter,
	historyPass,
	historyPrefix,
	purgeHistory,
	SEAL_MAX_HISTORY_SEGMENTS,
	SEGMENT_TARGET_BYTES,
	SealAttemptExpiredError,
} from "./history.ts";
import {
	ControlPlaneConfigUnavailableError,
	errorResponse,
	isolateSemaphore,
	jsonResponse,
	normalizeAgentLanguage,
	readBodyBounded,
	ServiceBindingBudget,
	ServiceBindingBudgetExhaustedError,
	sanitizeWellFormed,
} from "./limits.ts";
import { MAGPIE_WEB_ALLOWED_TOOLS, StreamableHttpMcpClient } from "./mcp.ts";
import { validateCloudHttpsOrigin } from "./origin.ts";
import { computeBackoffMs, flushArchiveOutbox, type PurgeConfirmedIdentity } from "./outbox.ts";
import {
	buildSessionHeaderLines,
	emptyFoldedSystem,
	type ProjectorState,
	parseFoldedSystem,
	projectEntryRecord,
} from "./projector.ts";
import { buildCloudModels, type ResolvedProviderCredential } from "./provider.ts";
import {
	checkPiSchemaVersionReadOnly,
	chunkArray,
	computeCanonicalExportManifest,
	createCanonicalExportStream,
	fitSingleWireEntryToBudget,
	type NormalizedWireEntry,
	rescueReadEntriesPage,
	SchemaSkewError,
} from "./rescue.ts";
import { CloudSseHub } from "./sse.ts";
import {
	type BotPolicyDecision,
	type BotPolicyDecisionRequest,
	BUDGET_YIELD_SIGNAL_NAME,
	BudgetYieldSignal,
	computeEnabledCloudToolNames,
	createPikaCloudExtension,
	estimatePiSystemBaselineTokens,
	languageResetText,
	languageSwitchText,
	measureBotFirstTurnPersonaBytes,
	measureRegisteredToolSchemasBytes,
} from "./tools.ts";
import {
	type ApprovalSnapshotPayload,
	type ArchiveRepairBody,
	BYTE_COMPACTION_TRIGGER_BYTES,
	type CloudConversationTools,
	type CloudDataAccessMode,
	type CloudDirectProviderConfig,
	type CloudModelDescriptor,
	type CloudOwnerKind,
	type CloudServiceTier,
	type CloudStatus,
	type CloudStorageCapacity,
	type CloudThinkingLevel,
	CONFIG_CACHE_TTL_MS,
	type CommandBody,
	type ConfigSyncBody,
	DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
	DEFAULT_MAX_BATCH_LINES,
	DEFAULT_MAX_DB_BYTES,
	DEFAULT_MAX_TURNS,
	type EdgeConfigResponse,
	type Env,
	type HostApprovalRow,
	type HostInternalReceiptRow,
	type HostMetaRow,
	type InitRequestBody,
	type InternalAdmitRequestBody,
	MAX_ACTIVE_CONTEXT_BYTES,
	MAX_ADMISSION_HOPS,
	MAX_COMMAND_BODY_BYTES,
	MAX_COMPACTION_SUMMARY_BYTES,
	MAX_INBOX_ITEMS,
	MAX_MESSAGES_PAGE_BYTES,
	MAX_OUTBOX_BYTES,
	MAX_PROJECTOR_SLICE_BYTES,
	MAX_REQUEST_BODY_BYTES,
	MAX_SB_CALLS_CHAIN,
	MAX_SB_CALLS_FLUSH,
	MAX_SQLITE_BIND_PARAMS,
	MAX_TOTAL_INBOX_BYTES,
	type PauseCutoffRequestBody,
	PIKA_CONTROL_PLANE_UNAVAILABLE,
	type PolicyEffect,
	type PostMessageBody,
	PROACTIVE_COMPACT_BYTES,
	PURGE_WAIT_BUDGET_MS,
	type SealManifest,
	SOUL_MD_MAX_BYTES,
	SSE_IDLE_CLOSE_MS,
	type TriggerKind,
	type TrustClass,
	WAIT_RPC_TIMEOUT_MS,
	type WatermarkRow,
} from "./types.ts";

/** Archive repair ends in a visible failed state after this many paused archive retries. */
const CLOUD_REPAIR_MAX_ARCHIVE_RETRIES = 8;
/** Archive repair ends in a visible failed state after this many projector failures. */
const CLOUD_REPAIR_MAX_PROJECT_FAILURES = 8;

const HOST_CLOUD_OP_DEADLINES_SCHEMA = `CREATE TABLE IF NOT EXISTS host_cloud_op_deadlines (
	op_key TEXT PRIMARY KEY,
	expires_at INTEGER NOT NULL,
	created_at INTEGER NOT NULL
) STRICT`;

const HOST_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS host_meta (
		singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
		uid TEXT NOT NULL,
		conversation_id TEXT NOT NULL,
		init_nonce TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('initializing', 'active')),
		init_completed INTEGER NOT NULL DEFAULT 0 CHECK (init_completed IN (0, 1)),
		init_check_at INTEGER,
		sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1)),
		sealed_entry_id INTEGER,
		sealed_entry_count INTEGER,
		sealed_inbox_count INTEGER,
		sealed_sha256 TEXT,
		session_id TEXT NOT NULL,
		archive_epoch INTEGER NOT NULL DEFAULT 1,
		header_timestamp TEXT NOT NULL,
		projected_entry_id INTEGER NOT NULL DEFAULT 0,
		last_projected_pika_id TEXT,
		last_snapshot_hash TEXT,
		folded_system_json TEXT,
		reset_system_after_compaction INTEGER NOT NULL DEFAULT 0 CHECK (reset_system_after_compaction IN (0, 1)),
		model_meta_json TEXT,
		provider TEXT,
		model TEXT,
		thinking TEXT,
		service_tier TEXT,
		language TEXT,
		pinned_language TEXT,
		tools_json TEXT NOT NULL DEFAULT '{"memory":true,"web":false,"mcp":false,"browser":false}',
		config_revision INTEGER NOT NULL DEFAULT 1,
		applied_config_revision INTEGER NOT NULL DEFAULT 1,
		rejected_config_revision INTEGER,
		config_sync_pending INTEGER NOT NULL DEFAULT 0 CHECK (config_sync_pending IN (0, 1)),
		last_compaction_attempted_head INTEGER,
		meta_seq INTEGER NOT NULL DEFAULT 0,
		meta_dirty INTEGER NOT NULL DEFAULT 0 CHECK (meta_dirty IN (0, 1)),
		meta_dirty_gen INTEGER NOT NULL DEFAULT 0,
		next_meta_retry_at INTEGER,
		meta_retry_attempts INTEGER NOT NULL DEFAULT 0,
		flush_gen INTEGER NOT NULL DEFAULT 0,
		current_max_batch_lines INTEGER NOT NULL DEFAULT 64,
		ok_batches_since_halve INTEGER NOT NULL DEFAULT 0,
		zero_progress_count INTEGER NOT NULL DEFAULT 0,
		reprepare_attempts INTEGER NOT NULL DEFAULT 0,
		stage_retry_count INTEGER NOT NULL DEFAULT 0,
		transport_400_count INTEGER NOT NULL DEFAULT 0,
		same_500_count INTEGER NOT NULL DEFAULT 0,
		last_500_offset INTEGER,
		next_archive_retry_at INTEGER,
		archive_retry_attempts INTEGER NOT NULL DEFAULT 0,
		uncertain_ingest_offset INTEGER,
		projection_blocked_until_ack INTEGER NOT NULL DEFAULT 0 CHECK (projection_blocked_until_ack IN (0, 1)),
		exec_paused INTEGER NOT NULL DEFAULT 0 CHECK (exec_paused IN (0, 1)),
		pause_epoch INTEGER NOT NULL DEFAULT 0,
		paused_task_id INTEGER,
		next_control_retry_at INTEGER,
		control_retry_attempts INTEGER NOT NULL DEFAULT 0,
		budget_yield_pending INTEGER NOT NULL DEFAULT 0 CHECK (budget_yield_pending IN (0, 1)),
		budget_yield_until INTEGER,
		open_retry_attempts INTEGER NOT NULL DEFAULT 0,
		next_open_retry_at INTEGER,
		pending_language_pending INTEGER NOT NULL DEFAULT 0 CHECK (pending_language_pending IN (0, 1)),
		pending_language TEXT,
		pending_language_revision INTEGER,
		data_access_mode TEXT NOT NULL DEFAULT 'unrestricted' CHECK (data_access_mode IN ('unrestricted', 'private_memory', 'external_tools')),
		archive_state TEXT NOT NULL DEFAULT 'ok' CHECK (archive_state IN ('ok', 'pending', 'paused', 'desynced')),
		last_error TEXT,
		auto_name TEXT,
		last_turn_at INTEGER,
		owner_kind TEXT NOT NULL DEFAULT 'human',
		bot_id TEXT,
		trust_class TEXT NOT NULL DEFAULT 'owner_trusted',
		project_id TEXT,
		soul_md TEXT,
		conv_min_epoch INTEGER NOT NULL DEFAULT 1,
		active_turn_bot_epoch INTEGER,
		pending_cutoff_ack_epoch INTEGER,
		released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1)),
		tool_effects_json TEXT,
		allowed_memory_scopes_json TEXT,
		active_trigger_kind TEXT,
		active_target_doc_id TEXT,
		active_target_room TEXT,
		active_turn_hops INTEGER NOT NULL DEFAULT 0,
		active_admission_id TEXT,
		bot_budget_exceeded INTEGER NOT NULL DEFAULT 0 CHECK (bot_budget_exceeded IN (0, 1)),
		bot_budget_reason TEXT,
		bot_budget_recorded_turn INTEGER NOT NULL DEFAULT 0,
		bot_budget_recorded_usd_micros INTEGER NOT NULL DEFAULT 0,
		bot_usage_reconcile_pending INTEGER NOT NULL DEFAULT 0 CHECK (bot_usage_reconcile_pending IN (0, 1)),
		repair_target_entry_id INTEGER,
		repair_target_offset INTEGER,
		repair_target_epoch INTEGER,
		repair_target_flush_gen INTEGER,
		repair_target_project_failures INTEGER NOT NULL DEFAULT 0
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_entry_times (
		entry_id INTEGER PRIMARY KEY,
		observed_at_ms INTEGER NOT NULL,
		timing_json TEXT
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_archive_outbox (
		outbox_seq INTEGER PRIMARY KEY AUTOINCREMENT,
		byte_offset INTEGER NOT NULL,
		wire_bytes INTEGER NOT NULL,
		line_utf8 TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_archive_watermarks (
		singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
		acked_offset INTEGER NOT NULL DEFAULT 0,
		next_byte_offset INTEGER NOT NULL DEFAULT 0,
		outbox_bytes INTEGER NOT NULL DEFAULT 0
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_bot_budget_usage (
		turn_uuid TEXT PRIMARY KEY,
		bot_id TEXT NOT NULL,
		tokens INTEGER NOT NULL DEFAULT 0,
		usd_micros INTEGER NOT NULL DEFAULT 0,
		pricing_status TEXT NOT NULL DEFAULT 'unpriced',
		delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
		attempts INTEGER NOT NULL DEFAULT 0,
		next_retry_at INTEGER,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS host_staged_refs (
		outbox_seq INTEGER PRIMARY KEY,
		sha256 TEXT NOT NULL,
		staged_key TEXT NOT NULL,
		raw_bytes INTEGER NOT NULL
	) STRICT`,
	...HOST_APPROVALS_SCHEMA_STATEMENTS,
	HOST_INTERNAL_RECEIPTS_SCHEMA,
	HOST_CLOUD_OP_DEADLINES_SCHEMA,
];

const DEFAULT_TOOLS: CloudConversationTools = {
	memory: true,
	web: false,
	mcp: false,
	browser: false,
};

function parseToolsJson(raw: string | null | undefined, patch?: Partial<CloudConversationTools>): CloudConversationTools {
	let base: CloudConversationTools = { ...DEFAULT_TOOLS };
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as Partial<CloudConversationTools>;
			base = {
				memory: typeof parsed.memory === "boolean" ? parsed.memory : base.memory,
				web: typeof parsed.web === "boolean" ? parsed.web : base.web,
				mcp: typeof parsed.mcp === "boolean" ? parsed.mcp : base.mcp,
				browser: false,
				...(parsed.nodes === true ? { nodes: true } : {}),
				...(parsed.waits === true ? { waits: true } : {}),
			};
		} catch {
			// keep defaults
		}
	}
	if (patch) {
		if (typeof patch.memory === "boolean") base.memory = patch.memory;
		if (typeof patch.web === "boolean") base.web = patch.web;
		if (typeof patch.mcp === "boolean") base.mcp = patch.mcp;
		if (patch.browser === true) base.browser = true;
		if (typeof patch.nodes === "boolean") {
			if (patch.nodes) base.nodes = true;
			else delete base.nodes;
		}
		if (typeof patch.waits === "boolean") {
			if (patch.waits) base.waits = true;
			else delete base.waits;
		}
	}
	return base;
}

function parseToolEffectsJson(raw: string | null | undefined): Record<string, PolicyEffect> | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const out: Record<string, PolicyEffect> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (v === "allow" || v === "ask" || v === "deny") {
				out[k] = v;
			}
		}
		return out;
	} catch {
		return null;
	}
}

function parseAllowedMemoryScopesJson(raw: string | null | undefined): string[] | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return null;
		return parsed.filter((s): s is string => typeof s === "string");
	} catch {
		return null;
	}
}

function parseModelMeta(raw: string | null | undefined): CloudModelDescriptor | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as CloudModelDescriptor;
		if (parsed && typeof parsed === "object" && typeof parsed.id === "string" && typeof parsed.provider === "string") {
			return parsed;
		}
		return null;
	} catch {
		return null;
	}
}

function isSqliteFullError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /SQLITE_FULL|database or disk is full|storage quota/i.test(msg);
}

function isSchemaSkewError(err: unknown): boolean {
	if (err instanceof SchemaSkewError) return true;
	const msg = err instanceof Error ? err.message : String(err);
	return /schema version .* newer|newer than supported|unsupported .* version|has no migration from version/i.test(msg);
}

function hasActiveSendSecret(env: Env): boolean {
	return resolveSecret(env) !== null;
}

function computeCloudStatusFromDocs(opts: { sealed: boolean; execPaused: boolean; live?: LiveState; inboxCount: number }): CloudStatus {
	if (opts.sealed) return "idle";
	if (opts.live?.run !== undefined) return "running";
	if (opts.execPaused) return "paused";
	if (opts.live?.runFailure !== undefined) {
		return opts.live.runFailure.reason === "aborted" ? "interrupted" : "error";
	}
	if (opts.inboxCount > 0) return "queued";
	return "idle";
}

function extractApiErrorCode(body: Record<string, unknown> | null): string {
	if (!body) return "";
	if (typeof body.error === "string") return body.error;
	if (body.error && typeof body.error === "object" && !Array.isArray(body.error)) {
		const nested = (body.error as { code?: unknown }).code;
		if (typeof nested === "string") return nested;
	}
	if (typeof body.code === "string") return body.code;
	return "";
}

// Genuine terminal Bot-budget refusal reasons (`Astra P1-3`): only these latch
// `bot_budget_exceeded`. Transport/5xx/route/malformed failures stay recoverable.
const TERMINAL_BOT_BUDGET_REASONS = new Set([
	"usd_budget_exceeded",
	"token_budget_exceeded",
	"unpriced_model_blocked",
	"bot_not_found",
]);

function deriveAutoNameFromUserContent(content: unknown): string | null {
	let raw = "";
	if (typeof content === "string") {
		raw = content;
	} else if (Array.isArray(content)) {
		raw = content
			.filter(
				(b): b is { type: "text"; text: string } =>
					Boolean(b) &&
					typeof b === "object" &&
					(b as { type?: unknown }).type === "text" &&
					typeof (b as { text?: unknown }).text === "string",
			)
			.map((b) => b.text)
			.join(" ");
	}
	const cleaned = sanitizeWellFormed(raw)
		.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return null;
	return Array.from(cleaned).slice(0, 120).join("").trim() || null;
}

/**
 * Per-conversation SQLite-backed Cloudflare Durable Object (RFC-010 Stages 2, 3, & 4):
 * - Lazy zero-write constructor (zero SQLite, alarm, or Harness calls in constructor!)
 * - Shared `DurableObjectSqliteDatabase(ctx.storage)` for Pi (`prefix: "pi_"`) + host tables
 * - Serialized `#alarmQueue` + `#lifecycleQueue` + 7-term alarm formula + exception propagation
 * - Atomic `POST /messages` admission (`onAbort: "keep"`, `sealed`, `contextWindow`, `InboxDoc`)
 * - Control-plane pause + atomic-eligibility `continue` recovery
 * - Authoritative entry-driven Archive Projector + bounded outbox flusher (§4.2.4 error matrix)
 * - Lossless `seal` (`abortTask` preserving `pi.inbox`), `GET /export` + `SQLITE_FULL` rescue
 * - Single shared `conversation.watch` SSE hub + `memory_read`/`memory_save`/Magpie Web/Stage 4 MCP
 */
export class ConversationDO extends DurableObject<Env> {
	// Lazy runtime handles (ZERO writes in constructor!)
	#db: DurableObjectSqliteDatabase | undefined;
	#harness: Harness | undefined;
	#conversation: Conversation | undefined;
	#registry: ReturnType<typeof createRegistry> | undefined;
	#models: Models | undefined;
	#commitObs: CommitObservation | undefined;
	#openPromise: Promise<void> | undefined;
	#permanentOpenError: unknown = undefined;
	#piWakeLoaded = false;
	#openRetryAttempts = 0;
	#nextOpenRetryAt: number | null = null;
	#isRunActive = false;
	#lastRunFailureTaskId: number | null = null;

	// Cached live metadata synced with SQLite (never persisted credentials!)
	#metaCache: HostMetaRow | null = null;
	#directProviders: CloudDirectProviderConfig[] = [];
	#configCache: {
		config: EdgeConfigResponse;
		fetchedAt: number;
		budget: ServiceBindingBudget;
		lifecycleGen: number;
	} | null = null;
	#configCacheTtlMs = CONFIG_CACHE_TTL_MS;
	#dynamicKeepRecentTokens = DEFAULT_COMPACTION_KEEP_RECENT_TOKENS;
	#proactiveCompactionEnabled = true;
	#maxDbBytesForTest: number | null = null;

	// Lifecycle, config, compaction, alarm, and background coordination
	#purged = false;
	#storageFullDetected = false;
	#hostSchemaEnsured = false;
	#lifecycleGen = 0;
	#lifecycleQueue: Promise<unknown> = Promise.resolve();
	#configQueue: Promise<unknown> = Promise.resolve();
	#compactionQueue: Promise<unknown> = Promise.resolve();
	#alarmQueue: Promise<unknown> = Promise.resolve();
	#inAlarmHandler = false;
	#admittingCount = 0;
	#piWake: Wake = { active: false };
	#hasUnprojectedHint = false;
	#projectionBackoffAt: number | null = null;
	#projectionFailures = 0;
	#pendingObservedTimes = new Map<number, number>();
	#projectInFlight: Promise<void> | undefined;
	#flushInFlight: Promise<void> | undefined;
	/** The current flush plus the purge it confirms, so a caller joining a flush also waits for the purge. */
	#flushOp: Promise<void> | undefined;
	#sealInFlight = false;
	#sealPendingCount = 0;
	#sseHub: CloudSseHub | undefined;
	#historyReader: HistoryReader | undefined;
	#historyWriter: HistoryWriter | undefined;
	#historyBucketForTest: HistoryBucket | null | undefined;
	#historyGetTimeoutMs = HISTORY_GET_TIMEOUT_MS;
	#historyTargetBytes = SEGMENT_TARGET_BYTES;
	#historyPutTimeoutMs = HISTORY_PUT_TIMEOUT_MS;
	#historyMaxSegments = 8;
	#historyNextAt: number | null = null;
	#historyAttempts = 0;
	#historyPassInFlight: Promise<void> | undefined;
	#historyPassToken: object | undefined;
	#historyLastResult: "again" | "busy" | "rest" | "error" | undefined;
	#historyHalted = false;
	#historyResetRequested = false;
	#sseIdleCloseMs = SSE_IDLE_CLOSE_MS;

	// RFC-014 / RFC-016 approval & cold-reload state
	#coldRecoveryChecked = false;
	#nextApprovalSyncRetryAt: number | null = null;
	#approvalSyncRetryAttempts = 0;

	// Shared execution-scoped Service Binding budget (P1-07)
	#activeBudget: ServiceBindingBudget | null = null;
	#budgetScopeCount = 0;
	#sbMaxTotal = MAX_SB_CALLS_CHAIN;
	#sbMaxFlush = MAX_SB_CALLS_FLUSH;

	// Injectable clock / test hooks
	#clock: () => number = () => Date.now();
	#testBaseFetch: typeof fetch | undefined;
	#sealWaitTimeoutMs = 10_000;
	#onBeforeConfigureForTest: (() => Promise<void> | void) | undefined;
	#onBeforeArchiveRepairForTest: (() => Promise<void> | void) | undefined;
	#onBeforeInternalAdmitCommitForTest: (() => Promise<void> | void) | undefined;
	#onOpenAttemptForTest: (() => Promise<void> | void) | undefined;
	#onAfterExportSnapshotForTest: (() => Promise<void> | void) | undefined;
	#onExecuteApprovedToolForTest:
		| ((row: HostApprovalRow) => Promise<{ externalReceipt: boolean; result: unknown }>)
		| undefined;
	#simulateEvictBeforeReceiptForTest: ((approvalId: string) => boolean) | undefined;
	#simulateEvictAfterReceiptForTest: ((approvalId: string) => boolean) | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// Strictly zero writes, zero SQLite queries, zero setAlarm, zero Harness.open here!
	}

	/** Test helper: configure shorter timeouts, clock, fetch, or fault-injection hooks in workerd tests. */
	_configureForTest(opts: {
		now?: () => number;
		sseIdleCloseMs?: number;
		baseFetch?: typeof fetch;
		storageFullDetected?: boolean;
		sealWaitTimeoutMs?: number;
		serviceBindingBudgetMaxTotal?: number;
		serviceBindingBudgetMaxFlush?: number;
		configCacheTtlMs?: number;
		proactiveCompactionEnabled?: boolean;
		maxDbBytes?: number | null;
		onBeforeConfigureForTest?: (() => Promise<void> | void) | null;
		onBeforeArchiveRepairForTest?: (() => Promise<void> | void) | null;
		onBeforeInternalAdmitCommitForTest?: (() => Promise<void> | void) | null;
		onOpenAttemptForTest?: (() => Promise<void> | void) | null;
		onAfterExportSnapshotForTest?: (() => Promise<void> | void) | null;
		onExecuteApprovedToolForTest?:
			| ((row: HostApprovalRow) => Promise<{ externalReceipt: boolean; result: unknown }>)
			| null;
		simulateEvictBeforeReceiptForTest?: ((approvalId: string) => boolean) | null;
		simulateEvictAfterReceiptForTest?: ((approvalId: string) => boolean) | null;
		historyBucket?: HistoryBucket | null | "env";
		historyGetTimeoutMs?: number;
		historyTargetBytes?: number;
		historyPutTimeoutMs?: number;
		historyMaxSegments?: number;
		resetOpenHandlesForTest?: boolean;
	}): void {
		if (opts.now) this.#clock = opts.now;
		if (opts.sseIdleCloseMs !== undefined) {
			this.#sseIdleCloseMs = opts.sseIdleCloseMs;
			this.#sseHub?.setIdleCloseMs(opts.sseIdleCloseMs);
		}
		if (opts.baseFetch) this.#testBaseFetch = opts.baseFetch;
		if (opts.storageFullDetected !== undefined) this.#storageFullDetected = opts.storageFullDetected;
		if (opts.sealWaitTimeoutMs !== undefined) this.#sealWaitTimeoutMs = opts.sealWaitTimeoutMs;
		if (opts.serviceBindingBudgetMaxTotal !== undefined) {
			this.#sbMaxTotal = opts.serviceBindingBudgetMaxTotal;
			this.#activeBudget = null;
			this.#configCache = null;
		}
		if (opts.serviceBindingBudgetMaxFlush !== undefined) {
			this.#sbMaxFlush = opts.serviceBindingBudgetMaxFlush;
			this.#activeBudget = null;
			this.#configCache = null;
		}
		if (opts.configCacheTtlMs !== undefined) {
			this.#configCacheTtlMs = Math.max(0, opts.configCacheTtlMs);
			this.#invalidateConfigCache();
		}
		if (opts.proactiveCompactionEnabled !== undefined) {
			this.#proactiveCompactionEnabled = opts.proactiveCompactionEnabled;
		}
		if (opts.maxDbBytes !== undefined) {
			this.#maxDbBytesForTest = opts.maxDbBytes;
		}
		if (opts.onBeforeConfigureForTest !== undefined) {
			this.#onBeforeConfigureForTest = opts.onBeforeConfigureForTest ?? undefined;
		}
		if (opts.onBeforeArchiveRepairForTest !== undefined) {
			this.#onBeforeArchiveRepairForTest = opts.onBeforeArchiveRepairForTest ?? undefined;
		}
		if (opts.onBeforeInternalAdmitCommitForTest !== undefined) {
			this.#onBeforeInternalAdmitCommitForTest = opts.onBeforeInternalAdmitCommitForTest ?? undefined;
		}
		if (opts.onOpenAttemptForTest !== undefined) {
			this.#onOpenAttemptForTest = opts.onOpenAttemptForTest ?? undefined;
		}
		if (opts.onAfterExportSnapshotForTest !== undefined) {
			this.#onAfterExportSnapshotForTest = opts.onAfterExportSnapshotForTest ?? undefined;
		}
		if (opts.onExecuteApprovedToolForTest !== undefined) {
			this.#onExecuteApprovedToolForTest = opts.onExecuteApprovedToolForTest ?? undefined;
		}
		if (opts.simulateEvictBeforeReceiptForTest !== undefined) {
			this.#simulateEvictBeforeReceiptForTest = opts.simulateEvictBeforeReceiptForTest ?? undefined;
		}
		if (opts.simulateEvictAfterReceiptForTest !== undefined) {
			this.#simulateEvictAfterReceiptForTest = opts.simulateEvictAfterReceiptForTest ?? undefined;
		}
		if (opts.historyBucket !== undefined) {
			this.#historyBucketForTest = opts.historyBucket === "env" ? undefined : opts.historyBucket;
			this.#historyReader = undefined;
		}
		if (opts.historyGetTimeoutMs !== undefined) {
			this.#historyGetTimeoutMs = opts.historyGetTimeoutMs;
			this.#historyReader = undefined;
		}
		if (opts.historyTargetBytes !== undefined) {
			this.#historyTargetBytes = opts.historyTargetBytes;
		}
		if (opts.historyPutTimeoutMs !== undefined) {
			this.#historyPutTimeoutMs = opts.historyPutTimeoutMs;
		}
		if (opts.historyMaxSegments !== undefined) {
			this.#historyMaxSegments = opts.historyMaxSegments;
		}
		if (opts.resetOpenHandlesForTest) {
			this.#commitObs?.detach();
			this.#commitObs = undefined;
			this.#harness = undefined;
			this.#conversation = undefined;
			this.#registry = undefined;
			this.#models = undefined;
			this.#openPromise = undefined;
			this.#permanentOpenError = undefined;
			this.#piWakeLoaded = false;
			this.#piWake = { active: false };
			this.#isRunActive = false;
			this.#configCache = null;
			this.#coldRecoveryChecked = false;
			this.#hostSchemaEnsured = false;
			this.#historyReader = undefined;
			this.#historyWriter = undefined;
			this.#historyNextAt = null;
			this.#historyAttempts = 0;
			this.#historyLastResult = undefined;
			this.#historyHalted = false;
			this.#historyResetRequested = false;
		}
	}

	/** Test helper: recompute the alarm terms synchronously for assertion in offline tests. */
	_reconcileAlarmForTest(): Promise<void> {
		return this.#reconcileAlarm();
	}

	/** Test helper: invoke durable frozen cloud-op deadline storage directly across simulated reloads. */
	_resolveFrozenCloudOpExpiresAtForTest(
		opKey: string,
		defaultExpiresAt: number,
		nowMs: number,
	): Promise<number> {
		return this.#resolveFrozenCloudOpExpiresAt(opKey, defaultExpiresAt, nowMs);
	}

	#noteStorageError(err: unknown): void {
		if (isSqliteFullError(err)) {
			this.#storageFullDetected = true;
		}
	}

	#beginExecutionBudget(forceFresh: boolean): ServiceBindingBudget {
		if (
			forceFresh ||
			this.#activeBudget === null ||
			(this.#budgetScopeCount === 0 && !this.#piWake.active && !this.#flushInFlight && !this.#projectInFlight)
		) {
			this.#activeBudget = new ServiceBindingBudget(this.#sbMaxTotal, this.#sbMaxFlush);
		}
		this.#budgetScopeCount++;
		return this.#activeBudget;
	}

	#endExecutionBudget(): void {
		this.#budgetScopeCount = Math.max(0, this.#budgetScopeCount - 1);
	}

	#currentServiceBindingBudget(): ServiceBindingBudget {
		if (!this.#activeBudget) {
			this.#activeBudget = new ServiceBindingBudget(this.#sbMaxTotal, this.#sbMaxFlush);
		}
		return this.#activeBudget;
	}

	#now(): number {
		return this.#clock();
	}

	#maxDbBytes(): number {
		if (this.#maxDbBytesForTest !== null) return this.#maxDbBytesForTest;
		const raw = Number(this.env.PIKA_CONV_MAX_DB_BYTES);
		return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_DB_BYTES;
	}

	/** What the database holds and where admission stops, so clients can warn before the `507`. */
	#storageCapacity(): CloudStorageCapacity {
		return {
			storageBytes: (this.ctx.storage.sql as { databaseSize?: number }).databaseSize ?? 0,
			storageLimitBytes: this.#maxDbBytes(),
		};
	}

	/** Hard DO SQLite admission cutoff (reserving >= 20% headroom below Free 1 GB for seal/maintenance!) */
	#storageQuotaRefusal(): Response | null {
		const capacity = this.#storageCapacity();
		if (capacity.storageBytes < capacity.storageLimitBytes) return null;
		return errorResponse(
			507,
			"storage_quota_exceeded",
			`Conversation database size (${capacity.storageBytes} B) reached admission cutoff (${capacity.storageLimitBytes} B)`,
			{ ...capacity },
		);
	}

	/** A refused send marks meta dirty so an already-full chat (even one full before upgrade) reports its capacity. */
	async #markStorageFullReportPending(): Promise<void> {
		try {
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET meta_dirty = 1, meta_dirty_gen = meta_dirty_gen + 1
					 WHERE singleton = 1 AND sealed = 0`,
				);
			});
			await this.#readHostMeta();
			await this.#reconcileAlarm();
		} catch {
			// The refusal still answers 507; the next alarm or request retries the report.
		}
	}

	#ensureDb(): DurableObjectSqliteDatabase {
		if (!this.#db) {
			this.#db = new DurableObjectSqliteDatabase(
				this.ctx.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
		}
		return this.#db;
	}

	async #hasHostMetaTable(): Promise<boolean> {
		const db = this.#ensureDb();
		const row = await db.get<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_meta'`);
		return row !== undefined;
	}

	#historyBucket(): HistoryBucket | undefined {
		return this.#historyBucketForTest !== undefined ? (this.#historyBucketForTest ?? undefined) : this.env.PIKA_HISTORY;
	}

	#historyReaderFor(meta: HostMetaRow): HistoryReader {
		if (!this.#historyReader) {
			this.#historyReader = new HistoryReader(
				this.#ensureDb(),
				this.#historyBucket(),
				historyPrefix(meta.uid, meta.conversation_id),
				{ getTimeoutMs: this.#historyGetTimeoutMs },
			);
		}
		return this.#historyReader;
	}

	#historyWriterFor(): HistoryWriter {
		this.#historyWriter ??= new HistoryWriter();
		return this.#historyWriter;
	}

	/** Starts one history pass in the background when none is running. Nothing awaits it. */
	#kickHistory(gen: number, resetFailures = false): void {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		if (this.#historyHalted) return;
		if (resetFailures) this.#historyResetRequested = true;
		if (this.#historyPassInFlight) return;
		const token = {};
		this.#historyPassToken = token;
		const run = (async () => {
			try {
				await this.#runHistoryPass(gen);
			} catch {
				// #runHistoryPass records errors itself; a pass never throws into waitUntil.
			} finally {
				if (this.#historyPassToken === token) {
					this.#historyPassInFlight = undefined;
					this.#historyPassToken = undefined;
				}
			}
			if (!this.#purged && this.#lifecycleGen === gen) {
				if (this.#historyResetRequested && !this.#historyHalted) {
					this.#kickHistory(gen);
				}
				await this.#reconcileAlarm().catch(() => {});
			}
		})();
		this.#historyPassInFlight = run;
		this.ctx.waitUntil(run);
	}

	/** Capacity follows the live size: report meta once after a deletion so the storage notice clears. */
	async #reportHistoryCapacity(db: DurableObjectSqliteDatabase): Promise<void> {
		await db
			.transaction(async (tx) => {
				await tx.run(`UPDATE host_meta SET meta_dirty = 1, meta_dirty_gen = meta_dirty_gen + 1 WHERE singleton = 1`);
			})
			.catch(() => {});
		await this.#syncMetaToEdge(this.#currentServiceBindingBudget()).catch(() => {});
	}

	async #runHistoryPass(gen: number): Promise<void> {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		const db = this.#ensureDb();
		if (this.#historyResetRequested) {
			this.#historyResetRequested = false;
			await db.run(`UPDATE host_meta SET history_failures = 0 WHERE singleton = 1`);
		}
		const meta = await this.#readHostMeta();
		if (!meta || meta.sealed === 1) {
			this.#historyNextAt = null;
			return;
		}
		const borderBefore = await evictedTo(db);
		let result: "again" | "busy" | "rest";
		try {
			result = await historyPass({
				db,
				bucket: this.#historyBucket(),
				prefix: historyPrefix(meta.uid, meta.conversation_id),
				writer: this.#historyWriterFor(),
				now: () => this.#now(),
				stopped: () => this.#purged || this.#lifecycleGen !== gen,
				maxSegments: this.#historyMaxSegments,
				target: this.#historyTargetBytes,
				putTimeoutMs: this.#historyPutTimeoutMs,
				size: () => this.#storageCapacity().storageBytes,
				high: Math.floor(this.#maxDbBytes() / 2),
				low: Math.floor(this.#maxDbBytes() / 4),
				busy: () =>
					this.#purged ||
					this.#lifecycleGen !== gen ||
					this.#historyHalted ||
					this.#sealPendingCount > 0 ||
					this.#sealInFlight,
				onDeleted: async (key, rows, at) => {
					console.log(`history segment deleted key=${key} rows=${rows} at=${at}`);
					// The live event hub reads the border synchronously from #metaCache.
					await this.#readHostMeta();
				},
			});
		} catch (err) {
			// Errors here are logged once and never set #storageFullDetected. Five in a row rest until the next open or compaction.
			this.#historyLastResult = "error";
			const reason = err instanceof Error ? err.message : String(err);
			console.warn(`history pass failed: ${reason}`);
			let failures = 1;
			try {
				failures = await db.transaction(async (tx) => {
					await tx.run(`UPDATE host_meta SET history_failures = history_failures + 1 WHERE singleton = 1`);
					const row = await tx.get<{ history_failures: number }>(
						`SELECT history_failures FROM host_meta WHERE singleton = 1`,
					);
					return row?.history_failures ?? 1;
				});
			} catch {
				// The pass still backs off in memory if the counter could not be stored.
				failures = Math.max(1, meta.history_failures + 1);
			}
			this.#historyNextAt =
				failures >= HISTORY_MAX_CONSECUTIVE_FAILURES ? null : this.#now() + computeBackoffMs(failures - 1);
			if (!this.#purged && (await evictedTo(db).catch(() => borderBefore)) > borderBefore) {
				await this.#reportHistoryCapacity(db);
			}
			return;
		}
		if (this.#purged || this.#lifecycleGen !== gen) return;
		this.#historyLastResult = result;
		if (meta.history_failures !== 0) {
			await db.run(`UPDATE host_meta SET history_failures = 0 WHERE singleton = 1`).catch(() => {});
		}
		if ((await evictedTo(db)) > borderBefore) {
			await this.#reportHistoryCapacity(db);
		}
		if (result === "again") {
			this.#historyAttempts = 0;
			this.#historyNextAt = this.#now() + 1_000;
		} else if (result === "busy") {
			this.#historyAttempts += 1;
			this.#historyNextAt = this.#now() + computeBackoffMs(this.#historyAttempts - 1);
		} else {
			this.#historyAttempts = 0;
			this.#historyNextAt = null;
		}
	}

	/** Test helper: run one archive flush (and any purge it confirms) to completion; true if the object is purged. */
	async _runFlushForTest(): Promise<boolean> {
		await this.#runFlushSerialized(this.#lifecycleGen, this.#currentServiceBindingBudget());
		return this.#purged;
	}

	/** Test helper: start one history pass in the background. */
	_kickHistoryForTest(): void {
		this.#kickHistory(this.#lifecycleGen);
	}

	/** Test helper: join an in-flight pass if any and return its result without starting another. */
	async _historyPassResultForTest(): Promise<string | undefined> {
		if (this.#historyPassInFlight) await this.#historyPassInFlight;
		return this.#historyLastResult;
	}

	/** Test helper: run one history pass to completion (joining an in-flight pass) and return its result. */
	async _historyPassForTest(): Promise<string | undefined> {
		const gen = this.#lifecycleGen;
		if (this.#historyPassInFlight) {
			await this.#historyPassInFlight;
			return this.#historyLastResult;
		}
		await this.#runHistoryPass(gen);
		if (!this.#purged && this.#lifecycleGen === gen) {
			await this.#reconcileAlarm().catch(() => {});
		}
		return this.#historyLastResult;
	}

	async #readHostMeta(): Promise<HostMetaRow | null> {
		if (this.#purged) return null;
		if (!(await this.#hasHostMetaTable())) return null;
		const row = await this.#ensureDb().get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`);
		if (!row) {
			this.#metaCache = null;
			return null;
		}
		// Tolerant reader defaults for additive columns on pre-existing DO SQLite tables (never writes!)
		this.#metaCache = {
			...row,
			applied_config_revision: row.applied_config_revision ?? row.config_revision,
			rejected_config_revision: row.rejected_config_revision ?? null,
			meta_dirty_gen: row.meta_dirty_gen ?? 0,
			meta_retry_attempts: row.meta_retry_attempts ?? 0,
			archive_retry_attempts: row.archive_retry_attempts ?? 0,
			control_retry_attempts: row.control_retry_attempts ?? 0,
			uncertain_ingest_offset: row.uncertain_ingest_offset ?? null,
			projection_blocked_until_ack: row.projection_blocked_until_ack ?? 0,
			budget_yield_pending: row.budget_yield_pending ?? 0,
			budget_yield_until: row.budget_yield_until ?? null,
			open_retry_attempts: row.open_retry_attempts ?? 0,
			next_open_retry_at: row.next_open_retry_at ?? null,
			pending_language_pending: row.pending_language_pending ?? 0,
			pending_language: row.pending_language ?? null,
			pending_language_revision: row.pending_language_revision ?? null,
			owner_kind: (row.owner_kind as CloudOwnerKind | undefined) ?? "human",
			bot_id: row.bot_id ?? null,
			trust_class: (row.trust_class as TrustClass | undefined) ?? "owner_trusted",
			project_id: row.project_id ?? null,
			soul_md: row.soul_md ?? null,
			conv_min_epoch: row.conv_min_epoch ?? 1,
			active_turn_bot_epoch: row.active_turn_bot_epoch ?? null,
			pending_cutoff_ack_epoch: row.pending_cutoff_ack_epoch ?? null,
			released: row.released ?? 0,
			tool_effects_json: row.tool_effects_json ?? null,
			allowed_memory_scopes_json: row.allowed_memory_scopes_json ?? null,
			active_trigger_kind: (row.active_trigger_kind as TriggerKind | null | undefined) ?? null,
			active_target_doc_id: row.active_target_doc_id ?? null,
			active_target_room: row.active_target_room ?? null,
			active_turn_hops:
				typeof row.active_turn_hops === "number" &&
				Number.isSafeInteger(row.active_turn_hops) &&
				row.active_turn_hops >= 0
					? row.active_turn_hops
					: 0,
			active_admission_id:
				typeof row.active_admission_id === "string" && row.active_admission_id.trim().length > 0
					? row.active_admission_id.trim()
					: null,
			bot_budget_exceeded: row.bot_budget_exceeded ?? 0,
			bot_budget_reason: row.bot_budget_reason ?? null,
			bot_budget_recorded_turn:
				typeof row.bot_budget_recorded_turn === "number" && Number.isSafeInteger(row.bot_budget_recorded_turn) && row.bot_budget_recorded_turn >= 0
					? row.bot_budget_recorded_turn
					: 0,
			bot_budget_recorded_usd_micros:
				typeof row.bot_budget_recorded_usd_micros === "number" && Number.isSafeInteger(row.bot_budget_recorded_usd_micros) && row.bot_budget_recorded_usd_micros >= 0
					? row.bot_budget_recorded_usd_micros
					: 0,
			bot_usage_reconcile_pending: row.bot_usage_reconcile_pending ?? 0,
			repair_target_entry_id: row.repair_target_entry_id ?? null,
			repair_target_offset: row.repair_target_offset ?? null,
			repair_target_epoch: row.repair_target_epoch ?? null,
			repair_target_flush_gen: row.repair_target_flush_gen ?? null,
			repair_target_project_failures: row.repair_target_project_failures ?? 0,
			history_evicted_to: row.history_evicted_to ?? 0,
			history_evicting: row.history_evicting ?? 0,
			history_put_at: row.history_put_at ?? null,
			history_failures: row.history_failures ?? 0,
		};
		return this.#metaCache;
	}

	async #ensureColdApprovalRecoveryChecked(): Promise<void> {
		if (this.#coldRecoveryChecked || this.#purged) return;
		this.#coldRecoveryChecked = true;
		await markExecutingApprovalsForRecoveryTx(this.#ensureDb(), this.#now()).catch(() => {});
	}

	async #ensureHostSchemaColumns(): Promise<void> {
		if (this.#hostSchemaEnsured || this.#purged) return;
		if (!(await this.#hasHostMetaTable())) return;
		const db = this.#ensureDb();
		const cols = await db.all<{ name: string }>(`PRAGMA table_info(host_meta)`);
		const names = new Set(cols.map((c) => c.name));
		const additions: Array<{ name: string; ddl: string; postSql?: string }> = [
			{
				name: "applied_config_revision",
				ddl: `ALTER TABLE host_meta ADD COLUMN applied_config_revision INTEGER NOT NULL DEFAULT 1`,
				postSql: `UPDATE host_meta SET applied_config_revision = config_revision WHERE singleton = 1`,
			},
			{
				name: "meta_dirty_gen",
				ddl: `ALTER TABLE host_meta ADD COLUMN meta_dirty_gen INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "meta_retry_attempts",
				ddl: `ALTER TABLE host_meta ADD COLUMN meta_retry_attempts INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "archive_retry_attempts",
				ddl: `ALTER TABLE host_meta ADD COLUMN archive_retry_attempts INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "uncertain_ingest_offset",
				ddl: `ALTER TABLE host_meta ADD COLUMN uncertain_ingest_offset INTEGER`,
			},
			{
				name: "projection_blocked_until_ack",
				ddl: `ALTER TABLE host_meta ADD COLUMN projection_blocked_until_ack INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "control_retry_attempts",
				ddl: `ALTER TABLE host_meta ADD COLUMN control_retry_attempts INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "rejected_config_revision",
				ddl: `ALTER TABLE host_meta ADD COLUMN rejected_config_revision INTEGER`,
			},
			{
				name: "budget_yield_pending",
				ddl: `ALTER TABLE host_meta ADD COLUMN budget_yield_pending INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "budget_yield_until",
				ddl: `ALTER TABLE host_meta ADD COLUMN budget_yield_until INTEGER`,
			},
			{
				name: "open_retry_attempts",
				ddl: `ALTER TABLE host_meta ADD COLUMN open_retry_attempts INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "next_open_retry_at",
				ddl: `ALTER TABLE host_meta ADD COLUMN next_open_retry_at INTEGER`,
			},
			{
				name: "pending_language_pending",
				ddl: `ALTER TABLE host_meta ADD COLUMN pending_language_pending INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "pending_language",
				ddl: `ALTER TABLE host_meta ADD COLUMN pending_language TEXT`,
			},
			{
				name: "pending_language_revision",
				ddl: `ALTER TABLE host_meta ADD COLUMN pending_language_revision INTEGER`,
			},
			{
				name: "owner_kind",
				ddl: `ALTER TABLE host_meta ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'human'`,
			},
			{
				name: "bot_id",
				ddl: `ALTER TABLE host_meta ADD COLUMN bot_id TEXT`,
			},
			{
				name: "trust_class",
				ddl: `ALTER TABLE host_meta ADD COLUMN trust_class TEXT NOT NULL DEFAULT 'owner_trusted'`,
			},
			{
				name: "project_id",
				ddl: `ALTER TABLE host_meta ADD COLUMN project_id TEXT`,
			},
			{
				name: "soul_md",
				ddl: `ALTER TABLE host_meta ADD COLUMN soul_md TEXT`,
			},
			{
				name: "conv_min_epoch",
				ddl: `ALTER TABLE host_meta ADD COLUMN conv_min_epoch INTEGER NOT NULL DEFAULT 1`,
			},
			{
				name: "active_turn_bot_epoch",
				ddl: `ALTER TABLE host_meta ADD COLUMN active_turn_bot_epoch INTEGER`,
			},
			{
				name: "pending_cutoff_ack_epoch",
				ddl: `ALTER TABLE host_meta ADD COLUMN pending_cutoff_ack_epoch INTEGER`,
			},
			{
				name: "released",
				ddl: `ALTER TABLE host_meta ADD COLUMN released INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "tool_effects_json",
				ddl: `ALTER TABLE host_meta ADD COLUMN tool_effects_json TEXT`,
			},
			{
				name: "allowed_memory_scopes_json",
				ddl: `ALTER TABLE host_meta ADD COLUMN allowed_memory_scopes_json TEXT`,
			},
			{
				name: "active_trigger_kind",
				ddl: `ALTER TABLE host_meta ADD COLUMN active_trigger_kind TEXT`,
			},
			{
				name: "active_target_doc_id",
				ddl: `ALTER TABLE host_meta ADD COLUMN active_target_doc_id TEXT`,
			},
			{
				name: "active_target_room",
				ddl: `ALTER TABLE host_meta ADD COLUMN active_target_room TEXT`,
			},
			{
				name: "active_turn_hops",
				ddl: `ALTER TABLE host_meta ADD COLUMN active_turn_hops INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "active_admission_id",
				ddl: `ALTER TABLE host_meta ADD COLUMN active_admission_id TEXT`,
			},
			{
				name: "bot_budget_exceeded",
				ddl: `ALTER TABLE host_meta ADD COLUMN bot_budget_exceeded INTEGER NOT NULL DEFAULT 0 CHECK (bot_budget_exceeded IN (0, 1))`,
			},
			{
				name: "bot_budget_reason",
				ddl: `ALTER TABLE host_meta ADD COLUMN bot_budget_reason TEXT`,
			},
			{
				name: "bot_budget_recorded_turn",
				ddl: `ALTER TABLE host_meta ADD COLUMN bot_budget_recorded_turn INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "bot_budget_recorded_usd_micros",
				ddl: `ALTER TABLE host_meta ADD COLUMN bot_budget_recorded_usd_micros INTEGER NOT NULL DEFAULT 0`,
			},
			{
				name: "bot_usage_reconcile_pending",
				ddl: `ALTER TABLE host_meta ADD COLUMN bot_usage_reconcile_pending INTEGER NOT NULL DEFAULT 0 CHECK (bot_usage_reconcile_pending IN (0, 1))`,
			},
			{
				name: "repair_target_entry_id",
				ddl: `ALTER TABLE host_meta ADD COLUMN repair_target_entry_id INTEGER`,
			},
			{
				name: "repair_target_offset",
				ddl: `ALTER TABLE host_meta ADD COLUMN repair_target_offset INTEGER`,
			},
			{
				name: "repair_target_epoch",
				ddl: `ALTER TABLE host_meta ADD COLUMN repair_target_epoch INTEGER`,
			},
			{
				name: "repair_target_flush_gen",
				ddl: `ALTER TABLE host_meta ADD COLUMN repair_target_flush_gen INTEGER`,
			},
			{
				name: "repair_target_project_failures",
				ddl: `ALTER TABLE host_meta ADD COLUMN repair_target_project_failures INTEGER NOT NULL DEFAULT 0`,
			},
			...HISTORY_COLUMNS.map((column) => ({
				name: column.split(" ")[0]!,
				ddl: `ALTER TABLE host_meta ADD COLUMN ${column}`,
			})),
		];
		const pending = additions.filter((a) => !names.has(a.name));
		await db.transaction(async (tx) => {
			for (const item of pending) {
				await tx.exec(item.ddl);
				if (item.postSql) {
					await tx.run(item.postSql);
				}
			}
			for (const stmt of HOST_APPROVALS_SCHEMA_STATEMENTS) {
				await tx.exec(stmt);
			}
			await tx.exec(HOST_INTERNAL_RECEIPTS_SCHEMA);
			await tx.exec(HOST_CLOUD_OP_DEADLINES_SCHEMA);
			await tx.exec(HISTORY_DDL);
		});
		await ensureApprovalsSchema(db);
		this.#hostSchemaEnsured = true;
	}

	async #resolveFrozenCloudOpExpiresAt(
		opKey: string,
		defaultExpiresAt: number,
		nowMs: number,
	): Promise<number> {
		await this.#ensureHostSchemaColumns();
		const db = this.#ensureDb();
		const frozenDefault = Math.trunc(defaultExpiresAt);
		const createdAt = Math.trunc(nowMs);
		return db.transaction(async (tx) => {
			await tx.run(
				`INSERT OR IGNORE INTO host_cloud_op_deadlines (op_key, expires_at, created_at)
				 VALUES (?, ?, ?)`,
				opKey,
				frozenDefault,
				createdAt,
			);
			const row = await tx.get<{ expires_at: number }>(
				`SELECT expires_at FROM host_cloud_op_deadlines WHERE op_key = ?`,
				opKey,
			);
			return row ? row.expires_at : frozenDefault;
		});
	}

	async #createHostTables(): Promise<void> {
		const db = this.#ensureDb();
		await db.transaction(async (tx) => {
			for (const stmt of HOST_SCHEMA_STATEMENTS) {
				await tx.exec(stmt);
			}
			await tx.run(
				`INSERT OR IGNORE INTO host_archive_watermarks (singleton, acked_offset, next_byte_offset, outbox_bytes) VALUES (1, 0, 0, 0)`,
			);
		});
		await this.#ensureHostSchemaColumns();
	}

	// -------------------------------------------------------------------------
	// Serialized #lifecycleQueue & #alarmQueue

	#runLifecycle<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#lifecycleQueue.then(fn, fn);
		this.#lifecycleQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	#serializeConfig<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#configQueue.then(fn, fn);
		this.#configQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	#serializeCompaction<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#compactionQueue.then(fn, fn);
		this.#compactionQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	#serializeAlarm<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#alarmQueue.then(fn, fn);
		this.#alarmQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * Arms an alarm at `targetMs` using earliest-wins semantics serialized through `#alarmQueue`.
	 * Accounts for `ctx.storage.getAlarm()` returning `null` while inside `alarm()`.
	 * Propagates any `setAlarm()` error!
	 */
	async #armEarliest(targetMs: number): Promise<void> {
		const clamped = Math.max(this.#now() + 1_000, Math.trunc(targetMs));
		await this.#serializeAlarm(async () => {
			if (this.#purged) return;
			const existing = this.#inAlarmHandler ? null : await this.ctx.storage.getAlarm();
			if (existing === null || clamped < existing) {
				await this.ctx.storage.setAlarm(clamped);
			}
		});
	}

	/**
	 * Pre-admit alarm discipline (RFC-010 §4.2.2 item 4): increments `#admittingCount`, awaits
	 * earliest-wins alarm OUTSIDE any Pi tx, executes `fn`, and decrements in `finally`.
	 */
	async #withPreAdmitAlarm<T>(deadlineOffsetMs: number, fn: () => Promise<T>): Promise<T> {
		this.#admittingCount++;
		try {
			await this.#armEarliest(this.#now() + deadlineOffsetMs);
			return await fn();
		} finally {
			this.#admittingCount = Math.max(0, this.#admittingCount - 1);
		}
	}

	/**
	 * Unified 7-term alarm formula (RFC-010 §4.2.2 item 4):
	 *   t_alarm = min(t_admit, t_heartbeat, t_pi, t_projection, t_archive, t_control, t_meta)
	 * Cancels alarm ONLY when all 7 terms are `undefined`. Propagates `setAlarm` errors!
	 */
	async #reconcileAlarm(): Promise<void> {
		await this.#serializeAlarm(async () => {
			if (this.#purged) return;
			const meta = await this.#readHostMeta();
			if (!meta) return;

			const wm = await this.#ensureDb().get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
			const now = this.#now();
			const hmacMissing = !hasActiveSendSecret(this.env);
			const terms: number[] = [];

			// 0. Open-recovery / unhydrated Pi wake guard (Astra P1-03 + Opus P2-2):
			// When `host_meta` exists and `!sealed` and Pi wake has NOT been hydrated yet
			// (e.g. transient open failure on cold boot), NEVER call `deleteAlarm()` and NEVER spin at +1 s!
			if (meta.sealed === 0 && !this.#piWakeLoaded && this.#permanentOpenError === undefined) {
				const attempts = Math.max(meta.open_retry_attempts, this.#openRetryAttempts);
				const storedNext = meta.next_open_retry_at ?? this.#nextOpenRetryAt;
				const minBackoffAt = now + computeBackoffMs(attempts);
				const openAt = storedNext !== null && storedNext > now ? storedNext : minBackoffAt;
				terms.push(Math.max(now + 1_000, openAt));
			}

			// 0b. Service Binding budget yield wakeup (`alarm(now + 1_000)` for fresh 24-call budget; Opus P1-1 / Astra P1-09)
			if (meta.sealed === 0 && meta.budget_yield_pending === 1) {
				const yieldAt = meta.budget_yield_until ?? now + 1_000;
				terms.push(Math.max(now + 1_000, yieldAt));
			}

			// 1. t_admit
			if (meta.state === "initializing") {
				const minInitAt = hmacMissing ? now + computeBackoffMs(meta.control_retry_attempts) : now + 1_000;
				const checkAt = meta.init_check_at ?? now + 35_000;
				terms.push(Math.max(minInitAt, checkAt));
			} else if (this.#admittingCount > 0) {
				terms.push(now + 60_000);
			}

			// 2. t_heartbeat
			if (this.#piWake.active) {
				terms.push(now + 60_000);
			}

			// 3. t_pi
			if (this.#piWake.at !== undefined) {
				terms.push(Math.max(now + 1_000, this.#piWake.at));
			}

			// 4. t_projection (ONLY when !sealed && !blocked_until_ack && unprojected entries exist && outbox fits 64 MiB && !desynced && !schemaSkew)
			if (
				meta.sealed === 0 &&
				meta.archive_state !== "desynced" &&
				meta.projection_blocked_until_ack === 0 &&
				this.#permanentOpenError === undefined
			) {
				const outboxBytes = wm?.outbox_bytes ?? 0;
				if (outboxBytes < MAX_OUTBOX_BYTES) {
					const hasUnprojected = await this.#hasUnprojectedEntries(meta.projected_entry_id);
					if (hasUnprojected) {
						const projAt = this.#projectionBackoffAt ?? now + 1_000;
						terms.push(Math.max(now + 1_000, projAt));
					}
				}
			}

			// 5. t_archive (ONLY when !sealed && outbox non-empty && !desynced)
			if (meta.sealed === 0 && meta.archive_state !== "desynced" && (wm?.outbox_bytes ?? 0) > 0) {
				if (hmacMissing) {
					const minBackoffAt = now + computeBackoffMs(meta.archive_retry_attempts);
					const archAt =
						meta.next_archive_retry_at !== null && meta.next_archive_retry_at > now ? meta.next_archive_retry_at : minBackoffAt;
					terms.push(Math.max(now + 1_000, archAt));
				} else {
					const archAt = meta.next_archive_retry_at ?? now + 1_000;
					terms.push(Math.max(now + 1_000, archAt));
				}
			}

			// 6. t_control (ONLY when !sealed && (exec_paused || config_sync_pending))
			if (meta.sealed === 0 && (meta.exec_paused === 1 || meta.config_sync_pending === 1)) {
				if (meta.exec_paused === 1 || hmacMissing) {
					// Never spin at 1 Hz while paused or HMAC secret missing: always require future exponential backoff (>= 5s)
					const minBackoffAt = now + computeBackoffMs(meta.control_retry_attempts);
					const ctrlAt =
						meta.next_control_retry_at !== null && meta.next_control_retry_at > now ? meta.next_control_retry_at : minBackoffAt;
					terms.push(Math.max(now + 1_000, ctrlAt));
				} else {
					const ctrlAt = meta.next_control_retry_at ?? now + 1_000;
					terms.push(Math.max(now + 1_000, ctrlAt));
				}
			}

			// 7. t_meta (cancelled once sealed since PikaDO commits the authoritative seal manifest directly)
			if (meta.sealed === 0 && meta.meta_dirty === 1) {
				if (hmacMissing) {
					const minBackoffAt = now + computeBackoffMs(meta.meta_retry_attempts);
					const metaAt = meta.next_meta_retry_at !== null && meta.next_meta_retry_at > now ? meta.next_meta_retry_at : minBackoffAt;
					terms.push(Math.max(now + 1_000, metaAt));
				} else {
					const metaAt = meta.next_meta_retry_at ?? now + 1_000;
					terms.push(Math.max(now + 1_000, metaAt));
				}
			}

			// 8. t_approvals (open expiry, dirty projection sync, exec_recovery reconciliation, held pause cutoff ACK retry)
			const tApprovals = await computeApprovalAlarmTerm(
				this.#ensureDb(),
				meta,
				now,
				this.#nextApprovalSyncRetryAt,
			).catch(() => undefined);
			if (tApprovals !== undefined) {
				terms.push(Math.max(now + 1_000, tApprovals));
			}

			// 9. t_bot_budget (undelivered durable usage deltas retry until ACK, Astra P1-5; even
			// after seal the accounting row must reach PikaDO). `HAVING COUNT(*) > 0` keeps an
			// empty table from returning one NULL aggregate row and arming a perpetual 1 Hz alarm.
			if (meta.owner_kind !== "human" && meta.bot_id) {
				try {
					const pending = await this.#ensureDb().get<{ pending_count: number; min_retry: number | null }>(
						`SELECT COUNT(*) AS pending_count, MIN(next_retry_at) AS min_retry
						 FROM host_bot_budget_usage WHERE delivered = 0 HAVING COUNT(*) > 0`,
					);
					if (pending) {
						const minRetry = pending.min_retry;
						const at = minRetry !== null && minRetry > now ? minRetry : now + 1_000;
						terms.push(Math.max(now + 1_000, at));
					} else if (meta.bot_usage_reconcile_pending === 1) {
						terms.push(now + computeBackoffMs(0));
					}
				} catch {} // table/column absent on pre-upgrade DOs: no budget rows to flush
			}

			// 10. t_history (unsealed chats: due time, or 60 s from now while a pass runs)
			if (meta.sealed === 0 && !this.#historyHalted) {
				if (this.#historyPassInFlight) {
					terms.push(now + 60_000);
				} else if (this.#historyNextAt !== null) {
					terms.push(Math.max(now + 1_000, this.#historyNextAt));
				}
			}

			if (terms.length === 0) {
				await this.ctx.storage.deleteAlarm();
			} else {
				const earliest = Math.min(...terms);
				await this.ctx.storage.setAlarm(earliest);
			}
		});
	}

	async #hasUnprojectedEntries(projectedEntryId: number): Promise<boolean> {
		if (this.#hasUnprojectedHint) return true;
		const db = this.#ensureDb();
		const tbl = await db.get<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`);
		if (!tbl) return false;
		const row = await db.get<{ id: number }>(
			`SELECT id FROM pi_entries WHERE conversation_id = ? AND id > ? LIMIT 1`,
			Number(ROOT_CONVERSATION_ID),
			projectedEntryId,
		);
		return row !== undefined;
	}

	// -------------------------------------------------------------------------
	// Bot Prompt Budget & Model-Aware Context Reserve Helpers

	#selectedCloudToolsForMeta(
		meta: HostMetaRow,
		opts?: {
			tools?: CloudConversationTools;
			dataAccessMode?: CloudDataAccessMode;
			toolEffectsJson?: string | null;
			allowedMemoryScopesJson?: string | null;
		},
	): { enabledToolNames: string[]; selectedTools: ToolRegistration[] } {
		const tools = opts?.tools ?? parseToolsJson(meta.tools_json);
		const dataAccessMode = opts?.dataAccessMode ?? meta.data_access_mode;
		const toolEffectsJson =
			opts?.toolEffectsJson !== undefined ? opts.toolEffectsJson : meta.tool_effects_json;
		const allowedMemoryScopesJson =
			opts?.allowedMemoryScopesJson !== undefined
				? opts.allowedMemoryScopesJson
				: meta.allowed_memory_scopes_json;
		const enabledToolNames = computeEnabledCloudToolNames(
			tools,
			dataAccessMode,
			documentsAvailable(this.env),
			{
				ownerKind: meta.owner_kind,
				toolEffects: parseToolEffectsJson(toolEffectsJson),
				allowedMemoryScopes: parseAllowedMemoryScopesJson(allowedMemoryScopesJson),
			},
		);
		const allowed = new Set(enabledToolNames);
		const selectedTools = (this.#registry?.snapshot().tools().map((t) => t.tool) ?? []).filter((t) =>
			allowed.has(t.name),
		);
		return { enabledToolNames, selectedTools };
	}

	#computeBotPromptReserve(
		meta: HostMetaRow,
		opts?: {
			tools?: CloudConversationTools;
			dataAccessMode?: CloudDataAccessMode;
			toolEffectsJson?: string | null;
			allowedMemoryScopesJson?: string | null;
			pinnedLanguage?: string | null;
			soulMd?: string | null;
			enabledToolNames?: readonly string[];
			selectedTools?: readonly ToolRegistration[];
		},
	): {
		isBot: boolean;
		fixedPersonaBytes: number;
		fixedPersonaTokens: number;
		schemaBytes: number;
		schemaTokens: number;
		piSystemBaselineTokens: number;
		reserveTokens: number;
		enabledToolNames: string[];
		selectedTools: ToolRegistration[];
	} {
		const selected =
			opts?.selectedTools !== undefined
				? {
						enabledToolNames:
							opts.enabledToolNames !== undefined
								? [...opts.enabledToolNames]
								: opts.selectedTools.map((t) => t.name),
						selectedTools: [...opts.selectedTools],
					}
				: this.#selectedCloudToolsForMeta(meta, opts);
		if (meta.owner_kind === "human") {
			return {
				isBot: false,
				fixedPersonaBytes: 0,
				fixedPersonaTokens: 0,
				schemaBytes: 0,
				schemaTokens: 0,
				piSystemBaselineTokens: 0,
				reserveTokens: CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS,
				...selected,
			};
		}
		const pinnedLanguage =
			opts?.pinnedLanguage !== undefined ? opts.pinnedLanguage : meta.pinned_language;
		const soulMd = opts?.soulMd !== undefined ? opts.soulMd : meta.soul_md;
		const persona = measureBotFirstTurnPersonaBytes({ pinnedLanguage, soulMd });
		const fixedPersonaTokens = estimatePromptTokens(persona.totalFixedBytes);
		const schemaBytes = measureRegisteredToolSchemasBytes(selected.selectedTools);
		const schemaTokens = estimatePromptTokens(schemaBytes);
		const piSystemBaselineTokens = estimatePiSystemBaselineTokens({
			pinnedLanguage,
			soulMd,
			tools: selected.selectedTools,
		});
		return {
			isBot: true,
			fixedPersonaBytes: persona.totalFixedBytes,
			fixedPersonaTokens,
			schemaBytes,
			schemaTokens,
			piSystemBaselineTokens,
			reserveTokens: fixedPersonaTokens + schemaTokens,
			...selected,
		};
	}

	#compactionPolicyForMeta(meta: HostMetaRow | null | undefined): {
		reserveTokens: number;
		defaultKeepRecentTokens: number;
		backgroundTokens?: number;
	} {
		if (!meta || meta.owner_kind === "human") {
			return {
				reserveTokens: 16_384,
				defaultKeepRecentTokens: DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
			};
		}
		const modelMeta = parseModelMeta(meta.model_meta_json);
		const promptReserve = this.#computeBotPromptReserve(meta);
		const budget = evaluateBotContextWindowBudget(modelMeta, promptReserve.reserveTokens);
		if (!budget.hasWindow) {
			return {
				reserveTokens: 16_384,
				defaultKeepRecentTokens: DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
			};
		}
		const policy = deriveBotCompactionPolicy({
			contextWindow: budget.contextWindow,
			maxTokens: budget.maxTokens,
			effectiveInputTokens: budget.availableInputTokens,
			piSystemBaselineTokens: promptReserve.piSystemBaselineTokens,
		});
		return {
			reserveTokens: policy.reserveTokens,
			defaultKeepRecentTokens: policy.keepRecentTokens,
			backgroundTokens: policy.backgroundTokens,
		};
	}

	// -------------------------------------------------------------------------
	// Harness Opening (Lazy, try/catch wrapped, Models hydrated BEFORE open!)

	async #ensureOpen(fromAlarm = false): Promise<{ harness: Harness; conversation: Conversation; meta: HostMetaRow }> {
		if (this.#purged) {
			throw new Error("conversation_purged");
		}
		// Only permanent schema/document skew is cached; transient open errors & SQLITE_FULL remain retryable (Astra P1-03).
		if (this.#permanentOpenError !== undefined) {
			throw this.#permanentOpenError;
		}
		const meta = await this.#readHostMeta();
		if (!meta) {
			throw new Error("conversation_not_initialized");
		}
		if (this.#harness && this.#conversation) {
			return { harness: this.#harness, conversation: this.#conversation, meta };
		}
		if (!this.#openPromise) {
			this.#openPromise = this.#openInternal(meta, fromAlarm).finally(() => {
				this.#openPromise = undefined;
			});
		}
		await this.#openPromise;
		if (this.#permanentOpenError !== undefined) {
			throw this.#permanentOpenError;
		}
		if (!this.#harness || !this.#conversation) {
			throw new Error("conversation_open_incomplete");
		}
		return {
			harness: this.#harness,
			conversation: this.#conversation,
			meta: (await this.#readHostMeta())!,
		};
	}

	async #openInternal(initialMeta: HostMetaRow, fromAlarm = false): Promise<void> {
		const gen = this.#lifecycleGen;
		try {
			if (this.#onOpenAttemptForTest) {
				await this.#onOpenAttemptForTest();
			}
			const db = this.#ensureDb();
			// Verify schema version before calling SqliteStorage.open so newer schema never mutates!
			await checkPiSchemaVersionReadOnly(db);
			await this.#ensureHostSchemaColumns();
			await this.#ensureColdApprovalRecoveryChecked();

			// Hydrate synchronous Models resolver BEFORE Harness.open()!
			this.#models = this.#buildModelsInstance();

			const registry = createRegistry();
			this.#registry = registry;
			registry.install(
				createPikaCloudExtension({
					env: this.env,
					uid: initialMeta.uid,
					conversationId: initialMeta.conversation_id,
					now: () => this.#now(),
					getDataAccessMode: () => this.#metaCache?.data_access_mode ?? "unrestricted",
					setDataAccessMode: async (mode, reason) => {
						await this.#latchDataAccessModeSerialized(mode, reason);
					},
					getToolsConfig: () => parseToolsJson(this.#metaCache?.tools_json),
					getPinnedLanguage: () => this.#metaCache?.pinned_language ?? null,
					getServiceBindingBudget: () => this.#currentServiceBindingBudget(),
					getOwnerKind: () => this.#metaCache?.owner_kind ?? "human",
					getBotId: () => this.#metaCache?.bot_id ?? null,
					getBotEpoch: () =>
						this.#metaCache?.active_turn_bot_epoch ?? this.#metaCache?.conv_min_epoch ?? 1,
					getTriggerKind: () => this.#metaCache?.active_trigger_kind ?? null,
					getTargetDocId: () => this.#metaCache?.active_target_doc_id ?? null,
					getTargetRoom: () => this.#metaCache?.active_target_room ?? null,
					getHops: () => Math.max(0, Math.trunc(this.#metaCache?.active_turn_hops ?? 0)),
					getAdmissionId: () => this.#metaCache?.active_admission_id ?? null,
					getProjectId: () => this.#metaCache?.project_id ?? null,
					getTrustClass: () => this.#metaCache?.trust_class ?? "owner_trusted",
					getSoulMd: () => this.#metaCache?.soul_md ?? null,
					getToolEffect: (toolName) => {
						const map = parseToolEffectsJson(this.#metaCache?.tool_effects_json);
						return map?.[toolName] ?? "deny";
					},
					getModelConfig: () => {
						const meta = this.#metaCache;
						const modelMeta = parseModelMeta(meta?.model_meta_json);
						const model = modelMeta?.id ?? meta?.model ?? null;
						const provider = modelMeta?.provider ?? meta?.provider ?? (model ? "magpie" : null);
						const rawRev = this.#configCache?.config.snapshotRev;
						const snapshotRev =
							typeof rawRev === "number" && Number.isSafeInteger(rawRev) && rawRev >= 0 ? rawRev : undefined;
						return { provider, model, snapshotRev };
					},
					resolveActiveTurnContext: async () => {
						const m = await this.#readHostMeta();
						if (!m) {
							return {
								botEpoch: 1,
								triggerKind: "owner_chat",
								targetDocId: null,
								targetRoom: null,
								hops: 0,
								admissionId: null,
							};
						}
						return this.#resolveActiveTurnContext(m);
					},
					resolveFrozenCloudOpExpiresAt: (opKey, defaultExpiresAt, nowMs) =>
						this.#resolveFrozenCloudOpExpiresAt(opKey, defaultExpiresAt, nowMs),
					requestToolApproval: async (req) => this.#requestToolApproval(req),
					requestBotPolicyDecision: async (req) => this.#requestBotPolicyDecision(req),
					requestBotDocumentPolicyDecision: async (req) =>
						this.#requestBotPolicyDecision({
							toolName: req.toolName,
							targetDocId: req.targetDocId,
							mode: req.mode,
							argsHint: { documentMode: req.mode },
							args: req.args,
						}),
					projectAttentionItem: async (input, signal) => {
						const budget = this.#currentServiceBindingBudget();
						if (!budget.tryConsume("general")) {
							throw new ServiceBindingBudgetExhaustedError();
						}
						const meta = await this.#readHostMeta();
						return postAttentionProjectionToEdge({
							env: this.env,
							uid: meta?.uid ?? initialMeta.uid,
							conversationId: meta?.conversation_id ?? initialMeta.conversation_id,
							botId: meta?.bot_id ?? null,
							nowMs: this.#now(),
							projection: input,
							signal,
						});
					},
					getProjectedContextBytes: async () => {
						const { harness, conversation } = await this.#ensureOpen();
						const { messages } = await conversation.context(BACKGROUND_CONTEXT);
						const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
						return estimateActiveContextBytes(messages) + estimatePendingInboxContextBytes(inbox?.items ?? []);
					},
					resolveMagpieCloud: async () => {
						const cfg = await this.#fetchFreshConfigForRuntime(undefined, true);
						if (cfg?.lifecycleState !== "active" || (cfg as { paused?: unknown }).paused === true) {
							this.#invalidateConfigCache();
							throw new ControlPlaneConfigUnavailableError("Control-plane configuration refresh failed or conversation is paused");
						}
						if (cfg.tools && cfg.tools.web === false) {
							throw new ControlPlaneConfigUnavailableError("Magpie web search is disabled by current control-plane configuration");
						}
						if (!cfg.magpieCloud?.baseUrl || !cfg.magpieCloud?.apiKey) return null;
						const originCheck = validateCloudHttpsOrigin(cfg.magpieCloud.baseUrl);
						if (!originCheck.ok) return null;
						return { baseUrl: originCheck.origin, apiKey: cfg.magpieCloud.apiKey };
					},
					resolveRemoteMcpServers: async () => {
						const cfg = await this.#fetchFreshConfigForRuntime(undefined, true);
						if (cfg?.lifecycleState !== "active" || (cfg as { paused?: unknown }).paused === true) {
							this.#invalidateConfigCache();
							throw new ControlPlaneConfigUnavailableError(
								"Control-plane configuration refresh failed or conversation is paused; refusing external MCP execution",
							);
						}
						if (cfg.tools && cfg.tools.mcp === false) {
							throw new ControlPlaneConfigUnavailableError("Remote MCP tools are disabled by current control-plane configuration");
						}
						return Array.isArray(cfg.remoteMcpServers) ? cfg.remoteMcpServers : [];
					},
					resolveDestinationConfig: async () => {
						const cfg = await this.#fetchFreshConfigForRuntime(undefined, true);
						if (cfg?.lifecycleState !== "active" || (cfg as { paused?: unknown }).paused === true) {
							this.#invalidateConfigCache();
							throw new ControlPlaneConfigUnavailableError(
								"Control-plane configuration refresh failed or conversation is paused",
							);
						}
						return destinationConfigFrom(cfg);
					},
					onBudgetYield: async (wakeAtMs) => {
						await this.#recordBudgetYield(wakeAtMs);
					},
					hasConfigOrBudgetForNextTurn: () => this.#hasConfigOrBudgetForNextTurn(),
					getBaseFetch: () => this.#testBaseFetch ?? globalThis.fetch,
				}),
			);

			const storage = await SqliteStorage.open(db, { prefix: "pi_" });
			if (this.#purged || this.#lifecycleGen !== gen) {
				await storage.close(BACKGROUND_CONTEXT).catch(() => {});
				return;
			}

			const harness = await Harness.open(
				storage,
				{
					models: () => this.#models!,
					registry,
					now: () => this.#now(),
					settings: () => {
						const compactionPolicy = this.#compactionPolicyForMeta(this.#metaCache);
						return {
							afterFailedRun: "keep",
							followUpMode: "all",
							steeringMode: "all",
							toolExecution: "sequential",
							contextRetentionMs: 30_000,
							documentRetentionMs: 60_000,
							compaction: {
								enabled: true,
								reserveTokens: compactionPolicy.reserveTokens,
								keepRecentTokens: Math.min(
									this.#dynamicKeepRecentTokens,
									compactionPolicy.defaultKeepRecentTokens,
								),
								...(compactionPolicy.backgroundTokens !== undefined
									? { backgroundTokens: compactionPolicy.backgroundTokens }
									: {}),
							},
						};
					},
					onWake: (wake) => {
						this.#piWake = wake;
						if (!this.#purged && this.#lifecycleGen === gen) {
							this.ctx.waitUntil(this.#reconcileAlarm().catch(() => {}));
						}
					},
					onReport: (report) => {
						if (this.#purged || this.#lifecycleGen !== gen) return;
						if ((report.kind === "task_faulted" || report.kind === "task_interrupted") && report.task.kind === "pi.generation") {
							const errDetail = report.error instanceof Error ? report.error.message : String(report.error ?? report.reason);
							this.ctx.waitUntil(this.#handleLiveTerminalTransition(gen, errDetail).catch(() => {}));
						}
					},
				},
				BACKGROUND_CONTEXT,
			);

			if (this.#purged || this.#lifecycleGen !== gen) {
				await harness.close(BACKGROUND_CONTEXT).catch(() => {});
				return;
			}

			this.#piWake = harness.wake();
			this.#piWakeLoaded = true;
			this.#openRetryAttempts = 0;
			this.#nextOpenRetryAt = null;
			if (initialMeta.open_retry_attempts > 0 || initialMeta.next_open_retry_at !== null) {
				await db
					.transaction(async (tx) => {
						await tx.run(`UPDATE host_meta SET open_retry_attempts = 0, next_open_retry_at = NULL WHERE singleton = 1`);
					})
					.catch(() => {});
			}

			// Hydrate run/failure tracking before attaching commit observer so terminal LiveDoc-only
			// transitions (e.g. failNoModel / abort with zero new pi_entries) are always detected!
			const initLive = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			this.#isRunActive = initLive?.run !== undefined;
			this.#lastRunFailureTaskId = initLive?.runFailure ? Number(initLive.runFailure.taskId) : null;

			// Strictly synchronous non-blocking commit observer!
			this.#commitObs = harness.observeCommits({
				advance: (pub) => {
					const observedNow = this.#now();
					let sawEntry = false;
					let sawHeadEntry = false;
					let sawLiveTerminal = false;
					let liveFailureDetail: string | null = null;
					let sawInboxChange = false;
					for (const change of pub.changes) {
						if (change.type === "entry") {
							sawEntry = true;
							if (change.value.head !== undefined) sawHeadEntry = true;
							const entryId = Number(change.value.id);
							if (!this.#pendingObservedTimes.has(entryId)) {
								this.#pendingObservedTimes.set(entryId, observedNow);
							}
						} else if (change.type === "document" && change.kind === "change") {
							if (change.record.kind === "pi.live") {
								const liveVal = change.value as LiveState;
								const wasRunning = this.#isRunActive;
								const nowRunning = liveVal.run !== undefined;
								this.#isRunActive = nowRunning;
								const curFailId = liveVal.runFailure ? Number(liveVal.runFailure.taskId) : null;
								const newFailure = curFailId !== null && curFailId !== this.#lastRunFailureTaskId;
								this.#lastRunFailureTaskId = curFailId;
								if ((wasRunning && !nowRunning) || newFailure) {
									sawLiveTerminal = true;
									liveFailureDetail = liveVal.runFailure?.detail ?? null;
								}
							} else if (change.record.kind === "pi.inbox") {
								sawInboxChange = true;
							}
						}
					}
					if (this.#purged || this.#lifecycleGen !== gen) return;
					if (sawHeadEntry) {
						this.#kickHistory(gen, true);
					}
					if (sawEntry) {
						this.#hasUnprojectedHint = true;
					}
					if (sawLiveTerminal) {
						// Terminal LiveDoc transition (including LiveDoc-only failures/aborts with zero new pi_entries!):
						// mark meta_dirty = 1 + flush coalesced outbox + sync status to PikaDO/Web immediately!
						this.ctx.waitUntil(this.#handleLiveTerminalTransition(gen, liveFailureDetail).catch(() => {}));
					} else if (sawEntry) {
						if (this.#isRunActive) {
							// Active multi-turn run: project locally into SQLite (0 SB calls) and coalesce/defer
							// Edge outbox flush + meta sync until end-of-run or alarm! (Opus P1-1 / Astra P1-09)
							this.ctx.waitUntil(this.#kickProjectionOnly(gen).catch(() => {}));
						} else {
							this.ctx.waitUntil(this.#kickProjectionAndFlush(gen).catch(() => {}));
						}
					}
					if (sawInboxChange && this.#metaCache?.pending_language_pending === 1) {
						this.ctx.waitUntil(this.#flushPendingLanguageIfReady(gen).catch(() => {}));
					}
				},
				end: () => {},
			});

			let conv = await harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			if (!conv) {
				const modelMeta = parseModelMeta(initialMeta.model_meta_json);
				const toolsCfg = parseToolsJson(initialMeta.tools_json);
				const enabledToolNames = computeEnabledCloudToolNames(
					toolsCfg,
					initialMeta.data_access_mode,
					documentsAvailable(this.env),
					{
						ownerKind: initialMeta.owner_kind,
						toolEffects: parseToolEffectsJson(initialMeta.tool_effects_json),
						allowedMemoryScopes: parseAllowedMemoryScopesJson(initialMeta.allowed_memory_scopes_json),
					},
				);
				const extTools = registry
					.snapshot()
					.tools()
					.map((t) => t.tool)
					.filter((t) => enabledToolNames.includes(t.name));

				const resolvedProvider = modelMeta?.provider ?? initialMeta.provider ?? (initialMeta.model ? "magpie" : null);
				const resolvedModel = modelMeta?.id ?? initialMeta.model ?? null;

				conv = await harness.root(BACKGROUND_CONTEXT, {
					agent: {
						...(resolvedProvider && resolvedModel ? { model: { provider: resolvedProvider, modelId: resolvedModel } } : {}),
						thinkingLevel: (initialMeta.thinking as CloudThinkingLevel | null) ?? "off",
						maxTurns: DEFAULT_MAX_TURNS,
						tools: extTools,
					},
				});
			}

			// Crash-safe reconciliation (Opus P2-16): if a prior `/seal` attempt crashed after setting
			// `PikaAdmissionDoc.sealed = true` but before committing `host_meta.sealed = 1`, reset it.
			if (initialMeta.sealed === 0) {
				const initAdm = await harness.snapshot(PikaAdmissionDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (initAdm?.sealed === true) {
					await conv.commit(async (tx) => {
						const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
						adm.sealed = false;
					}, BACKGROUND_CONTEXT);
				}
			}

			this.#harness = harness;
			this.#conversation = conv;
			this.#sseHub ??= new CloudSseHub(
				initialMeta.conversation_id,
				() => (this.#metaCache?.sealed ?? 0) === 1,
				this.#sseIdleCloseMs,
				() => (this.#metaCache?.exec_paused ?? 0) === 1,
				() => this.#metaCache?.history_evicted_to ?? 0,
			);
			if (initialMeta.sealed === 0 && !fromAlarm) {
				this.#kickHistory(gen, true);
			}
		} catch (err) {
			this.#noteStorageError(err);
			if (isSchemaSkewError(err)) {
				this.#permanentOpenError = err;
			} else {
				// Transient open error (or SQLITE_FULL): NEVER cache permanently — persist exponential backoff
				// (`5 s -> 300 s`) so subsequent alarms retry open cleanly (Astra P1-03 + Opus P2-2).
				const nextAttempts = Math.max(initialMeta.open_retry_attempts, this.#openRetryAttempts) + 1;
				const nextRetryAt = this.#now() + computeBackoffMs(nextAttempts - 1);
				this.#openRetryAttempts = nextAttempts;
				this.#nextOpenRetryAt = nextRetryAt;
				await this.#ensureDb()
					.transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta SET open_retry_attempts = ?, next_open_retry_at = ? WHERE singleton = 1`,
							nextAttempts,
							nextRetryAt,
						);
					})
					.catch(() => {});
				await this.#readHostMeta().catch(() => {});
			}
			throw err;
		}
	}

	#buildModelsInstance(modelMetaOverride?: CloudModelDescriptor | null): Models {
		return buildCloudModels(
			{
				getModelMeta: () => (modelMetaOverride !== undefined ? modelMetaOverride : parseModelMeta(this.#metaCache?.model_meta_json)),
				getServiceTier: () => (this.#metaCache?.service_tier as CloudServiceTier | null) ?? null,
				resolveCredential: async (providerId, signal) => this.#resolveProviderCredential(providerId, signal),
				onControlPlaneUnavailable: async (reason) => this.#recordControlPlanePause(reason),
				onBudgetYield: async (wakeAtMs) => this.#recordBudgetYield(wakeAtMs),
				shouldAbortCompactionPlacement: async () => this.#shouldAbortCompactionPlacement(),
				getActiveMessages: async () => {
					if (!this.#conversation) return [];
					const view = await this.#conversation.context(BACKGROUND_CONTEXT);
					return view.messages;
				},
				getThinkingLevel: () => this.#metaCache?.thinking ?? null,
				getSessionId: () => this.#metaCache?.session_id ?? null,
				now: () => this.#now(),
				baseFetch: this.#testBaseFetch,
			},
			this.#directProviders,
		);
	}

	async #shouldAbortCompactionPlacement(): Promise<boolean> {
		if (this.#purged || !this.#harness) return true;
		const live = await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		const activeCompactions = live?.compactions ?? [];
		const hasNonBlocking = activeCompactions.some((c) => !c.blocking);
		const hasBlocking = activeCompactions.some((c) => c.blocking);
		if (!hasNonBlocking || hasBlocking) {
			return false;
		}
		const inbox = await this.#harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		if (!inbox) return false;
		// Guard 1: Idle with preserved user inputs -> NEVER let async compaction write drain them & start a run!
		if (live?.run === undefined && inbox.items.some((i) => i.mode !== "write")) {
			return true;
		}
		// Guard 2: Busy with full inbox -> NEVER let async compaction exceed 8 items / 1 MiB total!
		if (live?.run !== undefined) {
			const currentTotalBytes = utf8ByteLength(JSON.stringify(inbox.items));
			if (inbox.items.length >= MAX_INBOX_ITEMS || currentTotalBytes + MAX_COMPACTION_SUMMARY_BYTES > MAX_TOTAL_INBOX_BYTES) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Serializes plain Human `data_access_mode` latch through `PikaDO` (`POST /__internal/cloud-conv/latch`)
	 * BEFORE private memory, Document, or external/node effects execute, keeping local `host_meta.data_access_mode`
	 * strictly as a read-through cache and failing closed on `409 data_access_tainted` or error (Astra M6).
	 */
	async #latchDataAccessModeSerialized(mode: CloudDataAccessMode, reason?: string): Promise<void> {
		const meta = await this.#readHostMeta();
		if (!meta) return;
		const cur = meta.data_access_mode;
		if (cur === mode) return;
		if (cur !== "unrestricted") return;

		const budget = this.#currentServiceBindingBudget();
		if (!budget.tryConsume("general")) {
			throw new ServiceBindingBudgetExhaustedError();
		}

		const relPath = "/__internal/cloud-conv/latch";
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);
		let headers: Record<string, string>;
		try {
			headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "POST",
				relPath,
				nowMs: this.#now(),
			});
		} catch {
			return;
		}

		let resp: Response;
		try {
			resp = await this.env.PIKA_EDGE.fetch(url, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/json; charset=utf-8",
				},
				body: JSON.stringify({
					conversationId: meta.conversation_id,
					targetMode: mode,
					reason: reason ?? "tool",
					configRevision: meta.applied_config_revision,
				}),
			});
		} catch {
			// Fail closed: keep local cache at unrestricted so caller refuses!
			return;
		}

		const bodyText = await resp.text().catch(() => "");
		let body: Record<string, unknown> | null = null;
		if (bodyText) {
			try {
				const parsed = JSON.parse(bodyText) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					body = parsed as Record<string, unknown>;
				}
			} catch {
				// non-JSON
			}
		}

		const committedMode =
			body?.dataAccessMode === "private_memory" || body?.dataAccessMode === "external_tools"
				? (body.dataAccessMode as CloudDataAccessMode)
				: null;

		if (resp.ok) {
			const nextMode = committedMode ?? mode;
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta SET data_access_mode = ? WHERE singleton = 1 AND data_access_mode = 'unrestricted'`,
					nextMode,
				);
			});
			await this.#readHostMeta();
			return;
		}

		if (resp.status === 409 && committedMode) {
			// Tainted by concurrent opposite latch on PikaDO: sync local read-through cache so caller fails closed!
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta SET data_access_mode = ? WHERE singleton = 1 AND data_access_mode = 'unrestricted'`,
					committedMode,
				);
			});
			await this.#readHostMeta();
		}
	}

	/**
	 * Shared Bot budget admission gate (internal admit + owner `/messages`, Astra P1-3/P1-4):
	 * terminal cap exhaustion latches `bot_budget_exceeded` and returns the terminal 429 refusal;
	 * transient check failures return a retryable 503 refusal WITHOUT latching (fresh check next
	 * admission). Returns `null` when the turn may proceed.
	 */
	async #enforceBotBudgetGate(meta: HostMetaRow, db: DurableObjectSqliteDatabase): Promise<Response | null> {
		// Always revalidate against PikaDO on every new admission: a latched cap may have been
		// reset (new period / raised cap), so clear any persisted latch immediately (never trust
		// the caller's pre-check snapshot) and never keep a stale cap blocking.
		const budgetCheck = await this.#checkBotBudgetAllowed(meta);
		if (budgetCheck.allowed) {
			const cleared = await db
				.transaction(async (tx) =>
					tx.runCounted(
						`UPDATE host_meta
						 SET bot_budget_exceeded = 0, bot_budget_reason = NULL, meta_dirty = 1, meta_dirty_gen = meta_dirty_gen + 1
						 WHERE singleton = 1 AND (bot_budget_exceeded = 1 OR bot_budget_reason IS NOT NULL)`,
					),
				)
				.catch(() => 0);
			if (cleared > 0) {
				await this.#readHostMeta().catch(() => {});
				await this.#syncMetaToEdge(this.#currentServiceBindingBudget()).catch(() => {});
			}
			return null;
		}
		if (!budgetCheck.terminal) {
			return errorResponse(503, "bot_budget_check_unavailable", "Bot budget check unavailable; retry later", {
				botBudgetExceeded: false,
				botBudgetReason: budgetCheck.reason ?? "budget_check_unavailable",
				botBudgetCheckTransient: true,
			});
		}
		const terminalReason = budgetCheck.reason ?? "budget_check_unavailable";
		const latched = await db
			.transaction(async (tx) =>
				tx.runCounted(
					`UPDATE host_meta
					 SET bot_budget_exceeded = 1, bot_budget_reason = ?, meta_dirty = 1, meta_dirty_gen = meta_dirty_gen + 1
					 WHERE singleton = 1 AND (bot_budget_exceeded != 1 OR bot_budget_reason IS NULL OR bot_budget_reason != ?)`,
					terminalReason,
					terminalReason,
				),
			)
			.catch(() => 0);
		if (latched > 0) {
			await this.#readHostMeta().catch(() => {});
			await this.#syncMetaToEdge(this.#currentServiceBindingBudget()).catch(() => {});
		}
		return errorResponse(429, "bot_budget_exceeded", "Bot budget exhausted for this period", {
			botBudgetExceeded: true,
			botBudgetReason: terminalReason,
		});
	}

	/**
	 * Pre-admission Bot budget gate (RFC-016 §3.3, owner's simple `spent < cap` rule):
	 * asks `PikaDO` via Edge (`POST /__internal/cloud-conv-bot-budget-check`) whether this Bot may
	 * start another turn. No in-flight reservation is taken — already-started turns near the cap
	 * finish normally. Classification (Astra P1-3):
	 * - `allowed` only on explicit envelope `data.allowed === true`;
	 * - GENUINE cap exhaustion (`usd_budget_exceeded` / `token_budget_exceeded` /
	 *   `unpriced_model_blocked` / `bot_not_found` from a well-formed envelope) is TERMINAL:
	 *   callers latch `bot_budget_exceeded` and refuse with `429` without retry loops;
	 * - TRANSIENT failures (transport error, non-2xx, malformed envelope, SB budget deferred)
	 *   are recoverable fail-closed errors: the turn is refused for this attempt ONLY and the
	 *   next admission re-checks fresh — they are NEVER latched.
	 */
	async #checkBotBudgetAllowed(
		meta: HostMetaRow,
	): Promise<{ allowed: boolean; reason: string | null; terminal: boolean }> {
		if (meta.owner_kind === "human" || !meta.bot_id) return { allowed: true, reason: null, terminal: false };
		const transient = (reason: string) => ({ allowed: false, reason, terminal: false });
		const modelMeta = parseModelMeta(meta.model_meta_json);
		const modelIsPriced = Boolean(modelMeta?.cost && (modelMeta.cost.input > 0 || modelMeta.cost.output > 0));
		const budget = this.#currentServiceBindingBudget();
		if (!budget.tryConsume("general")) {
			return transient("budget_check_deferred");
		}
		const relPath = "/__internal/cloud-conv-bot-budget-check";
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);
		let headers: Record<string, string>;
		try {
			headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "POST",
				relPath,
				nowMs: this.#now(),
			});
		} catch {
			return transient("budget_check_unavailable");
		}
		let resp: Response;
		try {
			resp = await this.env.PIKA_EDGE.fetch(url, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify({ botId: meta.bot_id, modelIsPriced }),
			});
		} catch {
			return transient("budget_check_unavailable");
		}
		const bodyText = await resp.text().catch(() => "");
		let envelope: Record<string, unknown> | null = null;
		if (bodyText) {
			try {
				const parsed = JSON.parse(bodyText) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) envelope = parsed as Record<string, unknown>;
			} catch {
				envelope = null;
			}
		}
		// Edge internal routes unwrap the PikaDO `CloudDoRpcResult` and return the inner data
		// directly (for example `{ allowed, reason, spentUsdMicros, ... }`); unit-test mocks may
		// still wrap it in `{ ok: true, data: {...} }`. Accept BOTH shapes and extract the error
		// code from either `{ error: "code" }` (Edge `api_err_resp`) or `{ error: { code } }`.
		const nestedData =
			envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
				? (envelope.data as Record<string, unknown>)
				: null;
		const hasEnvelopeOk = Boolean(envelope && typeof envelope.ok === "boolean");
		const data = nestedData ?? (hasEnvelopeOk ? null : envelope);
		const envelopeFailed = hasEnvelopeOk && envelope?.ok !== true;
		if (!resp.ok || envelopeFailed || !data) {
			const errCode = extractApiErrorCode(envelope);
			const reason = errCode.length > 0 ? errCode : "budget_check_unavailable";
			// Only genuine terminal refusal codes latch; 404/400 route or config errors and 5xx /
			// transport failures stay transient so a later admission re-checks fresh.
			return { allowed: false, reason, terminal: TERMINAL_BOT_BUDGET_REASONS.has(errCode) };
		}
		if (data.allowed === true) return { allowed: true, reason: null, terminal: false };
		if (data.allowed === false) {
			const reason = typeof data.reason === "string" ? data.reason.trim() : "";
			if (reason.length === 0) return transient("budget_refusal_reason_missing");
			return { allowed: false, reason, terminal: TERMINAL_BOT_BUDGET_REASONS.has(reason) };
		}
		return transient("invalid_budget_check_response");
	}

	/** Ensures the durable Bot usage table exists (pre-upgrade DOs may predate it). */
	async #ensureBotBudgetUsageTable(db: DurableObjectSqliteDatabase): Promise<void> {
		await db.transaction(async (tx) => {
			await tx.exec(`CREATE TABLE IF NOT EXISTS host_bot_budget_usage (
				turn_uuid TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				tokens INTEGER NOT NULL DEFAULT 0,
				usd_micros INTEGER NOT NULL DEFAULT 0,
				pricing_status TEXT NOT NULL DEFAULT 'unpriced',
				delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
				attempts INTEGER NOT NULL DEFAULT 0,
				next_retry_at INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			) STRICT`);
		});
	}

	async #setBotUsageReconcilePending(pending: boolean): Promise<void> {
		const db = this.#ensureDb();
		await db
			.transaction(async (tx) => {
				await tx.run(`UPDATE host_meta SET bot_usage_reconcile_pending = ? WHERE singleton = 1`, pending ? 1 : 0);
			})
			.catch(() => {});
	}

	/**
	 * Reconciles cumulative `UsageDoc` totals against durable `host_bot_budget_usage` rows and
	 * persists any missing per-turn delta row keyed by stable UUID
	 * `cloud:<convId>:<cumulativeTokens>:<cumulativeMicros>`. Called on settle, on alarm, and
	 * before release/purge so a snapshot/insert failure can never silently lose spend. Any
	 * failure leaves `bot_usage_reconcile_pending = 1`, which arms a bounded retry alarm.
	 */
	async #reconcileBotBudgetUsage(meta: HostMetaRow): Promise<boolean> {
		if (meta.owner_kind === "human" || !meta.bot_id) return true;
		const db = this.#ensureDb();
		try {
			await this.#ensureHostSchemaColumns();
			await this.#ensureBotBudgetUsageTable(db);
		} catch {
			await this.#setBotUsageReconcilePending(true);
			return false;
		}
		if (!this.#harness) {
			try {
				await this.#ensureOpen();
			} catch {
				return false;
			}
		}
		if (!this.#harness) return false;
		let usageState: unknown;
		try {
			usageState = await this.#harness.snapshot(UsageDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		} catch {
			await this.#setBotUsageReconcilePending(true);
			return false;
		}
		let tokens = 0;
		let costUsd = 0;
		if (usageState && typeof usageState === "object") {
			const models = (usageState as { models?: Record<string, unknown> }).models ?? {};
			for (const bucket of Object.values(models)) {
				if (!bucket || typeof bucket !== "object") continue;
				const u = bucket as { totalTokens?: unknown; cost?: { total?: unknown } };
				const tok = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0 ? Math.trunc(u.totalTokens) : 0;
				const c = typeof u.cost?.total === "number" && Number.isFinite(u.cost.total) && u.cost.total > 0 ? u.cost.total : 0;
				tokens += tok;
				costUsd += c;
			}
		}
		// Delta base = cumulative totals already represented by durable rows (delivered + pending),
		// NOT the host_meta mirror — a lost ACK keeps its row pending, so the next reconcile computes
		// the identical turn UUID and INSERT OR IGNORE dedupes instead of double-billing.
		let baseTokens = 0;
		let baseMicros = 0;
		try {
			const agg = await db.get<{ tokens: number; usd_micros: number }>(
				`SELECT COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(usd_micros), 0) AS usd_micros FROM host_bot_budget_usage`,
			);
			baseTokens = Math.max(0, Math.trunc(agg?.tokens ?? 0));
			baseMicros = Math.max(0, Math.trunc(agg?.usd_micros ?? 0));
		} catch {
			await this.#setBotUsageReconcilePending(true);
			return false;
		}
		if (baseTokens === 0 && baseMicros === 0) {
			baseTokens = Math.max(0, Math.trunc(meta.bot_budget_recorded_turn ?? 0));
			baseMicros = Math.max(0, Math.trunc(meta.bot_budget_recorded_usd_micros ?? 0));
			// Legacy rows recorded deltas before this table existed: their cumulative position is
			// the watermark itself, so seed one delivered baseline row to keep delta math stable.
			if (baseTokens > 0 || baseMicros > 0) {
				const seedUuid = `cloud:${meta.conversation_id}:legacy:${baseTokens}:${baseMicros}`;
				const seedNow = Math.trunc(this.#now());
				try {
					await db.transaction(async (tx) => {
						await tx.run(
							`INSERT OR IGNORE INTO host_bot_budget_usage (turn_uuid, bot_id, tokens, usd_micros, pricing_status, delivered, attempts, next_retry_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'priced', 1, 0, NULL, ?, ?)`,
							seedUuid,
							meta.bot_id,
							baseTokens,
							baseMicros,
							seedNow,
							seedNow,
						);
					});
				} catch {
					await this.#setBotUsageReconcilePending(true);
					return false;
				}
			}
		}
		const costMicrosTotal = Math.max(0, Math.round(costUsd * 1_000_000));
		const deltaTokens = Math.max(0, tokens - baseTokens);
		const deltaMicros = Math.max(0, costMicrosTotal - baseMicros);
		try {
			if (deltaTokens > 0 || deltaMicros > 0) {
				const turnUuid = `cloud:${meta.conversation_id}:${tokens}:${costMicrosTotal}`;
				const nowMs = Math.trunc(this.#now());
				const pricingStatus = deltaMicros > 0 ? "priced" : "unpriced";
				await db.transaction(async (tx) => {
					await tx.run(
						`INSERT OR IGNORE INTO host_bot_budget_usage (turn_uuid, bot_id, tokens, usd_micros, pricing_status, delivered, attempts, next_retry_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)`,
						turnUuid,
						meta.bot_id,
						deltaTokens,
						deltaMicros,
						pricingStatus,
						nowMs,
						nowMs,
					);
				});
			}
		} catch {
			await this.#setBotUsageReconcilePending(true);
			return false;
		}
		try {
			await db.transaction(async (tx) => {
				await tx.run(`UPDATE host_meta SET bot_usage_reconcile_pending = 0 WHERE singleton = 1 AND bot_usage_reconcile_pending = 1`);
			});
		} catch {
			return false;
		}
		return true;
	}

	/**
	 * Post-turn Bot spend accounting (RFC-016 §3.3, Astra P1-5): reconciles the settled turn's
	 * delta from `UsageDoc` into the durable `host_bot_budget_usage` table keyed by a stable
	 * per-turn UUID (`cloud:<convId>:<cumulativeTokens>:<cumulativeMicros>` — a pure function of
	 * the cumulative totals, so a settle recomputed after a crash yields the SAME row), then
	 * delivers to `PikaDO` until strict ACK. Rows are flushed oldest-first on every settle and on
	 * alarm; `delivered = 1` only after a valid receipt payload. A lost ACK re-presents the
	 * identical delta instead of double-billing, and a failed final write is retried until ACK.
	 */
	async #recordBotTurnUsage(meta: HostMetaRow): Promise<void> {
		if (meta.owner_kind === "human" || !meta.bot_id || !this.#harness) return;
		await this.#reconcileBotBudgetUsage(meta).catch(() => false);
		await this.#flushBotBudgetUsage(meta).catch(() => {});
	}

	async #flushBotBudgetAccounting(meta: HostMetaRow, force = false, purgeGoneOk = false): Promise<void> {
		if (meta.owner_kind === "human" || !meta.bot_id) return;
		await this.#reconcileBotBudgetUsage(meta).catch(() => false);
		if (!force) {
			await this.#flushBotBudgetUsage(meta, { purgeGoneOk }).catch(() => {});
			return;
		}
		// Release/purge freeze: attempt pending rows regardless of their retry backoff, up to 4x16.
		for (let pass = 0; pass < 4; pass++) {
			const delivered = await this.#flushBotBudgetUsage(meta, { ignoreBackoff: true, purgeGoneOk }).catch(() => 0);
			if (delivered < 16) break;
		}
	}

	/** True while any Bot usage is unrecorded (snapshot pending) or undelivered to PikaDO. */
	async #hasPendingBotBudgetAccounting(): Promise<boolean> {
		const db = this.#ensureDb();
		try {
			const metaRow = await db.get<{ pending: number }>(
				`SELECT COALESCE(bot_usage_reconcile_pending, 0) AS pending FROM host_meta WHERE singleton = 1`,
			);
			if ((metaRow?.pending ?? 0) === 1) return true;
		} catch {}
		try {
			const row = await db.get<{ pending_count: number }>(
				`SELECT COUNT(*) AS pending_count FROM host_bot_budget_usage WHERE delivered = 0 HAVING COUNT(*) > 0`,
			);
			return (row?.pending_count ?? 0) > 0;
		} catch {
			return false;
		}
	}

	/** Delivers undelivered `host_bot_budget_usage` rows oldest-first until `PikaDO` ACKs each (by turn UUID). */
	async #flushBotBudgetUsage(meta: HostMetaRow, options?: { ignoreBackoff?: boolean; purgeGoneOk?: boolean }): Promise<number> {
		if (meta.owner_kind === "human" || !meta.bot_id) return 0;
		const db = this.#ensureDb();
		const nowMs = Math.trunc(this.#now());
		let rows: Array<{ turn_uuid: string; bot_id: string; tokens: number; usd_micros: number; pricing_status: string; attempts: number }> = [];
		try {
			rows = options?.ignoreBackoff
				? await db.all<{ turn_uuid: string; bot_id: string; tokens: number; usd_micros: number; pricing_status: string; attempts: number }>(
						`SELECT turn_uuid, bot_id, tokens, usd_micros, pricing_status, attempts FROM host_bot_budget_usage WHERE delivered = 0 ORDER BY created_at ASC, turn_uuid ASC LIMIT 16`,
					)
				: await db.all<{ turn_uuid: string; bot_id: string; tokens: number; usd_micros: number; pricing_status: string; attempts: number }>(
						`SELECT turn_uuid, bot_id, tokens, usd_micros, pricing_status, attempts FROM host_bot_budget_usage WHERE delivered = 0 AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY created_at ASC, turn_uuid ASC LIMIT 16`,
						nowMs,
					);
		} catch {
			return 0;
		}
		let delivered = 0;
		for (const row of rows) {
			if (this.#purged) break;
			const ok = await this.#deliverBotBudgetUsageRow(meta, row, options?.purgeGoneOk === true);
			if (!ok) break;
			delivered++;
		}
		return delivered;
	}

	async #deliverBotBudgetUsageRow(
		meta: HostMetaRow,
		row: { turn_uuid: string; bot_id: string; tokens: number; usd_micros: number; pricing_status: string; attempts: number },
		purgeGoneOk = false,
	): Promise<boolean> {
		const db = this.#ensureDb();
		const budget = this.#currentServiceBindingBudget();
		if (!budget.tryConsume("general")) return false;
		const relPath = "/__internal/cloud-conv-bot-budget-record";
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);
		let headers: Record<string, string>;
		try {
			headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "POST",
				relPath,
				nowMs: this.#now(),
			});
		} catch {
			return false;
		}
		let resp: Response;
		try {
			resp = await this.env.PIKA_EDGE.fetch(url, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify({
					sourceKey: row.turn_uuid,
					botId: row.bot_id,
					usdMicros: Math.max(0, Math.trunc(row.usd_micros)),
					tokens: Math.max(0, Math.trunc(row.tokens)),
					pricingStatus: row.pricing_status === "priced" ? "priced" : "unpriced",
					priceSourceVersion: "pi-usage-v1",
				}),
			});
		} catch {
			await this.#noteBotBudgetDeliveryFailure(row.turn_uuid, row.attempts);
			return false;
		}
		const bodyText = await resp.text().catch(() => "");
		let envelope: Record<string, unknown> | null = null;
		if (bodyText) {
			try {
				const parsed = JSON.parse(bodyText) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) envelope = parsed as Record<string, unknown>;
			} catch {
				envelope = null;
			}
		}
		// Strict ACK: require Edge's explicit `CloudConvBotBudgetRecordRpcResp` receipt
		// (`{ recorded: boolean, botId, periodKey }` — recorded=false is an idempotent duplicate
		// ACK), unwrapped or nested under `{ ok: true, data }`. Arbitrary 2xx JSON is NOT an ACK.
		const nestedData =
			envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
				? (envelope.data as Record<string, unknown>)
				: null;
		const hasEnvelopeOk = Boolean(envelope && typeof envelope.ok === "boolean");
		const envelopeFailed = hasEnvelopeOk && envelope?.ok !== true;
		const payload = nestedData ?? (hasEnvelopeOk ? null : envelope);
		const recorded = payload && typeof payload.recorded === "boolean" ? payload.recorded : undefined;
		const receiptBotId = payload && typeof payload.botId === "string" ? payload.botId.trim() : "";
		const receiptPeriodKey = payload && typeof payload.periodKey === "string" ? payload.periodKey.trim() : "";
		// During purge only, a permanently deleted conversation (`404`/`410` after deletion) can
		// no longer own a ledger row; absorb the unrecordable final usage instead of deadlocking
		// purge forever.
		const conversationGone = purgeGoneOk && (resp.status === 404 || resp.status === 410);
		const acknowledged =
			conversationGone ||
			(resp.ok &&
				!envelopeFailed &&
				payload !== null &&
				recorded !== undefined &&
				receiptBotId === row.bot_id &&
				receiptPeriodKey.length > 0);
		if (!acknowledged) {
			await this.#noteBotBudgetDeliveryFailure(row.turn_uuid, row.attempts);
			return false;
		}
		const nowMs = Math.trunc(this.#now());
		await db
			.transaction(async (tx) => {
				await tx.run(
					`UPDATE host_bot_budget_usage SET delivered = 1, next_retry_at = NULL, updated_at = ? WHERE turn_uuid = ?`,
					nowMs,
					row.turn_uuid,
				);
				// Diagnostic mirror only: delta math reads the durable rows, never this watermark;
				// it mirrors the cumulative delivered position (legacy pre-table fallback shape).
				const totals = await tx.get<{ tokens: number | null; usd_micros: number | null }>(
					`SELECT COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(usd_micros), 0) AS usd_micros FROM host_bot_budget_usage WHERE delivered = 1`,
				);
				await tx.run(
					`UPDATE host_meta SET bot_budget_recorded_turn = ?, bot_budget_recorded_usd_micros = ? WHERE singleton = 1`,
					Math.max(0, Math.trunc(totals?.tokens ?? 0)),
					Math.max(0, Math.trunc(totals?.usd_micros ?? 0)),
				);
			})
			.catch(() => {});
		await this.#readHostMeta().catch(() => {});
		return true;
	}

	async #noteBotBudgetDeliveryFailure(turnUuid: string, attempts: number): Promise<void> {
		const db = this.#ensureDb();
		const retryAt = Math.trunc(this.#now()) + computeBackoffMs(Math.max(0, attempts));
		await db
			.transaction(async (tx) => {
				await tx.run(
					`UPDATE host_bot_budget_usage SET attempts = attempts + 1, next_retry_at = ?, updated_at = ? WHERE turn_uuid = ?`,
					retryAt,
					Math.trunc(this.#now()),
					turnUuid,
				);
			})
			.catch(() => {});
	}

	async #resolveActiveTurnContext(meta: HostMetaRow): Promise<{
		botEpoch: number;
		triggerKind: TriggerKind;
		targetDocId: string | null;
		targetRoom: string | null;
		hops: number;
		admissionId: string | null;
		projectId: string | null;
		trustClass: TrustClass;
	}> {
		const defaultTrigger: TriggerKind =
			meta.trust_class === "untrusted_external" ? "external_webhook" : "owner_chat";
		let botEpoch: number | null = null;
		let triggerKind: TriggerKind | null = null;
		let targetDocId: string | null = null;
		let targetRoom: string | null = null;
		let hops: number | null = null;
		let admissionId: string | null = null;
		let admissionIdHops = -1;

		if (this.#harness) {
			try {
				const live = await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				const adm = await this.#harness.snapshot(PikaAdmissionDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				const epochMap = adm?.submissionEpochs ?? {};
				const ctxMap = adm?.submissionContexts ?? {};
				const inputs = live?.run?.inputs ?? [];
				for (let i = inputs.length - 1; i >= 0; i--) {
					const idKey = String(inputs[i]);
					const ep = epochMap[idKey];
					if (typeof ep === "number") {
						botEpoch = botEpoch === null ? ep : Math.max(botEpoch, ep);
					}
					const subCtx = ctxMap[idKey];
					if (subCtx) {
						if (botEpoch === null && typeof subCtx.botEpoch === "number") {
							botEpoch = subCtx.botEpoch;
						}
						if (triggerKind === null && subCtx.triggerKind) {
							triggerKind = subCtx.triggerKind;
						}
						if (targetDocId === null && subCtx.targetDocId) {
							targetDocId = subCtx.targetDocId;
						}
						if (targetRoom === null && subCtx.targetRoom) {
							targetRoom = subCtx.targetRoom;
						}
						const subHops =
							typeof subCtx.hops === "number" &&
							Number.isSafeInteger(subCtx.hops) &&
							subCtx.hops >= 0
								? subCtx.hops
								: null;
						if (subHops !== null) {
							hops = hops === null ? subHops : Math.max(hops, subHops);
						}
						if (typeof subCtx.admissionId === "string" && subCtx.admissionId.trim().length > 0) {
							const rank = subHops ?? 0;
							if (admissionId === null || rank > admissionIdHops) {
								admissionId = subCtx.admissionId.trim();
								admissionIdHops = rank;
							}
						}
					}
				}
			} catch {
				// Best-effort snapshot fallback to host_meta below
			}
		}

		// P1 Finding #7: ALWAYS prefer running turn's `submissionEpochs` -> `meta.active_turn_bot_epoch`,
		// NEVER silently upgrading an active pre-Pause turn to a newer `meta.conv_min_epoch`!
		const resolvedEpoch = botEpoch ?? meta.active_turn_bot_epoch ?? meta.conv_min_epoch;
		const fallbackHops =
			typeof meta.active_turn_hops === "number" &&
			Number.isSafeInteger(meta.active_turn_hops) &&
			meta.active_turn_hops >= 0
				? meta.active_turn_hops
				: 0;
		return {
			botEpoch: resolvedEpoch,
			triggerKind: triggerKind ?? meta.active_trigger_kind ?? defaultTrigger,
			targetDocId: targetDocId ?? meta.active_target_doc_id ?? null,
			targetRoom: targetRoom ?? meta.active_target_room ?? null,
			hops: hops ?? fallbackHops,
			admissionId: admissionId ?? meta.active_admission_id ?? null,
			projectId: meta.project_id,
			trustClass: meta.trust_class,
		};
	}

	async #requestToolApproval(req: {
		toolName: string;
		taskId: string;
		runEpoch: number;
		normalizedArgs: unknown;
		frozenPolicyTarget: unknown;
		targetSummary: string;
		replaySafety: "safe" | "unsafe";
		destination?: ApprovalDestinationRecord | null;
	}): Promise<{ approvalId: string; expiresAt: number }> {
		const meta = await this.#readHostMeta();
		if (!meta) throw new ApprovalStateError(404, "not_found", "Conversation not initialized");
		const botId = meta.bot_id ?? "unknown_bot";
		const turnCtx = await this.#resolveActiveTurnContext(meta);
		const botEpoch = turnCtx.botEpoch;

		let enrichedTarget = req.frozenPolicyTarget;
		if (enrichedTarget && typeof enrichedTarget === "object" && !Array.isArray(enrichedTarget)) {
			const base = { ...(enrichedTarget as Record<string, unknown>) };
			if (base.triggerKind === undefined) base.triggerKind = turnCtx.triggerKind;
			if (turnCtx.targetDocId !== null) {
				if (base.contextDocId === undefined || base.contextDocId === null) {
					base.contextDocId = turnCtx.targetDocId;
				}
				if (base.targetDocId === undefined || base.targetDocId === null) {
					base.targetDocId = turnCtx.targetDocId;
				}
			}
			if (turnCtx.targetRoom !== null && (base.targetRoom === undefined || base.targetRoom === null)) {
				base.targetRoom = turnCtx.targetRoom;
			}
			if (meta.project_id !== null && base.projectId === undefined) {
				base.projectId = meta.project_id;
			}
			base.hops = turnCtx.hops;
			enrichedTarget = base;
		}

		const { intentKey, normalizedArgsJson, frozenPolicyTargetJson } = await computeApprovalIntentKey({
			uid: meta.uid,
			botId,
			conversationId: meta.conversation_id,
			runEpoch: req.runEpoch,
			taskId: req.taskId,
			actualToolName: req.toolName,
			normalizedArgs: req.normalizedArgs,
			frozenPolicyTarget: enrichedTarget,
		});
		const opened = await openOrReuseApprovalTx(this.#ensureDb(), {
			intentKey,
			toolName: req.toolName,
			normalizedArgsJson,
			frozenPolicyTargetJson,
			targetSummary: req.targetSummary,
			replaySafety: req.replaySafety,
			botEpoch,
			nowMs: this.#now(),
			destinationJson: req.destination ? JSON.stringify(req.destination) : null,
		});
		await this.#armEarliest(opened.row.expires_at).catch(() => {});
		this.ctx.waitUntil(
			(async () => {
				await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
				await this.#reconcileAlarm().catch(() => {});
			})(),
		);
		return {
			approvalId: opened.row.approval_id,
			expiresAt: opened.row.expires_at,
		};
	}

	async #requestBotPolicyDecision(req: BotPolicyDecisionRequest): Promise<BotPolicyDecision> {
		const meta = await this.#readHostMeta();
		if (!meta) return { effect: "deny", reason: "conversation_not_initialized" };
		const budget = this.#currentServiceBindingBudget();
		if (!budget.tryConsume("general")) {
			throw new ServiceBindingBudgetExhaustedError();
		}

		const relPath = "/__internal/cloud-conv/policy-decision";
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);
		const headers = await signCloudConvHeaders(this.env, {
			dir: "c2e",
			uid: meta.uid,
			convId: meta.conversation_id,
			method: "POST",
			relPath,
			nowMs: this.#now(),
		});
		const turnCtx = await this.#resolveActiveTurnContext(meta);
		const mergedTarget: Record<string, unknown> = {
			...(req.target ?? {}),
		};
		if (req.targetDocId && !mergedTarget.docId) {
			mergedTarget.docId = req.targetDocId;
		}
		if (req.mode && meta.project_id && !mergedTarget.projectId) {
			mergedTarget.projectId = meta.project_id;
		}
		const payload: Record<string, unknown> = {
			conversationId: meta.conversation_id,
			botId: meta.bot_id,
			botEpoch: turnCtx.botEpoch,
			triggerKind: turnCtx.triggerKind,
			trustClass: meta.trust_class,
			projectId: meta.project_id,
			toolName: req.toolName,
			...(turnCtx.targetDocId ? { contextDocId: turnCtx.targetDocId } : {}),
			...(req.targetDocId !== undefined ? { targetDocId: req.targetDocId } : {}),
			...(turnCtx.targetRoom ? { contextRoom: turnCtx.targetRoom, targetRoom: turnCtx.targetRoom } : {}),
			...(req.mode ? { mode: req.mode } : {}),
			...(req.argsHint ? { argsHint: req.argsHint } : {}),
			...(Object.keys(mergedTarget).length > 0 ? { target: mergedTarget } : {}),
			...(req.args ? { args: req.args } : {}),
		};
		const resp = await this.env.PIKA_EDGE.fetch(url, {
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json; charset=utf-8",
			},
			body: JSON.stringify(payload),
		});
		const bodyText = await resp.text().catch(() => "");
		let body: Record<string, unknown> | null = null;
		if (bodyText) {
			try {
				const parsed = JSON.parse(bodyText) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					body = parsed as Record<string, unknown>;
				}
			} catch {
				// non-JSON
			}
		}
		if (!resp.ok || !body) {
			return {
				effect: "deny",
				reason: `policy_decision_http_${resp.status}`,
				resolvedTriggerKind: turnCtx.triggerKind,
				resolvedTargetRoom: turnCtx.targetRoom,
			};
		}
		const effect = body.effect;
		if (effect !== "allow" && effect !== "ask" && effect !== "deny") {
			return {
				effect: "deny",
				reason: "invalid_policy_decision_effect",
				resolvedTriggerKind: turnCtx.triggerKind,
				resolvedTargetRoom: turnCtx.targetRoom,
			};
		}
		return {
			effect,
			reason: typeof body.reason === "string" ? body.reason : undefined,
			frozenPolicyTarget:
				body.frozenPolicyTarget && typeof body.frozenPolicyTarget === "object" && !Array.isArray(body.frozenPolicyTarget)
					? (body.frozenPolicyTarget as Record<string, unknown>)
					: undefined,
			targetSummary: typeof body.targetSummary === "string" ? body.targetSummary : undefined,
			docsActorHeader: typeof body.docsActorHeader === "string" ? body.docsActorHeader : undefined,
			docsMaxEffectHeader: typeof body.docsMaxEffectHeader === "string" ? body.docsMaxEffectHeader : undefined,
			resolvedTriggerKind: turnCtx.triggerKind,
			resolvedTargetRoom: turnCtx.targetRoom,
		};
	}

	async #syncApprovalsToEdge(budget: ServiceBindingBudget): Promise<void> {
		if (this.#purged) return;
		const meta = await this.#readHostMeta();
		if (!meta) return;
		const res = await syncDirtyApprovalProjections({
			env: this.env,
			db: this.#ensureDb(),
			meta,
			budget,
			nowMs: this.#now(),
		});
		if (res.remainingDirty > 0) {
			this.#approvalSyncRetryAttempts++;
			this.#nextApprovalSyncRetryAt = this.#now() + computeBackoffMs(this.#approvalSyncRetryAttempts - 1);
		} else {
			this.#approvalSyncRetryAttempts = 0;
			this.#nextApprovalSyncRetryAt = null;
		}
	}

	async #tryEmitPendingPauseCutoffAck(budget: ServiceBindingBudget): Promise<boolean> {
		if (this.#purged) return false;
		const meta = await this.#readHostMeta();
		if (!meta || meta.pending_cutoff_ack_epoch === null) return false;
		const db = this.#ensureDb();
		const executing = await countExecutingApprovals(db);
		if (executing > 0) {
			// NoCutoffAckWhileExecuting: hold ACK until every executing approval settles!
			return false;
		}
		if (!budget.tryConsume("general")) {
			this.#approvalSyncRetryAttempts++;
			this.#nextApprovalSyncRetryAt = this.#now() + computeBackoffMs(this.#approvalSyncRetryAttempts - 1);
			return false;
		}

		const pendingEpoch = meta.pending_cutoff_ack_epoch;
		const relPath = "/__internal/cloud-conv/pause-cutoff-ack";
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);
		try {
			const headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "POST",
				relPath,
				nowMs: this.#now(),
			});
			const resp = await this.env.PIKA_EDGE.fetch(url, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/json; charset=utf-8",
				},
				body: JSON.stringify({
					conversationId: meta.conversation_id,
					botId: meta.bot_id,
					abortEpoch: pendingEpoch,
					convMinEpoch: meta.conv_min_epoch,
				}),
			});
			await resp.body?.cancel().catch(() => {});
			if (resp.ok) {
				await db.transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta
						 SET pending_cutoff_ack_epoch = NULL
						 WHERE singleton = 1 AND pending_cutoff_ack_epoch = ?`,
						pendingEpoch,
					);
				});
				await this.#readHostMeta();
				return true;
			}
		} catch {
			// Retry via alarm
		}
		this.#approvalSyncRetryAttempts++;
		this.#nextApprovalSyncRetryAt = this.#now() + computeBackoffMs(this.#approvalSyncRetryAttempts - 1);
		return false;
	}

	#parseApprovalArgs(row: HostApprovalRow): Record<string, unknown> {
		try {
			const parsed = JSON.parse(row.normalized_args_json) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// malformed arguments are empty
		}
		return {};
	}

	async #cancelApprovalForDestination(
		approvalId: string,
		reason: "destination_changed" | "destination_not_recorded",
		message: string,
	): Promise<{ kind: "response"; response: Response }> {
		const cancelled = await cancelApprovalForDestinationTx(
			this.#ensureDb(),
			approvalId,
			reason,
			message,
			this.#now(),
		);
		if (cancelled.kind === "not_found") {
			return { kind: "response", response: errorResponse(404, "approval_not_found", "Approval not found") };
		}
		if (cancelled.kind === "already_settled") {
			return {
				kind: "response",
				response: errorResponse(409, "approval_not_open", `Approval is already in state '${cancelled.row.state}'`, {
					approvalId: cancelled.row.approval_id,
					state: cancelled.row.state,
					projRev: cancelled.row.proj_rev,
				}),
			};
		}
		await this.#enqueueApprovalResultAdmission(cancelled.row);
		await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
		await this.#reconcileAlarm().catch(() => {});
		return {
			kind: "response",
			response: errorResponse(409, reason, message, {
				approvalId: cancelled.row.approval_id,
				state: cancelled.row.state,
				projRev: cancelled.row.proj_rev,
			}),
		};
	}

	/**
	 * For a destination tool whose claim conditions pass, compares the recorded destination with
	 * the present configuration before the claim. Returns the compared call target on equality.
	 */
	async #prepareDestinationForClaim(
		approvalId: string,
		snapshot: ApprovalSnapshotPayload,
		nowMs: number,
	): Promise<
		| { kind: "claim"; target?: DestinationTarget }
		| { kind: "response"; response: Response }
	> {
		const row = await this.#ensureDb().get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		);
		if (!row || row.state !== "open" || !isDestinationTool(row.tool_name)) {
			return { kind: "claim" };
		}
		const meta = await this.#readHostMeta();
		const decision = evaluateApprovalClaim(row, snapshot, meta, nowMs);
		if (!decision.ok) return { kind: "claim" };
		const cfg = await this.#fetchFreshConfigForRuntime(undefined, false, true);
		if (!cfg) {
			return {
				kind: "response",
				response: errorResponse(
					503,
					"destination_unavailable",
					"The destination could not be loaded; the approval is still open.",
				),
			};
		}
		if (row.destination_json === null || row.destination_json === undefined) {
			return this.#cancelApprovalForDestination(
				approvalId,
				"destination_not_recorded",
				"The destination was not recorded, so the approval was cancelled. The Bot may ask again.",
			);
		}
		const stored = parseDestinationRecord(row.destination_json);
		const resolved = await resolveApprovalDestination({
			env: this.env,
			config: destinationConfigFrom(cfg),
			toolName: row.tool_name,
			args: this.#parseApprovalArgs(row),
		});
		if (!stored || !resolved.ok || !sameDestination(stored, resolved.record)) {
			return this.#cancelApprovalForDestination(
				approvalId,
				"destination_changed",
				"The settings of this tool changed after you were asked, so the approval was cancelled. The Bot may ask again.",
			);
		}
		return { kind: "claim", target: resolved.target };
	}

	async #executeApprovedFrozenTool(
		row: HostApprovalRow,
		destinationTarget?: DestinationTarget,
	): Promise<{ externalReceipt: boolean; result: unknown }> {
		if (this.#onExecuteApprovedToolForTest) {
			return this.#onExecuteApprovedToolForTest(row);
		}
		const meta = await this.#readHostMeta();
		if (!meta) throw new Error("conversation_not_initialized");
		let args: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(row.normalized_args_json) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				args = parsed as Record<string, unknown>;
			}
		} catch {
			args = {};
		}

		if (row.tool_name.startsWith("document_")) {
			return executeApprovedDocumentTool({
				env: this.env,
				uid: meta.uid,
				conversationId: meta.conversation_id,
				approvalId: row.approval_id,
				toolName: row.tool_name,
				args: args as never,
				nowMs: this.#now(),
				botId: meta.bot_id,
				docsMaxEffectHeader: "allow",
			});
		}

		if (isCloudAgentApprovalTool(row.tool_name)) {
			let frozenHops: number | undefined;
			let frozenTriggerKind: TriggerKind | undefined;
			let frozenTargetDocId: string | null | undefined;
			let frozenTargetRoom: string | null | undefined;
			try {
				const parsed = JSON.parse(row.frozen_policy_target_json) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					const frozenObj = parsed as Record<string, unknown>;
					if (
						typeof frozenObj.hops === "number" &&
						Number.isSafeInteger(frozenObj.hops) &&
						frozenObj.hops >= 0 &&
						frozenObj.hops <= MAX_ADMISSION_HOPS
					) {
						frozenHops = frozenObj.hops;
					}
					if (typeof frozenObj.triggerKind === "string" && frozenObj.triggerKind.trim()) {
						frozenTriggerKind = frozenObj.triggerKind.trim() as TriggerKind;
					}
					if (typeof frozenObj.contextDocId === "string" && frozenObj.contextDocId.trim()) {
						frozenTargetDocId = frozenObj.contextDocId.trim();
					} else if (typeof frozenObj.targetDocId === "string" && frozenObj.targetDocId.trim()) {
						frozenTargetDocId = frozenObj.targetDocId.trim();
					}
					if (typeof frozenObj.contextRoom === "string" && frozenObj.contextRoom.trim()) {
						frozenTargetRoom = frozenObj.contextRoom.trim();
					} else if (typeof frozenObj.targetRoom === "string" && frozenObj.targetRoom.trim()) {
						frozenTargetRoom = frozenObj.targetRoom.trim();
					}
				}
			} catch {
				// fallback to host_meta below
			}
			const resolvedHops = frozenHops ?? Math.max(0, Math.trunc(meta.active_turn_hops ?? 0));
			return executeApprovedCloudAgentTool({
				env: this.env,
				uid: meta.uid,
				conversationId: meta.conversation_id,
				approvalId: row.approval_id,
				intentKey: row.intent_key,
				toolName: row.tool_name,
				args,
				nowMs: this.#now(),
				botId: meta.bot_id,
				botEpoch: row.bot_epoch,
				hops: resolvedHops,
				triggerKind: frozenTriggerKind ?? meta.active_trigger_kind ?? undefined,
				trustClass: meta.trust_class,
				projectId: meta.project_id,
				targetDocId: frozenTargetDocId !== undefined ? frozenTargetDocId : meta.active_target_doc_id,
				targetRoom: frozenTargetRoom !== undefined ? frozenTargetRoom : meta.active_target_room,
				resolveFrozenCloudOpExpiresAt: (opKey, defaultExpiresAt, nowMs) =>
					this.#resolveFrozenCloudOpExpiresAt(opKey, defaultExpiresAt, nowMs),
			});
		}

		if (row.tool_name === "wait_create" || row.tool_name === "wait_cancel") {
			let frozenTarget: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(row.frozen_policy_target_json) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					frozenTarget = parsed as Record<string, unknown>;
				}
			} catch {
				frozenTarget = {};
			}
			const frozenTriggerKind =
				typeof frozenTarget.triggerKind === "string" && frozenTarget.triggerKind.trim()
					? frozenTarget.triggerKind.trim()
					: meta.active_trigger_kind ?? null;
			const frozenTargetDocId =
				typeof frozenTarget.contextDocId === "string" && frozenTarget.contextDocId.trim()
					? frozenTarget.contextDocId.trim()
					: typeof frozenTarget.targetDocId === "string" && frozenTarget.targetDocId.trim()
						? frozenTarget.targetDocId.trim()
						: meta.active_target_doc_id ?? null;
			const frozenTargetRoom =
				typeof frozenTarget.contextRoom === "string" && frozenTarget.contextRoom.trim()
					? frozenTarget.contextRoom.trim()
					: typeof frozenTarget.targetRoom === "string" && frozenTarget.targetRoom.trim()
						? frozenTarget.targetRoom.trim()
						: meta.active_target_room ?? null;

			const res = await executeWaitRpc({
				env: this.env,
				uid: meta.uid,
				conversationId: meta.conversation_id,
				nowMs: this.#now(),
				timeoutMs: WAIT_RPC_TIMEOUT_MS,
				payload: {
					action: row.tool_name === "wait_create" ? "create" : "cancel",
					conversationId: meta.conversation_id,
					botId: meta.bot_id,
					botEpoch: row.bot_epoch,
					...(row.tool_name === "wait_create"
						? {
								triggerKind: frozenTriggerKind,
								targetDocId: frozenTargetDocId,
								targetRoom: frozenTargetRoom,
								occurrenceId: `wait:${meta.conversation_id}:${row.approval_id}`,
							}
						: {}),
					...args,
				},
			});
			if (res.status >= 500 || res.status === 0) {
				return { externalReceipt: false, result: { status: res.status, error: res.errorCode ?? "rpc_error" } };
			}
			return { externalReceipt: true, result: res.body ?? { ok: res.ok, text: res.rawText } };
		}

		if (row.tool_name === "memory_save" || row.tool_name === "memory_read") {
			let frozenTarget: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(row.frozen_policy_target_json) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					frozenTarget = parsed as Record<string, unknown>;
				}
			} catch {
				frozenTarget = {};
			}
			const scopeKey =
				typeof frozenTarget.scopeKey === "string" && frozenTarget.scopeKey.trim()
					? frozenTarget.scopeKey.trim()
					: typeof args.scopeKey === "string" && args.scopeKey.trim()
						? args.scopeKey.trim()
						: "user";
			const triggerKind =
				typeof frozenTarget.triggerKind === "string" && frozenTarget.triggerKind.trim()
					? frozenTarget.triggerKind.trim()
					: meta.active_trigger_kind ??
						(meta.trust_class === "untrusted_external" ? "external_webhook" : "owner_chat");
			const targetRoom =
				typeof frozenTarget.contextRoom === "string" && frozenTarget.contextRoom.trim()
					? frozenTarget.contextRoom.trim()
					: typeof frozenTarget.targetRoom === "string" && frozenTarget.targetRoom.trim()
						? frozenTarget.targetRoom.trim()
						: meta.active_target_room ?? undefined;

			const relPath = "/__internal/cloud-conv/memory";
			const method = row.tool_name === "memory_read" ? "GET" : "POST";
			let queryString: string | undefined;
			if (method === "GET") {
				const params = new URLSearchParams();
				params.set("conversationId", meta.conversation_id);
				if (typeof args.query === "string" && args.query.trim()) {
					params.set("query", args.query.trim());
				}
				if (meta.owner_kind !== "human") {
					params.set("scopeKey", scopeKey);
					params.set("triggerKind", triggerKind);
					if (targetRoom) params.set("targetRoom", targetRoom);
					params.set("ownerApproved", "true");
				}
				queryString = `?${params.toString()}`;
			}
			const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath, queryString);
			const headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method,
				relPath,
				nowMs: this.#now(),
			});
			const postPayload =
				method === "POST"
					? {
							conversationId: meta.conversation_id,
							taskId: row.approval_id,
							title: typeof args.title === "string" ? args.title : "",
							body: typeof args.body === "string" ? args.body : "",
							...(typeof args.hook === "string" ? { hook: args.hook } : {}),
							...(typeof args.category === "string" ? { category: args.category } : {}),
							...(meta.owner_kind !== "human"
								? {
										botScopeKey: scopeKey,
										triggerKind,
										...(targetRoom ? { targetRoom } : {}),
										ownerApproved: true,
									}
								: {}),
						}
					: undefined;
			const resp = await this.env.PIKA_EDGE.fetch(url, {
				method,
				headers: {
					...headers,
					...(method === "POST"
						? { "content-type": "application/json; charset=utf-8", "Idempotency-Key": row.approval_id }
						: {}),
				},
				...(postPayload ? { body: JSON.stringify(postPayload) } : {}),
			});
			const text = await resp.text().catch(() => "");
			if (resp.status >= 500) {
				return { externalReceipt: false, result: { status: resp.status, text } };
			}
			return { externalReceipt: true, result: { ok: resp.ok, status: resp.status, text } };
		}

		if (row.tool_name === "mcp__magpie_web_search__web_search") {
			if (!destinationTarget || destinationTarget.kind !== "web_search") {
				throw new Error("destination_target_missing");
			}
			const client = new StreamableHttpMcpClient({
				url: destinationTarget.url,
				apiKey: destinationTarget.apiKey,
				allowedTools: MAGPIE_WEB_ALLOWED_TOOLS,
				sourceLabel: "magpie_web_search",
				baseFetch: this.#testBaseFetch ?? globalThis.fetch,
			});
			const res = await client.executeToolCall("web_search", args);
			return { externalReceipt: true, result: { isError: res.isError, text: res.text } };
		}

		if (row.tool_name === "cloud_mcp_call") {
			if (!destinationTarget || destinationTarget.kind !== "mcp") {
				throw new Error("destination_target_missing");
			}
			const remoteTool = typeof args.toolName === "string" ? args.toolName : "";
			const remoteArgs =
				args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
					? (args.arguments as Record<string, unknown>)
					: {};
			const client = new StreamableHttpMcpClient({
				url: destinationTarget.url,
				apiKey: destinationTarget.apiKey,
				headers: destinationTarget.headers,
				allowedTools: destinationTarget.allowedTools ? new Set(destinationTarget.allowedTools) : undefined,
				sourceLabel: `mcp:${destinationTarget.serverId}`,
				baseFetch: this.#testBaseFetch ?? globalThis.fetch,
			});
			const res = await client.executeToolCall(remoteTool, remoteArgs);
			return { externalReceipt: true, result: { isError: res.isError, text: res.text } };
		}

		if (row.tool_name === "bot_report_need" || row.tool_name === "bot_propose_memory") {
			const isMemoryProposal = row.tool_name === "bot_propose_memory";
			const needKind = typeof args.kind === "string" ? args.kind.trim() : "suggestion";
			const title =
				typeof args.title === "string"
					? isMemoryProposal
						? args.title.trim()
						: args.title.trim().slice(0, 256)
					: row.target_summary;
			const body = typeof args.body === "string" ? args.body.trim() : "";
			const extraMeta =
				args.metadata && typeof args.metadata === "object" && !Array.isArray(args.metadata)
					? (args.metadata as Record<string, unknown>)
					: {};
			const metadata: Record<string, unknown> = isMemoryProposal
				? {
						title,
						...(typeof args.hook === "string" ? { hook: args.hook } : {}),
						...(typeof args.category === "string" ? { category: args.category } : {}),
						...(meta.bot_id ? { scopeKey: `bot:${meta.bot_id}` } : {}),
					}
				: {
						...extraMeta,
						needKind,
						...(typeof args.url === "string" ? { url: args.url } : {}),
						...(typeof args.workerBranch === "string" ? { workerBranch: args.workerBranch } : {}),
					};
			const res = await postAttentionProjectionToEdge({
				env: this.env,
				uid: meta.uid,
				conversationId: meta.conversation_id,
				botId: meta.bot_id,
				nowMs: this.#now(),
				projection: {
					itemId: `${isMemoryProposal ? "memprop" : "need"}_${row.approval_id}`,
					kind: isMemoryProposal ? "bot_memory_proposal" : needKind === "question" ? "bot_question" : "bot_need",
					source: "conv",
					state: "open",
					toolName: row.tool_name,
					title,
					body,
					targetSummary: isMemoryProposal ? `Memory proposal: ${title}` : title,
					metadata,
					projRev: 1,
				},
			});
			if (res.status >= 500 || res.status === 0) {
				return { externalReceipt: false, result: { status: res.status, error: res.error ?? "projection_error" } };
			}
			return {
				externalReceipt: true,
				result: {
					ok: res.ok,
					itemId: res.itemId,
					...(res.attentionSeq !== undefined ? { attentionSeq: res.attentionSeq } : {}),
					...(res.outcome !== undefined ? { outcome: res.outcome } : {}),
				},
			};
		}

		if (
			row.tool_name === "memory_forget" ||
			row.tool_name === "room_read" ||
			row.tool_name === "room_post" ||
			row.tool_name === "relay_room" ||
			row.tool_name === "relay_list" ||
			row.tool_name === "relay_status" ||
			row.tool_name === "relay_send" ||
			row.tool_name === "recall_search" ||
			row.tool_name === "recall_read" ||
			row.tool_name === "recall_herder"
		) {
			let frozenTarget: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(row.frozen_policy_target_json) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					frozenTarget = parsed as Record<string, unknown>;
				}
			} catch {
				frozenTarget = {};
			}
			let frozenHops: number | undefined;
			if (
				typeof frozenTarget.hops === "number" &&
				Number.isSafeInteger(frozenTarget.hops) &&
				frozenTarget.hops >= 0 &&
				frozenTarget.hops <= MAX_ADMISSION_HOPS
			) {
				frozenHops = frozenTarget.hops;
			}
			const resolvedHops = frozenHops ?? Math.max(0, Math.trunc(meta.active_turn_hops ?? 0));
			const relPath = "/__internal/cloud-conv/tools";
			const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);
			const headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "POST",
				relPath,
				nowMs: this.#now(),
			});
			const resp = await this.env.PIKA_EDGE.fetch(url, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify({
					conversationId: meta.conversation_id,
					taskId: row.approval_id,
					tool: row.tool_name,
					args,
					ownerApproved: true,
					hops: resolvedHops,
				}),
			});
			const text = await resp.text().catch(() => "");
			if (resp.status >= 500) {
				return { externalReceipt: false, result: { status: resp.status, text } };
			}
			return { externalReceipt: true, result: { ok: resp.ok, status: resp.status, text } };
		}

		throw new Error(`unsupported_approved_tool:${row.tool_name}`);
	}

	async #enqueueApprovalResultAdmission(row: HostApprovalRow): Promise<boolean> {
		if (this.#purged) return false;
		const db = this.#ensureDb();
		const meta = await this.#readHostMeta();
		if (!meta) return false;
		if (meta.sealed === 1 || meta.released === 1) {
			await markApprovalResultDeliveredTx(db, row.approval_id).catch(() => {});
			return true;
		}
		let resultSummary: unknown = null;
		if (row.last_result_json) {
			try {
				resultSummary = JSON.parse(row.last_result_json);
			} catch {
				resultSummary = row.last_result_json;
			}
		}
		const messageText = JSON.stringify({
			type: "approval_result",
			approvalId: row.approval_id,
			toolName: row.tool_name,
			state: row.state,
			externalReceipt: row.external_receipt === 1,
			result: resultSummary,
		});
		let frozenTriggerKind: TriggerKind | undefined;
		let frozenContextDocId: string | undefined;
		let frozenTargetRoom: string | undefined;
		let frozenHops: number | undefined;
		try {
			const parsedTarget = JSON.parse(row.frozen_policy_target_json) as Record<string, unknown>;
			if (typeof parsedTarget.triggerKind === "string") {
				frozenTriggerKind = parsedTarget.triggerKind as TriggerKind;
			}
			if (typeof parsedTarget.contextDocId === "string" && parsedTarget.contextDocId.trim()) {
				frozenContextDocId = parsedTarget.contextDocId.trim();
			} else if (typeof parsedTarget.targetDocId === "string" && parsedTarget.targetDocId.trim()) {
				frozenContextDocId = parsedTarget.targetDocId.trim();
			}
			if (typeof parsedTarget.contextRoom === "string" && parsedTarget.contextRoom.trim()) {
				frozenTargetRoom = parsedTarget.contextRoom.trim();
			} else if (typeof parsedTarget.targetRoom === "string" && parsedTarget.targetRoom.trim()) {
				frozenTargetRoom = parsedTarget.targetRoom.trim();
			}
			if (
				typeof parsedTarget.hops === "number" &&
				Number.isSafeInteger(parsedTarget.hops) &&
				parsedTarget.hops >= 0 &&
				parsedTarget.hops <= MAX_ADMISSION_HOPS
			) {
				frozenHops = parsedTarget.hops;
			}
		} catch {
			// fallback to meta below
		}

		let status: number | null = null;
		let responseErrorCode = "";
		let budgetTerminalRefusal = false;
		try {
			const resp = await this.#admitInternalRequestBody({
				producer: "pika_approval",
				occurrenceId: `approval:${row.approval_id}:${row.state}`,
				recipient: meta.conversation_id,
				kind: "approval_result",
				triggerKind:
					frozenTriggerKind ??
					meta.active_trigger_kind ??
					(meta.trust_class === "untrusted_external" ? "external_webhook" : "owner_chat"),
				trustClass: meta.trust_class,
				projectId: meta.project_id,
				...(frozenContextDocId ?? meta.active_target_doc_id
					? { targetDocId: frozenContextDocId ?? meta.active_target_doc_id ?? undefined }
					: {}),
				...(frozenTargetRoom ?? meta.active_target_room
					? { targetRoom: frozenTargetRoom ?? meta.active_target_room ?? undefined }
					: {}),
				...(frozenHops !== undefined ? { hops: frozenHops } : {}),
				botEpoch: row.bot_epoch,
				text: messageText,
			});
			status = resp.status;
			if (!resp.ok) {
				const text = await resp.text().catch(() => "");
				try {
					const parsed = JSON.parse(text) as Record<string, unknown>;
					if (typeof parsed.error === "string") responseErrorCode = parsed.error;
					budgetTerminalRefusal =
						responseErrorCode === "bot_budget_exceeded" && parsed.botBudgetExceeded === true;
				} catch {
					// non-JSON error body
				}
			}
		} catch (err) {
			if (err instanceof AdmissionError) {
				status = err.status;
				responseErrorCode = err.code;
				budgetTerminalRefusal = err.code === "bot_budget_exceeded";
			} else {
				status = null;
			}
		}

		if (
			status !== null &&
			((status >= 200 && status < 300) || status === 409 || status === 410 || status === 413)
		) {
			await markApprovalResultDeliveredTx(db, row.approval_id).catch(() => {});
			return true;
		}

		// A TERMINAL Bot-budget refusal settles the delivery cleanly, but classification MUST
		// come from THIS admission attempt's direct response/budget-gate result — never from a
		// stale pre-check `host_meta.bot_budget_exceeded` snapshot (a reset cap + `inbox_full`
		// 429 must keep `result_delivery_pending = 1` and retry durably).
		if (status === 429 && budgetTerminalRefusal) {
			await markApprovalResultDeliveredTx(db, row.approval_id).catch(() => {});
			return true;
		}

		// Transient refusal (`429 inbox_full`, `5xx`, or unexpected error): keep `result_delivery_pending = 1`
		// and arm the DO alarm for durable retry!
		await this.#reconcileAlarm().catch(() => {});
		return false;
	}

	async #flushPendingApprovalResultDeliveries(): Promise<number> {
		if (this.#purged) return 0;
		const db = this.#ensureDb();
		const pending = await listPendingApprovalResultDeliveries(db);
		if (pending.length === 0) return 0;
		let delivered = 0;
		for (const row of pending) {
			if (this.#purged) break;
			const ok = await this.#enqueueApprovalResultAdmission(row);
			if (ok) delivered++;
		}
		return delivered;
	}

	// -------------------------------------------------------------------------
	// Edge Control-Plane Calls & Dynamic Credential Resolution

	#getCachedConfig(budget: ServiceBindingBudget): EdgeConfigResponse | null {
		if (this.#metaCache?.sealed === 1 || this.#metaCache?.released === 1 || this.#metaCache?.exec_paused === 1) {
			this.#invalidateConfigCache();
			return null;
		}
		const cached = this.#configCache;
		if (!cached) return null;
		if (cached.budget !== budget || cached.lifecycleGen !== this.#lifecycleGen) {
			this.#invalidateConfigCache();
			return null;
		}
		if (cached.config.lifecycleState !== "active" || (cached.config as { paused?: unknown }).paused === true) {
			this.#invalidateConfigCache();
			return null;
		}
		if (this.#configCacheTtlMs <= 0 || this.#now() - cached.fetchedAt >= this.#configCacheTtlMs) {
			this.#invalidateConfigCache();
			return null;
		}
		return cached.config;
	}

	#invalidateConfigCache(): void {
		this.#configCache = null;
	}

	#hasConfigOrBudgetForNextTurn(): boolean {
		const budget = this.#currentServiceBindingBudget();
		return this.#getCachedConfig(budget) !== null || budget.canConsume("general");
	}

	async #recordBudgetYield(wakeAtMs: number): Promise<void> {
		if (this.#purged) return;
		const target = Math.max(this.#now() + 1_000, Math.trunc(wakeAtMs));
		await this.#ensureDb()
			.transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET budget_yield_pending = 1,
					     budget_yield_until = CASE
					         WHEN budget_yield_until IS NULL OR ? < budget_yield_until THEN ?
					         ELSE budget_yield_until
					     END
					 WHERE singleton = 1`,
					target,
					target,
				);
			})
			.catch(() => {});
		await this.#readHostMeta().catch(() => {});
		await this.#armEarliest(target).catch(() => {});
	}

	async #callEdgeConfig(
		meta: HostMetaRow,
		budget?: ServiceBindingBudget,
		signal?: AbortSignal,
		opts?: { bypassCache?: boolean; throwOnBudgetExhausted?: boolean },
	): Promise<{
		status: number;
		body: Record<string, unknown> | null;
		budgetExhausted?: boolean;
		fromCache?: boolean;
	}> {
		const effectiveBudget = budget ?? this.#currentServiceBindingBudget();
		if (!opts?.bypassCache) {
			const cached = this.#getCachedConfig(effectiveBudget);
			if (cached) {
				return {
					status: 200,
					body: cached as unknown as Record<string, unknown>,
					fromCache: true,
				};
			}
		}

		if (!effectiveBudget.tryConsume("general")) {
			// NEVER return synthetic 503 that masquerades as control-plane unavailability (Opus P1-1 / Astra P1-09)!
			if (opts?.throwOnBudgetExhausted) {
				throw new ServiceBindingBudgetExhaustedError();
			}
			return {
				status: 0,
				body: { error: "service_binding_budget_exhausted" },
				budgetExhausted: true,
			};
		}

		const relPath = "/__internal/cloud-conv/config";
		const url = buildEdgeInternalUrl(
			this.env.PIKA_BASE_PATH,
			meta.uid,
			relPath,
			`?conversationId=${encodeURIComponent(meta.conversation_id)}`,
		);
		try {
			const headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "GET",
				relPath,
				nowMs: this.#now(),
			});
			const resp = await this.env.PIKA_EDGE.fetch(url, { method: "GET", headers, signal });
			const text = await resp.text().catch(() => "");
			let body: Record<string, unknown> | null = null;
			try {
				const parsed = JSON.parse(text) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					body = parsed as Record<string, unknown>;
				}
			} catch {
				// non-JSON response
			}
			if (
				resp.status === 200 &&
				body &&
				(body as unknown as EdgeConfigResponse).lifecycleState === "active" &&
				(body as { paused?: unknown }).paused !== true
			) {
				this.#configCache = {
					config: body as unknown as EdgeConfigResponse,
					fetchedAt: this.#now(),
					budget: effectiveBudget,
					lifecycleGen: this.#lifecycleGen,
				};
			} else {
				this.#invalidateConfigCache();
			}
			return { status: resp.status, body };
		} catch {
			this.#invalidateConfigCache();
			return { status: 0, body: null };
		}
	}

	async #fetchFreshConfigForRuntime(
		signal?: AbortSignal,
		throwOnBudgetExhausted = false,
		bypassCache = false,
	): Promise<EdgeConfigResponse | null> {
		const meta = await this.#readHostMeta();
		if (!meta || meta.sealed === 1 || meta.exec_paused === 1) {
			this.#invalidateConfigCache();
			return null;
		}
		const res = await this.#callEdgeConfig(meta, this.#currentServiceBindingBudget(), signal, {
			throwOnBudgetExhausted,
			bypassCache,
		});
		if (res.status === 410 && res.body) {
			this.#invalidateConfigCache();
			if (res.body.conversationId === meta.conversation_id && res.body.initNonce === meta.init_nonce) {
				this.ctx.waitUntil(this.#executePurge().catch(() => {}));
			}
			return null;
		}
		if (res.status !== 200 || !res.body) {
			this.#invalidateConfigCache();
			return null;
		}
		const cfg = res.body as unknown as EdgeConfigResponse;
		if (cfg.lifecycleState !== "active" || (cfg as { paused?: unknown }).paused === true) {
			this.#invalidateConfigCache();
			return null;
		}
		this.#directProviders = Array.isArray(cfg.directProviders) ? cfg.directProviders : [];
		return cfg;
	}

	async #convergeReleasedLocal(): Promise<void> {
		this.#invalidateConfigCache();
		if (this.#conversation) {
			try {
				await this.#conversation.commit(async (tx) => {
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					adm.sealed = true;
					adm.pausedTaskId = null;
				}, BACKGROUND_CONTEXT);
			} catch {
				// Best effort when already open
			}
		} else {
			try {
				const { conversation } = await this.#ensureOpen();
				await conversation.commit(async (tx) => {
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					adm.sealed = true;
					adm.pausedTaskId = null;
				}, BACKGROUND_CONTEXT);
			} catch {
				// Fall through to host_meta update even if Pi storage cannot be opened
			}
		}
		await this.#ensureDb().transaction(async (tx) => {
			await tx.run(
				`UPDATE host_meta
				 SET state = 'active',
				     sealed = 1,
				     released = 1,
				     init_check_at = NULL,
				     exec_paused = 0,
				     paused_task_id = NULL,
				     active_turn_bot_epoch = NULL,
				     meta_dirty = 0,
				     meta_retry_attempts = 0,
				     control_retry_attempts = 0,
				     config_sync_pending = 0,
				     budget_yield_pending = 0,
				     budget_yield_until = NULL,
				     pending_language_pending = 0,
				     pending_language = NULL,
				     pending_language_revision = NULL,
				     rejected_config_revision = NULL,
				     next_meta_retry_at = NULL,
				     next_archive_retry_at = NULL,
				     next_control_retry_at = NULL
				 WHERE singleton = 1`,
			);
		});
		await this.#readHostMeta();
		await this.#reconcileAlarm().catch(() => {});
	}

	async #resolveProviderCredential(providerId: string, signal?: AbortSignal): Promise<ResolvedProviderCredential> {
		const meta = await this.#readHostMeta();
		if (!meta) {
			throw new Error(PIKA_CONTROL_PLANE_UNAVAILABLE);
		}

		// Share execution-scoped ServiceBindingBudget & short-TTL config cache; throw distinct
		// ServiceBindingBudgetExhaustedError (NEVER PIKA_CONTROL_PLANE_UNAVAILABLE!) on budget exhaustion!
		const res = await this.#callEdgeConfig(meta, this.#currentServiceBindingBudget(), signal, {
			throwOnBudgetExhausted: true,
		});
		if (res.status === 401 || res.status === 404 || res.status === 503 || res.status === 0 || res.status >= 500) {
			throw new Error(PIKA_CONTROL_PLANE_UNAVAILABLE);
		}
		if (res.status === 410 && res.body) {
			if (res.body.conversationId === meta.conversation_id && res.body.initNonce === meta.init_nonce) {
				this.ctx.waitUntil(this.#executePurge().catch(() => {}));
			}
			throw new Error(PIKA_CONTROL_PLANE_UNAVAILABLE);
		}
		if (res.status !== 200 || !res.body) {
			this.#invalidateConfigCache();
			throw new Error(PIKA_CONTROL_PLANE_UNAVAILABLE);
		}

		const cfg = res.body as unknown as EdgeConfigResponse;
		this.#directProviders = Array.isArray(cfg.directProviders) ? cfg.directProviders : [];

		if (cfg.lifecycleState === "released") {
			await this.#convergeReleasedLocal();
			throw new Error("conversation_released");
		}

		if (cfg.lifecycleState === "sealed") {
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET sealed = 1,
					     meta_dirty = 0,
					     meta_retry_attempts = 0,
					     control_retry_attempts = 0,
					     config_sync_pending = 0,
					     rejected_config_revision = NULL,
					     next_meta_retry_at = NULL,
					     next_archive_retry_at = NULL,
					     next_control_retry_at = NULL
					 WHERE singleton = 1`,
				);
			});
			await this.#readHostMeta();
			await this.#reconcileAlarm().catch(() => {});
			throw new Error("conversation_sealed");
		}

		// P0 Finding #1 (`BotPauseFence.tla`): a paused/deleted Bot MUST NEVER obtain live LLM credentials!
		if (cfg.paused === true) {
			this.#invalidateConfigCache();
			if (typeof cfg.botEpoch === "number" && Number.isSafeInteger(cfg.botEpoch) && cfg.botEpoch > meta.conv_min_epoch) {
				await this.#ensureDb()
					.transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta SET conv_min_epoch = MAX(conv_min_epoch, ?) WHERE singleton = 1`,
							cfg.botEpoch!,
						);
					})
					.catch(() => {});
				await this.#readHostMeta().catch(() => {});
			}
			throw new ControlPlaneConfigUnavailableError("Bot is paused");
		}

		// Converge any previously dropped transient POST /__internal/config-sync (or archive epoch drift)
		const needsConverge =
			(cfg.configRevision > meta.applied_config_revision && cfg.configRevision !== meta.rejected_config_revision) ||
			(meta.config_sync_pending === 1 && cfg.configRevision !== meta.rejected_config_revision) ||
			cfg.archiveEpoch > meta.archive_epoch;
		if (needsConverge) {
			try {
				const converged = await this.#convergeFromConfig(cfg);
				if (!converged.ok) {
					await this.#reconcileAlarm().catch(() => {});
				}
			} catch (err) {
				this.#noteStorageError(err);
				await this.#reconcileAlarm().catch(() => {});
			}
		}

		if (providerId === "magpie") {
			if (!cfg.magpieCloud?.baseUrl || !cfg.magpieCloud?.apiKey) {
				throw new Error("magpie_cloud_unconfigured");
			}
			const trimmed = cfg.magpieCloud.baseUrl.replace(/\/+$/, "");
			const llmBaseUrl = trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
			return {
				baseUrl: llmBaseUrl,
				apiKey: cfg.magpieCloud.apiKey,
			};
		}

		// Stage 4 direct providers (`vault:cloud_providers`)
		const direct = cfg.directProviders?.find((p) => p.id === providerId);
		if (!direct || !direct.baseUrl || !direct.apiKey) {
			throw new Error(`cloud_provider_unconfigured:${providerId}`);
		}
		return {
			baseUrl: direct.baseUrl,
			apiKey: direct.apiKey,
			headers: direct.headers,
		};
	}

	async #recordControlPlanePause(reason: string): Promise<void> {
		if (this.#purged) return;
		this.#invalidateConfigCache();
		let pausedTaskId: number | null = null;
		if (this.#harness && this.#conversation) {
			try {
				const live = await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (live?.run?.taskId !== undefined) {
					pausedTaskId = Number(live.run.taskId);
				}
				await this.#conversation.commit(async (tx) => {
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					if (pausedTaskId !== null) {
						adm.pausedTaskId = pausedTaskId;
					}
				}, BACKGROUND_CONTEXT);
			} catch {
				// Best effort recording into PikaAdmissionDoc
			}
		}

		await this.#ensureDb().transaction(async (tx) => {
			const cur = await tx.get<HostMetaRow>(`SELECT control_retry_attempts FROM host_meta WHERE singleton = 1`);
			const attempts = cur?.control_retry_attempts ?? 0;
			const retryAt = this.#now() + computeBackoffMs(attempts);
			await tx.run(
				`UPDATE host_meta
				 SET exec_paused = 1,
				     pause_epoch = pause_epoch + 1,
				     paused_task_id = COALESCE(?, paused_task_id),
				     next_control_retry_at = ?,
				     control_retry_attempts = ?,
				     meta_dirty = 1,
				     meta_dirty_gen = meta_dirty_gen + 1,
				     last_error = ?
				 WHERE singleton = 1`,
				pausedTaskId,
				retryAt,
				attempts + 1,
				reason.slice(0, 256),
			);
		});
		await this.#readHostMeta();
		await this.#reconcileAlarm().catch(() => {});
	}

	async #syncMetaToEdge(budget: ServiceBindingBudget): Promise<void> {
		if (this.#purged) return;
		const meta = await this.#readHostMeta();
		if (!meta || meta.meta_dirty === 0) return;
		const now = this.#now();
		if (meta.next_meta_retry_at !== null && meta.next_meta_retry_at > now) return;
		if (!budget.tryConsume("general")) return;

		const capturedEpoch = meta.archive_epoch;
		const capturedDirtyGen = meta.meta_dirty_gen;
		const liveStatus = await this.#computeCloudStatus(meta);
		const nextMetaSeq = meta.meta_seq + 1;
		const relPath = `/__internal/cloud-conv/meta/${meta.conversation_id}`;
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);

		const payload: Record<string, unknown> = {
			archiveEpoch: capturedEpoch,
			metaSeq: nextMetaSeq,
			status: liveStatus,
			archiveState: meta.archive_state,
			lastError: meta.last_error,
			...this.#storageCapacity(),
		};
		if (meta.auto_name) {
			payload.autoName = meta.auto_name;
		}
		if (meta.last_turn_at !== null) {
			payload.lastTurnAt = meta.last_turn_at;
		}

		try {
			const headers = await signCloudConvHeaders(this.env, {
				dir: "c2e",
				uid: meta.uid,
				convId: meta.conversation_id,
				method: "POST",
				relPath,
				nowMs: now,
			});
			const resp = await this.env.PIKA_EDGE.fetch(url, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify(payload),
			});
			const respText = await resp.text().catch(() => "");
			let respBody: Record<string, unknown> | null = null;
			if (respText) {
				try {
					const parsed = JSON.parse(respText) as unknown;
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						respBody = parsed as Record<string, unknown>;
					}
				} catch {
					// non-JSON response
				}
			}

			if (resp.status === 410 && respBody) {
				if (respBody.conversationId === meta.conversation_id && respBody.initNonce === meta.init_nonce) {
					await this.#executePurge();
					return;
				}
			}

			if (resp.ok) {
				const serverMetaSeq =
					respBody && typeof respBody.metaSeq === "number" && Number.isSafeInteger(respBody.metaSeq) ? respBody.metaSeq : nextMetaSeq;
				const ignored = respBody?.ignored === true;
				const targetMetaSeq = Math.max(nextMetaSeq, serverMetaSeq);
				// P1-11 CAS: clear `meta_dirty`, `next_meta_retry_at`, and `meta_retry_attempts` ONLY
				// when BOTH `archive_epoch` AND `meta_dirty_gen` still match the sent snapshot!
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta
						 SET meta_seq = CASE WHEN archive_epoch = ? THEN MAX(meta_seq, ?) ELSE meta_seq END,
						     meta_dirty = CASE
						         WHEN archive_epoch = ? AND meta_dirty_gen = ? THEN ?
						         ELSE meta_dirty
						     END,
						     next_meta_retry_at = CASE
						         WHEN archive_epoch = ? AND meta_dirty_gen = ? THEN NULL
						         ELSE next_meta_retry_at
						     END,
						     meta_retry_attempts = CASE
						         WHEN archive_epoch = ? AND meta_dirty_gen = ? THEN 0
						         ELSE meta_retry_attempts
						     END
						 WHERE singleton = 1`,
						capturedEpoch,
						targetMetaSeq,
						capturedEpoch,
						capturedDirtyGen,
						ignored ? 1 : 0,
						capturedEpoch,
						capturedDirtyGen,
						capturedEpoch,
						capturedDirtyGen,
					);
				});
				await this.#readHostMeta();
				return;
			}

			if (resp.status === 409) {
				const errCode = extractApiErrorCode(respBody);
				if (errCode === "stale_archive_epoch") {
					const cfgRes = await this.#callEdgeConfig(meta, budget, undefined, { bypassCache: true });
					if (cfgRes.status === 410 && cfgRes.body) {
						if (cfgRes.body.conversationId === meta.conversation_id && cfgRes.body.initNonce === meta.init_nonce) {
							await this.#executePurge();
							return;
						}
					} else if (cfgRes.status === 200 && cfgRes.body) {
						await this.#convergeFromConfig(cfgRes.body as unknown as EdgeConfigResponse);
						return;
					}
				} else if (errCode === "conversation_sealed") {
					await this.#ensureDb().transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta
							 SET sealed = 1,
							     meta_dirty = 0,
							     meta_retry_attempts = 0,
							     next_meta_retry_at = NULL,
							     next_archive_retry_at = NULL
							 WHERE singleton = 1`,
						);
					});
					await this.#readHostMeta();
					return;
				}
			}
		} catch {
			// fall through to backoff
		}

		await this.#ensureDb().transaction(async (tx) => {
			const cur = await tx.get<HostMetaRow>(`SELECT meta_retry_attempts FROM host_meta WHERE singleton = 1`);
			const attempts = cur?.meta_retry_attempts ?? 0;
			await tx.run(
				`UPDATE host_meta
				 SET next_meta_retry_at = ?,
				     meta_retry_attempts = ?
				 WHERE singleton = 1`,
				this.#now() + computeBackoffMs(attempts),
				attempts + 1,
			);
		});
		await this.#readHostMeta();
	}

	async #computeCloudStatus(meta: HostMetaRow): Promise<CloudStatus> {
		if (meta.sealed === 1) return "idle";
		if (this.#harness) {
			try {
				const live = await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				const inbox = await this.#harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				return computeCloudStatusFromDocs({
					sealed: false,
					execPaused: meta.exec_paused === 1,
					live,
					inboxCount: inbox?.items.length ?? 0,
				});
			} catch {
				// fallback below
			}
		}
		return meta.exec_paused === 1 ? "paused" : "idle";
	}

	// -------------------------------------------------------------------------
	// Deadlock-free Archive Projector & Outbox Flusher

	async #kickProjectionOnly(gen: number): Promise<void> {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#runProjectionSerialized(gen);
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#reconcileAlarm().catch(() => {});
	}

	async #handleLiveTerminalTransition(gen: number, failureDetail: string | null): Promise<void> {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		// Astra P1-02: if a run ended in failure/abort leaving preserved user inputs in `pi.inbox`,
		// abort any in-flight non-blocking compaction so its summary write can NEVER drain those inputs!
		let nextActiveBotEpoch: number | null = null;
		let nextActiveTrigger: TriggerKind | null | undefined = undefined;
		let nextActiveTargetDoc: string | null | undefined = undefined;
		let nextActiveTargetRoom: string | null | undefined = undefined;
		let nextActiveHops: number | undefined = undefined;
		let nextActiveAdmissionId: string | null | undefined = undefined;
		let nextActiveAdmissionHops = -1;
		if (this.#harness) {
			try {
				const live = await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				const inbox = await this.#harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				const adm = await this.#harness.snapshot(PikaAdmissionDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (live?.run === undefined && live?.runFailure !== undefined && inbox?.items.some((i) => i.mode !== "write")) {
					for (const comp of live.compactions ?? []) {
						if (!comp.blocking) {
							await this.#harness.abortTask(comp.taskId, BACKGROUND_CONTEXT).catch(() => {});
						}
					}
				}
				// P1 Finding #7: preserve the active/next queued Bot submission's true botEpoch & context
				// instead of blindly wiping active_turn_bot_epoch while a subsequent run or queued item exists!
				const epochMap = adm?.submissionEpochs ?? {};
				const ctxMap = adm?.submissionContexts ?? {};
				const candidateIds: string[] = [];
				if (live?.run?.inputs && live.run.inputs.length > 0) {
					for (let i = live.run.inputs.length - 1; i >= 0; i--) {
						candidateIds.push(String(live.run.inputs[i]));
					}
				} else if (inbox?.items) {
					for (const item of inbox.items) {
						if (item.mode !== "write") {
							candidateIds.push(String(item.id));
							break;
						}
					}
				}
				for (const cid of candidateIds) {
					const ep = epochMap[cid];
					if (typeof ep === "number") {
						nextActiveBotEpoch = nextActiveBotEpoch === null ? ep : Math.max(nextActiveBotEpoch, ep);
					}
					const subCtx = ctxMap[cid];
					if (subCtx) {
						if (nextActiveBotEpoch === null && typeof subCtx.botEpoch === "number") {
							nextActiveBotEpoch = subCtx.botEpoch;
						}
						if (nextActiveTrigger === undefined) nextActiveTrigger = subCtx.triggerKind;
						if (nextActiveTargetDoc === undefined) nextActiveTargetDoc = subCtx.targetDocId;
						if (nextActiveTargetRoom === undefined) nextActiveTargetRoom = subCtx.targetRoom;
						if (
							typeof subCtx.hops === "number" &&
							Number.isSafeInteger(subCtx.hops) &&
							subCtx.hops >= 0
						) {
							nextActiveHops =
								nextActiveHops === undefined ? subCtx.hops : Math.max(nextActiveHops, subCtx.hops);
						}
						if (typeof subCtx.admissionId === "string" && subCtx.admissionId.trim().length > 0) {
							const rank =
								typeof subCtx.hops === "number" && Number.isSafeInteger(subCtx.hops) && subCtx.hops >= 0
									? subCtx.hops
									: 0;
							if (nextActiveAdmissionId === undefined || rank > nextActiveAdmissionHops) {
								nextActiveAdmissionId = subCtx.admissionId.trim();
								nextActiveAdmissionHops = rank;
							}
						} else if (nextActiveAdmissionId === undefined && subCtx.admissionId === null) {
							nextActiveAdmissionId = null;
						}
					}
				}
			} catch {
				// Best-effort abort; provider.ts shouldAbortCompactionPlacement also enforces fail-closed!
			}
		}
		await this.#ensureDb()
			.transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     active_turn_bot_epoch = CASE
					         WHEN exec_paused = 1 THEN COALESCE(?, active_turn_bot_epoch)
					         ELSE ?
					     END,
					     active_trigger_kind = CASE WHEN ? = 1 THEN ? ELSE active_trigger_kind END,
					     active_target_doc_id = CASE WHEN ? = 1 THEN ? ELSE active_target_doc_id END,
					     active_target_room = CASE WHEN ? = 1 THEN ? ELSE active_target_room END,
					     active_turn_hops = CASE WHEN ? = 1 THEN ? ELSE active_turn_hops END,
					     active_admission_id = CASE WHEN ? = 1 THEN ? ELSE active_admission_id END,
					     last_error = CASE
					         WHEN ? IS NOT NULL THEN ?
					         WHEN exec_paused = 1 THEN last_error
					         ELSE NULL
					     END
					 WHERE singleton = 1 AND sealed = 0`,
					nextActiveBotEpoch,
					nextActiveBotEpoch,
					nextActiveTrigger !== undefined ? 1 : 0,
					nextActiveTrigger ?? null,
					nextActiveTargetDoc !== undefined ? 1 : 0,
					nextActiveTargetDoc ?? null,
					nextActiveTargetRoom !== undefined ? 1 : 0,
					nextActiveTargetRoom ?? null,
					nextActiveHops !== undefined ? 1 : 0,
					nextActiveHops ?? 0,
					nextActiveAdmissionId !== undefined ? 1 : 0,
					nextActiveAdmissionId ?? null,
					failureDetail,
					failureDetail ? failureDetail.slice(0, 256) : null,
				);
			})
			.catch(() => {});
		await this.#readHostMeta().catch(() => {});
		if (this.#purged || this.#lifecycleGen !== gen) return;
		// RFC-016 §3.3: settle the just-finished Bot turn's spend into `PikaDO`'s append-only
		// ledger (idempotent by cumulative-tokens source key) before projecting meta.
		const settledMeta = await this.#readHostMeta().catch(() => null);
		if (settledMeta && settledMeta.owner_kind !== "human" && settledMeta.bot_id) {
			await this.#recordBotTurnUsage(settledMeta).catch(() => {});
		}
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#flushPendingLanguageIfReady(gen).catch(() => {});
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#flushPendingApprovalResultDeliveries().catch(() => {});
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#kickProjectionAndFlush(gen);
	}

	async #kickProjectionAndFlush(gen: number): Promise<void> {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		const budget = this.#currentServiceBindingBudget();
		let projectionError: unknown;
		try {
			await this.#runProjectionSerialized(gen);
		} catch (err) {
			// A failed projection (such as a failed history GET) must not skip this kick's flush and meta sync.
			projectionError = err;
		}
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#runFlushSerialized(gen, budget);
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#syncMetaToEdge(budget);
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#reconcileAlarm().catch(() => {});
		if (projectionError !== undefined) throw projectionError;
	}

	async #runProjectionSerialized(gen: number): Promise<void> {
		if (this.#projectInFlight) {
			await this.#projectInFlight;
			return;
		}
		this.#projectInFlight = this.#projectCommittedEntries(gen).finally(() => {
			this.#projectInFlight = undefined;
		});
		await this.#projectInFlight;
	}

	async #runFlushSerialized(gen: number, budget: ServiceBindingBudget): Promise<void> {
		if (this.#flushOp) {
			await this.#flushOp;
			return;
		}
		let purgeConfirmed: PurgeConfirmedIdentity | undefined;
		const flushInFlight = (async () => {
			if (this.#purged || this.#lifecycleGen !== gen) return;
			const db = this.#ensureDb();
			const res = await flushArchiveOutbox({
				env: this.env,
				db,
				budget,
				now: () => this.#now(),
				isPurged: () => this.#purged || this.#lifecycleGen !== gen,
				fetchConfig: async () => {
					const m = await this.#readHostMeta();
					if (!m) return { status: 404, body: null };
					return this.#callEdgeConfig(m, budget, undefined, { bypassCache: true });
				},
				onConfigConverge: async (cfgObj) => {
					await this.#convergeFromConfig(cfgObj as unknown as EdgeConfigResponse);
				},
			});
			purgeConfirmed = res.purgeConfirmed;
		})().finally(() => {
			if (this.#flushInFlight === flushInFlight) this.#flushInFlight = undefined;
		});
		this.#flushInFlight = flushInFlight;
		let op!: Promise<void>;
		op = (async () => {
			await flushInFlight;
			// Execute purge AFTER `#flushInFlight` settles so `#executePurge()` NEVER self-waits on `#flushInFlight` (Astra P2-03)!
			if (purgeConfirmed && !this.#purged && this.#lifecycleGen === gen) {
				await this.#executePurge();
			}
		})().finally(() => {
			if (this.#flushOp === op) this.#flushOp = undefined;
		});
		this.#flushOp = op;
		await op;
	}

	/**
	 * Deadlock-free archive projector (RFC-010 §4.2.3):
	 * - Skips immediately if `sealed === 1`
	 * - Uses size-first SQLite page selection (`<= 4` entries and `<= 2 MiB`, always `>= 1` entry) OUTSIDE `db.transaction`
	 * - Commits atomically verifying `(archive_epoch, projected_entry_id, flush_gen, sealed == 0)` and `outbox_bytes + delta <= 64 MiB`!
	 */
	async #projectCommittedEntries(gen: number): Promise<void> {
		try {
			await this.#projectCommittedEntriesInner(gen);
		} catch (err) {
			const message = (err instanceof Error ? err.message : String(err)).slice(0, 256);
			console.warn(`archive repair projector failed: ${message}`);
			// A failed or late GET waits for R2 and does not count towards the 8 failures that end a repair.
			if (!(err instanceof HistoryUnavailableError && err.transient)) {
				await this.#ensureDb()
					.transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta
							 SET repair_target_project_failures = repair_target_project_failures + 1,
							     last_error = ?
							 WHERE singleton = 1
							   AND repair_target_entry_id IS NOT NULL
							   AND repair_target_offset IS NULL`,
							message,
						);
					})
					.catch(() => {});
			}
			throw err;
		}
	}

	async #projectCommittedEntriesInner(gen: number): Promise<void> {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		const meta = await this.#readHostMeta();
		if (!meta || meta.sealed === 1 || meta.archive_state === "desynced") {
			this.#hasUnprojectedHint = false;
			return;
		}
		if (meta.projection_blocked_until_ack === 1) {
			return;
		}
		const db = this.#ensureDb();

		// Flush any synchronously observed commit timestamps first
		if (this.#pendingObservedTimes.size > 0) {
			const batch = [...this.#pendingObservedTimes.entries()];
			this.#pendingObservedTimes.clear();
			await db.transaction(async (tx) => {
				for (const [entryId, observedMs] of batch) {
					await tx.run(`INSERT OR IGNORE INTO host_entry_times (entry_id, observed_at_ms) VALUES (?, ?)`, entryId, observedMs);
				}
			});
		}

		const wm = await db.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
		if (!wm || wm.outbox_bytes >= MAX_OUTBOX_BYTES) return;
		const remainingOutboxBytes = Math.max(1, MAX_OUTBOX_BYTES - wm.outbox_bytes);

		const capturedSessionId = meta.session_id;
		const capturedEpoch = meta.archive_epoch;
		const capturedCursor = meta.projected_entry_id;
		const capturedFlushGen = meta.flush_gen;

		const tbl = await db.get<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`);
		if (!tbl) {
			this.#hasUnprojectedHint = false;
			return;
		}
		const history = this.#historyReaderFor(meta);

		try {
			// One reader call OUTSIDE db.transaction; its backoff is set by the catch below.
			const page = await history.page({
				after: capturedCursor,
				limit: 4,
				maxBytes: Math.min(MAX_PROJECTOR_SLICE_BYTES, remainingOutboxBytes),
			});
			if (page.entries.length === 0) {
				this.#hasUnprojectedHint = false;
				return;
			}
			if (this.#purged || this.#lifecycleGen !== gen) return;
			const entries = page.entries;

			// Load existing `host_entry_times` for these entries (chunked <= 90 bind params)
			const entryIds = entries.map((e) => Number(e.id));
			const timeRows: Array<{ entry_id: number; observed_at_ms: number; timing_json: string | null }> = [];
			for (const idChunk of chunkArray(entryIds, MAX_SQLITE_BIND_PARAMS)) {
				const ph = idChunk.map(() => "?").join(", ");
				const part = await db.all<{ entry_id: number; observed_at_ms: number; timing_json: string | null }>(
					`SELECT entry_id, observed_at_ms, timing_json FROM host_entry_times WHERE entry_id IN (${ph})`,
					...idChunk,
				);
				timeRows.push(...part);
			}
			const timeMap = new Map(timeRows.map((r) => [Number(r.entry_id), r]));

			const headerTsMs = Date.parse(meta.header_timestamp) || 0;
			const state: ProjectorState = {
				lastProjectedPikaId: meta.last_projected_pika_id,
				lastSnapshotHash: meta.last_snapshot_hash,
				foldedSystem: parseFoldedSystem(meta.folded_system_json),
				resetAfterCompaction: meta.reset_system_after_compaction === 1,
			};

			const linesToInsert: Array<{ lineUtf8: string; wireBytes: number }> = [];
			const observedToUpsert: Array<{ entryId: number; observedAtMs: number }> = [];

			// Emit Line 0 + Line 1 session header if starting fresh stream
			if (capturedCursor === 0 && wm.next_byte_offset === 0) {
				const headerLines = buildSessionHeaderLines(capturedSessionId, meta.header_timestamp);
				for (const hl of headerLines) {
					linesToInsert.push({ lineUtf8: hl.lineUtf8, wireBytes: hl.wireBytes });
					if (hl.pikaEntryId !== null) state.lastProjectedPikaId = hl.pikaEntryId;
				}
			}

			let highestProjectedId = capturedCursor;
			let latestTurnAt: number | null = null;
			let derivedAutoName: string | null = null;
			for (const entry of entries) {
				const eid = Number(entry.id);
				const tRow = timeMap.get(eid);
				const fallbackObserved =
					tRow?.observed_at_ms ??
					(typeof (entry.model?.[0] as { timestamp?: unknown } | undefined)?.timestamp === "number"
						? (entry.model![0] as { timestamp: number }).timestamp
						: headerTsMs);
				if (!tRow) {
					observedToUpsert.push({ entryId: eid, observedAtMs: fallbackObserved });
				}
				if (entry.kind === "pi.user" || entry.kind === "pi.assistant") {
					latestTurnAt = latestTurnAt === null ? fallbackObserved : Math.max(latestTurnAt, fallbackObserved);
				}
				if (entry.kind === "pi.user" && !meta.auto_name && !derivedAutoName) {
					derivedAutoName = deriveAutoNameFromUserContent((entry.model?.[0] as { content?: unknown } | undefined)?.content);
				}
				const projected = await projectEntryRecord(entry, state, {
					observedAtMs: fallbackObserved,
					timingJson: tRow?.timing_json ?? null,
					headerTimestampMs: headerTsMs,
					defaultProvider: meta.provider ?? "magpie",
				});
				for (const pl of projected) {
					linesToInsert.push({ lineUtf8: pl.lineUtf8, wireBytes: pl.wireBytes });
				}
				highestProjectedId = Math.max(highestProjectedId, eid);
			}

			if (this.#purged || this.#lifecycleGen !== gen) return;

			const deltaBytes = linesToInsert.reduce((sum, l) => sum + l.wireBytes, 0);

			const txOutcome = await db.transaction(async (tx): Promise<"projected" | "blocked_capacity" | "stale"> => {
				const curMeta = await tx.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`);
				const curWm = await tx.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
				if (!curMeta || !curWm) return "stale";
				if (
					curMeta.sealed !== 0 ||
					curMeta.session_id !== capturedSessionId ||
					curMeta.archive_epoch !== capturedEpoch ||
					curMeta.projected_entry_id !== capturedCursor ||
					curMeta.flush_gen !== capturedFlushGen
				) {
					return "stale";
				}
				// P1-12: when outbox cannot fit the next projected entry, latch `projection_blocked_until_ack = 1`
				// so `#reconcileAlarm` stops arming `t_projection` at +1 s (eliminating 1 Hz near-full spin!).
				if (curWm.outbox_bytes + deltaBytes > MAX_OUTBOX_BYTES) {
					await tx.run(`UPDATE host_meta SET projection_blocked_until_ack = 1 WHERE singleton = 1`);
					return "blocked_capacity";
				}

				for (const obs of observedToUpsert) {
					await tx.run(`INSERT OR IGNORE INTO host_entry_times (entry_id, observed_at_ms) VALUES (?, ?)`, obs.entryId, obs.observedAtMs);
				}

				let cursorOff = curWm.next_byte_offset;
				for (const line of linesToInsert) {
					await tx.run(
						`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (?, ?, ?)`,
						cursorOff,
						line.wireBytes,
						line.lineUtf8,
					);
					cursorOff += line.wireBytes;
				}

				const newOutboxBytes = curWm.outbox_bytes + deltaBytes;
				await tx.run(
					`UPDATE host_archive_watermarks SET next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
					cursorOff,
					newOutboxBytes,
				);

				await tx.run(
					`UPDATE host_meta
					 SET projected_entry_id = ?,
					     last_projected_pika_id = ?,
					     last_snapshot_hash = ?,
					     folded_system_json = ?,
					     reset_system_after_compaction = ?,
					     auto_name = COALESCE(auto_name, ?),
					     last_turn_at = CASE WHEN ? IS NOT NULL THEN MAX(COALESCE(last_turn_at, 0), ?) ELSE last_turn_at END,
					     meta_dirty = CASE WHEN ? IS NOT NULL THEN 1 ELSE meta_dirty END,
					     meta_dirty_gen = CASE WHEN ? IS NOT NULL THEN meta_dirty_gen + 1 ELSE meta_dirty_gen END,
					     archive_state = CASE WHEN archive_state = 'ok' AND ? > 0 THEN 'pending' ELSE archive_state END,
					     repair_target_offset = CASE
					         WHEN repair_target_offset IS NULL
					              AND repair_target_entry_id IS NOT NULL
					              AND repair_target_epoch = archive_epoch
					              AND repair_target_flush_gen = flush_gen
					              AND ? >= repair_target_entry_id
					         THEN ?
					         ELSE repair_target_offset
					     END,
					     repair_target_project_failures = 0
					 WHERE singleton = 1`,
					highestProjectedId,
					state.lastProjectedPikaId,
					state.lastSnapshotHash,
					JSON.stringify(state.foldedSystem),
					state.resetAfterCompaction ? 1 : 0,
					derivedAutoName,
					latestTurnAt,
					latestTurnAt,
					latestTurnAt,
					latestTurnAt,
					newOutboxBytes,
					highestProjectedId,
					cursorOff,
				);
				return "projected";
			});

			this.#projectionFailures = 0;
			this.#projectionBackoffAt = null;
			this.#hasUnprojectedHint = txOutcome === "projected" ? page.hasMore : false;
			await this.#readHostMeta();
		} catch (err) {
			this.#noteStorageError(err);
			this.#projectionFailures++;
			this.#projectionBackoffAt = this.#now() + computeBackoffMs(this.#projectionFailures - 1);
			throw err;
		}
	}

	async #convergeFromConfig(cfg: EdgeConfigResponse): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
		return this.#serializeConfig(() => this.#convergeFromConfigUnlocked(cfg));
	}

	async #convergeFromConfigUnlocked(
		cfg: EdgeConfigResponse,
	): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
		const meta = await this.#readHostMeta();
		if (!meta) return { ok: true };

		if (cfg.lifecycleState === "released") {
			await this.#convergeReleasedLocal();
			return { ok: true };
		}

		if (cfg.lifecycleState === "sealed") {
			this.#invalidateConfigCache();
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET sealed = 1,
					     meta_dirty = 0,
					     meta_retry_attempts = 0,
					     control_retry_attempts = 0,
					     config_sync_pending = 0,
					     budget_yield_pending = 0,
					     budget_yield_until = NULL,
					     pending_language_pending = 0,
					     pending_language = NULL,
					     pending_language_revision = NULL,
					     rejected_config_revision = NULL,
					     next_meta_retry_at = NULL,
					     next_archive_retry_at = NULL,
					     next_control_retry_at = NULL
					 WHERE singleton = 1`,
				);
			});
			await this.#readHostMeta();
			return { ok: true };
		}

		if (cfg.archiveEpoch > meta.archive_epoch && cfg.sessionId) {
			const repRes = await this.#ensureArchiveRepairAppliedLocal(cfg.sessionId, cfg.archiveEpoch);
			if (!repRes.ok) {
				return repRes;
			}
		}

		const refreshed = await this.#readHostMeta();
		if (!refreshed) return { ok: true };

		// Skip retrying a config revision that was already deterministically rejected (4xx)
		if (refreshed.rejected_config_revision !== null && cfg.configRevision === refreshed.rejected_config_revision) {
			if (refreshed.config_sync_pending === 1) {
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta
						 SET config_sync_pending = 0,
						     next_control_retry_at = CASE WHEN exec_paused = 1 THEN next_control_retry_at ELSE NULL END,
						     control_retry_attempts = CASE WHEN exec_paused = 1 THEN control_retry_attempts ELSE 0 END
						 WHERE singleton = 1`,
					);
				});
				await this.#readHostMeta();
			}
			return { ok: true };
		}

		if (cfg.configRevision > refreshed.applied_config_revision || refreshed.config_sync_pending === 1) {
			const syncRes = await this.#applyConfigSyncUnlocked({
				configRevision: cfg.configRevision,
				dataAccessMode: cfg.dataAccessMode,
				provider: cfg.provider,
				model: cfg.model,
				thinking: cfg.thinking,
				serviceTier: cfg.serviceTier,
				language: cfg.language,
				tools: cfg.tools,
				modelMeta: cfg.modelMeta,
				soulMd: cfg.soulMd,
				toolEffects: cfg.toolEffects,
				allowedMemoryScopes: cfg.allowedMemoryScopes,
			});
			if (!syncRes.ok) {
				await this.#ensureDb().transaction(async (tx) => {
					const cur = await tx.get<HostMetaRow>(`SELECT control_retry_attempts FROM host_meta WHERE singleton = 1`);
					const attempts = cur?.control_retry_attempts ?? 0;
					const retryable = syncRes.status >= 500;
					if (retryable) {
						await tx.run(
							`UPDATE host_meta
							 SET config_sync_pending = 1,
							     next_control_retry_at = ?,
							     control_retry_attempts = ?,
							     meta_dirty = 1,
							     meta_dirty_gen = meta_dirty_gen + 1,
							     last_error = ?
							 WHERE singleton = 1`,
							this.#now() + computeBackoffMs(attempts),
							attempts + 1,
							`${syncRes.code}:${syncRes.message}`.slice(0, 256),
						);
					} else {
						// Non-retryable 4xx config rejection: clear config_sync_pending and record
						// rejected_config_revision so the same revision is not retried in a loop,
						// while NEVER wiping next_control_retry_at / control_retry_attempts if exec_paused = 1.
						const rejectedRev = syncRes.status !== 404 && syncRes.code !== "conversation_sealed" ? cfg.configRevision : null;
						await tx.run(
							`UPDATE host_meta
							 SET config_sync_pending = 0,
							     rejected_config_revision = COALESCE(?, rejected_config_revision),
							     next_control_retry_at = CASE WHEN exec_paused = 1 THEN next_control_retry_at ELSE NULL END,
							     control_retry_attempts = CASE WHEN exec_paused = 1 THEN control_retry_attempts ELSE 0 END,
							     meta_dirty = 1,
							     meta_dirty_gen = meta_dirty_gen + 1,
							     last_error = ?
							 WHERE singleton = 1`,
							rejectedRev,
							`${syncRes.code}:${syncRes.message}`.slice(0, 256),
						);
					}
				});
				await this.#readHostMeta();
				return syncRes;
			}
		}
		return { ok: true };
	}

	// -------------------------------------------------------------------------
	// Alarm Handler (RFC-010 §4.2.2 items 3 & 4)

	override async alarm(): Promise<void> {
		if (this.#purged) return;
		const gen = this.#lifecycleGen;
		const meta = await this.#readHostMeta();
		if (!meta) return; // Never initialized or already purged -> zero writes!

		this.#inAlarmHandler = true;
		const budget = this.#beginExecutionBudget(true);
		this.#invalidateConfigCache();
		try {
			// Arm recovery alarm BEFORE harness.resume() — RETHROWING if setAlarm fails!
			await this.#armEarliest(this.#now() + 60_000);

			try {
				await this.#ensureHostSchemaColumns();
				await this.#ensureColdApprovalRecoveryChecked();

				// 1. Converge `initializing` state against control plane
				if (meta.state === "initializing") {
					const cfgRes = await this.#callEdgeConfig(meta, budget, undefined, { bypassCache: true });
					if (cfgRes.status === 410 && cfgRes.body) {
						if (cfgRes.body.conversationId === meta.conversation_id && cfgRes.body.initNonce === meta.init_nonce) {
							await this.#executePurge();
							return;
						}
					} else if (cfgRes.status === 200 && cfgRes.body) {
						const cfg = cfgRes.body as unknown as EdgeConfigResponse;
						if (cfg.lifecycleState === "active") {
							await this.#ensureDb().transaction(async (tx) => {
								await tx.run(`UPDATE host_meta SET state = 'active', init_check_at = NULL, control_retry_attempts = 0 WHERE singleton = 1`);
							});
						} else if (cfg.lifecycleState === "released") {
							await this.#convergeReleasedLocal();
						} else if (cfg.lifecycleState === "sealed") {
							await this.#ensureDb().transaction(async (tx) => {
								await tx.run(
									`UPDATE host_meta SET state = 'active', sealed = 1, init_check_at = NULL, control_retry_attempts = 0 WHERE singleton = 1`,
								);
							});
						} else {
							await this.#ensureDb().transaction(async (tx) => {
								const cur = await tx.get<HostMetaRow>(`SELECT control_retry_attempts FROM host_meta WHERE singleton = 1`);
								const attempts = cur?.control_retry_attempts ?? 0;
								await tx.run(
									`UPDATE host_meta SET init_check_at = ?, control_retry_attempts = ? WHERE singleton = 1`,
									this.#now() + computeBackoffMs(attempts),
									attempts + 1,
								);
							});
						}
					} else {
						await this.#ensureDb().transaction(async (tx) => {
							const cur = await tx.get<HostMetaRow>(`SELECT control_retry_attempts FROM host_meta WHERE singleton = 1`);
							const attempts = cur?.control_retry_attempts ?? 0;
							await tx.run(
								`UPDATE host_meta SET init_check_at = ?, control_retry_attempts = ? WHERE singleton = 1`,
								this.#now() + computeBackoffMs(attempts),
								attempts + 1,
							);
						});
					}
				}

				if (this.#purged || this.#lifecycleGen !== gen) return;
				const refreshed = await this.#readHostMeta();
				if (!refreshed) return;

				// 2. Control-plane pause recovery via atomic-eligibility `continue` + unconditional `pause_epoch` CAS!
				if (refreshed.sealed === 0 && refreshed.released === 0 && refreshed.exec_paused === 1) {
					const cfgRes = await this.#callEdgeConfig(refreshed, budget, undefined, { bypassCache: true });
					if (cfgRes.status === 410 && cfgRes.body) {
						if (cfgRes.body.conversationId === refreshed.conversation_id && cfgRes.body.initNonce === refreshed.init_nonce) {
							await this.#executePurge();
							return;
						}
					} else if (cfgRes.status === 200 && cfgRes.body) {
						const cfg = cfgRes.body as unknown as EdgeConfigResponse;
						if (cfg.lifecycleState === "released") {
							await this.#convergeReleasedLocal();
						} else if (cfg.paused === true) {
							// P0 Finding #1 (`BotPauseFence.tla`): NEVER auto-resume while Bot is paused/deleted!
							this.#invalidateConfigCache();
							await this.#ensureDb().transaction(async (tx) => {
								const cur = await tx.get<HostMetaRow>(`SELECT control_retry_attempts, conv_min_epoch FROM host_meta WHERE singleton = 1`);
								const attempts = cur?.control_retry_attempts ?? 0;
								const nextMinEpoch =
									typeof cfg.botEpoch === "number" && Number.isSafeInteger(cfg.botEpoch) && cfg.botEpoch > (cur?.conv_min_epoch ?? 1)
										? cfg.botEpoch
										: (cur?.conv_min_epoch ?? 1);
								await tx.run(
									`UPDATE host_meta
									 SET conv_min_epoch = MAX(conv_min_epoch, ?),
									     next_control_retry_at = ?,
									     control_retry_attempts = ?
									 WHERE singleton = 1`,
									nextMinEpoch,
									this.#now() + computeBackoffMs(attempts),
									attempts + 1,
								);
							});
							await this.#readHostMeta();
						} else {
							const capturedPauseEpoch = refreshed.pause_epoch;
							const converged = await this.#convergeFromConfig(cfg);
							const postConverge = await this.#readHostMeta();
							const nonRetryableConfigRejection =
								!converged.ok && converged.status >= 400 && converged.status < 500 && converged.code !== "conversation_sealed";
							// Non-retryable 4xx config rejections record rejected_config_revision and must NOT
							// wedge exec_paused recovery; resume on the currently applied valid model instead.
							if (
								postConverge &&
								postConverge.sealed === 0 &&
								postConverge.released === 0 &&
								(converged.ok || nonRetryableConfigRejection)
							) {
								const turnCtx = await this.#resolveActiveTurnContext(postConverge);
								const staleBotPauseRecovery =
									postConverge.owner_kind !== "human" &&
									postConverge.active_turn_bot_epoch !== null &&
									turnCtx.botEpoch < postConverge.conv_min_epoch;
								if (!staleBotPauseRecovery) {
									const { harness, conversation } = await this.#ensureOpen();
									await this.#withPreAdmitAlarm(60_000, async () => {
										const res = await admitPauseRecoveryContinue(conversation, capturedPauseEpoch, BACKGROUND_CONTEXT);
										if (res.resumed) {
											harness.resume();
										}
									});
								}

								// UNCONDITIONALLY execute pause_epoch CAS after atomic commit!
								await this.#ensureDb().transaction(async (tx) => {
									await tx.run(
										`UPDATE host_meta
										 SET exec_paused = 0,
										     paused_task_id = NULL,
										     next_control_retry_at = NULL,
										     control_retry_attempts = 0,
										     meta_dirty = 1,
										     meta_dirty_gen = meta_dirty_gen + 1
										 WHERE singleton = 1 AND pause_epoch = ?`,
										capturedPauseEpoch,
									);
								});
							}
						}
					} else {
						// Still unavailable -> exponential backoff control retry (`5s -> 300s`)
						await this.#ensureDb().transaction(async (tx) => {
							const cur = await tx.get<HostMetaRow>(`SELECT control_retry_attempts FROM host_meta WHERE singleton = 1`);
							const attempts = cur?.control_retry_attempts ?? 0;
							await tx.run(
								`UPDATE host_meta SET next_control_retry_at = ?, control_retry_attempts = ? WHERE singleton = 1`,
								this.#now() + computeBackoffMs(attempts),
								attempts + 1,
							);
						});
					}
				} else if (refreshed.sealed === 0 && refreshed.config_sync_pending === 1) {
					// 2b. Retry pending config sync convergence (P1-02)
					const cfgRes = await this.#callEdgeConfig(refreshed, budget, undefined, { bypassCache: true });
					if (cfgRes.status === 410 && cfgRes.body) {
						if (cfgRes.body.conversationId === refreshed.conversation_id && cfgRes.body.initNonce === refreshed.init_nonce) {
							await this.#executePurge();
							return;
						}
					} else if (cfgRes.status === 200 && cfgRes.body) {
						await this.#convergeFromConfig(cfgRes.body as unknown as EdgeConfigResponse);
					} else {
						await this.#ensureDb().transaction(async (tx) => {
							const cur = await tx.get<HostMetaRow>(`SELECT control_retry_attempts FROM host_meta WHERE singleton = 1`);
							const attempts = cur?.control_retry_attempts ?? 0;
							await tx.run(
								`UPDATE host_meta SET next_control_retry_at = ?, control_retry_attempts = ? WHERE singleton = 1`,
								this.#now() + computeBackoffMs(attempts),
								attempts + 1,
							);
						});
					}
				}

				if (this.#purged || this.#lifecycleGen !== gen) return;

				// 3. Resume Pi durable tasks if not sealed, not released, and not paused — isolated in its own try/catch so
				// a transient Pi open error NEVER prevents Step 4 outbox flushing (Opus P2-2 + Astra P1-03)!
				let budgetYieldResumed = false;
				const currentMeta = await this.#readHostMeta();
				if (currentMeta && currentMeta.sealed === 0 && currentMeta.released === 0 && currentMeta.exec_paused === 0) {
					try {
						const { harness } = await this.#ensureOpen(true);
						if (currentMeta.budget_yield_pending === 1) {
							budgetYieldResumed = true;
							await this.#ensureDb().transaction(async (tx) => {
								await tx.run(`UPDATE host_meta SET budget_yield_pending = 0, budget_yield_until = NULL WHERE singleton = 1`);
							});
							await this.#readHostMeta();
							// Wake any parked tool / afterTools BudgetYieldTask sleeping on BudgetYieldSignal
							// immediately with this fresh 24-call alarm budget!
							const inspection = await harness.inspect(BACKGROUND_CONTEXT);
							for (const taskInfo of inspection.tasks) {
								const st = taskInfo.record.state;
								if (st.status !== "sleeping" || !Array.isArray(st.signals)) continue;
								for (const sig of st.signals) {
									if (sig.signal === BUDGET_YIELD_SIGNAL_NAME) {
										await harness
											.signal(taskInfo.record.id, BudgetYieldSignal, sig.key, { resumedAt: this.#now() }, BACKGROUND_CONTEXT)
											.catch(() => {});
									}
								}
							}
						}
						if (currentMeta.pending_language_pending === 1) {
							await this.#flushPendingLanguageIfReady(gen).catch(() => {});
						}
						this.#piWake = harness.wake();
						if (this.#piWake.active || (this.#piWake.at !== undefined && this.#piWake.at <= this.#now()) || budgetYieldResumed) {
							harness.resume();
						}
					} catch (openErr) {
						this.#noteStorageError(openErr);
						// Continue to Step 4 so outbox/meta still drain when SQLite is readable!
					}
				}

				// 4. Project committed entries & flush archive outbox & sync meta.
				// When an active budget-yielded multi-turn run just resumed with fresh budget, keep the
				// fresh SB calls available for the active tool run (end-of-run commit flushes coalesced batch!).
				if (
					!this.#purged &&
					this.#lifecycleGen === gen &&
					this.#permanentOpenError === undefined &&
					(this.#projectionBackoffAt === null || this.#now() >= this.#projectionBackoffAt)
				) {
					await this.#runProjectionSerialized(gen).catch((e) => {
						this.#noteStorageError(e);
					});
				}
				// 4b. Copy old history when the history pass is due.
				if (
					!this.#purged &&
					this.#lifecycleGen === gen &&
					!this.#historyHalted &&
					this.#historyNextAt !== null &&
					this.#now() >= this.#historyNextAt
				) {
					this.#kickHistory(gen);
				}
				// 5. Reconcile single-owner host_approvals (open expiry/cutoff, cold-reload exec_recovery),
				// emit held Pause cutoff ACK once zero executing approvals remain, and sync dirty projections!
				if (!this.#purged && this.#lifecycleGen === gen) {
					const approvalMeta = await this.#readHostMeta();
					if (approvalMeta) {
						await reconcileApprovalsOnAlarm({
							db: this.#ensureDb(),
							meta: approvalMeta,
							nowMs: this.#now(),
							checkBotPaused: async () => {
								if (approvalMeta.exec_paused === 1 || approvalMeta.pending_cutoff_ack_epoch !== null) {
									return true;
								}
								const cfgRes = await this.#callEdgeConfig(approvalMeta, budget, undefined, { bypassCache: true });
								if (cfgRes.status === 200 && cfgRes.body) {
									return (cfgRes.body as { paused?: unknown }).paused === true;
								}
								// Fail closed on unreachable config during safe recovery check: do not re-run!
								return true;
							},
							executeSafeReconcile: async (row) => {
								if (!isDestinationTool(row.tool_name)) {
									return this.#executeApprovedFrozenTool(row);
								}
								const cfg = await this.#fetchFreshConfigForRuntime(undefined, false, true);
								const stored = parseDestinationRecord(row.destination_json);
								if (!cfg || !stored) throw new Error("destination_changed_after_attempt");
								const resolved = await resolveApprovalDestination({
									env: this.env,
									config: destinationConfigFrom(cfg),
									toolName: row.tool_name,
									args: this.#parseApprovalArgs(row),
								});
								if (!resolved.ok || !sameDestination(stored, resolved.record)) {
									throw new Error("destination_changed_after_attempt");
								}
								return this.#executeApprovedFrozenTool(row, resolved.target);
							},
							onApprovalSettled: async (row) => {
								await this.#enqueueApprovalResultAdmission(row);
							},
						}).catch(() => {});
						await this.#flushPendingApprovalResultDeliveries().catch(() => {});
						await this.#tryEmitPendingPauseCutoffAck(budget).catch(() => {});
						await this.#syncApprovalsToEdge(budget).catch(() => {});
					}
					// Astra P1-5: reconcile unrecorded UsageDoc spend and retry undelivered durable
					// Bot usage deltas until ACK on every alarm.
					const budgetMeta = await this.#readHostMeta().catch(() => null);
					if (budgetMeta && budgetMeta.owner_kind !== "human" && budgetMeta.bot_id) {
						await this.#flushBotBudgetAccounting(budgetMeta).catch(() => {});
					}
				}
				const wm = await this.#ensureDb()
					.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`)
					.catch(() => undefined);
				const outboxAtCap = (wm?.outbox_bytes ?? 0) >= MAX_OUTBOX_BYTES;
				const deferForActiveRun = budgetYieldResumed && this.#isRunActive && !outboxAtCap;
				if (!deferForActiveRun) {
					if (!this.#purged && this.#lifecycleGen === gen) {
						await this.#runFlushSerialized(gen, budget);
					}
					if (!this.#purged && this.#lifecycleGen === gen) {
						await this.#syncMetaToEdge(budget);
					}
				}
			} catch (err) {
				this.#noteStorageError(err);
				// Business errors are persisted into host_meta / pi.live; always reconcile alarm in finally!
			}
		} finally {
			this.#inAlarmHandler = false;
			this.#endExecutionBudget();
			if (!this.#purged) {
				// Propagate any setAlarm() failure so Cloudflare retries alarm!
				await this.#reconcileAlarm();
			}
		}
	}

	// -------------------------------------------------------------------------
	// HTTP Dispatch inside ConversationDO

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname.replace(/\/+$/, "") || "/";
		const method = request.method.toUpperCase();

		this.#beginExecutionBudget(false);
		try {
			if (path === "/__internal/init" && method === "POST") {
				return await this.#handleInit(request);
			}
			if (path === "/__internal/purge" && method === "POST") {
				return await this.#handlePurge();
			}
			if (path === "/__internal/seal" && method === "POST") {
				return await this.#handleSeal(request);
			}
			if (path === "/__internal/archive-repair" && method === "POST") {
				return await this.#handleArchiveRepair(request);
			}
			if (path === "/__internal/config-sync" && method === "POST") {
				return await this.#handleConfigSync(request);
			}
			if (path === "/__internal/patch-preflight" && method === "POST") {
				return await this.#handlePatchPreflight(request);
			}
			if (path === "/__internal/admit" && method === "POST") {
				return await this.#handleInternalAdmit(request);
			}
			if (path === "/__internal/pause-cutoff" && method === "POST") {
				return await this.#handlePauseCutoff(request);
			}
			if (path === "/__internal/release" && method === "POST") {
				return await this.#handleRelease(request);
			}
			if (path === "/status" && (method === "GET" || method === "HEAD")) {
				return await this.#handleStatus(method === "HEAD");
			}
			if (path === "/messages" && (method === "GET" || method === "HEAD")) {
				return await this.#handleGetMessages(url, method === "HEAD");
			}
			if (path === "/messages" && method === "POST") {
				return await this.#handlePostMessage(request);
			}
			if (path === "/commands" && method === "POST") {
				return await this.#handleCommand(request);
			}
			if (path === "/__internal/approval-call" && method === "POST") {
				return await handleApprovalCall(this.#ensureDb(), request);
			}
			if (path === "/export" && method === "GET") {
				return await this.#handleExport();
			}
			if (path === "/events" && method === "GET") {
				return await this.#handleEvents(request, url);
			}
			return errorResponse(404, "not_found", `Unknown DO route: ${method} ${path}`);
		} catch (err) {
			this.#noteStorageError(err);
			if (err instanceof AdmissionError) {
				return errorResponse(err.status, err.code, err.message, err.extra);
			}
			if (err instanceof ApprovalStateError) {
				return errorResponse(err.status, err.code, err.message);
			}
			if (err instanceof SchemaSkewError) {
				return errorResponse(409, "schema_version_skew", err.message);
			}
			if (err instanceof HistoryUnavailableError) {
				return errorResponse(503, "history_unavailable", err.message);
			}
			if (isSqliteFullError(err)) {
				return errorResponse(507, "storage_full", "Durable Object SQLite storage is full");
			}
			const msg = err instanceof Error ? err.message : String(err);
			if (msg === "conversation_not_initialized") {
				return errorResponse(404, "not_found", "Conversation is not initialized");
			}
			if (msg === "conversation_purged") {
				return errorResponse(410, "conversation_deleted", "Conversation has been purged");
			}
			return errorResponse(500, "internal_error", msg);
		} finally {
			this.#endExecutionBudget();
		}
	}

	// -------------------------------------------------------------------------
	// Lifecycle Handlers: init, seal, archive-repair, config-sync, purge

	async #handleInit(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let body: InitRequestBody;
		try {
			body = JSON.parse(bodyRes.text) as InitRequestBody;
		} catch {
			return errorResponse(400, "invalid_json", "Invalid JSON body");
		}
		const scopeHeader = request.headers.get("X-Pika-Cloud-Conv-Scope");
		if (scopeHeader && body.initNonce !== scopeHeader) {
			return errorResponse(401, "unauthorized", "initNonce does not match HMAC scope binding");
		}
		if (!body.uid || !body.conversationId || !body.initNonce || !body.sessionId) {
			return errorResponse(400, "bad_request", "Missing required init fields");
		}
		if (body.tools?.browser === true) {
			return errorResponse(400, "unsupported_tool", "browser tool is not supported in cloud conversations");
		}
		const language: string | null = body.language ? (normalizeAgentLanguage(body.language) ?? null) : null;
		if (body.language && !language) {
			return errorResponse(400, "invalid_language", "Invalid language name");
		}
		const ownerKind: CloudOwnerKind = body.ownerKind ?? "human";
		if (ownerKind !== "human" && ownerKind !== "bot_persistent" && ownerKind !== "bot_automated") {
			return errorResponse(400, "invalid_owner_kind", `Invalid ownerKind: ${String(ownerKind)}`);
		}
		const botId =
			typeof body.botId === "string" && body.botId.trim().length > 0 ? body.botId.trim() : null;
		if (ownerKind !== "human" && !botId) {
			return errorResponse(400, "missing_bot_id", "botId is required for Bot conversations");
		}
		const trustClass: TrustClass = body.trustClass ?? "owner_trusted";
		if (trustClass !== "owner_trusted" && trustClass !== "untrusted_external") {
			return errorResponse(400, "invalid_trust_class", `Invalid trustClass: ${String(trustClass)}`);
		}
		const projectId =
			typeof body.projectId === "string" && body.projectId.trim().length > 0 ? body.projectId.trim() : null;
		const convMinEpoch =
			typeof body.botEpoch === "number" && Number.isSafeInteger(body.botEpoch) && body.botEpoch >= 1
				? body.botEpoch
				: 1;
		let soulMd: string | null = null;
		if (typeof body.soulMd === "string") {
			const cleanSoul = sanitizeWellFormed(body.soulMd);
			if (utf8ByteLength(cleanSoul) > SOUL_MD_MAX_BYTES) {
				return errorResponse(400, "soul_too_large", `SOUL.md exceeds ${SOUL_MD_MAX_BYTES} byte limit`);
			}
			soulMd = cleanSoul;
		}
		const toolEffectsJson =
			body.toolEffects && typeof body.toolEffects === "object" && !Array.isArray(body.toolEffects)
				? JSON.stringify(body.toolEffects)
				: null;
		const allowedMemoryScopesJson = Array.isArray(body.allowedMemoryScopes)
			? JSON.stringify(body.allowedMemoryScopes.filter((s): s is string => typeof s === "string"))
			: null;
		const activeTriggerKind = body.triggerKind ?? null;

		const initTools = parseToolsJson(undefined, body.tools);
		if (body.dataAccessMode === "private_memory" && (initTools.web || initTools.mcp || initTools.nodes)) {
			return errorResponse(409, "memory_already_exposed", "Cannot enable external tools in private_memory mode");
		}
		if (body.dataAccessMode === "unrestricted" && (initTools.web || initTools.mcp)) {
			return errorResponse(409, "invalid_data_access_mode", "External tools require data_access_mode = external_tools");
		}
		let initDataAccessMode: CloudDataAccessMode = body.dataAccessMode ?? "unrestricted";
		if (initTools.web || initTools.mcp) {
			initDataAccessMode = "external_tools";
			initTools.memory = false;
		} else if (initDataAccessMode === "external_tools") {
			initTools.memory = false;
		}

		return this.#runLifecycle(async () => {
			if (this.#purged) {
				return errorResponse(410, "conversation_deleted", "Conversation has been purged");
			}
			const gen = this.#lifecycleGen;
			const existing = await this.#readHostMeta();
			if (existing) {
				if (existing.init_nonce !== body.initNonce) {
					return errorResponse(409, "init_nonce_mismatch", "Conversation already initialized with a different initNonce");
				}
				if (existing.init_completed === 1) {
					return jsonResponse({ ok: true, idempotent: true, conversationId: existing.conversation_id });
				}
			}

			// BEFORE creating tables or writing host_meta: arm pre-write 35 s recovery alarm!
			const checkAt = this.#now() + 35_000;
			await this.#withPreAdmitAlarm(35_000, async () => {
				if (this.#purged || this.#lifecycleGen !== gen) return;
				await this.#createHostTables();
				if (this.#purged || this.#lifecycleGen !== gen) return;

				const headerTimestamp = body.headerTimestamp ?? new Date(this.#now()).toISOString();
				const modelMetaJson = body.modelMeta ? JSON.stringify(sanitizeWellFormed(body.modelMeta)) : null;
				const initConfigRev = body.configRevision ?? 1;
				const explicitInitProvider = typeof body.provider === "string" && body.provider.trim().length > 0 ? body.provider.trim() : null;
				const explicitInitModel = typeof body.model === "string" && body.model.trim().length > 0 ? body.model.trim() : null;
				const initModel = explicitInitModel ?? body.modelMeta?.id ?? null;
				const initProvider = explicitInitProvider ?? body.modelMeta?.provider ?? (initModel ? "magpie" : null);

				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`INSERT OR IGNORE INTO host_meta (
							singleton, uid, conversation_id, init_nonce, state, init_completed, init_check_at,
							session_id, archive_epoch, header_timestamp, model_meta_json,
							provider, model, thinking, service_tier, language, pinned_language,
							tools_json, config_revision, applied_config_revision, data_access_mode,
							owner_kind, bot_id, trust_class, project_id, soul_md, conv_min_epoch,
							tool_effects_json, allowed_memory_scopes_json, active_trigger_kind
						) VALUES (1, ?, ?, ?, 'initializing', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						body.uid,
						body.conversationId,
						body.initNonce,
						checkAt,
						body.sessionId,
						body.archiveEpoch ?? 1,
						headerTimestamp,
						modelMetaJson,
						initProvider,
						initModel,
						body.thinking ?? "off",
						body.serviceTier ?? "standard",
						language,
						language,
						JSON.stringify(initTools),
						initConfigRev,
						initConfigRev,
						initDataAccessMode,
						ownerKind,
						botId,
						trustClass,
						projectId,
						soulMd,
						convMinEpoch,
						toolEffectsJson,
						allowedMemoryScopesJson,
						activeTriggerKind,
					);
				});

				if (this.#purged || this.#lifecycleGen !== gen) return;
				const { conversation } = await this.#ensureOpen();
				if (this.#purged || this.#lifecycleGen !== gen) return;
				await conversation.commit(async (tx) => {
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					adm.convMinEpoch = Math.max(adm.convMinEpoch ?? 1, convMinEpoch);
				}, BACKGROUND_CONTEXT);
				if (this.#purged || this.#lifecycleGen !== gen) return;

				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(`UPDATE host_meta SET init_completed = 1 WHERE singleton = 1 AND init_nonce = ?`, body.initNonce);
				});
			});

			if (this.#purged || this.#lifecycleGen !== gen) {
				return errorResponse(410, "conversation_deleted", "Conversation was purged during init");
			}
			await this.#readHostMeta();
			await this.#reconcileAlarm().catch(() => {});
			return jsonResponse({ ok: true, conversationId: body.conversationId, initNonce: body.initNonce });
		});
	}

	/**
	 * Prospective PATCH preflight: returns active conversational tokens, pending queued input
	 * tokens, and the prospective `contextReserveTokens` reflecting the incoming PATCH language /
	 * tools / soul BEFORE `PikaDO` commits the PATCH, so combined model + language PATCHes cannot
	 * pass validation with a stale reserve and then wedge during config-sync.
	 */
	async #handlePatchPreflight(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let body: {
			language?: string | null;
			tools?: Partial<CloudConversationTools>;
			dataAccessMode?: CloudDataAccessMode;
			soulMd?: string | null;
		};
		try {
			body = JSON.parse(bodyRes.text) as typeof body;
		} catch {
			return errorResponse(400, "invalid_json", "Invalid JSON body");
		}
		if (!body || typeof body !== "object") {
			return errorResponse(400, "bad_request", "Body must be a JSON object");
		}
		const meta = await this.#readHostMeta();
		if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");
		if (meta.released === 1) {
			return errorResponse(410, "conversation_released", "Conversation has been released");
		}
		if (meta.sealed === 1) {
			return errorResponse(409, "conversation_sealed", "Conversation is sealed");
		}
		await this.#ensureHostSchemaColumns();
		const { harness, conversation } = await this.#ensureOpen();

		let nextLang = meta.language;
		let nextPinnedLang = meta.pinned_language;
		let languageChanged = false;
		if (body.language !== undefined) {
			if (body.language === null || body.language === "") {
				nextLang = null;
				languageChanged = meta.language !== null;
			} else {
				const normalized = normalizeAgentLanguage(body.language);
				if (!normalized) {
					return errorResponse(400, "invalid_language", "Invalid language name");
				}
				nextLang = normalized;
				languageChanged = meta.language !== normalized;
			}
		}
		const hasPriorConversation = meta.projected_entry_id > 0 || (await this.#hasUnprojectedEntries(0));
		if (!hasPriorConversation && languageChanged) {
			nextPinnedLang = nextLang;
		}
		let nextSoulMd = meta.soul_md;
		if (body.soulMd !== undefined) {
			if (body.soulMd === null) {
				nextSoulMd = null;
			} else {
				const cleanSoul = sanitizeWellFormed(body.soulMd);
				if (utf8ByteLength(cleanSoul) > SOUL_MD_MAX_BYTES) {
					return errorResponse(
						400,
						"soul_too_large",
						`SOUL.md exceeds ${SOUL_MD_MAX_BYTES} bytes`,
					);
				}
				nextSoulMd = cleanSoul;
			}
		}
		const nextTools = parseToolsJson(meta.tools_json, body.tools);
		const nextMode = body.dataAccessMode ?? meta.data_access_mode;
		const promptReserve = this.#computeBotPromptReserve(meta, {
			tools: nextTools,
			dataAccessMode: nextMode,
			pinnedLanguage: nextPinnedLang,
			soulMd: nextSoulMd,
		});
		const modelMeta = parseModelMeta(meta.model_meta_json);
		const ctxView = await conversation.context(BACKGROUND_CONTEXT);
		const activeContextTokens =
			ctxView.messages.length === 0
				? 0
				: estimateActiveContextTokens(ctxView.messages, {
						excludeSystemBaseline: promptReserve.isBot,
					});
		const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		const pendingInboxTokens = inbox ? estimateInboxItemsTokens(inbox.items) : 0;
		const contextWindow =
			modelMeta && Number.isFinite(modelMeta.contextWindow) && modelMeta.contextWindow > 0
				? modelMeta.contextWindow
				: 0;
		const availableInputContextTokens =
			contextWindow > 0 && modelMeta
				? availableInputContextWindowWithReserve(
						contextWindow,
						modelMeta.maxTokens,
						promptReserve.reserveTokens,
					)
				: null;
		return jsonResponse({
			activeContextTokens,
			pendingInboxTokens,
			contextReserveTokens: promptReserve.reserveTokens,
			...(promptReserve.isBot
				? {
						fixedPersonaTokens: promptReserve.fixedPersonaTokens,
						selectedSchemaTokens: promptReserve.schemaTokens,
					}
				: {}),
			...(availableInputContextTokens !== null ? { availableInputContextTokens } : {}),
		});
	}

	async #handleConfigSync(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let body: ConfigSyncBody;
		try {
			body = JSON.parse(bodyRes.text) as ConfigSyncBody;
		} catch {
			return errorResponse(400, "invalid_json", "Invalid JSON body");
		}
		if (body.tools?.browser === true) {
			return errorResponse(400, "unsupported_tool", "browser tool is not supported in cloud conversations");
		}
		const result = await this.#applyConfigSyncLocal(body);
		if (!result.ok) {
			return errorResponse(result.status, result.code, result.message);
		}
		return jsonResponse({ ok: true, configRevision: result.configRevision });
	}

	async #applyConfigSyncLocal(
		body: ConfigSyncBody,
	): Promise<{ ok: true; configRevision: number } | { ok: false; status: number; code: string; message: string }> {
		return this.#serializeConfig(() => this.#applyConfigSyncUnlocked(body));
	}

	/**
	 * Safely emits a hidden `pika.language` switch entry atomically inside ONE `conversation.commit`:
	 * - Never triggers `startRun()` on a failed run with retained inbox (`live.run == null && inbox.items.length > 0`)!
	 * - Enforces unified Inbox capacity (`inbox.items.length < 8` AND `totalBytes + encodedLangBytes <= 1 MiB`)!
	 * Returns `"deferred"` when full or failed-run-with-retained-inbox so caller persists `pending_language`
	 * in `host_meta` and emits it once capacity/idle allows (Astra P1-06).
	 */
	async #tryEmitLanguageSwitch(
		conversation: Conversation,
		opts: {
			configRevision: number;
			targetLang: string | null;
			pinnedLang: string | null;
			allowStartRunOnRetainedInbox?: boolean;
		},
	): Promise<"emitted" | "deferred"> {
		const text = opts.targetLang ? languageSwitchText(opts.targetLang) : languageResetText(opts.pinnedLang ?? undefined);
		const langEntry = {
			kind: "pika.language",
			model: [{ role: "user" as const, content: text, timestamp: this.#now() }],
			data: { content: text, display: false },
		};
		try {
			return await conversation.commit(async (tx): Promise<"emitted" | "deferred"> => {
				const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
				if (adm.sealed) return "deferred";

				const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
				const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
				const isBusy = live.run !== undefined;

				// Guard 1: Failed/aborted run with retained inbox -> NEVER trigger startRun() via passive language write!
				if (!isBusy && inbox.items.length > 0 && !opts.allowStartRunOnRetainedInbox) {
					return "deferred";
				}

				// Guard 2: Unified Inbox capacity when busy (`inbox.items.length + reserved < 8` AND
				// `totalBytes + reservedBytes <= 1 MiB`), reserving space for in-flight compactions (Astra P1-02)
				const reservedCompactionSlots = (live.compactions ?? []).filter((c) => !c.blocking).length;
				const reservedCompactionBytes = reservedCompactionSlots * MAX_COMPACTION_SUMMARY_BYTES;
				if (isBusy) {
					const simulatedItem = {
						id: 999_999_999,
						mode: "write" as const,
						entry: langEntry,
					};
					const projectedBytes = utf8ByteLength(JSON.stringify([...inbox.items, simulatedItem]));
					if (
						inbox.items.length + reservedCompactionSlots >= MAX_INBOX_ITEMS ||
						projectedBytes + reservedCompactionBytes > MAX_TOTAL_INBOX_BYTES
					) {
						return "deferred";
					}
				}

				// Astra P2-06: preserve idempotency with already-persisted legacy `lang-sync:<rev>` writes,
				// while using the reserved `pika-internal:lang-sync:<rev>` namespace so legacy client input
				// collisions on `lang-sync:<rev>` never cause `config_apply_failed`!
				const legacyRequestId = `lang-sync:${opts.configRevision}`;
				const legacyExisting = await tx.submissionByRequest(ROOT_CONVERSATION_ID, legacyRequestId);
				if (legacyExisting !== undefined && legacyExisting.type === "write") {
					return "emitted";
				}
				let internalRequestId = `pika-internal:lang-sync:${opts.configRevision}`;
				const internalExisting = await tx.submissionByRequest(ROOT_CONVERSATION_ID, internalRequestId);
				if (internalExisting !== undefined) {
					if (internalExisting.type === "write") {
						return "emitted";
					}
					internalRequestId = `pika-internal:lang-sync:w:${opts.configRevision}`;
				}

				await conversation.admit(tx, {
					type: "write",
					requestId: internalRequestId,
					entry: langEntry,
				});

				// Post-admit exact check (defense in depth — rolls back admit on any overflow!)
				const updatedLive = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
				const updatedInbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
				const postReservedSlots = (updatedLive.compactions ?? []).filter((c) => !c.blocking).length;
				const postReservedBytes = postReservedSlots * MAX_COMPACTION_SUMMARY_BYTES;
				if (
					updatedInbox.items.length + postReservedSlots > MAX_INBOX_ITEMS ||
					utf8ByteLength(JSON.stringify(updatedInbox.items)) + postReservedBytes > MAX_TOTAL_INBOX_BYTES
				) {
					throw new Error("pika_language_inbox_capacity_exceeded");
				}
				return "emitted";
			}, BACKGROUND_CONTEXT);
		} catch (err) {
			if (err instanceof Error && err.message === "pika_language_inbox_capacity_exceeded") {
				return "deferred";
			}
			throw err;
		}
	}

	async #flushPendingLanguageIfReady(gen: number): Promise<boolean> {
		if (this.#purged || this.#lifecycleGen !== gen) return false;
		const meta = await this.#readHostMeta();
		if (!meta || meta.sealed === 1 || meta.pending_language_pending !== 1 || meta.pending_language_revision === null) {
			return false;
		}
		if (!this.#conversation) return false;

		const capturedRev = meta.pending_language_revision;
		const outcome = await this.#tryEmitLanguageSwitch(this.#conversation, {
			configRevision: capturedRev,
			targetLang: meta.pending_language,
			pinnedLang: meta.pinned_language,
		});
		if (outcome !== "emitted") return false;

		await this.#ensureDb().transaction(async (tx) => {
			await tx.run(
				`UPDATE host_meta
				 SET pending_language_pending = 0,
				     pending_language = NULL,
				     pending_language_revision = NULL
				 WHERE singleton = 1 AND pending_language_revision = ?`,
				capturedRev,
			);
		});
		await this.#readHostMeta();
		return true;
	}

	async #applyConfigSyncUnlocked(
		body: ConfigSyncBody,
	): Promise<{ ok: true; configRevision: number } | { ok: false; status: number; code: string; message: string }> {
		const capturedGen = this.#lifecycleGen;
		this.#invalidateConfigCache();
		await this.#ensureHostSchemaColumns();
		const meta = await this.#readHostMeta();
		if (!meta) return { ok: false, status: 404, code: "not_found", message: "Conversation not initialized" };
		if (meta.sealed === 1) {
			return { ok: false, status: 409, code: "conversation_sealed", message: "Conversation is sealed" };
		}
		if (body.configRevision < meta.applied_config_revision) {
			return { ok: true, configRevision: meta.applied_config_revision };
		}
		if (body.configRevision === meta.applied_config_revision && meta.config_sync_pending === 0) {
			return { ok: true, configRevision: meta.applied_config_revision };
		}

		// Authoritative monotonic `data_access_mode` validation (RFC-010 §4.3.3 & P0-03)
		const nextTools = parseToolsJson(meta.tools_json, body.tools);
		if (meta.data_access_mode !== "unrestricted" && body.dataAccessMode === "unrestricted") {
			return {
				ok: false,
				status: 409,
				code: "non_monotonic_data_access_mode",
				message: `Cannot regress data_access_mode from ${meta.data_access_mode} to unrestricted`,
			};
		}
		if (meta.data_access_mode === "private_memory" && (nextTools.web || nextTools.mcp || nextTools.nodes || body.dataAccessMode === "external_tools")) {
			return {
				ok: false,
				status: 409,
				code: "memory_already_exposed",
				message: "Cannot enable external web/MCP/node tools after private memory access",
			};
		}
		if (meta.data_access_mode === "external_tools" && (body.dataAccessMode === "private_memory" || body.tools?.memory === true)) {
			return {
				ok: false,
				status: 409,
				code: "memory_tainted",
				message: "Cannot re-enable private memory after external tools were enabled",
			};
		}
		if (body.dataAccessMode === "unrestricted" && (nextTools.web || nextTools.mcp)) {
			return {
				ok: false,
				status: 409,
				code: "invalid_data_access_mode",
				message: "External web/MCP tools require authoritative data_access_mode = external_tools",
			};
		}
		if (body.dataAccessMode === "external_tools" && body.tools?.memory === true) {
			return {
				ok: false,
				status: 409,
				code: "memory_tainted",
				message: "Private memory cannot be enabled in external_tools mode",
			};
		}
		let nextMode: CloudDataAccessMode = body.dataAccessMode ?? meta.data_access_mode;
		if (nextTools.web || nextTools.mcp) {
			nextMode = "external_tools";
			nextTools.memory = false;
		}
		if (nextMode === "external_tools") {
			nextTools.memory = false;
		}

		// Explicit `modelMeta` provider/model resolution (Astra P1-05):
		// When `provider` is `null` or `undefined`, ALWAYS fall back to `modelMeta?.provider ?? meta.provider ?? "magpie"`!
		let nextModelMeta = body.modelMeta !== undefined ? body.modelMeta : parseModelMeta(meta.model_meta_json);
		const explicitProvider = typeof body.provider === "string" && body.provider.trim().length > 0 ? body.provider.trim() : null;
		const explicitModel = typeof body.model === "string" && body.model.trim().length > 0 ? body.model.trim() : null;
		const nextProvider = explicitProvider ?? nextModelMeta?.provider ?? meta.provider ?? "magpie";
		const nextModel = explicitModel ?? nextModelMeta?.id ?? meta.model ?? null;
		if (
			body.modelMeta === undefined &&
			nextModelMeta &&
			nextModel &&
			(nextModelMeta.id !== nextModel || nextModelMeta.provider !== nextProvider)
		) {
			nextModelMeta = { ...nextModelMeta, id: nextModel, provider: nextProvider };
		}

		// Language handling: pin before first run; emit hidden custom message (or defer if inbox full / failed-run-with-inbox) after first run!
		let nextLang = meta.language;
		let nextPinnedLang = meta.pinned_language;
		let languageChanged = false;
		if (body.language !== undefined) {
			if (body.language === null || body.language === "") {
				nextLang = null;
				languageChanged = meta.language !== null;
			} else {
				const normalized = normalizeAgentLanguage(body.language);
				if (!normalized) {
					return { ok: false, status: 400, code: "invalid_language", message: "Invalid language name" };
				}
				nextLang = normalized;
				languageChanged = meta.language !== normalized;
			}
		}

		const hasPriorConversation = meta.projected_entry_id > 0 || (await this.#hasUnprojectedEntries(0));
		if (!hasPriorConversation && languageChanged) {
			nextPinnedLang = nextLang;
		}

		const nextThinking = body.thinking !== undefined ? body.thinking : meta.thinking;
		const nextTier = body.serviceTier !== undefined ? body.serviceTier : meta.service_tier;

		let nextSoulMd = meta.soul_md;
		if (body.soulMd !== undefined) {
			if (body.soulMd === null) {
				nextSoulMd = null;
			} else {
				const cleanSoul = sanitizeWellFormed(body.soulMd);
				if (utf8ByteLength(cleanSoul) > SOUL_MD_MAX_BYTES) {
					return { ok: false, status: 400, code: "soul_too_large", message: `SOUL.md exceeds ${SOUL_MD_MAX_BYTES} bytes` };
				}
				nextSoulMd = cleanSoul;
			}
		}
		const nextToolEffectsJson =
			body.toolEffects !== undefined
				? body.toolEffects
					? JSON.stringify(body.toolEffects)
					: null
				: meta.tool_effects_json;
		const nextAllowedMemoryScopesJson =
			body.allowedMemoryScopes !== undefined
				? body.allowedMemoryScopes
					? JSON.stringify(body.allowedMemoryScopes)
					: null
				: meta.allowed_memory_scopes_json;

		// Check target model available input context window when switching/updating model
		// (RFC-010 §4.1.4 & P1-02): Bot conversations reserve actual fixed persona tokens +
		// actual selected tool schema tokens; Human conversations keep the fixed 4,096 reserve.
		const promptReserve = this.#computeBotPromptReserve(meta, {
			tools: nextTools,
			dataAccessMode: nextMode,
			toolEffectsJson: nextToolEffectsJson,
			allowedMemoryScopesJson: nextAllowedMemoryScopesJson,
			pinnedLanguage: nextPinnedLang,
			soulMd: nextSoulMd,
		});
		const modelChanged = body.modelMeta !== undefined || body.model !== undefined || body.provider !== undefined;
		const botReserveChanged = promptReserve.isBot && nextPinnedLang !== meta.pinned_language;
		if ((modelChanged || botReserveChanged) && nextModelMeta && nextModelMeta.contextWindow > 0) {
			const { harness, conversation } = await this.#ensureOpen();
			const ctxView = await conversation.context(BACKGROUND_CONTEXT);
			const activeTokens = estimateActiveContextTokens(ctxView.messages, {
				excludeSystemBaseline: promptReserve.isBot,
			});
			if (promptReserve.isBot) {
				const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				const pendingInboxTokens = inbox ? estimateInboxItemsTokens(inbox.items) : 0;
				const effectiveActiveTokens = activeTokens + pendingInboxTokens;
				const budget = evaluateBotContextWindowBudget(nextModelMeta, promptReserve.reserveTokens);
				if (budget.hasWindow && !budget.ok) {
					return {
						ok: false,
						status: 400,
						code: "prompt_budget_exceeded",
						message: `Target model context window (${budget.contextWindow} est. tokens) cannot fit max output (${budget.maxTokens}) plus Bot system reserve (${budget.reserveTokens}: persona + selected tool schemas)`,
					};
				}
				const available = availableInputContextWindowWithReserve(
					nextModelMeta.contextWindow,
					nextModelMeta.maxTokens,
					promptReserve.reserveTokens,
				);
				if (effectiveActiveTokens > available) {
					return {
						ok: false,
						status: 409,
						code: "context_exceeds_target_model_window",
						message: `Active context (${effectiveActiveTokens} est. tokens) exceeds target model window (${available} available tokens)`,
					};
				}
			} else {
				const available = availableContextTokens(nextModelMeta);
				if (activeTokens > available) {
					return {
						ok: false,
						status: 409,
						code: "context_exceeds_target_model_window",
						message: `Active context (${activeTokens} est. tokens) exceeds target model window (${available} available tokens)`,
					};
				}
			}
		}

		// P1-02 atomic config revision: mark `config_sync_pending = 1` BEFORE calling
		// `conversation.configure(...)` and advance `config_revision` / `applied_config_revision`
		// ONLY AFTER Pi configuration succeeds!
		await this.#ensureDb().transaction(async (tx) => {
			await tx.run(
				`UPDATE host_meta SET config_sync_pending = 1 WHERE singleton = 1 AND sealed = 0 AND applied_config_revision <= ?`,
				body.configRevision,
			);
		});
		await this.#readHostMeta();

		const { conversation } = await this.#ensureOpen();
		this.#models = this.#buildModelsInstance(nextModelMeta);

		let pendingLanguagePending = meta.pending_language_pending;
		let pendingLanguageValue = meta.pending_language;
		let pendingLanguageRevision = meta.pending_language_revision;

		try {
			if (this.#onBeforeConfigureForTest) {
				await this.#onBeforeConfigureForTest();
			}
			const enabledToolNames = computeEnabledCloudToolNames(nextTools, nextMode, documentsAvailable(this.env), {
				ownerKind: meta.owner_kind,
				toolEffects: parseToolEffectsJson(nextToolEffectsJson),
				allowedMemoryScopes: parseAllowedMemoryScopesJson(nextAllowedMemoryScopesJson),
			});
			const selectedTools = this.#registry!.snapshot()
				.tools()
				.map((t) => t.tool)
				.filter((t) => enabledToolNames.includes(t.name));

			await conversation.configure(
				{
					...(nextProvider && nextModel ? { model: { provider: nextProvider, modelId: nextModel } } : {}),
					thinkingLevel: (nextThinking as CloudThinkingLevel | null) ?? "off",
					maxTurns: DEFAULT_MAX_TURNS,
					tools: selectedTools,
				},
				BACKGROUND_CONTEXT,
			);

			// Mid-session language switch: enforce unified inbox capacity & failed-run-with-inbox guard (Astra P1-06)!
			if (hasPriorConversation && languageChanged) {
				const emitRes = await this.#tryEmitLanguageSwitch(conversation, {
					configRevision: body.configRevision,
					targetLang: nextLang,
					pinnedLang: nextPinnedLang,
				});
				if (emitRes === "emitted") {
					pendingLanguagePending = 0;
					pendingLanguageValue = null;
					pendingLanguageRevision = null;
				} else {
					pendingLanguagePending = 1;
					pendingLanguageValue = nextLang;
					pendingLanguageRevision = body.configRevision;
				}
			}
		} catch (err) {
			this.#noteStorageError(err);
			this.#models = this.#buildModelsInstance();
			await this.#reconcileAlarm().catch(() => {});
			if (isSqliteFullError(err)) {
				throw err;
			}
			const msg = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				status: 500,
				code: "config_apply_failed",
				message: `Failed to apply conversation configuration: ${msg}`,
			};
		}

		if (this.#purged || this.#lifecycleGen !== capturedGen) {
			return { ok: false, status: 409, code: "conversation_sealed", message: "Conversation lifecycle changed during config sync" };
		}

		// Revision + lifecycle + monotonic mode CAS (Astra P1-04): older overlapping syncs can NEVER overwrite a newer revision!
		const updatedRows = await this.#ensureDb().transaction(async (tx) => {
			return tx.runCounted(
				`UPDATE host_meta
				 SET state = 'active',
				     init_check_at = NULL,
				     config_revision = ?,
				     applied_config_revision = ?,
				     rejected_config_revision = NULL,
				     config_sync_pending = 0,
				     control_retry_attempts = CASE WHEN exec_paused = 1 THEN control_retry_attempts ELSE 0 END,
				     next_control_retry_at = CASE WHEN exec_paused = 1 THEN next_control_retry_at ELSE NULL END,
				     data_access_mode = ?,
				     provider = ?,
				     model = ?,
				     thinking = ?,
				     service_tier = ?,
				     language = ?,
				     pinned_language = ?,
				     pending_language_pending = ?,
				     pending_language = ?,
				     pending_language_revision = ?,
				     tools_json = ?,
				     model_meta_json = ?,
				     soul_md = ?,
				     tool_effects_json = ?,
				     allowed_memory_scopes_json = ?
				 WHERE singleton = 1
				   AND sealed = 0
				   AND applied_config_revision <= ?
				   AND (data_access_mode = 'unrestricted' OR data_access_mode = ?)`,
				body.configRevision,
				body.configRevision,
				nextMode,
				nextProvider,
				nextModel,
				nextThinking,
				nextTier,
				nextLang,
				nextPinnedLang,
				pendingLanguagePending,
				pendingLanguageValue,
				pendingLanguageRevision,
				JSON.stringify(nextTools),
				nextModelMeta ? JSON.stringify(sanitizeWellFormed(nextModelMeta)) : null,
				nextSoulMd,
				nextToolEffectsJson,
				nextAllowedMemoryScopesJson,
				body.configRevision,
				nextMode,
			);
		});

		const latestMeta = await this.#readHostMeta();
		this.#models = this.#buildModelsInstance();

		if (updatedRows === 0) {
			if (!latestMeta) {
				return { ok: false, status: 404, code: "not_found", message: "Conversation not initialized" };
			}
			if (latestMeta.sealed === 1) {
				return { ok: false, status: 409, code: "conversation_sealed", message: "Conversation is sealed" };
			}
			if (latestMeta.applied_config_revision > body.configRevision) {
				return { ok: true, configRevision: latestMeta.applied_config_revision };
			}
			// Concurrent irreversible mode latch occurred mid-sync -> restore Pi configuration to latestMeta & return 409!
			const latestTools = parseToolsJson(latestMeta.tools_json);
			const latestEnabled = computeEnabledCloudToolNames(latestTools, latestMeta.data_access_mode, documentsAvailable(this.env), {
				ownerKind: latestMeta.owner_kind,
				toolEffects: parseToolEffectsJson(latestMeta.tool_effects_json),
				allowedMemoryScopes: parseAllowedMemoryScopesJson(latestMeta.allowed_memory_scopes_json),
			});
			const restoredTools = this.#registry!.snapshot()
				.tools()
				.map((t) => t.tool)
				.filter((t) => latestEnabled.includes(t.name));
			await conversation
				.configure(
					{
						...(latestMeta.provider && latestMeta.model ? { model: { provider: latestMeta.provider, modelId: latestMeta.model } } : {}),
						thinkingLevel: (latestMeta.thinking as CloudThinkingLevel | null) ?? "off",
						maxTurns: DEFAULT_MAX_TURNS,
						tools: restoredTools,
					},
					BACKGROUND_CONTEXT,
				)
				.catch(() => {});
			const code = latestMeta.data_access_mode === "private_memory" ? "memory_already_exposed" : "memory_tainted";
			return {
				ok: false,
				status: 409,
				code,
				message: `Concurrent data_access_mode latch to ${latestMeta.data_access_mode} rejected config revision ${body.configRevision}`,
			};
		}

		await this.#reconcileAlarm().catch(() => {});
		return { ok: true, configRevision: body.configRevision };
	}

	/**
	 * Lossless decommissioning `POST /__internal/seal` (RFC-010 §4.2.5, P0-01, P0-02):
	 * 1. Rejects immediately (`507 storage_full`) if runtime `#storageFullDetected` was observed.
	 * 2. Atomically sets `PikaAdmissionDoc.sealed = true` inside `conversation.commit`.
	 * 3. Stops every live task strictly via `harness.abortTask(taskId, chordCtx)` (preserving ALL queued
	 *    `pi.inbox` items!), NEVER swallows `waitForTask()` failures, and proves ZERO live tasks via
	 *    final `harness.inspect()` (`409 seal_tasks_still_active` otherwise).
	 * 4. Computes deterministic manifest in O(1) memory via `computeCanonicalExportManifest` and refuses
	 *    to commit irreversible `sealed` if `incomplete === true` or `#storageFullDetected`.
	 */
	async #handleSeal(request?: Request): Promise<Response> {
		let sealExpiresAtMs: number | null = null;
		if (request) {
			const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
			if (bodyRes.ok && bodyRes.text.trim()) {
				try {
					const body = JSON.parse(bodyRes.text) as { sealExpiresAtMs?: unknown };
					if (typeof body.sealExpiresAtMs === "number" && Number.isSafeInteger(body.sealExpiresAtMs)) {
						sealExpiresAtMs = body.sealExpiresAtMs;
					}
				} catch {
					// old callers may send an empty or non-JSON body
				}
			}
		}
		const expired = () => sealExpiresAtMs !== null && this.#now() > sealExpiresAtMs;
		if (expired()) {
			return errorResponse(409, "seal_attempt_expired", "Seal attempt expired before admission");
		}
		// Count the seal as pending from arrival: a seal queued behind another lifecycle operation
		// has not started yet but is still in progress for `/status` reconciliation.
		this.#sealPendingCount += 1;
		try {
			return await this.#runLifecycle(async () => {
				if (expired()) {
					return errorResponse(409, "seal_attempt_expired", "Seal attempt expired while queued");
				}
				this.#sealInFlight = true;
				try {
					return await this.#handleSealLocked(sealExpiresAtMs);
				} finally {
					this.#sealInFlight = false;
				}
			});
		} finally {
			this.#sealPendingCount = Math.max(0, this.#sealPendingCount - 1);
		}
	}

	async #handleSealLocked(sealExpiresAtMs: number | null = null): Promise<Response> {
		if (sealExpiresAtMs !== null && this.#now() > sealExpiresAtMs) {
			return errorResponse(409, "seal_attempt_expired", "Seal attempt expired before seal work started");
		}
		if (this.#purged) {
			return errorResponse(410, "conversation_deleted", "Conversation has been purged");
		}
		const meta = await this.#readHostMeta();
		if (!meta) {
			return errorResponse(404, "not_found", "Conversation not initialized");
		}
		if (
			meta.sealed === 1 &&
			meta.sealed_entry_id !== null &&
			meta.sealed_entry_count !== null &&
			meta.sealed_inbox_count !== null &&
			meta.sealed_sha256 !== null
		) {
			const manifest: SealManifest = {
				sealedEntryId: meta.sealed_entry_id,
				sealedEntryCount: meta.sealed_entry_count,
				sealedInboxCount: meta.sealed_inbox_count,
				sealedSha256: meta.sealed_sha256,
			};
			return jsonResponse({ ok: true, ...manifest });
		}
		if (this.#storageFullDetected) {
			return errorResponse(507, "storage_full", "Cannot seal conversation after SQLITE_FULL / storage quota failure was detected");
		}
		if (meta.history_evicted_to > 0) {
			const cold = await this.#ensureDb().get<{ n: number }>(
				`SELECT COUNT(*) AS n FROM host_history_segments WHERE last_id <= ?`,
				meta.history_evicted_to,
			);
			const coldSegments = Number(cold?.n ?? 0);
			if (coldSegments > SEAL_MAX_HISTORY_SEGMENTS) {
				return errorResponse(
					409,
					"seal_history_too_large",
					`Seal would read ${coldSegments} cold history segments (limit ${SEAL_MAX_HISTORY_SEGMENTS}); pause the Bot if the chat has one, leave drain mode, export the chat and verify its SHA-256, then delete it unsealed at once`,
					{ coldSegments, limit: SEAL_MAX_HISTORY_SEGMENTS },
				);
			}
		}

		// Guard heavy seal reads (reconciliation, inbox delta rescue, manifest scan) with the
		// shared isolate read semaphore (Astra P2-03).
		const releaseRead = isolateSemaphore.tryAcquireRead();
		if (!releaseRead) {
			return errorResponse(503, "isolate_busy", "Isolate read capacity reached during seal", undefined, {
				"retry-after": "1",
			});
		}

		try {
			const { harness, conversation } = await this.#ensureOpen();

			let sealCommitted = false;
			let admSealedSet = false;
			try {
				// 1 & 2. Atomically seal admission and stop EVERY live task strictly via `harness.abortTask()`!
				try {
					await this.#withPreAdmitAlarm(60_000, async () => {
						await conversation.commit(async (tx) => {
							const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
							adm.sealed = true;
							adm.pausedTaskId = null;
						}, BACKGROUND_CONTEXT);
						admSealedSet = true;

						for (let pass = 0; pass < 8; pass++) {
							const inspection = await harness.inspect(BACKGROUND_CONTEXT);
							if (inspection.tasks.length === 0) break;
							for (const task of inspection.tasks) {
								const { context: abortCtx, cancel } = withCancel(BACKGROUND_CONTEXT);
								const timer = setTimeout(() => {
									cancel(new Error(`Timed out aborting task ${String(task.record.id)} during seal`));
								}, this.#sealWaitTimeoutMs);
								try {
									await harness.abortTask(task.record.id, abortCtx);
								} finally {
									clearTimeout(timer);
								}
							}
							for (const task of inspection.tasks) {
								const { context: waitCtx, cancel } = withCancel(BACKGROUND_CONTEXT);
								const timer = setTimeout(() => {
									cancel(new Error(`Timed out waiting for task ${String(task.record.id)} to settle during seal`));
								}, this.#sealWaitTimeoutMs);
								try {
									await harness.waitForTask(task.record.id, waitCtx);
								} finally {
									clearTimeout(timer);
								}
							}
						}
					});
				} catch (err) {
					this.#noteStorageError(err);
					if (isSqliteFullError(err)) {
						return errorResponse(507, "storage_full", "Durable Object SQLite storage is full during seal");
					}
					const msg = err instanceof Error ? err.message : String(err);
					return errorResponse(409, "seal_tasks_still_active", `Failed to drain live tasks during seal: ${msg}`);
				}

				// Final zero-live-task proof (P0-01)
				const finalInspection = await harness.inspect(BACKGROUND_CONTEXT);
				if (finalInspection.tasks.length > 0) {
					return errorResponse(
						409,
						"seal_tasks_still_active",
						`${finalInspection.tasks.length} live task(s) remain active after seal abort`,
						{ activeTaskIds: finalInspection.tasks.map((t) => Number(t.record.id)) },
					);
				}

				const db = this.#ensureDb();

				// Refuse seal while any approval is actively executing; cancel any open approvals & sync projection!
				const executingApprovals = await countExecutingApprovals(db);
				if (executingApprovals > 0) {
					return errorResponse(
						409,
						"seal_approvals_executing",
						`${executingApprovals} approval(s) are currently executing`,
					);
				}
				const cancelledOnSeal = await cancelOpenApprovalsTx(db, {
					reason: "conversation_sealed",
					nowMs: this.#now(),
				});
				if (cancelledOnSeal.length > 0) {
					await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
				}
				await this.#flushPendingApprovalResultDeliveries().catch(() => {});

				// 3. O(1)-memory streaming manifest computation (P0-02)
				const history = this.#historyReaderFor(meta);
				const expired = sealExpiresAtMs !== null ? () => this.#now() > sealExpiresAtMs : undefined;
				let manifestResult;
				try {
					manifestResult = await computeCanonicalExportManifest(db, history, {
						forceIncomplete: this.#storageFullDetected,
						forceIncompleteReason: this.#storageFullDetected ? "storage_full_detected" : undefined,
						expired,
					});
				} catch (err) {
					if (err instanceof HistoryUnavailableError) {
						return errorResponse(409, "history_unavailable", err.message);
					}
					if (err instanceof SealAttemptExpiredError) {
						return errorResponse(409, "seal_attempt_expired", "Seal attempt expired while reading old history");
					}
					throw err;
				}
				if (this.#storageFullDetected) {
					return errorResponse(507, "storage_full", "Storage full detected; refusing to commit irreversible seal");
				}
				if (manifestResult.incomplete) {
					return errorResponse(
						409,
						"export_incomplete",
						manifestResult.incompleteReason ?? "Export manifest is incomplete; refusing to commit irreversible seal",
					);
				}

				// 5. Persist manifest & cancel projection/archive/control/meta work
				try {
					await db.transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta
								 SET sealed = 1,
								     state = 'active',
								     init_check_at = NULL,
								     sealed_entry_id = ?,
								     sealed_entry_count = ?,
								     sealed_inbox_count = ?,
								     sealed_sha256 = ?,
								     exec_paused = 0,
								     paused_task_id = NULL,
								     budget_yield_pending = 0,
								     budget_yield_until = NULL,
								     open_retry_attempts = 0,
								     next_open_retry_at = NULL,
								     pending_language_pending = 0,
								     pending_language = NULL,
								     pending_language_revision = NULL,
								     config_sync_pending = 0,
								     rejected_config_revision = NULL,
								     projection_blocked_until_ack = 0,
								     archive_retry_attempts = 0,
								     control_retry_attempts = 0,
								     meta_retry_attempts = 0,
								     meta_dirty = 0,
								     next_meta_retry_at = NULL,
								     next_archive_retry_at = NULL,
								     next_control_retry_at = NULL
								 WHERE singleton = 1`,
							manifestResult.sealedEntryId,
							manifestResult.sealedEntryCount,
							manifestResult.sealedInboxCount,
							manifestResult.sealedSha256,
						);
					});
					sealCommitted = true;
				} catch (err) {
					this.#noteStorageError(err);
					if (isSqliteFullError(err)) {
						return errorResponse(507, "storage_full", "Durable Object SQLite storage is full committing seal");
					}
					throw err;
				}

				await this.#readHostMeta();
				this.#invalidateConfigCache();
				this.#lifecycleGen += 1;
				this.#piWake = harness.wake();
				await this.#reconcileAlarm().catch(() => {});

				const manifest: SealManifest = {
					sealedEntryId: manifestResult.sealedEntryId,
					sealedEntryCount: manifestResult.sealedEntryCount,
					sealedInboxCount: manifestResult.sealedInboxCount,
					sealedSha256: manifestResult.sealedSha256,
				};
				return jsonResponse({ ok: true, ...manifest });
			} finally {
				// Opus P2-16: never leave `PikaAdmissionDoc.sealed = true` stuck if seal failed/rejected
				// before committing `host_meta.sealed = 1`!
				if (admSealedSet && !sealCommitted && !this.#purged) {
					await conversation
						.commit(async (tx) => {
							const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
							adm.sealed = false;
						}, BACKGROUND_CONTEXT)
						.catch(() => {});
				}
			}
		} finally {
			releaseRead();
		}
	}

	async #handleArchiveRepair(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let body: ArchiveRepairBody;
		try {
			body = JSON.parse(bodyRes.text) as ArchiveRepairBody;
		} catch {
			return errorResponse(400, "invalid_json", "Invalid JSON body");
		}
		const scopeHeader = request.headers.get("X-Pika-Cloud-Conv-Scope");
		if (scopeHeader && String(body.archiveEpoch) !== scopeHeader) {
			return errorResponse(401, "unauthorized", "archiveEpoch does not match HMAC scope binding");
		}
		if (!body.sessionId || !Number.isSafeInteger(body.archiveEpoch) || body.archiveEpoch < 1) {
			return errorResponse(400, "bad_request", "Valid sessionId and archiveEpoch are required");
		}

		// A repair queued behind a seal would time out at the Edge and be counted as a failure; answer
		// in progress instead so the time spent waiting for the seal does not count against the repair.
		if (this.#sealPendingCount > 0 || this.#sealInFlight) {
			return errorResponse(
				409,
				"archive_repair_in_progress",
				"Archive repair is waiting for a seal to finish; retry after it completes",
			);
		}

		return this.#runLifecycle(async () => {
			if (this.#onBeforeArchiveRepairForTest) {
				await this.#onBeforeArchiveRepairForTest();
			}
			if (this.#purged) return errorResponse(410, "conversation_deleted", "Conversation purged");
			const res = await this.#ensureArchiveRepairAppliedLocal(body.sessionId, body.archiveEpoch);
			if (!res.ok) return errorResponse(res.status, res.code, res.message);
			const status = await this.#archiveRepairStatus();
			if (status.kind === "caught_up") {
				return jsonResponse({ ok: true, sessionId: body.sessionId, archiveEpoch: body.archiveEpoch, repairCaughtUp: true });
			}
			if (status.kind === "failed") {
				return errorResponse(409, "archive_repair_failed", status.reason);
			}
			return errorResponse(
				409,
				"archive_repair_in_progress",
				"Archive repair is still catching up to its frozen target",
			);
		});
	}

	async #maxCommittedEntryId(): Promise<number> {
		const db = this.#ensureDb();
		const tbl = await db.get<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
		);
		if (!tbl) return 0;
		const row = await db.get<{ max_id: number | null }>(
			`SELECT COALESCE(MAX(id), 0) AS max_id FROM pi_entries WHERE conversation_id = ?`,
			Number(ROOT_CONVERSATION_ID),
		);
		return Number(row?.max_id ?? 0) || 0;
	}

	/** Freezes the repair target entry (again when the epoch changes) and records the outbox end
	 * offset covering it, including when the projector already passed the target. */
	async #freezeRepairTarget(
		projectedEntryId: number,
		currentEntryId: number | null,
		refreezeEntry: boolean,
	): Promise<{ entryId: number; offset: number | null }> {
		const maxEntryId = await this.#maxCommittedEntryId();
		const entryId = refreezeEntry || currentEntryId === null ? maxEntryId : currentEntryId;
		if (entryId === 0) return { entryId, offset: 0 };
		if (projectedEntryId >= entryId) {
			const wm = await this.#ensureDb().get<WatermarkRow>(
				`SELECT * FROM host_archive_watermarks WHERE singleton = 1`,
			);
			return { entryId, offset: wm?.next_byte_offset ?? 0 };
		}
		return { entryId, offset: null };
	}

	/** Completion is proven only by the outbox offset covering the frozen repair target being
	 * acknowledged for the same archive epoch and flush generation. */
	async #archiveRepairStatus(): Promise<
		| { kind: "caught_up" }
		| { kind: "in_progress" }
		| { kind: "failed"; reason: string }
	> {
		const meta = await this.#readHostMeta();
		if (!meta) return { kind: "failed", reason: "conversation_not_initialized" };
		const wm = await this.#ensureDb().get<WatermarkRow>(
			`SELECT * FROM host_archive_watermarks WHERE singleton = 1`,
		);
		const caughtUp =
			meta.repair_target_entry_id !== null &&
			meta.repair_target_epoch === meta.archive_epoch &&
			meta.repair_target_flush_gen === meta.flush_gen &&
			meta.repair_target_offset !== null &&
			(wm?.acked_offset ?? 0) >= meta.repair_target_offset;
		if (caughtUp) return { kind: "caught_up" };

		let reason: string | null = null;
		if (meta.archive_state === "desynced") {
			reason = meta.last_error ?? "archive_desynced";
		} else if (meta.repair_target_project_failures >= CLOUD_REPAIR_MAX_PROJECT_FAILURES) {
			reason = `projector_failed:${meta.last_error ?? "projection_failed"}`;
		} else if (
			meta.archive_state === "paused" &&
			meta.archive_retry_attempts >= CLOUD_REPAIR_MAX_ARCHIVE_RETRIES
		) {
			reason = `archive_paused:${meta.last_error ?? "retry_limit"}`;
		}
		if (reason !== null) {
			const failure = `archive_repair_failed:${reason}`.slice(0, 256);
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET archive_state = 'desynced',
					     last_error = ?,
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1
					 WHERE singleton = 1`,
					failure,
				);
			});
			await this.#readHostMeta();
			await this.#reconcileAlarm().catch(() => {});
			return { kind: "failed", reason: failure };
		}
		return { kind: "in_progress" };
	}

	async #ensureArchiveRepairAppliedLocal(
		sessionId: string,
		archiveEpoch: number,
	): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
		await this.#ensureHostSchemaColumns();
		const meta = await this.#readHostMeta();
		if (!meta) return { ok: false, status: 404, code: "not_found", message: "Conversation not initialized" };
		if (meta.sealed === 1) {
			return { ok: false, status: 409, code: "conversation_sealed", message: "Cannot repair sealed conversation" };
		}
		if (archiveEpoch < meta.archive_epoch) {
			return { ok: false, status: 409, code: "stale_archive_epoch", message: "Archive epoch is older than DO epoch" };
		}
		if (archiveEpoch === meta.archive_epoch) {
			if (meta.session_id === sessionId) {
				// Missing or mismatched target (older ConversationDO, rollback projector, or stale
				// epoch/generation): rebuild it from the present watermarks without restarting epoch.
				const targetPassed =
					meta.repair_target_entry_id !== null &&
					meta.repair_target_offset === null &&
					meta.projected_entry_id >= meta.repair_target_entry_id;
				if (
					meta.repair_target_entry_id === null ||
					meta.repair_target_epoch !== meta.archive_epoch ||
					meta.repair_target_flush_gen !== meta.flush_gen ||
					targetPassed
				) {
					const refreezeEntry =
						meta.repair_target_entry_id === null || meta.repair_target_epoch !== meta.archive_epoch;
					const target = await this.#freezeRepairTarget(
						meta.projected_entry_id,
						meta.repair_target_entry_id,
						refreezeEntry,
					);
					await this.#ensureDb().transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta
							 SET repair_target_entry_id = ?,
							     repair_target_offset = ?,
							     repair_target_epoch = archive_epoch,
							     repair_target_flush_gen = flush_gen,
							     repair_target_project_failures = 0
							 WHERE singleton = 1`,
							target.entryId,
							target.offset,
						);
					});
					await this.#readHostMeta();
				}
				// Idempotent same-(session_id, archive_epoch) retry (Astra P1-01):
				// verify unprojected entries / alarm state and reliably re-arm alarm BEFORE returning!
				const gen = this.#lifecycleGen;
				const hasUnprojected = await this.#hasUnprojectedEntries(meta.projected_entry_id);
				if (hasUnprojected) {
					this.#hasUnprojectedHint = true;
					await this.#runProjectionSerialized(gen).catch(() => {});
				}
				try {
					await this.#reconcileAlarm();
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						ok: false,
						status: 503,
						code: "alarm_schedule_failed",
						message: `Failed to reconcile archive-repair recovery alarm: ${msg}`,
					};
				}
				return { ok: true };
			}
			return { ok: false, status: 409, code: "archive_epoch_conflict", message: "Same archiveEpoch with differing sessionId" };
		}

		// Freeze the repair target at the shared reset: the newest committed entry ID at reset
		// time, plus the new epoch/flush generation. Ongoing writes after this do not move it.
		const nextFlushGen = meta.flush_gen + 1;
		const repairTarget = await this.#freezeRepairTarget(0, null, true);
		const repairTargetEntryId = repairTarget.entryId;
		const repairTargetOffset = repairTarget.offset;

		// Astra P1-01: arm recovery alarm (`now + 5_000`) BEFORE committing new `(session_id, archive_epoch)` in SQLite!
		try {
			await this.#withPreAdmitAlarm(5_000, async () => {
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(`DELETE FROM host_archive_outbox`);
					await tx.run(`DELETE FROM host_staged_refs`);
					await tx.run(`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = 0, outbox_bytes = 0 WHERE singleton = 1`);
					await tx.run(
						`UPDATE host_meta
						 SET session_id = ?,
						     archive_epoch = ?,
						     meta_seq = 0,
						     flush_gen = flush_gen + 1,
						     projected_entry_id = 0,
						     last_projected_pika_id = NULL,
						     last_snapshot_hash = NULL,
						     folded_system_json = ?,
						     reset_system_after_compaction = 0,
						     current_max_batch_lines = ?,
						     ok_batches_since_halve = 0,
						     zero_progress_count = 0,
						     reprepare_attempts = 0,
						     stage_retry_count = 0,
						     transport_400_count = 0,
						     same_500_count = 0,
						     last_500_offset = NULL,
						     archive_retry_attempts = 0,
						     uncertain_ingest_offset = NULL,
						     projection_blocked_until_ack = 0,
						     next_archive_retry_at = NULL,
						     archive_state = 'pending',
						     meta_dirty = 1,
						     meta_dirty_gen = meta_dirty_gen + 1,
						     meta_retry_attempts = 0,
						     next_meta_retry_at = NULL,
						     last_error = NULL,
						     repair_target_entry_id = ?,
						     repair_target_offset = ?,
						     repair_target_epoch = ?,
						     repair_target_flush_gen = ?,
						     repair_target_project_failures = 0
						 WHERE singleton = 1`,
						sessionId,
						archiveEpoch,
						JSON.stringify(emptyFoldedSystem()),
						DEFAULT_MAX_BATCH_LINES,
						repairTargetEntryId,
						repairTargetOffset,
						archiveEpoch,
						nextFlushGen,
					);
				});
			});
		} catch (err) {
			this.#noteStorageError(err);
			if (isSqliteFullError(err)) {
				throw err;
			}
			const msg = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				status: 503,
				code: "alarm_schedule_failed",
				message: `Failed to arm pre-commit archive-repair recovery alarm: ${msg}`,
			};
		}

		await this.#readHostMeta();
		this.#invalidateConfigCache();
		this.#hasUnprojectedHint = true;
		const gen = this.#lifecycleGen;
		await this.#runProjectionSerialized(gen).catch(() => {});
		// NEVER swallow `#reconcileAlarm()` errors — propagate 503 so PikaDO keeps `repair_state = 'pending'`!
		try {
			await this.#reconcileAlarm();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				status: 503,
				code: "alarm_schedule_failed",
				message: `Failed to schedule archive-repair alarm after commit: ${msg}`,
			};
		}
		return { ok: true };
	}

	async #handlePurge(): Promise<Response> {
		await this.#executePurge();
		return jsonResponse({ ok: true, purged: true });
	}

	// -------------------------------------------------------------------------
	// RFC-014 / RFC-015 / RFC-016: Atomic Internal Admission, Pause Cutoff, & Release

	async #handleInternalAdmit(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_REQUEST_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let rawBody: InternalAdmitRequestBody;
		try {
			rawBody = JSON.parse(bodyRes.text) as InternalAdmitRequestBody;
		} catch {
			return errorResponse(400, "invalid_json", "Request body must be valid JSON");
		}
		return this.#admitInternalRequestBody(rawBody);
	}

	async #admitInternalRequestBody(rawBody: InternalAdmitRequestBody): Promise<Response> {
		const meta = await this.#readHostMeta();
		if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");
		await this.#ensureHostSchemaColumns();
		await this.#ensureColdApprovalRecoveryChecked();

		const normalized = await normalizeInternalAdmitBody(rawBody, meta.conversation_id);
		const db = this.#ensureDb();

		// 1. M5 Receipt-Before-Seal: check durable `host_internal_receipts` BEFORE sealed / released!
		const existingReceipt = await db.get<HostInternalReceiptRow>(
			`SELECT * FROM host_internal_receipts WHERE producer = ? AND occurrence_id = ? AND recipient = ?`,
			normalized.producer,
			normalized.occurrenceId,
			normalized.recipient,
		);
		if (existingReceipt) {
			if (existingReceipt.content_digest !== normalized.contentDigest) {
				return errorResponse(
					409,
					"digest_mismatch",
					"Internal admission key was already recorded with a different contentDigest",
				);
			}
			return jsonResponse({
				ok: true,
				admitted: existingReceipt.outcome === "admitted",
				deduplicated: true,
				submissionId: existingReceipt.submission_id,
				discardedStaleEpoch: existingReceipt.outcome === "discarded_stale_epoch",
			});
		}

		// P2 Finding #8 + M5 crash-safety: ALWAYS check `PikaInternalReceiptDoc` alongside
		// `host_internal_receipts` BEFORE checking sealed / released OR `botEpoch < conv_min_epoch`,
		// so a crash between `conversation.commit()` and the `host_internal_receipts` mirror
		// NEVER overwrites an already-admitted receipt as `discarded_stale_epoch`!
		try {
			const { harness } = await this.#ensureOpen();
			const docKey = await makeInternalReceiptDocKey(normalized.producer, normalized.occurrenceId, normalized.recipient);
			const docSnap = await harness.snapshot(PikaInternalReceiptDoc, ROOT_CONVERSATION_ID, docKey, BACKGROUND_CONTEXT);
			if (docSnap?.recorded) {
				if (docSnap.contentDigest !== normalized.contentDigest) {
					return errorResponse(
						409,
						"digest_mismatch",
						"Internal admission key was already recorded with a different contentDigest",
					);
				}
				await db
					.transaction(async (tx) => {
						await tx.run(
							`INSERT OR IGNORE INTO host_internal_receipts (
								producer, occurrence_id, recipient, content_digest, submission_id, outcome, admitted_at
							) VALUES (?, ?, ?, ?, ?, ?, ?)`,
							normalized.producer,
							normalized.occurrenceId,
							normalized.recipient,
							docSnap.contentDigest,
							docSnap.submissionId,
							docSnap.outcome,
							docSnap.admittedAt,
						);
					})
					.catch(() => {});
				return jsonResponse({
					ok: true,
					admitted: docSnap.outcome === "admitted",
					deduplicated: true,
					submissionId: docSnap.submissionId,
					discardedStaleEpoch: docSnap.outcome === "discarded_stale_epoch",
				});
			}
		} catch {
			// If DO cannot open cleanly while sealed/released, proceed to sealed/released check below
		}

		if (meta.released === 1) {
			return errorResponse(410, "conversation_released", "Conversation has been released");
		}
		if (meta.sealed === 1) {
			return errorResponse(409, "conversation_sealed", "Conversation is sealed");
		}

		// 2. Enforce immutable `trustClass` and `projectId` against `host_meta`!
		if (normalized.trustClass !== meta.trust_class || normalized.projectId !== (meta.project_id ?? null)) {
			return errorResponse(
				409,
				"immutable_context_mismatch",
				"Admission trustClass or projectId does not match immutable Conversation context",
				{
					expectedTrustClass: meta.trust_class,
					receivedTrustClass: normalized.trustClass,
					expectedProjectId: meta.project_id,
					receivedProjectId: normalized.projectId,
				},
			);
		}

		// 3. Bot epoch fence (BotPauseFence.tla NoStaleDelayedAdmitRuns):
		if (meta.owner_kind !== "human" && normalized.botEpoch === undefined) {
			return errorResponse(400, "missing_bot_epoch", "botEpoch is required for Bot internal admissions");
		}
		if (normalized.botEpoch !== undefined && normalized.botEpoch < meta.conv_min_epoch) {
			const nowMs = this.#now();
			await db.transaction(async (tx) => {
				await tx.run(
					`INSERT OR IGNORE INTO host_internal_receipts (
						producer, occurrence_id, recipient, content_digest, submission_id, outcome, admitted_at
					) VALUES (?, ?, ?, ?, NULL, 'discarded_stale_epoch', ?)`,
					normalized.producer,
					normalized.occurrenceId,
					normalized.recipient,
					normalized.contentDigest,
					Math.trunc(nowMs),
				);
			});
			return jsonResponse({
				ok: true,
				admitted: false,
				deduplicated: false,
				submissionId: null,
				discardedStaleEpoch: true,
				convMinEpoch: meta.conv_min_epoch,
			});
		}

		const quotaRefusal = this.#storageQuotaRefusal();
		if (quotaRefusal) {
			await this.#markStorageFullReportPending();
			return quotaRefusal;
		}

		// RFC-016 §3.3 Bot budget pre-admission gate (`spent < cap`, no in-flight reservation):
		// a denied Bot turn never opens the harness or commits an inbox row. Classification
		// (Astra P1-3): genuine cap exhaustion latches the durable `bot_budget_exceeded` attention
		// state and refuses terminally; transient check failures refuse THIS attempt with a
		// retryable 503-shaped error (never latched — the next admission re-checks fresh).
		if (meta.owner_kind !== "human" && meta.bot_id) {
			const budgetRefusal = await this.#enforceBotBudgetGate(meta, db);
			if (budgetRefusal) return budgetRefusal;
		}

		const { harness, conversation } = await this.#ensureOpen();

		// Optionally update toolEffects / allowedMemoryScopes from admission BEFORE computing schemas & running turn
		const effectiveToolEffectsJson =
			rawBody.toolEffects && typeof rawBody.toolEffects === "object" && !Array.isArray(rawBody.toolEffects)
				? JSON.stringify(rawBody.toolEffects)
				: meta.tool_effects_json;
		const effectiveMemoryScopesJson = Array.isArray(rawBody.allowedMemoryScopes)
			? JSON.stringify(rawBody.allowedMemoryScopes.filter((s): s is string => typeof s === "string"))
			: meta.allowed_memory_scopes_json;
		const toolPolicyChanged =
			effectiveToolEffectsJson !== meta.tool_effects_json ||
			effectiveMemoryScopesJson !== meta.allowed_memory_scopes_json;

		// 4. Separated Bot first-turn prompt budgets (4,096 persona/memory + 12,288 tool schemas)
		// and model-aware context-window admission (RFC-014 §4.1)!
		let contentOverride: UserInput | undefined;
		let configuredToolsThisAdmit = false;
		const isFirstTurn = meta.projected_entry_id === 0 && !(await this.#hasUnprojectedEntries(0));
		let contextReserveTokens: number | undefined;
		if (meta.owner_kind !== "human") {
			const allRegisteredTools = this.#registry!.snapshot()
				.tools()
				.map((t) => t.tool);
			const selectToolsByName = (names: readonly string[]) => {
				const allowed = new Set(names);
				return allRegisteredTools.filter((t) => allowed.has(t.name));
			};
			const persona = measureBotFirstTurnPersonaBytes({
				pinnedLanguage: meta.pinned_language,
				soulMd: meta.soul_md,
			});
			const baseSystemBytes = persona.baseSystemBytes;
			const soulMdBytes = persona.soulMdBytes;
			const measureSchemasBytes = (tools: readonly ToolRegistration[]) =>
				measureRegisteredToolSchemasBytes(tools);

			let enabledToolNames = computeEnabledCloudToolNames(
				parseToolsJson(meta.tools_json),
				meta.data_access_mode,
				documentsAvailable(this.env),
				{
					ownerKind: meta.owner_kind,
					toolEffects: parseToolEffectsJson(effectiveToolEffectsJson),
					allowedMemoryScopes: parseAllowedMemoryScopesJson(effectiveMemoryScopesJson),
				},
			);
			let selectedTools = selectToolsByName(enabledToolNames);
			let budgetOutcome = checkBotFirstTurnPromptBudget({
				baseSystemBytes,
				toolSchemasBytes: measureSchemasBytes(selectedTools),
				soulMdBytes,
				pinnedMemory: isFirstTurn ? normalized.pinnedMemory : undefined,
			});
			let narrowedTools = false;

			if (
				!budgetOutcome.ok &&
				isFirstTurn &&
				normalized.triggerKind === "owner_doc_batch" &&
				enabledToolNames.some((name) => name.startsWith("document_"))
			) {
				// Stage 1: Narrow to document-batch tools (DOCUMENT_TOOL_NAMES + memory_read + memory_save + bot_* already enabled)
				const docBatchAllowSet = new Set<string>([...DOCUMENT_TOOL_NAMES, "memory_read", "memory_save"]);
				const stage1Names = enabledToolNames.filter(
					(name) => docBatchAllowSet.has(name) || name.startsWith("bot_"),
				);
				const stage1Tools = selectToolsByName(stage1Names);
				const stage1Outcome = checkBotFirstTurnPromptBudget({
					baseSystemBytes,
					toolSchemasBytes: measureSchemasBytes(stage1Tools),
					soulMdBytes,
					pinnedMemory: normalized.pinnedMemory,
				});
				if (stage1Outcome.ok) {
					enabledToolNames = stage1Names;
					selectedTools = stage1Tools;
					budgetOutcome = stage1Outcome;
					narrowedTools = true;
				} else if (normalized.targetDocId) {
					// Stage 2: Narrow further to core single-document tools when targetDocId is set
					const coreSingleDocAllowSet = new Set<string>([
						"document_read",
						"document_links",
						"document_comments",
						"document_reply",
						"document_edit",
						"document_script",
						"document_picture",
						"document_output",
						"memory_read",
					]);
					const stage2Names = stage1Names.filter((name) => coreSingleDocAllowSet.has(name));
					const stage2Tools = selectToolsByName(stage2Names);
					const stage2Outcome = checkBotFirstTurnPromptBudget({
						baseSystemBytes,
						toolSchemasBytes: measureSchemasBytes(stage2Tools),
						soulMdBytes,
						pinnedMemory: normalized.pinnedMemory,
					});
					if (stage2Outcome.ok) {
						enabledToolNames = stage2Names;
						selectedTools = stage2Tools;
						budgetOutcome = stage2Outcome;
						narrowedTools = true;
					} else {
						budgetOutcome = stage2Outcome;
					}
				} else {
					budgetOutcome = stage1Outcome;
				}
			}

			if (!budgetOutcome.ok) {
				const message =
					budgetOutcome.reason === "schema_budget_exceeded"
						? `Bot first-turn selected tool schemas (${budgetOutcome.schemaTokens} est. tokens) exceed ${budgetOutcome.schemaLimitTokens}-token schema budget`
						: `Bot first-turn fixed persona prompt (${budgetOutcome.fixedTokens} est. tokens) exceeds ${budgetOutcome.limitTokens}-token persona/memory budget`;
				return errorResponse(400, "prompt_budget_exceeded", message, {
					reason: budgetOutcome.reason,
					fixedTokens: budgetOutcome.fixedTokens,
					limitTokens: budgetOutcome.limitTokens,
					schemaTokens: budgetOutcome.schemaTokens,
					schemaLimitTokens: budgetOutcome.schemaLimitTokens,
				});
			}
			if (isFirstTurn || toolPolicyChanged || narrowedTools) {
				await conversation.configure({ tools: selectedTools }, BACKGROUND_CONTEXT);
				configuredToolsThisAdmit = true;
			}
			if (isFirstTurn && budgetOutcome.pinnedMemory && budgetOutcome.pinnedMemory.length > 0) {
				const pinnedPrefix = formatPinnedMemoryBlock(budgetOutcome.pinnedMemory);
				if (typeof normalized.content === "string") {
					contentOverride = `${pinnedPrefix}${normalized.content}`;
				} else {
					contentOverride = [{ type: "text" as const, text: pinnedPrefix }, ...normalized.content];
				}
			}
			const fixedPersonaTokens = Math.ceil((baseSystemBytes + soulMdBytes) / 3);
			const selectedSchemaTokens = Math.ceil(measureSchemasBytes(selectedTools) / 3);
			contextReserveTokens = fixedPersonaTokens + selectedSchemaTokens;
		}

		if (toolPolicyChanged) {
			if (!configuredToolsThisAdmit) {
				const nextEffects = parseToolEffectsJson(effectiveToolEffectsJson);
				const nextEnabled = computeEnabledCloudToolNames(
					parseToolsJson(meta.tools_json),
					meta.data_access_mode,
					documentsAvailable(this.env),
					{
						ownerKind: meta.owner_kind,
						toolEffects: nextEffects,
						allowedMemoryScopes: parseAllowedMemoryScopesJson(effectiveMemoryScopesJson),
					},
				);
				const selectedTools = this.#registry!.snapshot()
					.tools()
					.map((t) => t.tool)
					.filter((t) => nextEnabled.includes(t.name));
				await conversation.configure({ tools: selectedTools }, BACKGROUND_CONTEXT);
			}
			await db.transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET tool_effects_json = ?,
					     allowed_memory_scopes_json = ?
					 WHERE singleton = 1`,
					effectiveToolEffectsJson,
					effectiveMemoryScopesJson,
				);
			});
			await this.#readHostMeta();
		}

		const modelMeta = parseModelMeta(meta.model_meta_json);
		if (meta.owner_kind !== "human" && contextReserveTokens !== undefined) {
			const budget = evaluateBotContextWindowBudget(modelMeta, contextReserveTokens);
			if (budget.hasWindow && !budget.ok) {
				return errorResponse(
					400,
					"prompt_budget_exceeded",
					`Model context window (${budget.contextWindow} est. tokens) cannot fit max output (${budget.maxTokens}) plus Bot system reserve (${budget.reserveTokens}: persona + selected tool schemas)`,
					{
						reason: "context_window_insufficient",
						contextWindow: budget.contextWindow,
						maxTokens: budget.maxTokens,
						reserveTokens: budget.reserveTokens,
						availableInputTokens: budget.availableInputTokens,
						headroomTokens: budget.headroomTokens,
					},
				);
			}
		}
		let activeContextTokensForAdmit = 0;
		if (meta.owner_kind !== "human" && !isFirstTurn) {
			const ctxView = await conversation.context(BACKGROUND_CONTEXT);
			activeContextTokensForAdmit = estimateActiveContextTokens(ctxView.messages, {
				excludeSystemBaseline: true,
			});
		}
		const nowMs = this.#now();

		if (this.#onBeforeInternalAdmitCommitForTest) {
			await this.#onBeforeInternalAdmitCommitForTest();
		}

		// 5. Atomic commit inside ONE `conversation.commit`: receipt + atomic convMinEpoch check + submissionId + inbox row!
		const admitRes = await this.#withPreAdmitAlarm(60_000, async () => {
			return admitInternalAtomically(
				conversation,
				normalized,
				{
					modelMeta,
					hostSealed: meta.sealed === 1,
					hostReleased: meta.released === 1,
					hostConvMinEpoch: meta.conv_min_epoch,
					nowMs,
					contentOverride,
					...(meta.owner_kind !== "human" && contextReserveTokens !== undefined
						? { contextReserveTokens, activeContextTokens: activeContextTokensForAdmit }
						: {}),
				},
				BACKGROUND_CONTEXT,
			);
		});

		// Mirror durable receipt + stamp turn-level botEpoch & triggerKind into host_meta BEFORE resuming turn!
		await db.transaction(async (tx) => {
			await tx.run(
				`INSERT OR IGNORE INTO host_internal_receipts (
					producer, occurrence_id, recipient, content_digest, submission_id, outcome, admitted_at
				) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				normalized.producer,
				normalized.occurrenceId,
				normalized.recipient,
				normalized.contentDigest,
				admitRes.submissionId,
				admitRes.outcome,
				Math.trunc(nowMs),
			);
			if (!admitRes.deduplicated && admitRes.admitted) {
				const preservesHopsWhenOmitted =
					normalized.kind === "approval_result" || normalized.kind === "wait_fired";
				const shouldStampHops =
					!admitRes.queued && (normalized.hops !== undefined || !preservesHopsWhenOmitted);
				const stampedHops = normalized.hops !== undefined ? Math.trunc(normalized.hops) : 0;
				const shouldStampAdmissionId =
					!admitRes.queued && (normalized.admissionId !== null || !preservesHopsWhenOmitted);
				await tx.run(
					`UPDATE host_meta
					 SET state = 'active',
					     init_check_at = NULL,
					     active_turn_bot_epoch = CASE
					         WHEN ? = 0 THEN ?
					         ELSE COALESCE(active_turn_bot_epoch, ?)
					     END,
					     active_trigger_kind = CASE
					         WHEN ? = 0 THEN ?
					         ELSE COALESCE(active_trigger_kind, ?)
					     END,
					     active_target_doc_id = CASE
					         WHEN ? = 0 THEN ?
					         ELSE COALESCE(active_target_doc_id, ?)
					     END,
					     active_target_room = CASE
					         WHEN ? = 0 THEN ?
					         ELSE COALESCE(active_target_room, ?)
					     END,
					     active_turn_hops = CASE
					         WHEN ? = 1 THEN ?
					         ELSE active_turn_hops
					     END,
					     active_admission_id = CASE
					         WHEN ? = 1 THEN ?
					         ELSE active_admission_id
					     END,
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1,
					     last_turn_at = MAX(COALESCE(last_turn_at, 0), ?)
					 WHERE singleton = 1`,
					admitRes.queued ? 1 : 0,
					normalized.botEpoch ?? null,
					normalized.botEpoch ?? null,
					admitRes.queued ? 1 : 0,
					normalized.triggerKind,
					normalized.triggerKind,
					admitRes.queued ? 1 : 0,
					normalized.targetDocId,
					normalized.targetDocId,
					admitRes.queued ? 1 : 0,
					normalized.targetRoom,
					normalized.targetRoom,
					shouldStampHops ? 1 : 0,
					stampedHops,
					shouldStampAdmissionId ? 1 : 0,
					normalized.admissionId,
					Math.trunc(nowMs),
				);
			}
		});
		await this.#readHostMeta();

		if (!admitRes.deduplicated && admitRes.admitted) {
			harness.resume();
		}
		await this.#reconcileAlarm().catch(() => {});

		return jsonResponse({
			ok: true,
			admitted: admitRes.admitted,
			deduplicated: admitRes.deduplicated,
			submissionId: admitRes.submissionId,
			queued: admitRes.queued,
			discardedStaleEpoch: admitRes.discardedStaleEpoch,
			...(admitRes.discardedStaleEpoch ? { convMinEpoch: admitRes.convMinEpoch ?? meta.conv_min_epoch } : {}),
		});
	}

	/**
	 * Epoch-fenced Bot Pause cutoff (`POST /__internal/pause-cutoff`, `BotPauseFence.tla` & `ApprovalToolPark.tla`):
	 * - Advances `conv_min_epoch := MAX(conv_min_epoch, abortEpoch)` immediately.
	 * - Cancels all `open` `host_approvals` with `bot_epoch < abortEpoch`.
	 * - Aborts running Pi turn ONLY if `runningTurnEpoch < abortEpoch` (NEVER kills `>= abortEpoch`!).
	 * - Purges stale queued Bot inbox items with `botEpoch < abortEpoch`.
	 * - Holds cutoff ACK (`acked: false, holdingForExecutingApproval: true`) if ANY approval is `'executing'`!
	 */
	async #handlePauseCutoff(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let body: PauseCutoffRequestBody;
		try {
			body = JSON.parse(bodyRes.text) as PauseCutoffRequestBody;
		} catch {
			return errorResponse(400, "invalid_json", "Invalid JSON body");
		}
		if (!body || typeof body !== "object" || !Number.isSafeInteger(body.abortEpoch) || body.abortEpoch < 1) {
			return errorResponse(400, "bad_request", "Valid positive integer abortEpoch is required");
		}

		return this.#runLifecycle(async () => {
			if (this.#purged) return errorResponse(410, "conversation_deleted", "Conversation has been purged");
			const meta = await this.#readHostMeta();
			if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");
			await this.#ensureHostSchemaColumns();
			await this.#ensureColdApprovalRecoveryChecked();

			if (meta.owner_kind === "human") {
				return errorResponse(409, "not_a_bot_conversation", "Pause cutoff applies only to Bot conversations");
			}
			if (meta.bot_id && body.botId && meta.bot_id !== body.botId) {
				return errorResponse(409, "bot_id_mismatch", "botId does not match conversation owner");
			}

			const db = this.#ensureDb();
			const nowMs = this.#now();

			// 1. Immediately advance `conv_min_epoch := MAX(conv_min_epoch, abortEpoch)`!
			await db.transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET conv_min_epoch = MAX(conv_min_epoch, ?)
					 WHERE singleton = 1`,
					body.abortEpoch,
				);
			});
			const updatedMeta = (await this.#readHostMeta())!;

			// 2. Cancel all `open` approvals with `bot_epoch < abortEpoch` and eagerly sync projection
			//    to Edge so paused approvals clear Needs-you immediately without waiting for alarm.
			const cancelledOnCutoff = await cancelOpenApprovalsTx(db, {
				beforeBotEpoch: body.abortEpoch,
				reason: "bot_pause_cutoff",
				nowMs,
			});
			if (cancelledOnCutoff.length > 0) {
				await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
			}

			// 3. Atomic Pi-tx epoch fence (`adm.convMinEpoch = Math.max(..., abortEpoch)`),
			//    epoch-fenced turn abort & stale queued inbox purge (NoAbortKillsCurrentEpochTurn!)
			let abortedTurn = false;
			let purgedQueuedCount = 0;
			let fencedConvMinEpoch = updatedMeta.conv_min_epoch;
			if (updatedMeta.sealed === 0 && updatedMeta.released === 0 && this.#permanentOpenError === undefined) {
				const { harness, conversation } = await this.#ensureOpen();
				const fenced = await fenceBotInboxAndInspectRun(
					conversation,
					body.abortEpoch,
					updatedMeta.active_turn_bot_epoch,
					BACKGROUND_CONTEXT,
				);
				purgedQueuedCount = fenced.purgedQueuedCount;
				fencedConvMinEpoch = Math.max(fencedConvMinEpoch, fenced.convMinEpoch);
				if (fenced.shouldAbortRun && fenced.liveRunTaskId !== null) {
					abortedTurn = true;
					await this.#withPreAdmitAlarm(60_000, async () => {
						await harness.abortTask(fenced.liveRunTaskId as never, BACKGROUND_CONTEXT).catch(async () => {
							await conversation.abort(BACKGROUND_CONTEXT, { background: true });
						});
						const { context: waitCtx, cancel } = withCancel(BACKGROUND_CONTEXT);
						const timer = setTimeout(() => cancel(new Error("pause_cutoff_abort_wait_timeout")), 5_000);
						try {
							await harness.waitForTask(fenced.liveRunTaskId as never, waitCtx).catch(() => {});
						} finally {
							clearTimeout(timer);
						}
					});
					await db.transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta
							 SET active_turn_bot_epoch = CASE
							         WHEN COALESCE(active_turn_bot_epoch, 0) < ? THEN NULL
							         ELSE active_turn_bot_epoch
							     END,
							     meta_dirty = 1,
							     meta_dirty_gen = meta_dirty_gen + 1
							 WHERE singleton = 1`,
							body.abortEpoch,
						);
					});
					await this.#readHostMeta();
				}
			}

			// Settle delivery receipts for approvals cancelled by this cutoff (`discarded_stale_epoch` -> clears pending flag).
			for (const cancelledRow of cancelledOnCutoff) {
				await this.#enqueueApprovalResultAdmission(cancelledRow).catch(() => {});
			}

			// 4. Check if ANY approval is currently `'executing'` -> hold cutoff ACK (`NoCutoffAckWhileExecuting`)!
			const executingCount = await countExecutingApprovals(db);
			const finalMeta = (await this.#readHostMeta())!;
			const effectiveConvMinEpoch = Math.max(finalMeta.conv_min_epoch, fencedConvMinEpoch);
			if (executingCount > 0) {
				await db.transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta
						 SET pending_cutoff_ack_epoch = MAX(COALESCE(pending_cutoff_ack_epoch, 0), ?)
						 WHERE singleton = 1`,
						body.abortEpoch,
					);
				});
				await this.#readHostMeta();
				await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
				await this.#reconcileAlarm().catch(() => {});
				return jsonResponse({
					ok: true,
					acked: false,
					holdingForExecutingApproval: true,
					executingApprovals: executingCount,
					convMinEpoch: effectiveConvMinEpoch,
					abortEpoch: body.abortEpoch,
					abortedTurn,
					purgedQueuedCount,
				});
			}

			await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
			await this.#reconcileAlarm().catch(() => {});
			return jsonResponse({
				ok: true,
				acked: true,
				holdingForExecutingApproval: false,
				convMinEpoch: effectiveConvMinEpoch,
				abortEpoch: body.abortEpoch,
				abortedTurn,
				purgedQueuedCount,
			});
		});
	}

	/**
	 * Freeze/drain `POST /__internal/release` (RFC-016 §4.2, Astra F4):
	 * Verifies ALL 4 local preconditions without mutating state on failure:
	 * 1. `harness.inspect()` -> zero live tasks (`inspection.tasks.length === 0`)
	 * 2. `InboxDoc.items.length === 0`
	 * 3. Zero `host_approvals` in `state IN ('open', 'executing')`, `exec_recovery = 1`, or `proj_dirty = 1` (plus no pending cutoff ACK)
	 * 4. Zero unprojected entries AND `host_archive_watermarks.outbox_bytes === 0`
	 */
	async #handleRelease(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let scheduledRelease = false;
		if (bodyRes.text.trim().length > 0) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(bodyRes.text);
			} catch {
				return errorResponse(400, "invalid_json", "Request body must be valid JSON");
			}
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const body = parsed as Record<string, unknown>;
				scheduledRelease = body.scheduled === true || body.ifIdle === true;
			}
		}
		return this.#runLifecycle(async () => {
			if (this.#purged) {
				return errorResponse(410, "conversation_deleted", "Conversation has been purged");
			}
			const meta = await this.#readHostMeta();
			if (!meta) {
				return errorResponse(404, "not_found", "Conversation not initialized");
			}
			await this.#ensureHostSchemaColumns();
			await this.#ensureColdApprovalRecoveryChecked();

			// Require isolated `bot_automated` ownerKind BEFORE inspecting or freezing `PikaAdmissionDoc.sealed`!
			if (meta.owner_kind !== "bot_automated") {
				return errorResponse(
					409,
					"release_requires_bot_automated",
					"Only isolated bot_automated conversations can be released",
					{ ownerKind: meta.owner_kind },
				);
			}

			if (meta.released === 1) {
				return jsonResponse({
					ok: true,
					frozenForRelease: true,
					idempotent: true,
					sessionId: meta.session_id,
					projectedEntryId: meta.projected_entry_id,
				});
			}

			const { harness, conversation } = await this.#ensureOpen();
			const db = this.#ensureDb();
			// Flush/reconcile Bot usage accounting BEFORE the freeze gate so release can never
			// drop an unrecorded final turn or an undelivered durable spend row.
			if (meta.owner_kind === "bot_automated" && meta.bot_id) {
				await this.#flushBotBudgetAccounting(meta, true).catch(() => {});
			}
			const reasons: string[] = [];

			// 1. Explicit authoritative active-turn / active-tool checks (NOT merely empty inbox!)
			const liveState = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			if (liveState?.run !== undefined) {
				reasons.push("active_turn");
			}
			if ((liveState?.compactions?.length ?? 0) > 0) {
				reasons.push("active_compaction");
			}
			const inspection = await harness.inspect(BACKGROUND_CONTEXT);
			if (inspection.tasks.length > 0) {
				reasons.push("live_tasks_active");
			}

			// 2. Empty inbox / pending-wake check
			const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			if ((inbox?.items.length ?? 0) > 0) {
				reasons.push("inbox_not_empty");
			}

			// 3. Zero open/executing/recovery/dirty/undelivered host_approvals & zero pending cutoff ACK
			const aprCheck = await inspectApprovalsForRelease(db);
			if (aprCheck.activeCount > 0) reasons.push("approvals_active");
			if (aprCheck.recoveryCount > 0) reasons.push("approvals_recovery_pending");
			if (aprCheck.dirtyCount > 0) reasons.push("approvals_projection_dirty");
			if (aprCheck.pendingDeliveryCount > 0) reasons.push("approvals_result_delivery_pending");
			if (meta.pending_cutoff_ack_epoch !== null) reasons.push("pause_cutoff_ack_pending");

			// 4. Zero unprojected entries AND outbox_bytes === 0
			this.#hasUnprojectedHint = false;
			if (await this.#hasUnprojectedEntries(meta.projected_entry_id)) {
				reasons.push("unprojected_entries_pending");
			}
			const wm = await db.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
			if ((wm?.outbox_bytes ?? 0) > 0) {
				reasons.push("archive_outbox_not_empty");
			}
			if (await this.#hasPendingBotBudgetAccounting()) {
				reasons.push("bot_usage_accounting_pending");
			}

			if (reasons.length > 0) {
				if (scheduledRelease) {
					return errorResponse(409, "conversation_busy", "Conversation is busy; scheduled release deferred", {
						reasons,
					});
				}
				return errorResponse(409, "release_not_idle", "Conversation is not cleanly idle for release", { reasons });
			}

			// Atomically seal admission & mark released = 1!
			let admSealedSet = false;
			let releaseCommitted = false;
			try {
				await conversation.commit(async (tx) => {
					const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
					const curInbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
					if (live.run !== undefined || (live.compactions?.length ?? 0) > 0 || curInbox.items.length > 0) {
						const raceReasons = [
							...(live.run !== undefined ? ["active_turn"] : []),
							...(live.compactions?.length ? ["active_compaction"] : []),
							...(curInbox.items.length > 0 ? ["inbox_not_empty"] : []),
						];
						throw new AdmissionError(
							409,
							scheduledRelease ? "conversation_busy" : "release_not_idle",
							scheduledRelease
								? "Conversation became busy during scheduled release freeze"
								: "Conversation became busy during release freeze",
							{ reasons: raceReasons },
						);
					}
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					adm.sealed = true;
					adm.pausedTaskId = null;
				}, BACKGROUND_CONTEXT);
				admSealedSet = true;

				// Re-verify final zero-live-task + SQLite preconditions before committing `released = 1`
				const finalInspection = await harness.inspect(BACKGROUND_CONTEXT);
				const finalApr = await inspectApprovalsForRelease(db);
				const finalWm = await db.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
				const freezeMeta = await this.#readHostMeta();
				if (freezeMeta && freezeMeta.owner_kind === "bot_automated" && freezeMeta.bot_id) {
					await this.#flushBotBudgetAccounting(freezeMeta, true).catch(() => {});
				}
				const postReasons: string[] = [];
				if (finalInspection.tasks.length > 0) postReasons.push("live_tasks_active");
				if (finalApr.activeCount > 0) postReasons.push("approvals_active");
				if (finalApr.recoveryCount > 0) postReasons.push("approvals_recovery_pending");
				if (finalApr.dirtyCount > 0) postReasons.push("approvals_projection_dirty");
				if (finalApr.pendingDeliveryCount > 0) postReasons.push("approvals_result_delivery_pending");
				if ((finalWm?.outbox_bytes ?? 0) > 0) postReasons.push("archive_outbox_not_empty");
				if (await this.#hasPendingBotBudgetAccounting()) postReasons.push("bot_usage_accounting_pending");
				if (postReasons.length > 0) {
					if (scheduledRelease) {
						return errorResponse(409, "conversation_busy", "Conversation became busy during scheduled release freeze", {
							reasons: postReasons,
						});
					}
					return errorResponse(409, "release_not_idle", "Conversation became non-idle during release freeze", {
						reasons: postReasons,
					});
				}

				const changed = await db.transaction(async (tx) => {
					return tx.runCounted(
						`UPDATE host_meta
						 SET sealed = 1,
						     released = 1,
						     state = 'active',
						     init_check_at = NULL,
						     exec_paused = 0,
						     paused_task_id = NULL,
						     active_turn_bot_epoch = NULL,
						     budget_yield_pending = 0,
						     budget_yield_until = NULL,
						     open_retry_attempts = 0,
						     next_open_retry_at = NULL,
						     pending_language_pending = 0,
						     pending_language = NULL,
						     pending_language_revision = NULL,
						     config_sync_pending = 0,
						     rejected_config_revision = NULL,
						     projection_blocked_until_ack = 0,
						     archive_retry_attempts = 0,
						     control_retry_attempts = 0,
						     meta_retry_attempts = 0,
						     meta_dirty = 0,
						     next_meta_retry_at = NULL,
						     next_archive_retry_at = NULL,
						     next_control_retry_at = NULL
						 WHERE singleton = 1 AND owner_kind = 'bot_automated'`,
					);
				});
				if (changed !== 1) {
					return errorResponse(
						409,
						"release_requires_bot_automated",
						"Only isolated bot_automated conversations can be released",
					);
				}
				releaseCommitted = true;

				const releasedMeta = (await this.#readHostMeta())!;
				this.#invalidateConfigCache();
				this.#lifecycleGen += 1;
				this.#piWake = harness.wake();
				await this.#reconcileAlarm().catch(() => {});

				return jsonResponse({
					ok: true,
					frozenForRelease: true,
					sessionId: releasedMeta.session_id,
					projectedEntryId: releasedMeta.projected_entry_id,
				});
			} finally {
				if (admSealedSet && !releaseCommitted && !this.#purged) {
					await conversation
						.commit(async (tx) => {
							const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
							adm.sealed = false;
						}, BACKGROUND_CONTEXT)
						.catch(() => {});
				}
			}
		});
	}

	/**
	 * Bounded retryable purge (RFC-010 §4.2.5 item 3):
	 * - Serialized under `#lifecycleQueue`, works even when `#openError !== undefined` or empty DO!
	 * - Sets `#purged = true`, bumps `#lifecycleGen`, closes SSE
	 * - Bounds abort/close/in-flight waits to `<= 3 s`
	 * - Calls `await this.ctx.storage.deleteAll()` directly!
	 */
	async #executePurge(): Promise<void> {
		return this.#runLifecycle(async () => {
			// Never wipe DO state while Bot usage accounting still has unrecorded/undelivered spend.
			const prePurgeMeta = await this.#readHostMeta().catch(() => null);
			if (prePurgeMeta && prePurgeMeta.owner_kind !== "human" && prePurgeMeta.bot_id) {
				await this.#flushBotBudgetAccounting(prePurgeMeta, true, true).catch(() => {});
				if (await this.#hasPendingBotBudgetAccounting().catch(() => false)) {
					throw new Error("bot_usage_accounting_pending: refusing to purge DO state before Bot usage ACK");
				}
			}
			this.#purged = true;
			this.#lifecycleGen += 1;

			const hub = this.#sseHub;
			this.#sseHub = undefined;
			if (hub) {
				await hub.closeAll("purged").catch(() => {});
			}

			this.#commitObs?.detach();
			this.#commitObs = undefined;

			const conversation = this.#conversation;
			const projectInFlight = this.#projectInFlight;
			const flushInFlight = this.#flushInFlight;
			const historyPass = this.#historyPassInFlight;
			const harness = this.#harness;
			const cleanup = async () => {
				if (conversation) {
					await conversation.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => {});
				}
				if (projectInFlight) {
					await projectInFlight.catch(() => {});
				}
				if (flushInFlight) {
					await flushInFlight.catch(() => {});
				}
				// Close the old harness before waiting for the pass; the race may already have cleared #harness.
				if (harness) {
					await harness.close(BACKGROUND_CONTEXT).catch(() => {});
				}
				if (historyPass) {
					await historyPass.catch(() => {});
				}
			};

			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				cleanup(),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, PURGE_WAIT_BUDGET_MS);
				}),
			]);
			if (timer !== undefined) clearTimeout(timer);

			this.#harness = undefined;
			this.#conversation = undefined;
			this.#registry = undefined;
			this.#models = undefined;
			this.#db = undefined;
			this.#metaCache = null;
			this.#configCache = null;
			this.#permanentOpenError = undefined;
			this.#piWakeLoaded = false;
			this.#piWake = { active: false };
			this.#openRetryAttempts = 0;
			this.#nextOpenRetryAt = null;
			this.#isRunActive = false;
			this.#lastRunFailureTaskId = null;
			this.#storageFullDetected = false;
			this.#hostSchemaEnsured = false;
			this.#historyReader = undefined;
			this.#historyWriter = undefined;
			this.#historyNextAt = null;
			this.#historyAttempts = 0;
			this.#historyLastResult = undefined;
			this.#historyHalted = false;
			this.#historyResetRequested = false;
			this.#coldRecoveryChecked = false;
			this.#nextApprovalSyncRetryAt = null;
			this.#approvalSyncRetryAttempts = 0;
			this.#activeBudget = null;
			this.#pendingObservedTimes.clear();

			// Just before deleteAll: remove this chat's history objects. If any step fails the database stays.
			try {
				let purgePrefix: string | undefined;
				const db = this.#ensureDb();
				const metaTable = await db.get(
					`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_meta'`,
				);
				if (metaTable) {
					const row = await db.get<{ uid: string; conversation_id: string }>(
						`SELECT uid, conversation_id FROM host_meta WHERE singleton = 1`,
					);
					if (row) purgePrefix = historyPrefix(row.uid, row.conversation_id);
				}
				if (purgePrefix) {
					await purgeHistory(db, this.#historyBucket(), purgePrefix, this.#now());
				}
			} catch (err) {
				// Keep the database for the next retry; no new copy starts in this object after a failed purge.
				this.#purged = false;
				this.#historyHalted = true;
				this.#historyNextAt = null;
				throw err;
			}

			// Atomically wipe both SQLite and DO alarm!
			await this.ctx.storage.deleteAll();
		});
	}

	// -------------------------------------------------------------------------
	// Public/Edge-Forwarded Runtime Endpoints: status, messages, commands, export, events

	async #handleStatus(isHead: boolean): Promise<Response> {
		const meta = await this.#readHostMeta();
		if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");

		let usage = null;
		let inboxCount = 0;
		let contextUsage: { tokens: number; contextWindow: number; percent: number } | null = null;
		let activeContextBytes: number | null = null;
		let activeContextTokens: number | null = null;
		let contextReserveTokens = CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS;
		let botPromptReserve: { fixedPersonaTokens: number; selectedSchemaTokens: number } | null = null;
		let availableInputContextTokens: number | null = null;
		let pendingInboxTokens = 0;
		let status: CloudStatus = meta.exec_paused === 1 ? "paused" : "idle";
		let lastError = meta.last_error;
		let sealInProgress = false;
		let sealQueued = false;
		const captureSeal = (admSealed: boolean) => {
			const pending = this.#sealPendingCount;
			const inFlight = this.#sealInFlight;
			sealInProgress = admSealed || pending > 0 || inFlight;
			sealQueued = pending > 0 && !inFlight;
		};

		if (this.#permanentOpenError === undefined) {
			try {
				const { harness, conversation } = await this.#ensureOpen();
				usage = (await harness.snapshot(UsageDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) ?? null;
				const adm = await harness.snapshot(PikaAdmissionDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				captureSeal(adm?.sealed === true);
				const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				inboxCount = inbox?.items.length ?? 0;
				const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				status = computeCloudStatusFromDocs({
					sealed: meta.sealed === 1,
					execPaused: meta.exec_paused === 1,
					live,
					inboxCount,
				});
				if (live?.runFailure?.detail) {
					lastError = live.runFailure.detail;
				}
				const modelMeta = parseModelMeta(meta.model_meta_json);
				const ctxView = await conversation.context(BACKGROUND_CONTEXT);
				const promptReserve = this.#computeBotPromptReserve(meta);
				activeContextBytes = ctxView.messages.length === 0 ? 0 : estimateActiveContextBytes(ctxView.messages);
				activeContextTokens =
					ctxView.messages.length === 0
						? 0
						: estimateActiveContextTokens(ctxView.messages, {
								excludeSystemBaseline: promptReserve.isBot,
							});
				pendingInboxTokens = inbox ? estimateInboxItemsTokens(inbox.items) : 0;
				contextReserveTokens = promptReserve.reserveTokens;
				botPromptReserve = promptReserve.isBot
					? {
							fixedPersonaTokens: promptReserve.fixedPersonaTokens,
							selectedSchemaTokens: promptReserve.schemaTokens,
						}
					: null;
				const contextWindow =
					modelMeta && Number.isFinite(modelMeta.contextWindow) && modelMeta.contextWindow > 0 ? modelMeta.contextWindow : 0;
				if (contextWindow > 0 && modelMeta) {
					availableInputContextTokens = availableInputContextWindowWithReserve(
						contextWindow,
						modelMeta.maxTokens,
						contextReserveTokens,
					);
				}
				const percent = contextWindow > 0 ? Math.min(100, Math.round((activeContextTokens / contextWindow) * 1000) / 10) : 0;
				contextUsage = { tokens: activeContextTokens, contextWindow, percent };
			} catch {
				// Return host_meta status even if Pi open degraded
				captureSeal(false);
			}
		} else {
			captureSeal(false);
		}

		if (isHead) {
			return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
		}

		await this.#ensureColdApprovalRecoveryChecked();
		const pendingApprovalsCount = await countOpenOrExecutingApprovals(this.#ensureDb()).catch(() => 0);

		return jsonResponse({
			conversationId: meta.conversation_id,
			state: meta.state,
			sealed: meta.sealed === 1,
			released: meta.released === 1,
			sealInProgress: meta.sealed !== 1 && sealInProgress,
			sealQueued: meta.sealed !== 1 && sealQueued,
			status,
			ownerKind: meta.owner_kind,
			botId: meta.bot_id,
			trustClass: meta.trust_class,
			projectId: meta.project_id,
			convMinEpoch: meta.conv_min_epoch,
			pendingApprovalsCount,
			pendingCutoffAckEpoch: meta.pending_cutoff_ack_epoch,
			archiveState: meta.archive_state,
			archiveEpoch: meta.archive_epoch,
			sessionId: meta.session_id,
			configRevision: meta.applied_config_revision,
			dataAccessMode: meta.data_access_mode,
			provider: meta.provider,
			model: meta.model,
			thinking: meta.thinking,
			serviceTier: meta.service_tier,
			language: meta.language,
			tools: parseToolsJson(meta.tools_json),
			inboxCount,
			pendingInboxCount: inboxCount,
			pendingInboxTokens,
			botBudgetExceeded: meta.bot_budget_exceeded === 1,
			botBudgetReason: meta.bot_budget_reason ?? null,
			usage,
			contextUsage,
			contextReserveTokens,
			...(botPromptReserve
				? {
						fixedPersonaTokens: botPromptReserve.fixedPersonaTokens,
						selectedSchemaTokens: botPromptReserve.selectedSchemaTokens,
					}
				: {}),
			...(availableInputContextTokens !== null ? { availableInputContextTokens } : {}),
			...(activeContextBytes !== null ? { activeContextBytes, activeContextTokens: activeContextTokens ?? 0 } : {}),
			...this.#storageCapacity(),
			lastError,
			...(meta.sealed === 1
				? {
						sealedEntryId: meta.sealed_entry_id,
						sealedEntryCount: meta.sealed_entry_count,
						sealedInboxCount: meta.sealed_inbox_count,
						sealedSha256: meta.sealed_sha256,
					}
				: {}),
		});
	}

	async #handleGetMessages(url: URL, isHead: boolean): Promise<Response> {
		const release = isolateSemaphore.tryAcquireRead();
		if (!release) {
			return errorResponse(503, "isolate_busy", "Isolate read capacity reached", undefined, {
				"retry-after": "1",
			});
		}

		try {
			const meta = await this.#readHostMeta();
			if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");

			const beforeRaw = url.searchParams.get("beforeEntry");
			const afterRaw = url.searchParams.get("afterEntry");
			if (beforeRaw !== null && afterRaw !== null) {
				return errorResponse(400, "invalid_query", "beforeEntry and afterEntry are mutually exclusive");
			}

			let beforeId: number | undefined;
			let afterId: number | undefined;
			if (beforeRaw !== null) {
				if (!/^\d+$/.test(beforeRaw)) return errorResponse(400, "invalid_query", "Invalid beforeEntry");
				beforeId = Number(beforeRaw);
			}
			if (afterRaw !== null) {
				if (!/^\d+$/.test(afterRaw)) return errorResponse(400, "invalid_query", "Invalid afterEntry");
				afterId = Number(afterRaw);
			}

			const limitRaw = url.searchParams.get("limit");
			let limit = 50;
			if (limitRaw !== null) {
				if (!/^\d+$/.test(limitRaw)) return errorResponse(400, "invalid_query", "Invalid limit");
				limit = Math.max(1, Math.min(200, Number(limitRaw)));
			}

			const order: "ascending" | "descending" = afterId !== undefined ? "ascending" : "descending";

			// The single reader: rows while above the border, one cold segment below it (works on SQLITE_FULL schema too).
			const page = await rescueReadEntriesPage(this.#ensureDb(), this.#historyReaderFor(meta), {
				afterId,
				beforeId,
				limit,
				maxBytes: MAX_MESSAGES_PAGE_BYTES,
			});

			if (isHead) {
				return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
			}

			// P1-06: Enforce exact final serialized UTF-8 byte budget <= 2 MiB with zero
			// `entries` duplication while guaranteeing cursor progression by >= 1 entry!
			const envelopeOverhead = utf8ByteLength(
				JSON.stringify({
					conversationId: meta.conversation_id,
					items: [],
					nextBeforeEntry: 999_999_999_999,
					nextAfterEntry: 999_999_999_999,
					hasMoreBefore: true,
					hasMoreAfter: true,
					hasMore: true,
					nextCursor: 999_999_999_999,
					order,
					storageBytes: 999_999_999_999,
					storageLimitBytes: 999_999_999_999,
				}),
			);
			const accepted: NormalizedWireEntry[] = [];
			let usedBytes = envelopeOverhead;
			let trimmedByWireBudget = false;
			for (const entry of page.entries) {
				if (accepted.length === 0) {
					const fitted = fitSingleWireEntryToBudget(entry, Math.max(512, MAX_MESSAGES_PAGE_BYTES - envelopeOverhead));
					accepted.push(fitted);
					usedBytes += utf8ByteLength(JSON.stringify(fitted));
					continue;
				}
				const itemBytes = utf8ByteLength(JSON.stringify(entry)) + 1; // +1 for JSON array comma
				if (usedBytes + itemBytes > MAX_MESSAGES_PAGE_BYTES) {
					trimmedByWireBudget = true;
					break;
				}
				accepted.push(entry);
				usedBytes += itemBytes;
			}

			const hasMore = page.hasMore || trimmedByWireBudget;
			const items = order === "descending" ? [...accepted].reverse() : accepted;
			const nextBeforeEntry = order === "descending" && hasMore && accepted.length > 0 ? Number(accepted.at(-1)!.id) : null;
			const nextAfterEntry = order === "ascending" && hasMore && accepted.length > 0 ? Number(accepted.at(-1)!.id) : null;
			const nextCursor = order === "descending" ? nextBeforeEntry : nextAfterEntry;

			return jsonResponse({
				conversationId: meta.conversation_id,
				items,
				nextBeforeEntry,
				nextAfterEntry,
				hasMoreBefore: order === "descending" ? hasMore : false,
				hasMoreAfter: order === "ascending" ? hasMore : false,
				hasMore,
				nextCursor,
				order,
				// Edge forwards only an allowlist of `/status` fields to browsers, but this response untouched.
				...this.#storageCapacity(),
			});
		} finally {
			release();
		}
	}

	async #handlePostMessage(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_REQUEST_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);

		let rawBody: PostMessageBody;
		try {
			rawBody = JSON.parse(bodyRes.text) as PostMessageBody;
		} catch {
			return errorResponse(400, "invalid_json", "Request body must be valid JSON");
		}

		const normalized = await normalizePostMessageBody(rawBody);

		const meta = await this.#readHostMeta();
		if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");
		if (meta.released === 1) {
			return errorResponse(410, "conversation_released", "Conversation has been released");
		}
		if (meta.sealed === 1) {
			return errorResponse(409, "conversation_sealed", "Conversation is sealed");
		}

		const { harness, conversation } = await this.#ensureOpen();

		// Astra P2-07: Check idempotency replay AFTER auth/ownership/format/sealed validation and
		// BEFORE dynamic storage-quota, active-context, and model context-window checks!
		const admSnap = await harness.snapshot(PikaAdmissionDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		if (admSnap?.sealed) {
			return errorResponse(409, "conversation_sealed", "Conversation is sealed");
		}
		const fifoMatch = admSnap?.entries.find((e) => e.requestId === normalized.requestId);
		if (fifoMatch) {
			if (fifoMatch.bodyHash === normalized.bodyHash) {
				return jsonResponse(
					{
						ok: true,
						accepted: true,
						submissionId: String(fifoMatch.submissionId),
						requestId: normalized.requestId,
						deduplicated: true,
						queued: false,
						status: "running" as CloudStatus,
					},
					202,
				);
			}
			return errorResponse(409, "idempotency_key_conflict", "requestId was already used with a different message body");
		}
		const existingSubRow = await this.#ensureDb()
			.get<{ id: number }>(
				`SELECT id FROM pi_submissions WHERE conversation_id = ? AND request_id = ? LIMIT 1`,
				Number(ROOT_CONVERSATION_ID),
				normalized.requestId,
			)
			.catch(() => undefined);
		if (existingSubRow !== undefined) {
			return errorResponse(409, "idempotency_key_conflict", "requestId was already used in an earlier submission");
		}

		// Astra P1-4: owner messages take the SAME Bot budget gate as internal admits — AFTER
		// idempotency replay above (a deduplicated retry never double-charges the gate) and
		// BEFORE storage/context checks or any harness resume.
		if (meta.owner_kind !== "human" && meta.bot_id) {
			const budgetRefusal = await this.#enforceBotBudgetGate(meta, this.#ensureDb());
			if (budgetRefusal) return budgetRefusal;
		}

		const quotaRefusal = this.#storageQuotaRefusal();
		if (quotaRefusal) {
			await this.#markStorageFullReportPending();
			return quotaRefusal;
		}

		// Invalidate any stale /config cache on a fresh external user message so control-plane updates/outages are observed.
		this.#invalidateConfigCache();
		if (meta.pending_language_pending === 1) {
			await this.#flushPendingLanguageIfReady(this.#lifecycleGen).catch(() => {});
		}

		// Active uncompacted context + pending inbox + incoming message <= 4 MiB check (Opus P1-1)!
		const ctxView = await conversation.context(BACKGROUND_CONTEXT);
		const activeContextBytes = estimateActiveContextBytes(ctxView.messages);
		const preInbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		const pendingInboxContextBytes = preInbox ? estimatePendingInboxContextBytes(preInbox.items) : 0;
		const projectedActiveBytes = activeContextBytes + pendingInboxContextBytes + normalized.serializedMessageBytes;
		if (activeContextBytes > MAX_ACTIVE_CONTEXT_BYTES || projectedActiveBytes > MAX_ACTIVE_CONTEXT_BYTES) {
			return errorResponse(
				409,
				"context_compaction_required",
				`Projected active context (${projectedActiveBytes} B) exceeds ${MAX_ACTIVE_CONTEXT_BYTES} B limit; compact first`,
				{
					activeContextBytes,
					incomingBytes: normalized.serializedMessageBytes,
					projectedActiveBytes,
					maxActiveContextBytes: MAX_ACTIVE_CONTEXT_BYTES,
				},
			);
		}

		const modelMeta = parseModelMeta(meta.model_meta_json);
		const promptReserve = this.#computeBotPromptReserve(meta);
		const activeContextTokens = estimateActiveContextTokens(ctxView.messages, {
			excludeSystemBaseline: promptReserve.isBot,
		});
		const pendingInboxTokens = preInbox ? estimateInboxItemsTokens(preInbox.items) : 0;
		if (promptReserve.isBot) {
			// Public Bot `/messages` enforces the same separated 4,096 persona/memory cap +
			// 12,288 tool schema ceiling as `/__internal/admit`.
			const budgetOutcome = checkBotFirstTurnPromptBudget({
				baseSystemBytes: promptReserve.fixedPersonaBytes,
				toolSchemasBytes: promptReserve.schemaBytes,
				soulMdBytes: 0,
				pinnedMemory: undefined,
			});
			if (!budgetOutcome.ok) {
				const message =
					budgetOutcome.reason === "schema_budget_exceeded"
						? `Bot first-turn selected tool schemas (${budgetOutcome.schemaTokens} est. tokens) exceed ${budgetOutcome.schemaLimitTokens}-token schema budget`
						: `Bot first-turn fixed persona prompt (${budgetOutcome.fixedTokens} est. tokens) exceeds ${budgetOutcome.limitTokens}-token persona/memory budget`;
				return errorResponse(400, "prompt_budget_exceeded", message, {
					reason: budgetOutcome.reason,
					fixedTokens: budgetOutcome.fixedTokens,
					limitTokens: budgetOutcome.limitTokens,
					schemaTokens: budgetOutcome.schemaTokens,
					schemaLimitTokens: budgetOutcome.schemaLimitTokens,
				});
			}
			const budget = evaluateBotContextWindowBudget(modelMeta, promptReserve.reserveTokens);
			if (budget.hasWindow && !budget.ok) {
				return errorResponse(
					400,
					"prompt_budget_exceeded",
					`Model context window (${budget.contextWindow} est. tokens) cannot fit max output (${budget.maxTokens}) plus Bot system reserve (${budget.reserveTokens}: persona + selected tool schemas)`,
					{
						reason: "context_window_insufficient",
						contextWindow: budget.contextWindow,
						maxTokens: budget.maxTokens,
						reserveTokens: budget.reserveTokens,
						availableInputTokens: budget.availableInputTokens,
						headroomTokens: budget.headroomTokens,
					},
				);
			}
			assertFitsContextWindowTokens(
				activeContextTokens + pendingInboxTokens + normalized.estimatedTokens,
				modelMeta,
				0,
				promptReserve.reserveTokens,
			);
			const isFirstTurn = meta.projected_entry_id === 0 && !(await this.#hasUnprojectedEntries(0));
			if (isFirstTurn) {
				await conversation.configure({ tools: promptReserve.selectedTools }, BACKGROUND_CONTEXT);
			}
		} else if (modelMeta && modelMeta.contextWindow > 0) {
			assertFitsContextWindowTokens(normalized.estimatedTokens, modelMeta);
		}

		// Reset byte-aware `keepRecentTokens` override back to default (`20_000`) once byte pressure clears
		// and no compaction task is running, so future normal text compactions retain full recent context.
		if (activeContextBytes < BYTE_COMPACTION_TRIGGER_BYTES && this.#dynamicKeepRecentTokens !== DEFAULT_COMPACTION_KEEP_RECENT_TOKENS) {
			const liveNow = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			if ((liveNow?.compactions?.length ?? 0) === 0) {
				this.#dynamicKeepRecentTokens = DEFAULT_COMPACTION_KEEP_RECENT_TOKENS;
				await conversation.configure({ compaction: null }, BACKGROUND_CONTEXT);
			}
		}

		// Proactive byte-aware compaction trigger at 256 KiB (and image-heavy byte pressure >= 2 MiB; Opus P1-1),
		// serialized under `#compactionQueue` with no-op deduplication and unified inbox headroom checks (Astra P1-02)!
		const activeHead = ctxView.entries.length > 0 ? Number(ctxView.entries.at(-1)!.id) : 0;
		if (
			this.#proactiveCompactionEnabled &&
			activeContextBytes >= PROACTIVE_COMPACT_BYTES &&
			activeHead > 0 &&
			meta.last_compaction_attempted_head !== activeHead
		) {
			await this.#serializeCompaction(async () => {
				const latestMeta = await this.#readHostMeta();
				if (!latestMeta || latestMeta.sealed === 1 || latestMeta.last_compaction_attempted_head === activeHead) {
					return;
				}
				const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if ((live?.compactions?.length ?? 0) > 0) return;
				const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (inbox?.items.some((i) => i.mode === "write" && i.entry.kind === "pi.compaction")) {
					return;
				}
				// Never trigger async compaction while idle with preserved failed-run inputs!
				if (live?.run === undefined && inbox?.items.some((i) => i.mode !== "write")) {
					return;
				}
				// When busy, leave room for BOTH the incoming user message AND the compaction summary (Astra P1-02).
				if (
					live?.run !== undefined &&
					inbox &&
					(inbox.items.length + 1 >= MAX_INBOX_ITEMS ||
						utf8ByteLength(JSON.stringify(inbox.items)) + normalized.canonicalWireBytes + MAX_COMPACTION_SUMMARY_BYTES >
							MAX_TOTAL_INBOX_BYTES)
				) {
					return;
				}
				const compactionPolicy = this.#compactionPolicyForMeta(meta);
				const keepRecentTokens = computeByteAwareKeepRecentTokens(ctxView, {
					reason: "proactive",
					defaultKeepRecentTokens: compactionPolicy.defaultKeepRecentTokens,
				});
				this.#dynamicKeepRecentTokens = keepRecentTokens;
				if (!hasCompactableCut(ctxView, keepRecentTokens)) {
					return;
				}
				await conversation.configure(
					{
						compaction:
							keepRecentTokens === compactionPolicy.defaultKeepRecentTokens
								? null
								: { keepRecentTokens },
					},
					BACKGROUND_CONTEXT,
				);
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(`UPDATE host_meta SET last_compaction_attempted_head = ? WHERE singleton = 1`, activeHead);
				});
				await this.#withPreAdmitAlarm(60_000, async () => {
					await conversation.compact(undefined, BACKGROUND_CONTEXT);
				});
			});
		}

		// Mark conversation active if it was still `initializing` and received a valid Edge-forwarded message
		if (meta.state === "initializing") {
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(`UPDATE host_meta SET state = 'active', init_check_at = NULL WHERE singleton = 1`);
			});
		}

		// Pre-admit alarm + atomic admission inside ONE `conversation.commit(...)`!
		const admitted = await this.#withPreAdmitAlarm(60_000, async () => {
			const result = await admitMessageAtomically(
				conversation,
				normalized,
				modelMeta,
				BACKGROUND_CONTEXT,
				promptReserve.isBot
					? { contextReserveTokens: promptReserve.reserveTokens, activeContextTokens }
					: undefined,
			);
			if (!result.deduplicated) {
				harness.resume();
			}
			return result;
		});

		const derivedAutoName = !meta.auto_name ? deriveAutoNameFromUserContent(normalized.content) : null;
		const turnAt = this.#now();
		await this.#ensureDb().transaction(async (tx) => {
			await tx.run(
				`UPDATE host_meta
				 SET meta_dirty = 1,
				     meta_dirty_gen = meta_dirty_gen + 1,
				     active_turn_hops = CASE WHEN ? = 0 AND ? = 0 THEN 0 ELSE active_turn_hops END,
				     active_admission_id = CASE WHEN ? = 0 AND ? = 0 THEN NULL ELSE active_admission_id END,
				     auto_name = COALESCE(auto_name, ?),
				     last_turn_at = CASE WHEN ? = 0 THEN MAX(COALESCE(last_turn_at, 0), ?) ELSE last_turn_at END
				 WHERE singleton = 1`,
				admitted.deduplicated ? 1 : 0,
				admitted.queued ? 1 : 0,
				admitted.deduplicated ? 1 : 0,
				admitted.queued ? 1 : 0,
				derivedAutoName,
				admitted.deduplicated ? 1 : 0,
				turnAt,
			);
		});
		await this.#readHostMeta();
		await this.#reconcileAlarm().catch(() => {});

		const nextStatus: CloudStatus = admitted.queued ? "queued" : "running";
		return jsonResponse(
			{
				ok: true,
				accepted: true,
				submissionId: String(admitted.submissionId),
				requestId: normalized.requestId,
				deduplicated: admitted.deduplicated,
				queued: admitted.queued,
				status: nextStatus,
			},
			202,
		);
	}

	async #handleCommand(request: Request): Promise<Response> {
		const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
		if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
		let body: CommandBody;
		try {
			body = JSON.parse(bodyRes.text) as CommandBody;
		} catch {
			return errorResponse(400, "invalid_json", "Invalid JSON body");
		}

		const meta = await this.#readHostMeta();
		if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");
		await this.#ensureHostSchemaColumns();
		await this.#ensureColdApprovalRecoveryChecked();

		if (body.type === "approval_deny") {
			if (typeof body.approvalId !== "string" || body.approvalId.trim().length === 0) {
				return errorResponse(400, "bad_request", "approvalId is required");
			}
			const denied = await denyApprovalTx(this.#ensureDb(), body.approvalId.trim(), body.reason, this.#now());
			if (denied.kind === "not_found") {
				return errorResponse(404, "approval_not_found", "Approval not found");
			}
			if (denied.kind === "transitioned") {
				await this.#enqueueApprovalResultAdmission(denied.row);
				await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
				await this.#reconcileAlarm().catch(() => {});
			}
			return jsonResponse({
				ok: true,
				command: "approval_deny",
				approvalId: denied.row.approval_id,
				state: denied.row.state,
				projRev: denied.row.proj_rev,
				transitioned: denied.kind === "transitioned",
			});
		}

		if (body.type === "approval_approve") {
			if (
				typeof body.approvalId !== "string" ||
				body.approvalId.trim().length === 0 ||
				!body.snapshot ||
				typeof body.snapshot !== "object"
			) {
				return errorResponse(400, "bad_request", "approvalId and snapshot are required");
			}
			const db = this.#ensureDb();
			const nowMs = this.#now();
			const destinationCheck = await this.#prepareDestinationForClaim(
				body.approvalId.trim(),
				body.snapshot,
				nowMs,
			);
			if (destinationCheck.kind === "response") return destinationCheck.response;
			// Arm recovery watchdog alarm BEFORE committing `open -> executing` so eviction mid-execution always wakes alarm!
			await this.#armEarliest(nowMs + 60_000);
			const claim = await claimApprovalForExecutionTx(db, body.approvalId.trim(), body.snapshot, nowMs);
			if (claim.kind === "not_found") {
				return errorResponse(404, "approval_not_found", "Approval not found");
			}
			if (claim.kind === "not_open") {
				return errorResponse(409, "approval_not_open", `Approval is already in state '${claim.row.state}'`, {
					approvalId: claim.row.approval_id,
					state: claim.row.state,
					projRev: claim.row.proj_rev,
				});
			}
			if (claim.kind === "rejected") {
				await this.#enqueueApprovalResultAdmission(claim.row);
				await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
				await this.#reconcileAlarm().catch(() => {});
				return errorResponse(409, claim.reason, `Approval rejected and transitioned to '${claim.nextState}'`, {
					approvalId: claim.row.approval_id,
					state: claim.nextState,
					projRev: claim.row.proj_rev,
				});
			}

			// Single-use `open -> executing` linearization point committed!
			const executingRow = claim.row;
			if (this.#simulateEvictBeforeReceiptForTest?.(executingRow.approval_id)) {
				await this.#reconcileAlarm().catch(() => {});
				return errorResponse(503, "simulated_eviction_before_receipt", "Simulated DO eviction before receipt");
			}

			let settledRow: HostApprovalRow | null = null;
			try {
				const execOutcome = await this.#executeApprovedFrozenTool(executingRow, destinationCheck.target);
				if (execOutcome.externalReceipt) {
					// Step 1: Persist durable `external_receipt = 1` BEFORE transitioning `executing -> completed`!
					await recordExternalReceiptTx(db, executingRow.approval_id, execOutcome.result, this.#now());
					if (this.#simulateEvictAfterReceiptForTest?.(executingRow.approval_id)) {
						await this.#reconcileAlarm().catch(() => {});
						return errorResponse(503, "simulated_eviction_after_receipt", "Simulated DO eviction after receipt");
					}
					// Step 2: Transition `executing -> completed` gated by `external_receipt = 1`!
					settledRow = await completeApprovalTx(db, executingRow.approval_id, this.#now());
				} else {
					settledRow = await settleApprovalUnknownTx(
						db,
						executingRow.approval_id,
						"execution_no_external_receipt",
						this.#now(),
					);
				}
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				settledRow = await settleApprovalUnknownTx(
					db,
					executingRow.approval_id,
					`execution_error:${detail}`,
					this.#now(),
				);
			}

			const finalRow =
				settledRow ??
				(await db.get<HostApprovalRow>(`SELECT * FROM host_approvals WHERE approval_id = ?`, executingRow.approval_id))!;

			// Release held Pause cutoff ACK if zero executing approvals remain (`NoCutoffAckWhileExecuting`)!
			await this.#tryEmitPendingPauseCutoffAck(this.#currentServiceBindingBudget()).catch(() => {});
			// Feed outcome back via internal `approval_result` admission (still checked against convMinEpoch!)
			await this.#enqueueApprovalResultAdmission(finalRow);
			// Sync monotone projection & reconcile alarm!
			await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
			await this.#reconcileAlarm().catch(() => {});

			let parsedResult: unknown = null;
			if (finalRow.last_result_json) {
				try {
					parsedResult = JSON.parse(finalRow.last_result_json);
				} catch {
					parsedResult = finalRow.last_result_json;
				}
			}

			return jsonResponse({
				ok: true,
				command: "approval_approve",
				approvalId: finalRow.approval_id,
				state: finalRow.state,
				externalReceipt: finalRow.external_receipt === 1,
				projRev: finalRow.proj_rev,
				result: parsedResult,
			});
		}

		if (body.type === "abort") {
			const { harness, conversation } = await this.#ensureOpen();
			await this.#withPreAdmitAlarm(60_000, async () => {
				// Record userAbortedTaskId atomically so stale pause recovery NEVER resurrects a user-cancelled run!
				await conversation.commit(async (tx) => {
					const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					if (live.run !== undefined) {
						adm.userAbortedTaskId = Number(live.run.taskId);
					}
					adm.pausedTaskId = null;
					adm.userTakeoverEpoch += 1;
				}, BACKGROUND_CONTEXT);

				await conversation.abort(BACKGROUND_CONTEXT, { background: true });
			});

			await cancelOpenApprovalsTx(this.#ensureDb(), {
				reason: "owner_abort",
				nowMs: this.#now(),
				deliverResult: false,
			});

			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET exec_paused = 0,
					     paused_task_id = NULL,
					     active_turn_bot_epoch = NULL,
					     next_control_retry_at = NULL,
					     control_retry_attempts = 0,
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1
					 WHERE singleton = 1`,
				);
			});
			await this.#syncApprovalsToEdge(this.#currentServiceBindingBudget()).catch(() => {});
			this.#piWake = harness.wake();
			await this.#reconcileAlarm().catch(() => {});
			return jsonResponse({ ok: true, command: "abort" });
		}

		if (body.type === "compact") {
			if (meta.sealed === 1) {
				return errorResponse(409, "conversation_sealed", "Cannot compact a sealed conversation");
			}
			const rawInstructions =
				typeof body.customInstructions === "string"
					? body.customInstructions
					: typeof body.instructions === "string"
						? body.instructions
						: undefined;
			const instructions =
				rawInstructions && rawInstructions.trim() ? sanitizeWellFormed(rawInstructions.trim().slice(0, 4096)) : undefined;

			// Serialize manual compaction checks & task creation to prevent duplicate concurrent compaction tasks (Astra P1-06)!
			return this.#serializeCompaction(async () => {
				const latestMeta = await this.#readHostMeta();
				if (!latestMeta) return errorResponse(404, "not_found", "Conversation not initialized");
				if (latestMeta.sealed === 1) {
					return errorResponse(409, "conversation_sealed", "Cannot compact a sealed conversation");
				}
				const { harness, conversation } = await this.#ensureOpen();
				const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (live?.run !== undefined) {
					return errorResponse(409, "conversation_busy", "Manual compaction is only allowed when conversation is idle");
				}
				if ((live?.compactions?.length ?? 0) >= 1) {
					return errorResponse(409, "compaction_already_pending", "A compaction is already in progress");
				}
				const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (inbox?.items.some((i) => i.mode === "write" && i.entry.kind === "pi.compaction")) {
					return errorResponse(409, "compaction_already_pending", "A compaction summary is already pending in inbox");
				}
				// Astra P1-02: reject manual compaction when an idle session has preserved failed-run / queued
				// user inputs so compaction NEVER silently consumes them and starts an unintended generation!
				if (inbox?.items.some((i) => i.mode !== "write")) {
					return errorResponse(
						409,
						"compaction_blocked_by_pending_input",
						"Cannot compact while pending queued inputs await continue; send continue first",
						{ pendingInboxCount: inbox.items.length },
					);
				}
				if (
					inbox &&
					(inbox.items.length >= MAX_INBOX_ITEMS ||
						utf8ByteLength(JSON.stringify(inbox.items)) + MAX_COMPACTION_SUMMARY_BYTES > MAX_TOTAL_INBOX_BYTES)
				) {
					return errorResponse(429, "inbox_full", "Conversation inbox capacity exceeded for compaction summary");
				}

				// Opus P1-1: compute byte-aware `keepRecentTokens` so image-heavy low-token contexts actually compact!
				const ctxView = await conversation.context(BACKGROUND_CONTEXT);
				const compactionPolicy = this.#compactionPolicyForMeta(meta);
				const keepRecentTokens = computeByteAwareKeepRecentTokens(ctxView, {
					reason: "manual",
					defaultKeepRecentTokens: compactionPolicy.defaultKeepRecentTokens,
				});
				this.#dynamicKeepRecentTokens = keepRecentTokens;
				await conversation.configure(
					{
						compaction:
							keepRecentTokens === compactionPolicy.defaultKeepRecentTokens
								? null
								: { keepRecentTokens },
					},
					BACKGROUND_CONTEXT,
				);

				const taskId = await this.#withPreAdmitAlarm(60_000, async () => {
					const id = await conversation.compact(instructions, BACKGROUND_CONTEXT);
					harness.resume();
					return id;
				});

				await this.#reconcileAlarm().catch(() => {});
				return jsonResponse({ ok: true, command: "compact", taskId }, 202);
			});
		}

		if (body.type === "continue") {
			if (meta.sealed === 1) {
				return errorResponse(409, "conversation_sealed", "Cannot continue a sealed conversation");
			}
			const { harness, conversation } = await this.#ensureOpen();
			this.#invalidateConfigCache();

			// If a mid-session language switch was deferred due to a failed run with retained inbox,
			// flush it safely now that the user explicitly requested continuing!
			const latestMeta = await this.#readHostMeta();
			if (latestMeta && latestMeta.pending_language_pending === 1 && latestMeta.pending_language_revision !== null) {
				const capturedRev = latestMeta.pending_language_revision;
				const emitted = await this.#tryEmitLanguageSwitch(conversation, {
					configRevision: capturedRev,
					targetLang: latestMeta.pending_language,
					pinnedLang: latestMeta.pinned_language,
					allowStartRunOnRetainedInbox: true,
				}).catch(() => "deferred" as const);
				if (emitted === "emitted") {
					await this.#ensureDb().transaction(async (tx) => {
						await tx.run(
							`UPDATE host_meta
							 SET pending_language_pending = 0,
							     pending_language = NULL,
							     pending_language_revision = NULL
							 WHERE singleton = 1 AND pending_language_revision = ?`,
							capturedRev,
						);
					});
					await this.#readHostMeta();
				}
			}

			// If emitting the pending language write on a retained inbox already started the run, return cleanly!
			const liveAfterLang = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			if (liveAfterLang?.run !== undefined) {
				harness.resume();
				await this.#reconcileAlarm().catch(() => {});
				return jsonResponse({ ok: true, command: "continue", submissionId: liveAfterLang.run.inputs[0] ?? 0 }, 202);
			}

			const subId = await this.#withPreAdmitAlarm(60_000, async () => {
				const id = await conversation.commit(async (tx) => {
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					if (adm.sealed) throw new AdmissionError(409, "conversation_sealed", "Conversation is sealed");
					const sId = await conversation.admit(tx, { type: "continue" });
					adm.pausedTaskId = null;
					adm.userTakeoverEpoch += 1;
					return sId;
				}, BACKGROUND_CONTEXT);
				harness.resume();
				return id;
			});

			await this.#reconcileAlarm().catch(() => {});
			return jsonResponse({ ok: true, command: "continue", submissionId: subId }, 202);
		}

		return errorResponse(400, "invalid_command", `Unsupported command type: ${String((body as { type?: unknown }).type)}`);
	}

	async #handleExport(): Promise<Response> {
		const release = isolateSemaphore.tryAcquireRead();
		if (!release) {
			return errorResponse(503, "isolate_busy", "Isolate export capacity reached", undefined, {
				"retry-after": "1",
			});
		}
		let released = false;
		const releaseOnce = () => {
			if (!released) {
				released = true;
				release();
			}
		};

		try {
			const meta = await this.#readHostMeta();
			if (!meta) {
				releaseOnce();
				return errorResponse(404, "not_found", "Conversation not initialized");
			}

			const storageFull =
				this.#storageFullDetected || (this.#permanentOpenError !== undefined && isSqliteFullError(this.#permanentOpenError));
			const forceIncomplete = storageFull && meta.sealed === 0;
			const db = this.#ensureDb();
			const history = this.#historyReaderFor(meta);

			// Pass 1 (O(1) memory, atomic snapshot in ONE SQLite tx; Astra P1-02):
			const manifest = await computeCanonicalExportManifest(db, history, {
				forceIncomplete,
				forceIncompleteReason: forceIncomplete ? "sqlite_full_unsealed" : undefined,
				onAfterAtomicSnapshotForTest: this.#onAfterExportSnapshotForTest,
			});

			// P0-01: When sealed, verify ALL FOUR stored manifest fields match the computed stream!
			let incomplete = manifest.incomplete;
			if (meta.sealed === 1) {
				const manifestMatches =
					meta.sealed_entry_id !== null &&
					meta.sealed_entry_count !== null &&
					meta.sealed_inbox_count !== null &&
					meta.sealed_sha256 !== null &&
					manifest.sealedEntryId === meta.sealed_entry_id &&
					manifest.sealedEntryCount === meta.sealed_entry_count &&
					manifest.sealedInboxCount === meta.sealed_inbox_count &&
					manifest.sealedSha256 === meta.sealed_sha256;
				if (!manifestMatches) {
					incomplete = true;
				}
			}

			const headers = new Headers({
				"content-type": "application/x-ndjson; charset=utf-8",
				"cache-control": "no-store",
				"X-Pika-Export-Sealed-Entry-Id": String(manifest.sealedEntryId),
				"X-Pika-Export-Count": String(manifest.sealedEntryCount + manifest.sealedInboxCount),
				"X-Pika-Export-Sha256": manifest.sealedSha256,
			});
			if (incomplete) {
				headers.set("X-Pika-Export-Incomplete", "1");
			}

			// Pass 2 (O(1) memory): lazy pull-based ReadableStream bounded strictly to `manifest.snapshotMaxEntryId`
			const stream = createCanonicalExportStream(db, history, {
				maxEntryId: manifest.snapshotMaxEntryId,
				inboxItems: manifest.inboxItems,
				onDone: releaseOnce,
			});

			return new Response(stream, { status: 200, headers });
		} catch (err) {
			releaseOnce();
			throw err;
		}
	}

	async #handleEvents(request: Request, url: URL): Promise<Response> {
		const afterRaw = url.searchParams.get("afterEntry");
		let afterEntry: number | undefined;
		if (afterRaw !== null) {
			if (!/^\d+$/.test(afterRaw)) {
				return errorResponse(400, "invalid_query", "Invalid afterEntry parameter");
			}
			afterEntry = Number(afterRaw);
		} else {
			const lastEventId = request.headers.get("last-event-id")?.trim();
			if (lastEventId) {
				const m = /^(?:e_)?(\d+)$/.exec(lastEventId);
				if (m) {
					afterEntry = Number(m[1]);
				}
			}
		}
		if (url.searchParams.has("afterRev")) {
			return errorResponse(400, "invalid_query", "afterRev is not supported; use afterEntry");
		}

		const { conversation, meta } = await this.#ensureOpen();
		this.#sseHub ??= new CloudSseHub(
			meta.conversation_id,
			() => (this.#metaCache?.sealed ?? 0) === 1,
			this.#sseIdleCloseMs,
			() => (this.#metaCache?.exec_paused ?? 0) === 1,
			() => this.#metaCache?.history_evicted_to ?? 0,
		);
		return this.#sseHub.subscribe(conversation, BACKGROUND_CONTEXT, {
			afterEntry,
			signal: request.signal,
		});
	}
}
