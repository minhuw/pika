import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
	ROOT_CONVERSATION_ID,
	UsageDoc,
	type Wake,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
	AdmissionError,
	admitMessageAtomically,
	admitPauseRecoveryContinue,
	assertFitsContextWindow,
	availableContextTokens,
	estimateActiveContextBytes,
	estimatePromptTokens,
	normalizePostMessageBody,
	PikaAdmissionDoc,
} from "./admission.ts";
import { buildEdgeInternalUrl, signCloudConvHeaders } from "./auth.ts";
import {
	errorResponse,
	isolateSemaphore,
	jsonResponse,
	normalizeAgentLanguage,
	readBodyBounded,
	sanitizeWellFormed,
	ServiceBindingBudget,
} from "./limits.ts";
import { validateCloudHttpsOrigin } from "./origin.ts";
import { computeBackoffMs, flushArchiveOutbox } from "./outbox.ts";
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
	buildCanonicalExportBundle,
	checkPiSchemaVersionReadOnly,
	rescueReadEntriesPage,
	SchemaSkewError,
} from "./rescue.ts";
import { CloudSseHub } from "./sse.ts";
import {
	computeEnabledCloudToolNames,
	createPikaCloudExtension,
	languageResetText,
	languageSwitchText,
} from "./tools.ts";
import {
	type ArchiveRepairBody,
	type CloudConversationTools,
	type CloudDataAccessMode,
	type CloudDirectProviderConfig,
	type CloudModelDescriptor,
	type CloudRemoteMcpConfig,
	type CloudServiceTier,
	type CloudStatus,
	type CloudThinkingLevel,
	type CommandBody,
	type ConfigSyncBody,
	DEFAULT_MAX_BATCH_LINES,
	DEFAULT_MAX_DB_BYTES,
	DEFAULT_MAX_TURNS,
	type EdgeConfigResponse,
	type Env,
	type HostMetaRow,
	type InitRequestBody,
	MAX_ACTIVE_CONTEXT_BYTES,
	MAX_COMMAND_BODY_BYTES,
	MAX_MESSAGES_PAGE_BYTES,
	MAX_OUTBOX_BYTES,
	MAX_REQUEST_BODY_BYTES,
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
		config_sync_pending INTEGER NOT NULL DEFAULT 0 CHECK (config_sync_pending IN (0, 1)),
		repair_pending INTEGER NOT NULL DEFAULT 0 CHECK (repair_pending IN (0, 1)),
		last_compaction_attempted_head INTEGER,
		meta_seq INTEGER NOT NULL DEFAULT 0,
		meta_dirty INTEGER NOT NULL DEFAULT 0 CHECK (meta_dirty IN (0, 1)),
		next_meta_retry_at INTEGER,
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
		exec_paused INTEGER NOT NULL DEFAULT 0 CHECK (exec_paused IN (0, 1)),
		pause_epoch INTEGER NOT NULL DEFAULT 0,
		paused_task_id INTEGER,
		next_control_retry_at INTEGER,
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
	#openError: unknown = undefined;

	// Cached live metadata synced with SQLite (never persisted credentials!)
	#metaCache: HostMetaRow | null = null;
	#directProviders: CloudDirectProviderConfig[] = [];
	#remoteMcpServers: CloudRemoteMcpConfig[] = [];

	// Lifecycle, alarm, and background coordination
	#purged = false;
	#lifecycleGen = 0;
	#lifecycleQueue: Promise<unknown> = Promise.resolve();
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

	// Injectable clock / test hooks
	#clock: () => number = () => Date.now();
	#testBaseFetch: typeof fetch | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// Strictly zero writes, zero SQLite queries, zero setAlarm, zero Harness.open here!
	}

	/** Test helper: configure shorter SSE idle timeout or clock/fetch in workerd tests. */
	_configureForTest(opts: {
		now?: () => number;
		sseIdleCloseMs?: number;
		baseFetch?: typeof fetch;
	}): void {
		if (opts.now) this.#clock = opts.now;
		if (opts.sseIdleCloseMs !== undefined) {
			this.#sseIdleCloseMs = opts.sseIdleCloseMs;
			this.#sseHub?.setIdleCloseMs(opts.sseIdleCloseMs);
		}
		if (opts.baseFetch) this.#testBaseFetch = opts.baseFetch;
	}

	#now(): number {
		return this.#clock();
	}

	#maxDbBytes(): number {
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
		this.#metaCache = row ?? null;
		return this.#metaCache;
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
			const terms: number[] = [];

			// 1. t_admit
			if (meta.state === "initializing") {
				const checkAt = meta.init_check_at ?? now + 35_000;
				terms.push(Math.max(now + 1_000, checkAt));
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

			// 4. t_projection (ONLY when !sealed && unprojected entries exist && outbox fits 64 MiB && !desynced)
			if (meta.sealed === 0 && meta.archive_state !== "desynced") {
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
				const archAt = meta.next_archive_retry_at ?? now + 1_000;
				terms.push(Math.max(now + 1_000, archAt));
			}

			// 6. t_control (ONLY when !sealed && (exec_paused || config_sync_pending || repair_pending))
			if (
				meta.sealed === 0 &&
				(meta.exec_paused === 1 || meta.config_sync_pending === 1 || meta.repair_pending === 1)
			) {
				const ctrlAt = meta.next_control_retry_at ?? now + 1_000;
				terms.push(Math.max(now + 1_000, ctrlAt));
			}

			// 7. t_meta (cancelled once sealed since PikaDO commits the authoritative seal manifest directly)
			if (meta.sealed === 0 && meta.meta_dirty === 1) {
				const metaAt = meta.next_meta_retry_at ?? now + 1_000;
				terms.push(Math.max(now + 1_000, metaAt));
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
		if (this.#openError !== undefined) {
			throw this.#openError;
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
		if (this.#openError !== undefined) {
			throw this.#openError;
		}
		return {
			harness: this.#harness!,
			conversation: this.#conversation!,
			meta: (await this.#readHostMeta())!,
		};
	}

	async #openInternal(initialMeta: HostMetaRow): Promise<void> {
		const gen = this.#lifecycleGen;
		try {
			const db = this.#ensureDb();
			// Verify schema version before calling SqliteStorage.open so newer schema never mutates!
			await checkPiSchemaVersionReadOnly(db);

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
					getServiceBindingBudget: () => new ServiceBindingBudget(),
					resolveMagpieCloud: async () => {
						const cfg = await this.#fetchFreshConfigForRuntime();
						if (!cfg?.magpieCloud?.baseUrl || !cfg?.magpieCloud?.apiKey) return null;
						const originCheck = validateCloudHttpsOrigin(cfg.magpieCloud.baseUrl);
						if (!originCheck.ok) return null;
						return { baseUrl: originCheck.origin, apiKey: cfg.magpieCloud.apiKey };
					},
					resolveRemoteMcpServers: async () => {
						const cfg = await this.#fetchFreshConfigForRuntime();
						return cfg?.remoteMcpServers ?? this.#remoteMcpServers;
					},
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
					settings: {
						afterFailedRun: "keep",
						followUpMode: "all",
						steeringMode: "all",
						toolExecution: "sequential",
						contextRetentionMs: 30_000,
						documentRetentionMs: 60_000,
						compaction: {
							enabled: true,
							reserveTokens: 16_384,
						},
					},
					onWake: (wake) => {
						this.#piWake = wake;
						if (!this.#purged && this.#lifecycleGen === gen) {
							this.ctx.waitUntil(this.#reconcileAlarm().catch(() => {}));
						}
					},
					onReport: () => {
						// Non-fatal report hook; structured errors surfaced via live.runFailure
					},
				},
				BACKGROUND_CONTEXT,
			);

			if (this.#purged || this.#lifecycleGen !== gen) {
				await harness.close(BACKGROUND_CONTEXT).catch(() => {});
				return;
			}

			this.#piWake = harness.wake();

			// Strictly synchronous non-blocking commit observer!
			this.#commitObs = harness.observeCommits({
				advance: (pub) => {
					const observedNow = this.#now();
					let sawEntry = false;
					for (const change of pub.changes) {
						if (change.type === "entry") {
							sawEntry = true;
							const entryId = Number(change.value.id);
							if (!this.#pendingObservedTimes.has(entryId)) {
								this.#pendingObservedTimes.set(entryId, observedNow);
							}
						}
					}
					if (sawEntry && !this.#purged && this.#lifecycleGen === gen) {
						this.#hasUnprojectedHint = true;
						this.ctx.waitUntil(
							this.#kickProjectionAndFlush(gen).catch(() => {}),
						);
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

				conv = await harness.root(BACKGROUND_CONTEXT, {
					agent: {
						...(modelMeta
							? { model: { provider: modelMeta.provider, modelId: modelMeta.id } }
							: initialMeta.provider && initialMeta.model
								? { model: { provider: initialMeta.provider, modelId: initialMeta.model } }
								: {}),
						thinkingLevel: (initialMeta.thinking as CloudThinkingLevel | null) ?? "off",
						maxTurns: DEFAULT_MAX_TURNS,
						tools: extTools,
					},
				});
			}

			this.#harness = harness;
			this.#conversation = conv;
			this.#sseHub ??= new CloudSseHub(
				initialMeta.conversation_id,
				() => (this.#metaCache?.sealed ?? 0) === 1,
				this.#sseIdleCloseMs,
			);
		} catch (err) {
			this.#openError = err;
			throw err;
		}
	}

	#buildModelsInstance(): Models {
		return buildCloudModels(
			{
				getModelMeta: () => parseModelMeta(this.#metaCache?.model_meta_json),
				getServiceTier: () => (this.#metaCache?.service_tier as CloudServiceTier | null) ?? null,
				resolveCredential: async (providerId, signal) => this.#resolveProviderCredential(providerId, signal),
				onControlPlaneUnavailable: async (reason) => this.#recordControlPlanePause(reason),
				baseFetch: this.#testBaseFetch,
			},
			this.#directProviders,
		);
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

	async #callEdgeConfig(
		meta: HostMetaRow,
		budget?: ServiceBindingBudget,
		signal?: AbortSignal,
	): Promise<{ status: number; body: Record<string, unknown> | null }> {
		if (budget && !budget.tryConsume("general")) {
			return { status: 503, body: { error: "service_binding_budget_exhausted" } };
		}
		const relPath = "/__internal/cloud-conv/config";
		const url = buildEdgeInternalUrl(
			this.env.PIKA_BASE_PATH,
			meta.uid,
			relPath,
			`?conversationId=${encodeURIComponent(meta.conversation_id)}`,
		);
		const headers = await signCloudConvHeaders(this.env, {
			dir: "c2e",
			uid: meta.uid,
			convId: meta.conversation_id,
			method: "GET",
			relPath,
			nowMs: this.#now(),
		});
		try {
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
			return { status: resp.status, body };
		} catch {
			return { status: 0, body: null };
		}
	}

	async #fetchFreshConfigForRuntime(signal?: AbortSignal): Promise<EdgeConfigResponse | null> {
		const meta = await this.#readHostMeta();
		if (!meta) return null;
		const res = await this.#callEdgeConfig(meta, undefined, signal);
		if (res.status === 410 && res.body) {
			if (
				res.body.conversationId === meta.conversation_id &&
				res.body.initNonce === meta.init_nonce
			) {
				this.ctx.waitUntil(this.#executePurge().catch(() => {}));
			}
			return null;
		}
		if (res.status !== 200 || !res.body) {
			return null;
		}
		const cfg = res.body as unknown as EdgeConfigResponse;
		if (Array.isArray(cfg.directProviders)) {
			this.#directProviders = cfg.directProviders;
		}
		if (Array.isArray(cfg.remoteMcpServers)) {
			this.#remoteMcpServers = cfg.remoteMcpServers;
		}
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

		// Always fetch live config from control plane (never persisting secrets in DO SQLite!)
		const res = await this.#callEdgeConfig(meta, undefined, signal);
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
			throw new Error(PIKA_CONTROL_PLANE_UNAVAILABLE);
		}

		const cfg = res.body as unknown as EdgeConfigResponse;

		if (cfg.lifecycleState === "sealed") {
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(`UPDATE host_meta SET sealed = 1 WHERE singleton = 1`);
			});
			throw new Error("conversation_sealed");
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

		const retryAt = this.#now() + computeBackoffMs(0);
		await this.#ensureDb().transaction(async (tx) => {
			await tx.run(
				`UPDATE host_meta
				 SET exec_paused = 1,
				     pause_epoch = pause_epoch + 1,
				     paused_task_id = COALESCE(?, paused_task_id),
				     next_control_retry_at = ?,
				     meta_dirty = 1,
				     last_error = ?
				 WHERE singleton = 1`,
				pausedTaskId,
				retryAt,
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

		const liveStatus = await this.#computeCloudStatus(meta);
		const nextMetaSeq = meta.meta_seq + 1;
		const relPath = `/__internal/cloud-conv/meta/${meta.conversation_id}`;
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, meta.uid, relPath);
		const headers = await signCloudConvHeaders(this.env, {
			dir: "c2e",
			uid: meta.uid,
			convId: meta.conversation_id,
			method: "POST",
			relPath,
			nowMs: now,
		});

		const payload: Record<string, unknown> = {
			archiveEpoch: meta.archive_epoch,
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
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta
						 SET meta_seq = CASE WHEN archive_epoch = ? THEN MAX(meta_seq, ?) ELSE meta_seq END,
						     meta_dirty = ?,
						     next_meta_retry_at = NULL
						 WHERE singleton = 1`,
						meta.archive_epoch,
						targetMetaSeq,
						ignored ? 1 : 0,
					);
				});
				await this.#readHostMeta();
				return;
			}

			if (resp.status === 409) {
				const errCode = extractApiErrorCode(respBody);
				if (errCode === "stale_archive_epoch") {
					const cfgRes = await this.#callEdgeConfig(meta, budget);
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
			await tx.run(
				`UPDATE host_meta SET next_meta_retry_at = ? WHERE singleton = 1`,
				this.#now() + computeBackoffMs(1),
			);
		});
	}

	async #computeCloudStatus(meta: HostMetaRow): Promise<CloudStatus> {
		if (meta.exec_paused === 1) return "paused";
		if (meta.sealed === 1) return "idle";
		if (this.#harness) {
			try {
				const live = await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (live?.run !== undefined) return "running";
				const inbox = await this.#harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (inbox && inbox.items.length > 0) return "queued";
				if (live?.runFailure !== undefined) {
					return live.runFailure.reason === "aborted" ? "interrupted" : "error";
				}
			} catch {
				// fallback below
			}
		}
		return "idle";
	}

	// -------------------------------------------------------------------------
	// Deadlock-free Archive Projector & Outbox Flusher

	async #kickProjectionAndFlush(gen: number): Promise<void> {
		if (this.#purged || this.#lifecycleGen !== gen) return;
		const budget = new ServiceBindingBudget();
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
		this.#flushInFlight = (async () => {
			if (this.#purged || this.#lifecycleGen !== gen) return;
			const db = this.#ensureDb();
			await flushArchiveOutbox({
				env: this.env,
				db,
				budget,
				now: () => this.#now(),
				isPurged: () => this.#purged || this.#lifecycleGen !== gen,
				fetchConfig: async () => {
					const m = await this.#readHostMeta();
					if (!m) return { status: 404, body: null };
					return this.#callEdgeConfig(m, budget);
				},
				onPurgeConfirmed: async () => {
					await this.#executePurge();
				},
				onConfigConverge: async (cfgObj) => {
					await this.#convergeFromConfig(cfgObj as unknown as EdgeConfigResponse);
				},
			});
		})().finally(() => {
			this.#flushInFlight = undefined;
		});
		await this.#flushInFlight;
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
			const placeholders = selection.ids.map(() => "?").join(", ");
			const rows = await db.all<{ record: string }>(
				`SELECT record FROM pi_entries WHERE id IN (${placeholders}) ORDER BY id ASC`,
				...selection.ids,
			);
			entries = rows.map((r) => JSON.parse(r.record));
		}

		if (entries.length === 0) {
			this.#hasUnprojectedHint = false;
			return;
		}

		// Load existing `host_entry_times` for these entries
		const entryIds = entries.map((e) => Number(e.id));
		const ph = entryIds.map(() => "?").join(", ");
		const timeRows = await db.all<{ entry_id: number; observed_at_ms: number; timing_json: string | null }>(
			`SELECT entry_id, observed_at_ms, timing_json FROM host_entry_times WHERE entry_id IN (${ph})`,
			...entryIds,
		);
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
			await db.transaction(async (tx) => {
				const curMeta = await tx.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`);
				const curWm = await tx.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
				if (!curMeta || !curWm) return;
				if (
					curMeta.sealed !== 0 ||
					curMeta.session_id !== capturedSessionId ||
					curMeta.archive_epoch !== capturedEpoch ||
					curMeta.projected_entry_id !== capturedCursor ||
					curMeta.flush_gen !== capturedFlushGen
				) {
					return;
				}
				if (curWm.outbox_bytes + deltaBytes > MAX_OUTBOX_BYTES) {
					return;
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
					newOutboxBytes,
				);
			});

			this.#projectionFailures = 0;
			this.#projectionBackoffAt = null;
			this.#hasUnprojectedHint = selection.hasMore;
			await this.#readHostMeta();
		} catch (err) {
			this.#projectionFailures++;
			this.#projectionBackoffAt = this.#now() + computeBackoffMs(this.#projectionFailures);
			throw err;
		}
	}

	async #convergeFromConfig(cfg: EdgeConfigResponse): Promise<void> {
		const meta = await this.#readHostMeta();
		if (!meta) return;

		if (cfg.lifecycleState === "sealed") {
			await this.#ensureDb().transaction(async (tx) => {
				await tx.run(
					`UPDATE host_meta SET sealed = 1, meta_dirty = 0, next_meta_retry_at = NULL, next_archive_retry_at = NULL WHERE singleton = 1`,
				);
			});
			await this.#readHostMeta();
			return;
		}

		if (cfg.archiveEpoch > meta.archive_epoch && cfg.sessionId) {
			await this.#applyArchiveRepairLocal(cfg.sessionId, cfg.archiveEpoch);
		}
		if (cfg.configRevision > meta.config_revision) {
			await this.#applyConfigSyncLocal({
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
		}
	}

	// -------------------------------------------------------------------------
	// Alarm Handler (RFC-010 §4.2.2 items 3 & 4)

	override async alarm(): Promise<void> {
		if (this.#purged) return;
		const gen = this.#lifecycleGen;
		const meta = await this.#readHostMeta();
		if (!meta) return; // Never initialized or already purged -> zero writes!

		this.#inAlarmHandler = true;
		try {
			// Arm recovery alarm BEFORE harness.resume() — RETHROWING if setAlarm fails!
			await this.#armEarliest(this.#now() + 60_000);

			try {
				const budget = new ServiceBindingBudget();

				// 1. Converge `initializing` state against control plane
				if (meta.state === "initializing") {
					const cfgRes = await this.#callEdgeConfig(meta, budget);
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
									`UPDATE host_meta SET state = 'active', init_check_at = NULL WHERE singleton = 1`,
								);
							});
						} else if (cfg.lifecycleState === "sealed") {
							await this.#ensureDb().transaction(async (tx) => {
								await tx.run(
									`UPDATE host_meta SET state = 'active', sealed = 1, init_check_at = NULL WHERE singleton = 1`,
								);
							});
						} else {
							await this.#ensureDb().transaction(async (tx) => {
								await tx.run(
									`UPDATE host_meta SET init_check_at = ? WHERE singleton = 1`,
									this.#now() + computeBackoffMs(1),
								);
							});
						}
					} else {
						await this.#ensureDb().transaction(async (tx) => {
							await tx.run(
								`UPDATE host_meta SET init_check_at = ? WHERE singleton = 1`,
								this.#now() + computeBackoffMs(1),
							);
						});
					}
				}

				if (this.#purged || this.#lifecycleGen !== gen) return;
				const refreshed = await this.#readHostMeta();
				if (!refreshed) return;

				// 2. Control-plane pause recovery via atomic-eligibility `continue` + unconditional `pause_epoch` CAS!
				if (refreshed.sealed === 0 && refreshed.exec_paused === 1) {
					const cfgRes = await this.#callEdgeConfig(refreshed, budget);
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
						await this.#convergeFromConfig(cfgRes.body as unknown as EdgeConfigResponse);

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
								     meta_dirty = 1
								 WHERE singleton = 1 AND pause_epoch = ?`,
								capturedPauseEpoch,
							);
						});
					} else {
						// Still unavailable -> back off control retry
						await this.#ensureDb().transaction(async (tx) => {
							await tx.run(
								`UPDATE host_meta SET next_control_retry_at = ? WHERE singleton = 1`,
								this.#now() + computeBackoffMs(1),
							);
						});
					}
				}

				if (this.#purged || this.#lifecycleGen !== gen) return;

				// 3. Resume Pi durable tasks if not sealed and not paused
				const currentMeta = await this.#readHostMeta();
				if (currentMeta && currentMeta.sealed === 0 && currentMeta.exec_paused === 0) {
					const { harness } = await this.#ensureOpen();
					this.#piWake = harness.wake();
					if (this.#piWake.active || (this.#piWake.at !== undefined && this.#piWake.at <= this.#now())) {
						harness.resume();
					}
				}

				// 4. Project committed entries & flush archive outbox & sync meta
				if (!this.#purged && this.#lifecycleGen === gen) {
					await this.#runProjectionSerialized(gen);
				}
				if (!this.#purged && this.#lifecycleGen === gen) {
					await this.#runFlushSerialized(gen, budget);
				}
				if (!this.#purged && this.#lifecycleGen === gen) {
					await this.#syncMetaToEdge(budget);
				}
			} catch {
				// Business errors are persisted into host_meta / pi.live; always reconcile alarm in finally!
			}
		} finally {
			this.#inAlarmHandler = false;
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

				const tools = parseToolsJson(undefined, body.tools);
				const dataAccessMode: CloudDataAccessMode = body.dataAccessMode ?? "unrestricted";
				const headerTimestamp = body.headerTimestamp ?? new Date(this.#now()).toISOString();
				const modelMetaJson = body.modelMeta ? JSON.stringify(sanitizeWellFormed(body.modelMeta)) : null;

				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`INSERT OR IGNORE INTO host_meta (
							singleton, uid, conversation_id, init_nonce, state, init_completed, init_check_at,
							session_id, archive_epoch, header_timestamp, model_meta_json,
							provider, model, thinking, service_tier, language, pinned_language,
							tools_json, config_revision, data_access_mode
						) VALUES (1, ?, ?, ?, 'initializing', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						body.uid,
						body.conversationId,
						body.initNonce,
						checkAt,
						body.sessionId,
						body.archiveEpoch ?? 1,
						headerTimestamp,
						modelMetaJson,
						body.provider ?? body.modelMeta?.provider ?? null,
						body.model ?? body.modelMeta?.id ?? null,
						body.thinking ?? "off",
						body.serviceTier ?? "standard",
						language,
						language,
						JSON.stringify(tools),
						body.configRevision ?? 1,
						dataAccessMode,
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
		const meta = await this.#readHostMeta();
		if (!meta) return { ok: false, status: 404, code: "not_found", message: "Conversation not initialized" };
		if (meta.sealed === 1) {
			return { ok: false, status: 409, code: "conversation_sealed", message: "Conversation is sealed" };
		}
		if (body.configRevision < meta.config_revision) {
			return { ok: true, configRevision: meta.config_revision };
		}

		// Irreversible data_access_mode check (RFC-010 §4.3.3)
		const nextTools = parseToolsJson(meta.tools_json, body.tools);
		let nextMode: CloudDataAccessMode = body.dataAccessMode ?? meta.data_access_mode;
		if (meta.data_access_mode === "private_memory" && (nextTools.web || nextTools.mcp || nextMode === "external_tools")) {
			return {
				ok: false,
				status: 409,
				code: "memory_already_exposed",
				message: "Cannot enable external web/MCP tools after private memory access",
			};
		}
		if (meta.data_access_mode === "external_tools" && nextMode === "private_memory") {
			return {
				ok: false,
				status: 409,
				code: "memory_tainted",
				message: "Cannot re-enable private memory after external tools were enabled",
			};
		}
		if (nextTools.web || nextTools.mcp) {
			nextMode = "external_tools";
			nextTools.memory = false;
		}

		// Check target model contextWindow against current active context (RFC-010 §4.1.4 & §6.2)
		const nextModelMeta = body.modelMeta !== undefined ? body.modelMeta : parseModelMeta(meta.model_meta_json);
		if (nextModelMeta && nextModelMeta.contextWindow > 0) {
			const { conversation } = await this.#ensureOpen();
			const ctxView = await conversation.context(BACKGROUND_CONTEXT);
			const activeBytes = estimateActiveContextBytes(ctxView.messages);
			const activeTokens = estimatePromptTokens(activeBytes);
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

		// Language handling: pin before first run; emit hidden custom message after first run!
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

		const nextProvider = body.provider !== undefined ? body.provider : (nextModelMeta?.provider ?? meta.provider);
		const nextModel = body.model !== undefined ? body.model : (nextModelMeta?.id ?? meta.model);
		const nextThinking = body.thinking !== undefined ? body.thinking : meta.thinking;
		const nextTier = body.serviceTier !== undefined ? body.serviceTier : meta.service_tier;

		await this.#ensureDb().transaction(async (tx) => {
			await tx.run(
				`UPDATE host_meta
				 SET state = 'active',
				     init_check_at = NULL,
				     config_revision = ?,
				     config_sync_pending = 0,
				     data_access_mode = ?,
				     provider = ?,
				     model = ?,
				     thinking = ?,
				     service_tier = ?,
				     language = ?,
				     pinned_language = ?,
				     tools_json = ?,
				     model_meta_json = ?
				 WHERE singleton = 1`,
				body.configRevision,
				nextMode,
				nextProvider,
				nextModel,
				nextThinking,
				nextTier,
				nextLang,
				nextPinnedLang,
				JSON.stringify(nextTools),
				nextModelMeta ? JSON.stringify(sanitizeWellFormed(nextModelMeta)) : null,
			);
		});

		await this.#readHostMeta();
		// Rebuild synchronous Models resolver with updated model descriptor
		this.#models = this.#buildModelsInstance();

		if (this.#harness && this.#conversation && this.#registry) {
			const enabledToolNames = computeEnabledCloudToolNames(nextTools, nextMode);
			const selectedTools = this.#registry
				.snapshot()
				.tools()
				.map((t) => t.tool)
				.filter((t) => enabledToolNames.includes(t.name));

			await this.#conversation.configure(
				{
					...(nextProvider && nextModel ? { model: { provider: nextProvider, modelId: nextModel } } : {}),
					thinkingLevel: (nextThinking as CloudThinkingLevel | null) ?? "off",
					maxTurns: DEFAULT_MAX_TURNS,
					tools: selectedTools,
				},
				BACKGROUND_CONTEXT,
			);

			// Mid-session language switch: append hidden custom message so prompt prefix cache holds!
			if (hasPriorConversation && languageChanged) {
				const text = nextLang
					? languageSwitchText(nextLang)
					: languageResetText(nextPinnedLang ?? undefined);
				await this.#conversation.submit(
					{
						type: "write",
						entry: {
							kind: "pika.language",
							model: [{ role: "user", content: text, timestamp: this.#now() }],
							data: { content: text, display: false },
						},
					},
					BACKGROUND_CONTEXT,
				);
			}
		}

		return { ok: true, configRevision: body.configRevision };
	}

	/**
	 * Lossless decommissioning `POST /__internal/seal` (RFC-010 §4.2.5 item 2):
	 * 1. Atomically sets `PikaAdmissionDoc.sealed = true` inside `conversation.commit`
	 * 2. Stops every live task strictly via `harness.abortTask(taskId, chordCtx)` (preserving ALL queued `pi.inbox` items!)
	 * 3. Computes deterministic manifest (`sealedEntryId` = `0` if empty, `sealedEntryCount`, `sealedInboxCount`, `sealedSha256`)
	 * 4. Persists `host_meta.sealed = 1` + manifest, cancels projection/archive/control alarms!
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

			const { harness, conversation } = await this.#ensureOpen();

			// 1. Atomically seal admission so zero post-seal POST /messages can ever commit!
			await this.#withPreAdmitAlarm(60_000, async () => {
				await conversation.commit(async (tx) => {
					const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
					adm.sealed = true;
					adm.pausedTaskId = null;
				}, BACKGROUND_CONTEXT);

				// 2. Stop every live task strictly via `harness.abortTask()` — NEVER `conversation.abort()`!
				for (let pass = 0; pass < 8; pass++) {
					const inspection = await harness.inspect(BACKGROUND_CONTEXT);
					if (inspection.tasks.length === 0) break;
					for (const task of inspection.tasks) {
						await harness.abortTask(task.record.id, BACKGROUND_CONTEXT);
					}
					for (const task of inspection.tasks) {
						await harness.waitForTask(task.record.id, BACKGROUND_CONTEXT).catch(() => {});
					}
				}
			});

			// 3. Read authoritative inbox & compute deterministic manifest over full NDJSON stream
			const inboxSnap = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			const bundle = await buildCanonicalExportBundle(this.#ensureDb(), {
				overrideInboxItems: inboxSnap?.items ?? [],
			});

			// 4. Persist manifest & cancel projection/archive/control/meta work
			await this.#ensureDb().transaction(async (tx) => {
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
					     config_sync_pending = 0,
					     repair_pending = 0,
					     meta_dirty = 0,
					     next_meta_retry_at = NULL,
					     next_archive_retry_at = NULL,
					     next_control_retry_at = NULL
					 WHERE singleton = 1`,
					bundle.sealedEntryId,
					bundle.sealedEntryCount,
					bundle.sealedInboxCount,
					bundle.sealedSha256,
				);
			});

			await this.#readHostMeta();
			this.#lifecycleGen += 1;
			this.#piWake = harness.wake();
			await this.#reconcileAlarm().catch(() => {});

			const manifest: SealManifest = {
				sealedEntryId: bundle.sealedEntryId,
				sealedEntryCount: bundle.sealedEntryCount,
				sealedInboxCount: bundle.sealedInboxCount,
				sealedSha256: bundle.sealedSha256,
			};
			return jsonResponse({ ok: true, ...manifest });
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
				return { ok: true };
			}
			return { ok: false, status: 409, code: "archive_epoch_conflict", message: "Same archiveEpoch with differing sessionId" };
		}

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
				     next_archive_retry_at = NULL,
				     repair_pending = 0,
				     archive_state = 'pending',
				     meta_dirty = 1,
				     last_error = NULL
				 WHERE singleton = 1`,
				sessionId,
				archiveEpoch,
				JSON.stringify(emptyFoldedSystem()),
				DEFAULT_MAX_BATCH_LINES,
			);
		});

		await this.#readHostMeta();
		this.#hasUnprojectedHint = true;
		const gen = this.#lifecycleGen;
		await this.#runProjectionSerialized(gen).catch(() => {});
		await this.#reconcileAlarm().catch(() => {});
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
			this.#openError = undefined;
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
		let status: CloudStatus = meta.exec_paused === 1 ? "paused" : "idle";
		let lastError = meta.last_error;

		if (this.#openError === undefined) {
			try {
				const { harness, conversation } = await this.#ensureOpen();
				usage = (await harness.snapshot(UsageDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) ?? null;
				const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				inboxCount = inbox?.items.length ?? 0;
				const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
				if (meta.exec_paused === 1) status = "paused";
				else if (meta.sealed === 1) status = "idle";
				else if (live?.run !== undefined) status = "running";
				else if (inboxCount > 0) status = "queued";
				else if (live?.runFailure !== undefined) {
					status = live.runFailure.reason === "aborted" ? "interrupted" : "error";
					lastError = live.runFailure.detail ?? lastError;
				}
				const modelMeta = parseModelMeta(meta.model_meta_json);
				const ctxView = await conversation.context(BACKGROUND_CONTEXT);
				const tokens =
					ctxView.messages.length === 0
						? 0
						: estimatePromptTokens(estimateActiveContextBytes(ctxView.messages));
				const contextWindow =
					modelMeta && Number.isFinite(modelMeta.contextWindow) && modelMeta.contextWindow > 0
						? modelMeta.contextWindow
						: 0;
				const percent =
					contextWindow > 0
						? Math.min(100, Math.round((tokens / contextWindow) * 1000) / 10)
						: 0;
				contextUsage = { tokens, contextWindow, percent };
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
			configRevision: meta.config_revision,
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

			const items = order === "descending" ? [...page.entries].reverse() : page.entries;
			const nextBeforeEntry =
				order === "descending" && page.hasMore && page.entries.length > 0
					? Number(page.entries.at(-1)!.id)
					: null;
			const nextAfterEntry =
				order === "ascending" && page.hasMore && page.entries.length > 0
					? Number(page.entries.at(-1)!.id)
					: null;
			const nextCursor = order === "descending" ? nextBeforeEntry : nextAfterEntry;

			return jsonResponse({
				conversationId: meta.conversation_id,
				items,
				nextBeforeEntry,
				nextAfterEntry,
				hasMoreBefore: order === "descending" ? page.hasMore : false,
				hasMoreAfter: order === "ascending" ? page.hasMore : false,
				entries: page.entries,
				hasMore: page.hasMore,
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

		// Hard DO SQLite admission cutoff (reserving >= 20% headroom below Free 1 GB for seal/maintenance!)
		const dbSize = (this.ctx.storage.sql as { databaseSize?: number }).databaseSize ?? 0;
		if (dbSize >= this.#maxDbBytes()) {
			return errorResponse(
				507,
				"storage_quota_exceeded",
				`Conversation database size (${dbSize} B) reached admission cutoff (${this.#maxDbBytes()} B)`,
			);
		}

		const { harness, conversation } = await this.#ensureOpen();

		// Active uncompacted context <= 4 MiB check + proactive compaction dedup at 256 KiB!
		const ctxView = await conversation.context(BACKGROUND_CONTEXT);
		const activeContextBytes = estimateActiveContextBytes(ctxView.messages);
		if (activeContextBytes > MAX_ACTIVE_CONTEXT_BYTES) {
			return errorResponse(
				409,
				"context_compaction_required",
				`Active context (${activeContextBytes} B) exceeds ${MAX_ACTIVE_CONTEXT_BYTES} B limit; compact first`,
			);
		}

		const modelMeta = parseModelMeta(meta.model_meta_json);
		if (modelMeta && modelMeta.contextWindow > 0) {
			assertFitsContextWindow(normalized.rawContentBytes, modelMeta);
		}

		// Proactive compaction trigger at 256 KiB with no-op deduplication via `last_compaction_attempted_head`!
		const activeHead = ctxView.entries.length > 0 ? Number(ctxView.entries.at(-1)!.id) : 0;
		if (
			activeContextBytes >= PROACTIVE_COMPACT_BYTES &&
			activeHead > 0 &&
			meta.last_compaction_attempted_head !== activeHead
		) {
			const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
			if ((live?.compactions?.length ?? 0) === 0) {
				await this.#ensureDb().transaction(async (tx) => {
					await tx.run(
						`UPDATE host_meta SET last_compaction_attempted_head = ? WHERE singleton = 1`,
						activeHead,
					);
				});
				await this.#withPreAdmitAlarm(60_000, async () => {
					await conversation.compact(undefined, BACKGROUND_CONTEXT);
				});
			}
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
					`UPDATE host_meta SET exec_paused = 0, paused_task_id = NULL, next_control_retry_at = NULL, meta_dirty = 1 WHERE singleton = 1`,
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

			const taskId = await this.#withPreAdmitAlarm(60_000, async () => {
				const id = await conversation.compact(instructions, BACKGROUND_CONTEXT);
				harness.resume();
				return id;
			});

			await this.#reconcileAlarm().catch(() => {});
			return jsonResponse({ ok: true, command: "compact", taskId }, 202);
		}

		if (body.type === "continue") {
			if (meta.sealed === 1) {
				return errorResponse(409, "conversation_sealed", "Cannot continue a sealed conversation");
			}
			const { harness, conversation } = await this.#ensureOpen();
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

		try {
			const meta = await this.#readHostMeta();
			if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");

			const forceIncomplete = this.#openError !== undefined && isSqliteFullError(this.#openError) && meta.sealed === 0;
			const bundle = await buildCanonicalExportBundle(this.#ensureDb(), {
				forceIncomplete,
				forceIncompleteReason: forceIncomplete ? "sqlite_full_unsealed" : undefined,
			});

			const headers = new Headers({
				"content-type": "application/x-ndjson; charset=utf-8",
				"cache-control": "no-store",
				"X-Pika-Export-Sealed-Entry-Id": String(bundle.sealedEntryId),
				"X-Pika-Export-Count": String(bundle.sealedEntryCount + bundle.sealedInboxCount),
				"X-Pika-Export-Sha256": bundle.sealedSha256,
			});
			if (bundle.incomplete) {
				headers.set("X-Pika-Export-Incomplete", "1");
			}

			return new Response(bundle.ndjson, { status: 200, headers });
		} finally {
			release();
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
		);
		return this.#sseHub.subscribe(conversation, BACKGROUND_CONTEXT, {
			afterEntry,
			signal: request.signal,
		});
	}
}
