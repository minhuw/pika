/**
 * Unified `$PIKA_NODE_HOME/node.sqlite` storage engine built strictly on Node's built-in `node:sqlite`
 * (`DatabaseSync`, WAL mode, `PRAGMA user_version = 1`, zero external native dependencies).
 *
 * Shared by `pika-node` daemon, `pika-node` CLI, and Electron Desktop (`@pika/node/setup`).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeError } from "./errors.ts";

/** Highest supported schema version (`2` activates only inside the first Cloud controller commit). */
export const NODE_DB_SCHEMA_VERSION = 2;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS clients (
	fingerprint TEXT PRIMARY KEY,
	public_key TEXT NOT NULL,
	label TEXT NOT NULL,
	added_at INTEGER NOT NULL,
	role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
	extras_json TEXT
);

CREATE TABLE IF NOT EXISTS pending_clients (
	fingerprint TEXT PRIMARY KEY,
	public_key TEXT NOT NULL,
	label TEXT NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_clients_at ON pending_clients(at);

CREATE TABLE IF NOT EXISTS sessions (
	agent_id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL,
	root_session_id TEXT NOT NULL,
	session_ids_json TEXT NOT NULL,
	kind TEXT NOT NULL CHECK(kind IN ('agent', 'conversation', 'bot')),
	cwd TEXT NOT NULL,
	real_cwd TEXT NOT NULL,
	name TEXT,
	archived INTEGER NOT NULL DEFAULT 0,
	pinned INTEGER NOT NULL DEFAULT 0,
	face INTEGER,
	generation INTEGER NOT NULL DEFAULT 0,
	leaf_id TEXT,
	provider TEXT,
	model TEXT,
	thinking TEXT,
	service_tier TEXT,
	context_window INTEGER,
	session_file TEXT,
	workspace_id TEXT,
	project_id TEXT,
	project_id_explicit INTEGER,
	project_key TEXT,
	project_name TEXT,
	project_root TEXT,
	conversation_tools_json TEXT,
	bot_id TEXT,
	bot_permission_mode TEXT,
	bot_trigger_kind TEXT,
	bot_tools_json TEXT,
	run_state TEXT NOT NULL DEFAULT 'hibernated',
	telemetry_summary_json TEXT,
	activity_json TEXT,
	message_ids_json TEXT,
	completed_turn INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind);
CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at);

CREATE TABLE IF NOT EXISTS session_index (
	session_id TEXT PRIMARY KEY,
	agent_id TEXT NOT NULL,
	kind TEXT NOT NULL CHECK(kind IN ('agent', 'conversation', 'bot')),
	session_file TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_index_agent_id ON session_index(agent_id);
CREATE INDEX IF NOT EXISTS idx_session_index_session_file ON session_index(session_file);

CREATE TABLE IF NOT EXISTS session_lineage (
	parent_session_id TEXT NOT NULL,
	child_session_id TEXT NOT NULL,
	child_file TEXT,
	PRIMARY KEY (parent_session_id, child_session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_lineage_child ON session_lineage(child_session_id);

CREATE TABLE IF NOT EXISTS bots (
	id TEXT PRIMARY KEY,
	slug TEXT NOT NULL,
	name TEXT NOT NULL,
	record_json TEXT NOT NULL,
	prev_memory_md TEXT,
	previous_host_node_name TEXT,
	needs_synced INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_automations (
	id TEXT PRIMARY KEY,
	bot_id TEXT NOT NULL,
	record_json TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_bot_automations_bot_id ON bot_automations(bot_id);

CREATE TABLE IF NOT EXISTS bot_runs (
	id TEXT PRIMARY KEY,
	bot_id TEXT NOT NULL,
	record_json TEXT NOT NULL,
	started_at INTEGER NOT NULL,
	FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_bot_runs_bot_started ON bot_runs(bot_id, started_at DESC);

CREATE TABLE IF NOT EXISTS bot_needs (
	id TEXT PRIMARY KEY,
	bot_id TEXT NOT NULL,
	status TEXT NOT NULL,
	record_json TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_bot_needs_bot_created ON bot_needs(bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS relay_dedupe (
	message_id TEXT PRIMARY KEY,
	seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relay_dedupe_seen_at ON relay_dedupe(seen_at);

CREATE TABLE IF NOT EXISTS sync_state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;

/** RFC-015 §3 verified five-table v2 schema, created additively at v1 and active once `user_version = 2` commits. */
const V2_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS agent_controllers (
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  pairing_gen INTEGER NOT NULL,
  controller_actor TEXT NOT NULL,
  bot_id TEXT,
  conversation_id TEXT,
  controller_generation INTEGER NOT NULL,
  bot_epoch INTEGER,
  trust_class TEXT NOT NULL CHECK(trust_class IN ('owner_trusted', 'untrusted_external')),
  project_id TEXT,
  exec_floor TEXT NOT NULL CHECK(exec_floor IN ('read-only', 'propose-only', 'full')),
  allocation_id TEXT,
  allowed_tools_json TEXT NOT NULL,
  allowed_memory_scopes_json TEXT NOT NULL,
  max_turns INTEGER,
  event_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id),
  CHECK (
    (controller_actor = 'actor:human:owner' AND bot_id IS NULL)
    OR (bot_id IS NOT NULL AND controller_actor = 'actor:bot:' || bot_id AND conversation_id IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS node_bot_min_epoch (
  bot_id TEXT PRIMARY KEY NOT NULL,
  pairing_gen INTEGER NOT NULL,
  min_epoch INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS node_allocations (
  allocation_id TEXT PRIMARY KEY NOT NULL,
  unique_claim_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('worktree', 'agent_scratch', 'agent_tmp')),
  canonical_source TEXT NOT NULL,
  canonical_dest TEXT NOT NULL,
  parent_identity TEXT NOT NULL,
  dir_identity TEXT NOT NULL,
  checkout_id TEXT,
  branch TEXT,
  created_by_json TEXT NOT NULL,
  controller_json TEXT NOT NULL,
  controller_generation INTEGER NOT NULL,
  protected_root_exception TEXT CHECK(
    protected_root_exception IS NULL OR protected_root_exception IN ('agent_scratch', 'agent_tmp')
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'closing', 'released')),
  created_at INTEGER NOT NULL,
  CHECK (
    (kind = 'worktree' AND protected_root_exception IS NULL)
    OR (kind = 'agent_scratch' AND protected_root_exception IS NOT NULL AND protected_root_exception = 'agent_scratch')
    OR (kind = 'agent_tmp' AND protected_root_exception IS NOT NULL AND protected_root_exception = 'agent_tmp')
  )
);

CREATE TABLE IF NOT EXISTS cloud_agent_ops (
  op_id TEXT PRIMARY KEY NOT NULL,
  pairing_gen INTEGER NOT NULL,
  op TEXT NOT NULL,
  run_epoch INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  bot_epoch INTEGER,
  unique_claim_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued', 'dispatched', 'settled')),
  agent_id TEXT,
  session_id TEXT,
  controller_generation INTEGER,
  allocation_id TEXT,
  immutable_command_json TEXT,
  response_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS source_transitions (
  session_id TEXT NOT NULL,
  controller_generation INTEGER NOT NULL,
  event_seq INTEGER NOT NULL,
  pairing_gen INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  acked INTEGER NOT NULL DEFAULT 0 CHECK(acked IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, controller_generation, event_seq)
);
`;

/** Legacy local Bot v1 tables dropped ONLY inside the atomic affirmative `user_version = 1 → 2` activation TX. */
export const LEGACY_BOT_TABLES = ["bot_needs", "bot_runs", "bot_automations", "bots"] as const;

const ADDITIVE_V1_OBJECTS = [
	"idx_sessions_updated_at",
	"idx_session_index_session_file",
	"session_lineage",
	"idx_session_lineage_child",
] as const;

const ADDITIVE_V1_DDL = `
CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at);
CREATE INDEX IF NOT EXISTS idx_session_index_session_file ON session_index(session_file);
CREATE TABLE IF NOT EXISTS session_lineage (
	parent_session_id TEXT NOT NULL,
	child_session_id TEXT NOT NULL,
	child_file TEXT,
	PRIMARY KEY (parent_session_id, child_session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_lineage_child ON session_lineage(child_session_id);
`;

function ensureAdditiveV2Tables(db: DatabaseSync): void {
	const names = ["agent_controllers", "node_bot_min_epoch", "node_allocations", "cloud_agent_ops", "source_transitions"];
	const placeholders = names.map(() => "?").join(", ");
	const row = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`).get(...names) as
		| { n?: number }
		| undefined;
	if ((row?.n ?? 0) < names.length) {
		runInTransaction(db, () => {
			const again = db
				.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
				.get(...names) as { n?: number } | undefined;
			if ((again?.n ?? 0) < names.length) db.exec(V2_TABLES_SQL);
		});
	}
}

/**
 * Additive RFC-017 columns & indexes on `node_allocations` (preserving `NODE_DB_SCHEMA_VERSION = 2`
 * and `PRAGMA user_version` for N/N-1 rollback compatibility).
 */
function ensureNodeAllocationGcColumns(db: DatabaseSync): void {
	const hasCol = (col: string) =>
		db.prepare("SELECT 1 FROM pragma_table_info('node_allocations') WHERE name = ?").get(col) !== undefined;
	const hasIdx = (name: string) =>
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== undefined;
	const cols: ReadonlyArray<[string, string]> = [
		["agent_id", "TEXT"],
		["session_id", "TEXT"],
		["detached_at", "INTEGER"],
		["removing_at", "INTEGER"],
		["purpose", "TEXT"],
	];
	const missingCols = cols.some(([col]) => !hasCol(col));
	const missingIdx = !hasIdx("idx_node_allocations_status") || !hasIdx("idx_node_allocations_agent");
	if (!missingCols && !missingIdx) return;
	runInTransaction(db, () => {
		for (const [col, type] of cols) {
			if (!hasCol(col)) db.exec(`ALTER TABLE node_allocations ADD COLUMN ${col} ${type}`);
		}
		db.exec(`
CREATE INDEX IF NOT EXISTS idx_node_allocations_status ON node_allocations(status, detached_at);
CREATE INDEX IF NOT EXISTS idx_node_allocations_agent ON node_allocations(agent_id);
`);
	});
}

function ensureAdditiveV1Objects(db: DatabaseSync): void {
	// Old sessions start read. Recheck under the writer lock when Desktop and
	// the daemon first open an existing catalog at the same time.
	const hasTurns = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'completed_turn'").get();
	if (!hasTurns()) {
		runInTransaction(db, () => {
			if (!hasTurns()) db.exec("ALTER TABLE sessions ADD COLUMN completed_turn INTEGER NOT NULL DEFAULT 0");
		});
	}
	const placeholders = ADDITIVE_V1_OBJECTS.map(() => "?").join(", ");
	const row = db
		.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (${placeholders})`)
		.get(...ADDITIVE_V1_OBJECTS) as { n?: number } | undefined;
	if ((row?.n ?? 0) < ADDITIVE_V1_OBJECTS.length) {
		db.exec(ADDITIVE_V1_DDL);
	}
}

/** An older build names its columns when it writes a row, so it leaves this one as it is. */
function ensureActivityColumn(db: DatabaseSync): void {
	const missing = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'activity_json'").get() === undefined;
	if (!missing()) return;
	// The CLI may open the same file now: look again under the write lock.
	runInTransaction(db, () => {
		if (missing()) db.exec("ALTER TABLE sessions ADD COLUMN activity_json TEXT");
	});
}

/** Additive v1 column for the per-project avatar face slot (`0..24`; older sessions omit it). */
function ensureFaceColumn(db: DatabaseSync): void {
	const missing = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'face'").get() === undefined;
	if (!missing()) return;
	runInTransaction(db, () => {
		if (missing()) db.exec("ALTER TABLE sessions ADD COLUMN face INTEGER");
	});
}

/** Additive v1 column for per-agent idempotent messageId cache (last 64 IDs + answers). */
function ensureSandboxColumns(db: DatabaseSync): void {
	const hasEnabled = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'sandbox_enabled'").get() !== undefined;
	const hasPending = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'sandbox_pending_override'").get() !== undefined;
	if (hasEnabled() && hasPending()) return;
	runInTransaction(db, () => {
		if (!hasEnabled()) db.exec("ALTER TABLE sessions ADD COLUMN sandbox_enabled INTEGER");
		if (!hasPending()) db.exec("ALTER TABLE sessions ADD COLUMN sandbox_pending_override INTEGER");
	});
}

/** Additive v1 columns for tri-state logical Project binding (`string` | `null` explicit unscoped | `undefined` legacy default). */
function ensureProjectIdColumns(db: DatabaseSync): void {
	const hasProjectId = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'project_id'").get() !== undefined;
	const hasExplicit = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'project_id_explicit'").get() !== undefined;
	if (hasProjectId() && hasExplicit()) return;
	runInTransaction(db, () => {
		if (!hasProjectId()) db.exec("ALTER TABLE sessions ADD COLUMN project_id TEXT");
		if (!hasExplicit()) db.exec("ALTER TABLE sessions ADD COLUMN project_id_explicit INTEGER");
	});
}

function ensureMessageIdsColumn(db: DatabaseSync): void {
	const missing = () => db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'message_ids_json'").get() === undefined;
	if (!missing()) return;
	runInTransaction(db, () => {
		if (missing()) db.exec("ALTER TABLE sessions ADD COLUMN message_ids_json TEXT");
	});
}

function tightenMode(filePath: string): void {
	try {
		if (existsSync(filePath)) chmodSync(filePath, 0o600);
	} catch {
		// Ignore chmod failures on non-POSIX filesystems.
	}
}

function readUserVersion(db: DatabaseSync): number {
	const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
	return typeof row?.user_version === "number" ? row.user_version : 0;
}

/** Runs `fn` inside an immediate SQLite write transaction, rolling back on any thrown error. */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = fn();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Ignore rollback error if transaction was already aborted.
		}
		throw error;
	}
}

/**
 * Opens (or initializes) `$PIKA_NODE_HOME/node.sqlite` in WAL mode (`0600`).
 * Fails closed if the database declares a future `PRAGMA user_version > 2`.
 *
 * Strictly additive pre-v2 boot (RFC-015 §3): fresh databases start at `user_version = 1` with legacy
 * local Bot tables intact, and the RFC-015 v2 tables are created as additive v1 objects; `user_version`
 * advances to `2` (dropping legacy Bot tables) ONLY inside the first Cloud controller commit once the
 * unified 3-point activation gate passes.
 */
export function openNodeDb(dbPath: string): DatabaseSync {
	mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		const initialVersion = readUserVersion(db);
		if (initialVersion > NODE_DB_SCHEMA_VERSION) {
			throw new Error(
				`${dbPath}: unsupported node.sqlite schema version ${initialVersion} (supported: ${NODE_DB_SCHEMA_VERSION})`,
			);
		}
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("PRAGMA synchronous = NORMAL");
		db.exec("PRAGMA foreign_keys = ON");
		if (initialVersion < 1) {
			runInTransaction(db, () => {
				const ver = readUserVersion(db);
				if (ver > NODE_DB_SCHEMA_VERSION) {
					throw new Error(
						`${dbPath}: unsupported node.sqlite schema version ${ver} (supported: ${NODE_DB_SCHEMA_VERSION})`,
					);
				}
				if (ver < 1) {
					db.exec(SCHEMA_SQL);
					db.exec("PRAGMA user_version = 1");
				}
			});
		}
		ensureAdditiveV1Objects(db);
		ensureActivityColumn(db);
		ensureFaceColumn(db);
		ensureMessageIdsColumn(db);
		ensureSandboxColumns(db);
		ensureProjectIdColumns(db);
		ensureAdditiveV2Tables(db);
		ensureNodeAllocationGcColumns(db);
		tightenMode(dbPath);
		tightenMode(`${dbPath}-wal`);
		tightenMode(`${dbPath}-shm`);
		return db;
	} catch (error) {
		try {
			db.close();
		} catch {
			/* ignore */
		}
		throw error;
	}
}

/** Reads `PRAGMA user_version` from an existing database file without creating it (returns `0` when absent). */
export function readNodeDbUserVersion(dbPath: string): number {
	if (!existsSync(dbPath)) return 0;
	const db = openNodeDb(dbPath);
	try {
		return readUserVersion(db);
	} finally {
		db.close();
	}
}

export interface CommitNodeDbV2Options<T> {
	/** Re-verifies the unified 3-point activation gate inside the write transaction (or `user_version >= 2`). */
	isActivated: (db: DatabaseSync, userVersion: number) => boolean;
	/** Writes the controller row (and any op row) inside the same transaction. */
	write: (db: DatabaseSync) => T;
	/**
	 * Optional `$PIKA_NODE_HOME/file-review.json` path checked ONLY during the one-shot
	 * `user_version = 1 → 2` transition after the transaction commits. Live `LocalReview`
	 * registries (active `review` paths, active proposal `copies`, or unreadable/corrupt JSON
	 * preserved for recovery) are NEVER deleted; only an empty v1 stub is removed once on that
	 * transition. Subsequent v2 commits (`user_version >= 2`) never touch this file.
	 */
	fileReviewPath?: string;
}

function isRemovableEmptyFileReviewStub(filePath: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return false;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
	const record = parsed as Record<string, unknown>;
	if (record.version !== undefined && record.version !== 1) return false;
	const { review, copies } = record;
	if (review !== undefined && !Array.isArray(review)) return false;
	if (copies !== undefined && !Array.isArray(copies)) return false;
	if ((Array.isArray(review) && review.length > 0) || (Array.isArray(copies) && copies.length > 0)) {
		return false;
	}
	return Array.isArray(review) || Array.isArray(copies);
}

/**
 * Atomically commits a Cloud controller write; when `PRAGMA user_version < 2`, drops legacy local
 * Bot tables and raises `PRAGMA user_version` `1 → 2` in ONE transaction. Throws retryable
 * `upgrade_activation_pending` while the unified 3-point activation gate does not pass, keeping
 * `user_version = 1`, the legacy Bot tables, and `file-review.json` intact for `0.10.0` rollback
 * safety. Post-commit, ONLY on the one-shot `1 → 2` transition, cleans up an empty `file-review.json`
 * stub while strictly preserving any live or unreadable `LocalReview` registry; normal v2 commits
 * (`user_version >= 2`) never touch `file-review.json`.
 */
export function commitNodeDbV2<T>(db: DatabaseSync, options: CommitNodeDbV2Options<T>): T {
	let transitionedToV2 = false;
	const result = runInTransaction(db, () => {
		const version = readUserVersion(db);
		if (version < 2) {
			let activated = false;
			try {
				activated = options.isActivated(db, version);
			} catch {
				activated = false;
			}
			if (!activated) {
				throw new NodeError(
					"upgrade_activation_pending",
					"node.sqlite v2 activation pending: upgrade has not been affirmatively activated yet",
				);
			}
		}
		const value = options.write(db);
		if (version < 2) {
			for (const table of LEGACY_BOT_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
			db.exec("PRAGMA user_version = 2");
			transitionedToV2 = true;
		}
		return value;
	});
	if (transitionedToV2 && options.fileReviewPath && existsSync(options.fileReviewPath)) {
		try {
			if (isRemovableEmptyFileReviewStub(options.fileReviewPath)) {
				rmSync(options.fileReviewPath, { force: true });
			}
		} catch {
			// Best effort cleanup of an empty stub after a committed v1 → v2 activation.
		}
	}
	return result;
}

/** Opens `dbPath`, runs `fn`, and guarantees `db.close()` in `finally`. */
export function withNodeDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
	const db = openNodeDb(dbPath);
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

/** Runs `fn` against `dbPath` only when it already exists on disk; otherwise returns `fallback` without creating a file. */
export function withExistingNodeDb<T>(dbPath: string, fallback: T, fn: (db: DatabaseSync) => T): T {
	if (!existsSync(dbPath)) return fallback;
	return withNodeDb(dbPath, fn);
}

/** Reads a key from the `sync_state` KV table (`undefined` when DB or key does not exist). */
export function readSyncState(dbPath: string, key: string): string | undefined {
	return withExistingNodeDb(dbPath, undefined, (db) => {
		const row = db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key) as { value?: string } | undefined;
		return typeof row?.value === "string" ? row.value : undefined;
	});
}

/** Upserts a key into the `sync_state` KV table. */
export function writeSyncState(dbPath: string, key: string, value: string): void {
	withNodeDb(dbPath, (db) => {
		db.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)").run(key, value);
	});
}

/** Deletes a key from the `sync_state` KV table. */
export function deleteSyncState(dbPath: string, key: string): void {
	withExistingNodeDb(dbPath, undefined, (db) => {
		db.prepare("DELETE FROM sync_state WHERE key = ?").run(key);
	});
}
