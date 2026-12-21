/**
 * Unified `$PIKA_NODE_HOME/node.sqlite` storage engine built strictly on Node's built-in `node:sqlite`
 * (`DatabaseSync`, WAL mode, `PRAGMA user_version = 1`, zero external native dependencies).
 *
 * Shared by `pika-node` daemon, `pika-node` CLI, and Electron Desktop (`@pika/node/setup`).
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const NODE_DB_SCHEMA_VERSION = 1;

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
	generation INTEGER NOT NULL DEFAULT 0,
	leaf_id TEXT,
	provider TEXT,
	model TEXT,
	thinking TEXT,
	service_tier TEXT,
	context_window INTEGER,
	session_file TEXT,
	workspace_id TEXT,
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

function ensureAdditiveV1Objects(db: DatabaseSync): void {
	const placeholders = ADDITIVE_V1_OBJECTS.map(() => "?").join(", ");
	const row = db
		.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (${placeholders})`)
		.get(...ADDITIVE_V1_OBJECTS) as { n?: number } | undefined;
	if ((row?.n ?? 0) < ADDITIVE_V1_OBJECTS.length) {
		db.exec(ADDITIVE_V1_DDL);
	}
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
 * Fails closed if the database declares a future `PRAGMA user_version > 1`.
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
		if (initialVersion < NODE_DB_SCHEMA_VERSION) {
			runInTransaction(db, () => {
				const ver = readUserVersion(db);
				if (ver > NODE_DB_SCHEMA_VERSION) {
					throw new Error(
						`${dbPath}: unsupported node.sqlite schema version ${ver} (supported: ${NODE_DB_SCHEMA_VERSION})`,
					);
				}
				if (ver < NODE_DB_SCHEMA_VERSION) {
					db.exec(SCHEMA_SQL);
					db.exec(`PRAGMA user_version = ${NODE_DB_SCHEMA_VERSION}`);
				}
			});
		} else {
			ensureAdditiveV1Objects(db);
		}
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
