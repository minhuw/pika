import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { Models } from "@earendil-works/pi-ai";
import {
	type CommitObservation,
	type Conversation,
	createRegistry,
	type EntryId,
	Harness,
	InboxDoc,
	LiveDoc,
	type LiveState,
	ROOT_CONVERSATION_ID,
	UsageDoc,
	type Wake,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
	AdmissionError,
	admitMessageAtomically,
	admitPauseRecoveryContinue,
	assertFitsContextWindowTokens,
	availableContextTokens,
	computeByteAwareKeepRecentTokens,
	estimateActiveContextBytes,
	estimateActiveContextTokens,
	estimatePendingInboxContextBytes,
	hasCompactableCut,
	normalizePostMessageBody,
	PikaAdmissionDoc,
} from "./admission.ts";
import {
	buildEdgeInternalUrl,
	resolveSecretForKeyId,
	resolveSendKeyId,
	signCloudConvHeaders,
	utf8ByteLength,
} from "./auth.ts";
import {
	ControlPlaneConfigUnavailableError,
	errorResponse,
	isolateSemaphore,
	jsonResponse,
	normalizeAgentLanguage,
	readBodyBounded,
	sanitizeWellFormed,
	ServiceBindingBudget,
	ServiceBindingBudgetExhaustedError,
} from "./limits.ts";
import { validateCloudHttpsOrigin } from "./origin.ts";
import { computeBackoffMs, flushArchiveOutbox, type PurgeConfirmedIdentity } from "./outbox.ts";
import {
	buildSessionHeaderLines,
	emptyFoldedSystem,
	parseFoldedSystem,
	projectEntryRecord,
	type ProjectorState,
	selectEntryIdsSizeFirst,
} from "./projector.ts";
import { buildCloudModels, type ResolvedProviderCredential } from "./provider.ts";
import {
	checkPiSchemaVersionReadOnly,
	chunkArray,
	computeCanonicalExportManifest,
	createCanonicalExportStream,
	fitSingleWireEntryToBudget,
	type NormalizedWireEntry,
	reconcileAdmittedSubmissions,
	rescueReadEntriesPage,
	rescueReadInbox,
	SchemaSkewError,
} from "./rescue.ts";
import { CloudSseHub } from "./sse.ts";
import {
	BUDGET_YIELD_SIGNAL_NAME,
	BudgetYieldSignal,
	computeEnabledCloudToolNames,
	createPikaCloudExtension,
	languageResetText,
	languageSwitchText,
} from "./tools.ts";
import {
	type ArchiveRepairBody,
	BYTE_COMPACTION_TRIGGER_BYTES,
	type CloudConversationTools,
	type CloudDataAccessMode,
	type CloudDirectProviderConfig,
	type CloudModelDescriptor,
	type CloudServiceTier,
	type CloudStatus,
	type CloudThinkingLevel,
	type CommandBody,
	CONFIG_CACHE_TTL_MS,
	type ConfigSyncBody,
	DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
	DEFAULT_MAX_BATCH_LINES,
	DEFAULT_MAX_DB_BYTES,
	DEFAULT_MAX_TURNS,
	type EdgeConfigResponse,
	type Env,
	type HostMetaRow,
	type InitRequestBody,
	MAX_ACTIVE_CONTEXT_BYTES,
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
	PIKA_CONTROL_PLANE_UNAVAILABLE,
	type PostMessageBody,
	PROACTIVE_COMPACT_BYTES,
	PURGE_WAIT_BUDGET_MS,
	type SealManifest,
	SSE_IDLE_CLOSE_MS,
	type WatermarkRow,
} from "./types.ts";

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
		last_turn_at INTEGER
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
	`CREATE TABLE IF NOT EXISTS host_staged_refs (
		outbox_seq INTEGER PRIMARY KEY,
		sha256 TEXT NOT NULL,
		staged_key TEXT NOT NULL,
		raw_bytes INTEGER NOT NULL
	) STRICT`,
];

const DEFAULT_TOOLS: CloudConversationTools = {
	memory: true,
	web: false,
	mcp: false,
	browser: false,
};

function parseToolsJson(raw: string | null | undefined, patch?: Partial<CloudConversationTools>): CloudConversationTools {
	let base = { ...DEFAULT_TOOLS };
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as Partial<CloudConversationTools>;
			base = {
				memory: typeof parsed.memory === "boolean" ? parsed.memory : base.memory,
				web: typeof parsed.web === "boolean" ? parsed.web : base.web,
				mcp: typeof parsed.mcp === "boolean" ? parsed.mcp : base.mcp,
				browser: false,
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
	}
	return base;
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
	return resolveSecretForKeyId(env, resolveSendKeyId(env)) !== null;
}

function computeCloudStatusFromDocs(opts: {
	sealed: boolean;
	execPaused: boolean;
	live?: LiveState;
	inboxCount: number;
}): CloudStatus {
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
	#sseHub: CloudSseHub | undefined;
	#sseIdleCloseMs = SSE_IDLE_CLOSE_MS;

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
	#onOpenAttemptForTest: (() => Promise<void> | void) | undefined;
	#onAfterExportSnapshotForTest: (() => Promise<void> | void) | undefined;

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
		onOpenAttemptForTest?: (() => Promise<void> | void) | null;
		onAfterExportSnapshotForTest?: (() => Promise<void> | void) | null;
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
		if (opts.onOpenAttemptForTest !== undefined) {
			this.#onOpenAttemptForTest = opts.onOpenAttemptForTest ?? undefined;
		}
		if (opts.onAfterExportSnapshotForTest !== undefined) {
			this.#onAfterExportSnapshotForTest = opts.onAfterExportSnapshotForTest ?? undefined;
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
		}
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
		const row = await db.get<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_meta'`,
		);
		return row !== undefined;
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
		};
		return this.#metaCache;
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
		];
		const pending = additions.filter((a) => !names.has(a.name));
		if (pending.length > 0) {
			await db.transaction(async (tx) => {
				for (const item of pending) {
					await tx.exec(item.ddl);
					if (item.postSql) {
						await tx.run(item.postSql);
					}
				}
			});
		}
		this.#hostSchemaEnsured = true;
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

			const wm = await this.#ensureDb().get<WatermarkRow>(
				`SELECT * FROM host_archive_watermarks WHERE singleton = 1`,
			);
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
						meta.next_archive_retry_at !== null && meta.next_archive_retry_at > now
							? meta.next_archive_retry_at
							: minBackoffAt;
					terms.push(Math.max(now + 1_000, archAt));
				} else {
					const archAt = meta.next_archive_retry_at ?? now + 1_000;
					terms.push(Math.max(now + 1_000, archAt));
				}
			}

			// 6. t_control (ONLY when !sealed && (exec_paused || config_sync_pending))
			if (
				meta.sealed === 0 &&
				(meta.exec_paused === 1 || meta.config_sync_pending === 1)
			) {
				if (meta.exec_paused === 1 || hmacMissing) {
					// Never spin at 1 Hz while paused or HMAC secret missing: always require future exponential backoff (>= 5s)
					const minBackoffAt = now + computeBackoffMs(meta.control_retry_attempts);
					const ctrlAt =
						meta.next_control_retry_at !== null && meta.next_control_retry_at > now
							? meta.next_control_retry_at
							: minBackoffAt;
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
					const metaAt =
						meta.next_meta_retry_at !== null && meta.next_meta_retry_at > now
							? meta.next_meta_retry_at
							: minBackoffAt;
					terms.push(Math.max(now + 1_000, metaAt));
				} else {
					const metaAt = meta.next_meta_retry_at ?? now + 1_000;
					terms.push(Math.max(now + 1_000, metaAt));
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
		const tbl = await db.get<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
		);
		if (!tbl) return false;
		const row = await db.get<{ id: number }>(
			`SELECT id FROM pi_entries WHERE conversation_id = ? AND id > ? LIMIT 1`,
			Number(ROOT_CONVERSATION_ID),
			projectedEntryId,
		);
		return row !== undefined;
	}

	// -------------------------------------------------------------------------
	// Harness Opening (Lazy, try/catch wrapped, Models hydrated BEFORE open!)

	async #ensureOpen(): Promise<{ harness: Harness; conversation: Conversation; meta: HostMetaRow }> {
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
			this.#openPromise = this.#openInternal(meta).finally(() => {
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

	async #openInternal(initialMeta: HostMetaRow): Promise<void> {
		const gen = this.#lifecycleGen;
		try {
			if (this.#onOpenAttemptForTest) {
				await this.#onOpenAttemptForTest();
			}
			const db = this.#ensureDb();
			// Verify schema version before calling SqliteStorage.open so newer schema never mutates!
			await checkPiSchemaVersionReadOnly(db);
			await this.#ensureHostSchemaColumns();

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
					setDataAccessMode: async (mode) => {
						await this.#latchDataAccessModeLocal(mode);
					},
					getToolsConfig: () => parseToolsJson(this.#metaCache?.tools_json),
					getPinnedLanguage: () => this.#metaCache?.pinned_language ?? null,
					getServiceBindingBudget: () => this.#currentServiceBindingBudget(),
					resolveMagpieCloud: async () => {
						const cfg = await this.#fetchFreshConfigForRuntime(undefined, true);
						if (cfg?.lifecycleState !== "active" || (cfg as { paused?: unknown }).paused === true) {
							this.#invalidateConfigCache();
							throw new ControlPlaneConfigUnavailableError(
								"Control-plane configuration refresh failed or conversation is paused",
							);
						}
						if (cfg.tools && cfg.tools.web === false) {
							throw new ControlPlaneConfigUnavailableError(
								"Magpie web search is disabled by current control-plane configuration",
							);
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
							throw new ControlPlaneConfigUnavailableError(
								"Remote MCP tools are disabled by current control-plane configuration",
							);
						}
						return Array.isArray(cfg.remoteMcpServers) ? cfg.remoteMcpServers : [];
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
					settings: () => ({
						afterFailedRun: "keep",
						followUpMode: "all",
						steeringMode: "all",
						toolExecution: "sequential",
						contextRetentionMs: 30_000,
						documentRetentionMs: 60_000,
						compaction: {
							enabled: true,
							reserveTokens: 16_384,
							keepRecentTokens: this.#dynamicKeepRecentTokens,
						},
					}),
					onWake: (wake) => {
						this.#piWake = wake;
						if (!this.#purged && this.#lifecycleGen === gen) {
							this.ctx.waitUntil(this.#reconcileAlarm().catch(() => {}));
						}
					},
					onReport: (report) => {
						if (this.#purged || this.#lifecycleGen !== gen) return;
						if (
							(report.kind === "task_faulted" || report.kind === "task_interrupted") &&
							report.task.kind === "pi.generation"
						) {
							const errDetail =
								report.error instanceof Error ? report.error.message : String(report.error ?? report.reason);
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
						await tx.run(
							`UPDATE host_meta SET open_retry_attempts = 0, next_open_retry_at = NULL WHERE singleton = 1`,
						);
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
					let sawLiveTerminal = false;
					let liveFailureDetail: string | null = null;
					let sawInboxChange = false;
					for (const change of pub.changes) {
						if (change.type === "entry") {
							sawEntry = true;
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
					if (sawEntry) {
						this.#hasUnprojectedHint = true;
					}
					if (sawLiveTerminal) {
						// Terminal LiveDoc transition (including LiveDoc-only failures/aborts with zero new pi_entries!):
						// mark meta_dirty = 1 + flush coalesced outbox + sync status to PikaDO/Web immediately!
						this.ctx.waitUntil(
							this.#handleLiveTerminalTransition(gen, liveFailureDetail).catch(() => {}),
						);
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
				const enabledToolNames = computeEnabledCloudToolNames(toolsCfg, initialMeta.data_access_mode);
				const extTools = registry
					.snapshot()
					.tools()
					.map((t) => t.tool)
					.filter((t) => enabledToolNames.includes(t.name));

				const resolvedProvider =
					modelMeta?.provider ?? initialMeta.provider ?? (initialMeta.model ? "magpie" : null);
				const resolvedModel = modelMeta?.id ?? initialMeta.model ?? null;

				conv = await harness.root(BACKGROUND_CONTEXT, {
					agent: {
						...(resolvedProvider && resolvedModel
							? { model: { provider: resolvedProvider, modelId: resolvedModel } }
							: {}),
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
			);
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
				getModelMeta: () =>
					modelMetaOverride !== undefined ? modelMetaOverride : parseModelMeta(this.#metaCache?.model_meta_json),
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
			if (
				inbox.items.length >= MAX_INBOX_ITEMS ||
				currentTotalBytes + MAX_COMPACTION_SUMMARY_BYTES > MAX_TOTAL_INBOX_BYTES
			) {
				return true;
			}
		}
		return false;
	}

	async #latchDataAccessModeLocal(mode: CloudDataAccessMode): Promise<void> {
		const cur = this.#metaCache?.data_access_mode ?? "unrestricted";
		if (cur === mode) return;
		if (cur !== "unrestricted") return;
		await this.#ensureDb().transaction(async (tx) => {
			await tx.run(
				`UPDATE host_meta SET data_access_mode = ? WHERE singleton = 1 AND data_access_mode = 'unrestricted'`,
				mode,
			);
		});
		await this.#readHostMeta();
	}

	// -------------------------------------------------------------------------
	// Edge Control-Plane Calls & Dynamic Credential Resolution

	#getCachedConfig(budget: ServiceBindingBudget): EdgeConfigResponse | null {
		if (this.#metaCache?.sealed === 1 || this.#metaCache?.exec_paused === 1) {
			this.#invalidateConfigCache();
			return null;
		}
		const cached = this.#configCache;
		if (!cached) return null;
		if (cached.budget !== budget || cached.lifecycleGen !== this.#lifecycleGen) {
			this.#invalidateConfigCache();
			return null;
		}
		if (
			cached.config.lifecycleState !== "active" ||
			(cached.config as { paused?: unknown }).paused === true
		) {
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
	): Promise<EdgeConfigResponse | null> {
		const meta = await this.#readHostMeta();
		if (!meta || meta.sealed === 1 || meta.exec_paused === 1) {
			this.#invalidateConfigCache();
			return null;
		}
		const res = await this.#callEdgeConfig(meta, this.#currentServiceBindingBudget(), signal, {
			throwOnBudgetExhausted,
		});
		if (res.status === 410 && res.body) {
			this.#invalidateConfigCache();
			if (
				res.body.conversationId === meta.conversation_id &&
				res.body.initNonce === meta.init_nonce
			) {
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

	async #resolveProviderCredential(
		providerId: string,
		signal?: AbortSignal,
	): Promise<ResolvedProviderCredential> {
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

		// Converge any previously dropped transient POST /__internal/config-sync (or archive epoch drift)
		const needsConverge =
			(cfg.configRevision > meta.applied_config_revision &&
				cfg.configRevision !== meta.rejected_config_revision) ||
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
					respBody && typeof respBody.metaSeq === "number" && Number.isSafeInteger(respBody.metaSeq)
						? respBody.metaSeq
						: nextMetaSeq;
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
						if (
							cfgRes.body.conversationId === meta.conversation_id &&
							cfgRes.body.initNonce === meta.init_nonce
						) {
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
		if (this.#harness) {
			try {
				const live = await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				const inbox = await this.#harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (
					live?.run === undefined &&
					live?.runFailure !== undefined &&
					inbox?.items.some((i) => i.mode !== "write")
				) {
					for (const comp of live.compactions ?? []) {
						if (!comp.blocking) {
							await this.#harness.abortTask(comp.taskId, BACKGROUND_CONTEXT).catch(() => {});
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
					     last_error = CASE
					         WHEN ? IS NOT NULL THEN ?
					         WHEN exec_paused = 1 THEN last_error
					         ELSE NULL
					     END
					 WHERE singleton = 1 AND sealed = 0`,
					failureDetail,
					failureDetail ? failureDetail.slice(0, 256) : null,
				);
			})
			.catch(() => {});
		await this.#readHostMeta().catch(() => {});
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#flushPendingLanguageIfReady(gen).catch(() => {});
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#kickProjectionAndFlush(gen);
	}

	async #kickProjectionAndFlush(gen: number): Promise<void> {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		const budget = this.#currentServiceBindingBudget();
		await this.#runProjectionSerialized(gen);
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#runFlushSerialized(gen, budget);
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#syncMetaToEdge(budget);
		if (this.#purged || this.#lifecycleGen !== gen) return;
		await this.#reconcileAlarm().catch(() => {});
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
		if (this.#flushInFlight) {
			await this.#flushInFlight;
			return;
		}
		let purgeConfirmed: PurgeConfirmedIdentity | undefined;
		this.#flushInFlight = (async () => {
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
			this.#flushInFlight = undefined;
		});
		await this.#flushInFlight;
		// Execute purge AFTER `#flushInFlight` settles so `#executePurge()` NEVER self-waits on `#flushInFlight` (Astra P2-03)!
		if (purgeConfirmed && !this.#purged && this.#lifecycleGen === gen) {
			await this.#executePurge();
		}
	}

	/**
	 * Deadlock-free archive projector (RFC-010 §4.2.3):
	 * - Skips immediately if `sealed === 1`
	 * - Uses size-first SQLite page selection (`<= 4` entries and `<= 2 MiB`, always `>= 1` entry) OUTSIDE `db.transaction`
	 * - Commits atomically verifying `(archive_epoch, projected_entry_id, flush_gen, sealed == 0)` and `outbox_bytes + delta <= 64 MiB`!
	 */
	async #projectCommittedEntries(gen: number): Promise<void> {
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
					await tx.run(
						`INSERT OR IGNORE INTO host_entry_times (entry_id, observed_at_ms) VALUES (?, ?)`,
						entryId,
						observedMs,
					);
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

		// Size-first selection OUTSIDE db.transaction!
		const tbl = await db.get<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
		);
		if (!tbl) {
			this.#hasUnprojectedHint = false;
			return;
		}

		const selection = await selectEntryIdsSizeFirst(db, {
			conversationId: Number(ROOT_CONVERSATION_ID),
			order: "ascending",
			afterId: capturedCursor,
			maxEntries: 4,
			maxBytes: Math.min(MAX_PROJECTOR_SLICE_BYTES, remainingOutboxBytes),
			probeLimit: 16,
		});

		if (selection.ids.length === 0) {
			this.#hasUnprojectedHint = false;
			return;
		}

		if (this.#purged || this.#lifecycleGen !== gen) return;

		// Load exact selected entries OUTSIDE db.transaction!
		let entries;
		if (this.#conversation) {
			const page = await this.#conversation.entries(
				{
					minEntryId: selection.ids[0]! as EntryId,
					maxEntryId: selection.ids.at(-1)! as EntryId,
					order: "ascending",
				},
				selection.ids.length,
				undefined,
				BACKGROUND_CONTEXT,
			);
			entries = page.items;
		} else {
			const rows: Array<{ record: string }> = [];
			for (const idChunk of chunkArray(selection.ids, MAX_SQLITE_BIND_PARAMS)) {
				const placeholders = idChunk.map(() => "?").join(", ");
				const part = await db.all<{ record: string }>(
					`SELECT record FROM pi_entries WHERE id IN (${placeholders}) ORDER BY id ASC`,
					...idChunk,
				);
				rows.push(...part);
			}
			entries = rows.map((r) => JSON.parse(r.record));
		}

		if (entries.length === 0) {
			this.#hasUnprojectedHint = false;
			return;
		}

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
				derivedAutoName = deriveAutoNameFromUserContent(
					(entry.model?.[0] as { content?: unknown } | undefined)?.content,
				);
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

		try {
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
					await tx.run(
						`UPDATE host_meta SET projection_blocked_until_ack = 1 WHERE singleton = 1`,
					);
					return "blocked_capacity";
				}

				for (const obs of observedToUpsert) {
					await tx.run(
						`INSERT OR IGNORE INTO host_entry_times (entry_id, observed_at_ms) VALUES (?, ?)`,
						obs.entryId,
						obs.observedAtMs,
					);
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
					     archive_state = CASE WHEN archive_state = 'ok' AND ? > 0 THEN 'pending' ELSE archive_state END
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
				);
				return "projected";
			});

			this.#projectionFailures = 0;
			this.#projectionBackoffAt = null;
			this.#hasUnprojectedHint = txOutcome === "projected" ? selection.hasMore : false;
			await this.#readHostMeta();
		} catch (err) {
			this.#noteStorageError(err);
			this.#projectionFailures++;
			this.#projectionBackoffAt = this.#now() + computeBackoffMs(this.#projectionFailures - 1);
			throw err;
		}
	}

	async #convergeFromConfig(
		cfg: EdgeConfigResponse,
	): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
		return this.#serializeConfig(() => this.#convergeFromConfigUnlocked(cfg));
	}

	async #convergeFromConfigUnlocked(
		cfg: EdgeConfigResponse,
	): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
		const meta = await this.#readHostMeta();
		if (!meta) return { ok: true };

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
			const repRes = await this.#applyArchiveRepairLocal(cfg.sessionId, cfg.archiveEpoch);
			if (!repRes.ok) {
				return repRes;
			}
		}

		const refreshed = await this.#readHostMeta();
		if (!refreshed) return { ok: true };

		// Skip retrying a config revision that was already deterministically rejected (4xx)
		if (
			refreshed.rejected_config_revision !== null &&
			cfg.configRevision === refreshed.rejected_config_revision
		) {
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
						const rejectedRev =
							syncRes.status !== 404 && syncRes.code !== "conversation_sealed" ? cfg.configRevision : null;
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

				// 1. Converge `initializing` state against control plane
				if (meta.state === "initializing") {
					const cfgRes = await this.#callEdgeConfig(meta, budget, undefined, { bypassCache: true });
					if (cfgRes.status === 410 && cfgRes.body) {
						if (
							cfgRes.body.conversationId === meta.conversation_id &&
							cfgRes.body.initNonce === meta.init_nonce
						) {
							await this.#executePurge();
							return;
						}
					} else if (cfgRes.status === 200 && cfgRes.body) {
						const cfg = cfgRes.body as unknown as EdgeConfigResponse;
						if (cfg.lifecycleState === "active") {
							await this.#ensureDb().transaction(async (tx) => {
								await tx.run(
									`UPDATE host_meta SET state = 'active', init_check_at = NULL, control_retry_attempts = 0 WHERE singleton = 1`,
								);
							});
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
				if (refreshed.sealed === 0 && refreshed.exec_paused === 1) {
					const cfgRes = await this.#callEdgeConfig(refreshed, budget, undefined, { bypassCache: true });
					if (cfgRes.status === 410 && cfgRes.body) {
						if (
							cfgRes.body.conversationId === refreshed.conversation_id &&
							cfgRes.body.initNonce === refreshed.init_nonce
						) {
							await this.#executePurge();
							return;
						}
					} else if (cfgRes.status === 200 && cfgRes.body) {
						const capturedPauseEpoch = refreshed.pause_epoch;
						const converged = await this.#convergeFromConfig(cfgRes.body as unknown as EdgeConfigResponse);
						const postConverge = await this.#readHostMeta();
						const nonRetryableConfigRejection =
							!converged.ok &&
							converged.status >= 400 &&
							converged.status < 500 &&
							converged.code !== "conversation_sealed";
						// Non-retryable 4xx config rejections record rejected_config_revision and must NOT
						// wedge exec_paused recovery; resume on the currently applied valid model instead.
						if (postConverge && postConverge.sealed === 0 && (converged.ok || nonRetryableConfigRejection)) {
							const { harness, conversation } = await this.#ensureOpen();
							await this.#withPreAdmitAlarm(60_000, async () => {
								const res = await admitPauseRecoveryContinue(
									conversation,
									capturedPauseEpoch,
									BACKGROUND_CONTEXT,
								);
								if (res.resumed) {
									harness.resume();
								}
							});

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
				} else if (
					refreshed.sealed === 0 &&
					refreshed.config_sync_pending === 1
				) {
					// 2b. Retry pending config sync convergence (P1-02)
					const cfgRes = await this.#callEdgeConfig(refreshed, budget, undefined, { bypassCache: true });
					if (cfgRes.status === 410 && cfgRes.body) {
						if (
							cfgRes.body.conversationId === refreshed.conversation_id &&
							cfgRes.body.initNonce === refreshed.init_nonce
						) {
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

				// 3. Resume Pi durable tasks if not sealed and not paused — isolated in its own try/catch so
				// a transient Pi open error NEVER prevents Step 4 outbox flushing (Opus P2-2 + Astra P1-03)!
				let budgetYieldResumed = false;
				const currentMeta = await this.#readHostMeta();
				if (currentMeta && currentMeta.sealed === 0 && currentMeta.exec_paused === 0) {
					try {
						const { harness } = await this.#ensureOpen();
						if (currentMeta.budget_yield_pending === 1) {
							budgetYieldResumed = true;
							await this.#ensureDb().transaction(async (tx) => {
								await tx.run(
									`UPDATE host_meta SET budget_yield_pending = 0, budget_yield_until = NULL WHERE singleton = 1`,
								);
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
											.signal(
												taskInfo.record.id,
												BudgetYieldSignal,
												sig.key,
												{ resumedAt: this.#now() },
												BACKGROUND_CONTEXT,
											)
											.catch(() => {});
									}
								}
							}
						}
						if (currentMeta.pending_language_pending === 1) {
							await this.#flushPendingLanguageIfReady(gen).catch(() => {});
						}
						this.#piWake = harness.wake();
						if (
							this.#piWake.active ||
							(this.#piWake.at !== undefined && this.#piWake.at <= this.#now()) ||
							budgetYieldResumed
						) {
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
				if (!this.#purged && this.#lifecycleGen === gen && this.#permanentOpenError === undefined) {
					await this.#runProjectionSerialized(gen).catch((e) => {
						this.#noteStorageError(e);
					});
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
				return await this.#handleSeal();
			}
			if (path === "/__internal/archive-repair" && method === "POST") {
				return await this.#handleArchiveRepair(request);
			}
			if (path === "/__internal/config-sync" && method === "POST") {
				return await this.#handleConfigSync(request);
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
			if (err instanceof SchemaSkewError) {
				return errorResponse(409, "schema_version_skew", err.message);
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
		const initTools = parseToolsJson(undefined, body.tools);
		if (body.dataAccessMode === "private_memory" && (initTools.web || initTools.mcp)) {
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
				const explicitInitProvider =
					typeof body.provider === "string" && body.provider.trim().length > 0 ? body.provider.trim() : null;
				const explicitInitModel =
					typeof body.model === "string" && body.model.trim().length > 0 ? body.model.trim() : null;
				const initModel = explicitInitModel ?? body.modelMeta?.id ?? null;
				const initProvider = explicitInitProvider ?? body.modelMeta?.provider ?? (initModel ? "magpie" : null);

				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`INSERT OR IGNORE INTO host_meta (
							singleton, uid, conversation_id, init_nonce, state, init_completed, init_check_at,
							session_id, archive_epoch, header_timestamp, model_meta_json,
							provider, model, thinking, service_tier, language, pinned_language,
							tools_json, config_revision, applied_config_revision, data_access_mode
						) VALUES (1, ?, ?, ?, 'initializing', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
					);
				});

				if (this.#purged || this.#lifecycleGen !== gen) return;
				await this.#ensureOpen();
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
		const text = opts.targetLang
			? languageSwitchText(opts.targetLang)
			: languageResetText(opts.pinnedLang ?? undefined);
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
		if (
			!meta ||
			meta.sealed === 1 ||
			meta.pending_language_pending !== 1 ||
			meta.pending_language_revision === null
		) {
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
		if (
			meta.data_access_mode === "private_memory" &&
			(nextTools.web || nextTools.mcp || body.dataAccessMode === "external_tools")
		) {
			return {
				ok: false,
				status: 409,
				code: "memory_already_exposed",
				message: "Cannot enable external web/MCP tools after private memory access",
			};
		}
		if (
			meta.data_access_mode === "external_tools" &&
			(body.dataAccessMode === "private_memory" || body.tools?.memory === true)
		) {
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
		const explicitProvider =
			typeof body.provider === "string" && body.provider.trim().length > 0 ? body.provider.trim() : null;
		const explicitModel =
			typeof body.model === "string" && body.model.trim().length > 0 ? body.model.trim() : null;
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

		// Check target model available input context window when switching/updating model (RFC-010 §4.1.4 & P1-02)
		const modelChanged =
			body.modelMeta !== undefined || body.model !== undefined || body.provider !== undefined;
		if (modelChanged && nextModelMeta && nextModelMeta.contextWindow > 0) {
			const { conversation } = await this.#ensureOpen();
			const ctxView = await conversation.context(BACKGROUND_CONTEXT);
			const activeTokens = estimateActiveContextTokens(ctxView.messages);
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
			const enabledToolNames = computeEnabledCloudToolNames(nextTools, nextMode);
			const selectedTools = this.#registry!
				.snapshot()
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
				     model_meta_json = ?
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
			const latestEnabled = computeEnabledCloudToolNames(latestTools, latestMeta.data_access_mode);
			const restoredTools = this.#registry!
				.snapshot()
				.tools()
				.map((t) => t.tool)
				.filter((t) => latestEnabled.includes(t.name));
			await conversation
				.configure(
					{
						...(latestMeta.provider && latestMeta.model
							? { model: { provider: latestMeta.provider, modelId: latestMeta.model } }
							: {}),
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
	 * Lossless decommissioning `POST /__internal/seal` (RFC-010 §4.2.5 item 2, P0-01, P0-02):
	 * 1. Rejects immediately (`507 storage_full`) if runtime `#storageFullDetected` was observed.
	 * 2. Atomically sets `PikaAdmissionDoc.sealed = true` inside `conversation.commit`.
	 * 3. Stops every live task strictly via `harness.abortTask(taskId, chordCtx)` (preserving ALL queued
	 *    `pi.inbox` items!), NEVER swallows `waitForTask()` failures, and proves ZERO live tasks via
	 *    final `harness.inspect()` (`409 seal_tasks_still_active` otherwise).
	 * 4. Reconciles EVERY admitted non-cancelled user submission against `pi_entries` and `InboxDoc.items`
	 *    (`409 seal_reconciliation_failed` if ANY submission is missing).
	 * 5. Computes deterministic manifest in O(1) memory via `computeCanonicalExportManifest` and refuses
	 *    to commit irreversible `sealed` if `incomplete === true` or `#storageFullDetected`.
	 */
	async #handleSeal(): Promise<Response> {
		return this.#runLifecycle(async () => {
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
				return errorResponse(
					507,
					"storage_full",
					"Cannot seal conversation after SQLITE_FULL / storage quota failure was detected",
				);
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
					const admSnap = await harness.snapshot(PikaAdmissionDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
					const inboxSnap = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
					const inboxItems = inboxSnap?.items ?? [];

					// 3. Authoritative submission reconciliation (P0-01)
					const reconciliation = await reconcileAdmittedSubmissions(db, {
						conversationId: Number(ROOT_CONVERSATION_ID),
						admissionEntries: admSnap?.entries ?? [],
						inboxItems,
					});
					if (!reconciliation.ok) {
						return errorResponse(
							409,
							"seal_reconciliation_failed",
							reconciliation.reason ?? "Admitted user submissions failed reconciliation",
							{ missingSubmissionIds: reconciliation.missingSubmissionIds },
						);
					}

					// Verify SQLite rescue reader can also reconstruct pi.inbox cleanly and matches live snapshot
					// (catches revision corruption or divergence before committing irreversible seal!)
					const rescuedInbox = await rescueReadInbox(db, Number(ROOT_CONVERSATION_ID));
					if (
						rescuedInbox.incomplete ||
						rescuedInbox.items.length !== inboxItems.length ||
						JSON.stringify(rescuedInbox.items) !== JSON.stringify(inboxItems)
					) {
						return errorResponse(
							409,
							"export_incomplete",
							rescuedInbox.reason ?? "pi.inbox rescue state is incomplete or diverged from live snapshot",
						);
					}

					// 4. O(1)-memory streaming manifest computation (P0-02)
					const manifestResult = await computeCanonicalExportManifest(db, {
						overrideInboxItems: inboxItems,
						forceIncomplete: this.#storageFullDetected,
						forceIncompleteReason: this.#storageFullDetected ? "storage_full_detected" : undefined,
					});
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
		});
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

		return this.#runLifecycle(async () => {
			if (this.#purged) return errorResponse(410, "conversation_deleted", "Conversation purged");
			const res = await this.#applyArchiveRepairLocal(body.sessionId, body.archiveEpoch);
			if (!res.ok) return errorResponse(res.status, res.code, res.message);
			return jsonResponse({ ok: true, sessionId: body.sessionId, archiveEpoch: body.archiveEpoch });
		});
	}

	async #applyArchiveRepairLocal(
		sessionId: string,
		archiveEpoch: number,
	): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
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
				// Idempotent same-(session_id, archive_epoch) retry (Astra P1-01):
				// verify unprojected entries / alarm state and reliably re-arm alarm BEFORE returning 200!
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

		// Astra P1-01: arm recovery alarm (`now + 5_000`) BEFORE committing new `(session_id, archive_epoch)` in SQLite!
		try {
			await this.#withPreAdmitAlarm(5_000, async () => {
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(`DELETE FROM host_archive_outbox`);
					await tx.run(`DELETE FROM host_staged_refs`);
					await tx.run(
						`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = 0, outbox_bytes = 0 WHERE singleton = 1`,
					);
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
						     last_error = NULL
						 WHERE singleton = 1`,
						sessionId,
						archiveEpoch,
						JSON.stringify(emptyFoldedSystem()),
						DEFAULT_MAX_BATCH_LINES,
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

	/**
	 * Bounded retryable purge (RFC-010 §4.2.5 item 3):
	 * - Serialized under `#lifecycleQueue`, works even when `#openError !== undefined` or empty DO!
	 * - Sets `#purged = true`, bumps `#lifecycleGen`, closes SSE
	 * - Bounds abort/close/in-flight waits to `<= 3 s`
	 * - Calls `await this.ctx.storage.deleteAll()` directly!
	 */
	async #executePurge(): Promise<void> {
		return this.#runLifecycle(async () => {
			this.#purged = true;
			this.#lifecycleGen += 1;

			const hub = this.#sseHub;
			this.#sseHub = undefined;
			if (hub) {
				await hub.closeAll("purged").catch(() => {});
			}

			this.#commitObs?.detach();
			this.#commitObs = undefined;

			const cleanup = async () => {
				if (this.#conversation) {
					await this.#conversation.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => {});
				}
				if (this.#projectInFlight) {
					await this.#projectInFlight.catch(() => {});
				}
				if (this.#flushInFlight) {
					await this.#flushInFlight.catch(() => {});
				}
				if (this.#harness) {
					await this.#harness.close(BACKGROUND_CONTEXT).catch(() => {});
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
			this.#activeBudget = null;
			this.#pendingObservedTimes.clear();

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
		let status: CloudStatus = meta.exec_paused === 1 ? "paused" : "idle";
		let lastError = meta.last_error;

		if (this.#permanentOpenError === undefined) {
			try {
				const { harness, conversation } = await this.#ensureOpen();
				usage = (await harness.snapshot(UsageDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) ?? null;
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
				activeContextBytes =
					ctxView.messages.length === 0 ? 0 : estimateActiveContextBytes(ctxView.messages);
				activeContextTokens =
					ctxView.messages.length === 0 ? 0 : estimateActiveContextTokens(ctxView.messages);
				const contextWindow =
					modelMeta && Number.isFinite(modelMeta.contextWindow) && modelMeta.contextWindow > 0
						? modelMeta.contextWindow
						: 0;
				const percent =
					contextWindow > 0
						? Math.min(100, Math.round((activeContextTokens / contextWindow) * 1000) / 10)
						: 0;
				contextUsage = { tokens: activeContextTokens, contextWindow, percent };
			} catch {
				// Return host_meta status even if Pi open degraded
			}
		}

		if (isHead) {
			return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
		}

		return jsonResponse({
			conversationId: meta.conversation_id,
			state: meta.state,
			sealed: meta.sealed === 1,
			status,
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
			usage,
			contextUsage,
			...(activeContextBytes !== null
				? { activeContextBytes, activeContextTokens: activeContextTokens ?? 0 }
				: {}),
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

			// Size-first read path (works identically on normal AND SQLITE_FULL compatible schema!)
			const page = await rescueReadEntriesPage(this.#ensureDb(), {
				conversationId: Number(ROOT_CONVERSATION_ID),
				order,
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
			const nextBeforeEntry =
				order === "descending" && hasMore && accepted.length > 0 ? Number(accepted.at(-1)!.id) : null;
			const nextAfterEntry =
				order === "ascending" && hasMore && accepted.length > 0 ? Number(accepted.at(-1)!.id) : null;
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
			return errorResponse(
				409,
				"idempotency_key_conflict",
				"requestId was already used with a different message body",
			);
		}
		const existingSubRow = await this.#ensureDb()
			.get<{ id: number }>(
				`SELECT id FROM pi_submissions WHERE conversation_id = ? AND request_id = ? LIMIT 1`,
				Number(ROOT_CONVERSATION_ID),
				normalized.requestId,
			)
			.catch(() => undefined);
		if (existingSubRow !== undefined) {
			return errorResponse(
				409,
				"idempotency_key_conflict",
				"requestId was already used in an earlier submission",
			);
		}

		// Hard DO SQLite admission cutoff (reserving >= 20% headroom below Free 1 GB for seal/maintenance!)
		const dbSize = (this.ctx.storage.sql as { databaseSize?: number }).databaseSize ?? 0;
		if (dbSize >= this.#maxDbBytes()) {
			return errorResponse(
				507,
				"storage_quota_exceeded",
				`Conversation database size (${dbSize} B) reached admission cutoff (${this.#maxDbBytes()} B)`,
			);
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
		const projectedActiveBytes =
			activeContextBytes + pendingInboxContextBytes + normalized.serializedMessageBytes;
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
		if (modelMeta && modelMeta.contextWindow > 0) {
			assertFitsContextWindowTokens(normalized.estimatedTokens, modelMeta);
		}

		// Reset byte-aware `keepRecentTokens` override back to default (`20_000`) once byte pressure clears
		// and no compaction task is running, so future normal text compactions retain full recent context.
		if (
			activeContextBytes < BYTE_COMPACTION_TRIGGER_BYTES &&
			this.#dynamicKeepRecentTokens !== DEFAULT_COMPACTION_KEEP_RECENT_TOKENS
		) {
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
						utf8ByteLength(JSON.stringify(inbox.items)) +
							normalized.canonicalWireBytes +
							MAX_COMPACTION_SUMMARY_BYTES >
							MAX_TOTAL_INBOX_BYTES)
				) {
					return;
				}
				const keepRecentTokens = computeByteAwareKeepRecentTokens(ctxView, { reason: "proactive" });
				this.#dynamicKeepRecentTokens = keepRecentTokens;
				if (!hasCompactableCut(ctxView, keepRecentTokens)) {
					return;
				}
				await conversation.configure(
					{
						compaction:
							keepRecentTokens === DEFAULT_COMPACTION_KEEP_RECENT_TOKENS
								? null
								: { keepRecentTokens },
					},
					BACKGROUND_CONTEXT,
				);
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta SET last_compaction_attempted_head = ? WHERE singleton = 1`,
						activeHead,
					);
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
			const result = await admitMessageAtomically(conversation, normalized, modelMeta, BACKGROUND_CONTEXT);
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
				     auto_name = COALESCE(auto_name, ?),
				     last_turn_at = CASE WHEN ? = 0 THEN MAX(COALESCE(last_turn_at, 0), ?) ELSE last_turn_at END
				 WHERE singleton = 1`,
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

			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta
					 SET exec_paused = 0,
					     paused_task_id = NULL,
					     next_control_retry_at = NULL,
					     control_retry_attempts = 0,
					     meta_dirty = 1,
					     meta_dirty_gen = meta_dirty_gen + 1
					 WHERE singleton = 1`,
				);
			});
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
				rawInstructions && rawInstructions.trim()
					? sanitizeWellFormed(rawInstructions.trim().slice(0, 4096))
					: undefined;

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
				const keepRecentTokens = computeByteAwareKeepRecentTokens(ctxView, { reason: "manual" });
				this.#dynamicKeepRecentTokens = keepRecentTokens;
				await conversation.configure(
					{
						compaction:
							keepRecentTokens === DEFAULT_COMPACTION_KEEP_RECENT_TOKENS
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
			if (
				latestMeta &&
				latestMeta.pending_language_pending === 1 &&
				latestMeta.pending_language_revision !== null
			) {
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
				return jsonResponse(
					{ ok: true, command: "continue", submissionId: liveAfterLang.run.inputs[0] ?? 0 },
					202,
				);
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
				this.#storageFullDetected ||
				(this.#permanentOpenError !== undefined && isSqliteFullError(this.#permanentOpenError));
			const forceIncomplete = storageFull && meta.sealed === 0;
			const db = this.#ensureDb();

			// Pass 1 (O(1) memory, atomic snapshot in ONE SQLite tx; Astra P1-02):
			const manifest = await computeCanonicalExportManifest(db, {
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
			const stream = createCanonicalExportStream(db, {
				conversationId: Number(ROOT_CONVERSATION_ID),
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
		);
		return this.#sseHub.subscribe(conversation, BACKGROUND_CONTEXT, {
			afterEntry,
			signal: request.signal,
		});
	}
}
