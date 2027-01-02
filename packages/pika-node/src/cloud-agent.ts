/**
 * RFC-015 Cloud-to-Node core `Agent` control protocol (pika-node side):
 * - Unified 3-point `node.sqlite` v2 activation gate (all 5 install/upgrade paths).
 * - `"cloud_agent_v1"` capability handshake, `pairingGen` tracking, legacy `0.10.0` server tolerance.
 * - Verified `cloud_agent.*` / `bot_epoch_*` frame helpers and sole-writer `node.sqlite` row helpers.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { CLOUD_AGENT_CAPABILITY, type AgentExecFloor, type Checkout } from "@pika/protocol/protocol";
import { commitNodeDbV2, openNodeDb, readNodeDbUserVersion, runInTransaction } from "./node-db.ts";
import { BUILD_NUMBER, type Paths, writeAtomic } from "./paths.ts";
import { loadConfig, saveConfig, type Config } from "./store.ts";

export { CLOUD_AGENT_CAPABILITY, type AgentExecFloor };
export const CLOUD_AGENT_MAX_FRAME_BYTES = 524_288;
/** Unused retryable close code for DO attachment loss (`4503` is nodes_disabled, never `4401`). */
export const CLOUD_AGENT_ATTACHMENT_RETRY_CLOSE_CODE = 4504;

export type CloudAgentTrustClass = "owner_trusted" | "untrusted_external";
export type CloudAgentOp =
	| "node.capabilities"
	| "worktree.create"
	| "agent.spawn"
	| "agent.send"
	| "agent.status"
	| "agent.stop"
	| "agent.assign"
	| "agent.take_over";

export interface Actor {
	kind: "human" | "bot";
	id: string;
}

export interface AgentControllerRef {
	actor: Actor;
	conversationId: string;
	controllerGeneration: number;
	botEpoch?: number;
}

export interface ConcreteNodeBounds {
	execFloor: AgentExecFloor;
	worktreePath?: string;
	allocationId?: string;
	allowedTools: readonly string[];
	allowedMemoryScopes: readonly string[];
	maxTurns?: number;
}

export interface CloudAuthorityContext {
	admissionId: string;
	origin: string;
	actor: Actor;
	controller: AgentControllerRef;
	trustClass: CloudAgentTrustClass;
	projectId: string | null;
	triggerKind: string;
	hops?: number;
	bounds: ConcreteNodeBounds;
	expiresAt: number;
}

/** Daemon-owned per-session Cloud controller binding (in-memory mirror of `agent_controllers`). */
export interface CloudAgentSessionBinding {
	pairingId: string;
	tenantId?: string;
	pairingGen: number;
	sessionId: string;
	agentId: string;
	controllerActor: string;
	botId?: string;
	conversationId?: string;
	controllerGeneration: number;
	botEpoch?: number;
	issuingAdmissionId?: string;
	trustClass: CloudAgentTrustClass;
	projectId?: string | null;
	execFloor: AgentExecFloor;
	allocationId?: string;
	allowedTools: string[];
	allowedMemoryScopes: string[];
	maxTurns?: number;
	humanHinted?: boolean;
}

export interface CloudAgentRequestFrame {
	type: "cloud_agent.req";
	opId: string;
	runEpoch: number;
	taskId: string;
	payloadDigest: string;
	connGen: number;
	op: CloudAgentOp;
	authority: CloudAuthorityContext;
	params: Record<string, unknown>;
}

export interface CloudAgentResponseFrame {
	type: "cloud_agent.res";
	opId: string;
	connGen: number;
	ok: boolean;
	result?: Record<string, unknown>;
	error?: { code: string; message: string; retryable?: boolean };
}

export interface BotEpochSyncFrame {
	type: "bot_epoch_sync";
	botId: string;
	minEpoch: number;
}

export interface BotEpochAckFrame {
	type: "bot_epoch_ack";
	botId: string;
	ackedEpoch: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical digest / opId verification

/** Deterministic canonical JSON (sorted object keys, `undefined` omitted). */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record)
		.filter((key) => record[key] !== undefined)
		.sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function computeCloudOpId(input: {
	tenantId: string;
	pairingGen: number;
	conversationId: string;
	runEpoch: number;
	taskId: string;
	op: string;
	nodeId: string;
	expiresAt: number;
}): string {
	const digest = createHash("sha256")
		.update(
			canonicalJson([
				input.tenantId,
				input.pairingGen,
				input.conversationId,
				input.runEpoch,
				input.taskId,
				input.op,
				input.nodeId,
				input.expiresAt,
			]),
		)
		.digest("hex");
	return `op_${digest}`;
}

export function computeCloudPayloadDigest(input: {
	tenantId: string;
	pairingGen: number;
	authority: CloudAuthorityContext;
	params: Record<string, unknown>;
	runEpoch: number;
	taskId: string;
	expiresAt: number;
}): string {
	return createHash("sha256")
		.update(
			canonicalJson([
				input.tenantId,
				input.pairingGen,
				input.authority,
				input.params,
				input.runEpoch,
				input.taskId,
				input.expiresAt,
			]),
		)
		.digest("hex");
}

/** Maps local `cloudControl.mode` to the highest `execFloor` it permits. */
export function modeExecFloorCeiling(mode: "off" | "propose-only" | "full"): AgentExecFloor | undefined {
	if (mode === "off") return undefined;
	if (mode === "propose-only") return "propose-only";
	return "full";
}

const EXEC_FLOOR_RANK: Record<AgentExecFloor, number> = { "read-only": 0, "propose-only": 1, full: 2 };
const EXEC_FLOOR_BY_RANK: AgentExecFloor[] = ["read-only", "propose-only", "full"];

export function minExecFloor(a: AgentExecFloor, b: AgentExecFloor): AgentExecFloor {
	return EXEC_FLOOR_BY_RANK[Math.min(EXEC_FLOOR_RANK[a], EXEC_FLOOR_RANK[b])] ?? "read-only";
}

export function isExecFloor(value: unknown): value is AgentExecFloor {
	return value === "read-only" || value === "propose-only" || value === "full";
}

// ---------------------------------------------------------------------------------------------------------------
// Unified 3-point `node.sqlite` v2 activation gate

export interface PendingUpgradeMarker {
	targetVersion?: string;
	targetBuildNumber?: number;
	releaseDir?: string;
	mode?: "stage-only";
	[key: string]: unknown;
}

export function readPendingUpgradeMarker(paths: Pick<Paths, "pendingUpgrade">): PendingUpgradeMarker | undefined {
	if (!existsSync(paths.pendingUpgrade)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(paths.pendingUpgrade, "utf8")) as unknown;
		if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as PendingUpgradeMarker;
		return {};
	} catch {
		return {};
	}
}

function safeRealpath(target: string): string | undefined {
	try {
		return realpathSync(target);
	} catch {
		return undefined;
	}
}

function isInsidePath(target: string, root: string): boolean {
	return target === root || target.startsWith(`${root}${sep}`);
}

/** Resolves the release directory a staged binary runs from (undefined for non-staged binaries). */
export function selfReleaseDirForEntry(paths: Pick<Paths, "home">, entryPath?: string): string | undefined {
	const rawEntry = entryPath ?? fileURLToPath(import.meta.url);
	const lexicalEntry = resolve(rawEntry);
	const entryReal = safeRealpath(lexicalEntry) ?? lexicalEntry;
	const releasesRootRaw = join(paths.home, "runtime", "releases");
	const releasesRoot = safeRealpath(releasesRootRaw) ?? releasesRootRaw;
	const rel = relative(releasesRoot, entryReal);
	if (!rel || rel.startsWith("..") || rel.startsWith(sep) || rel.includes(`..${sep}`)) return undefined;
	const first = rel.split(sep)[0];
	if (!first) return undefined;
	const releaseDir = join(releasesRoot, first);
	return safeRealpath(releaseDir) ?? releaseDir;
}

/** ANY binary running inside `$PIKA_NODE_HOME/runtime/releases/` is ALWAYS staged, even without `runtime/current`. */
export function isStagedBinaryPath(paths: Pick<Paths, "home">, entryPath?: string): boolean {
	return selfReleaseDirForEntry(paths, entryPath) !== undefined;
}

export interface ActivationGateResult {
	activated: boolean;
	staged: boolean;
	userVersion: number;
	selfReleaseDir?: string;
	reasons: string[];
}

/**
 * Unified 3-point affirmative activation predicate (RFC-015 §3, RFC-013 §8.1):
 * - `user_version >= 2` is always activated.
 * - Staged binary (`runtime/releases/*`): pending-upgrade absent, `runtime/current` realpath == self release dir,
 *   and `config.buildNumber === BUILD_NUMBER`.
 * - Non-staged / Desktop-bundled binary: pending-upgrade absent, no `runtime/current` pointing into releases,
 *   and `config.buildNumber === BUILD_NUMBER`.
 */
export function evaluateActivationGate(
	paths: Paths,
	options: {
		entryPath?: string;
		buildNumber?: number;
		userVersion?: number;
		config?: Config;
		pending?: PendingUpgradeMarker | null | "absent";
	} = {},
): ActivationGateResult {
	const buildNumber = options.buildNumber ?? BUILD_NUMBER;
	const userVersion = options.userVersion ?? readNodeDbUserVersion(paths.db);
	const selfReleaseDir = selfReleaseDirForEntry(paths, options.entryPath);
	const staged = selfReleaseDir !== undefined;
	if (userVersion >= 2) {
		return { activated: true, staged, userVersion, ...(selfReleaseDir ? { selfReleaseDir } : {}), reasons: [] };
	}
	const reasons: string[] = [];
	const pendingPresent =
		options.pending === "absent" ? false : options.pending !== undefined ? options.pending !== null : existsSync(paths.pendingUpgrade);
	if (pendingPresent) reasons.push("pending_upgrade_marker");
	let configBuildNumber: number | undefined;
	try {
		const cfg = options.config ?? loadConfig(paths);
		configBuildNumber = cfg.buildNumber;
	} catch {
		reasons.push("config_unreadable");
	}
	const currentReal = safeRealpath(paths.runtimeLink);
	const releasesRootRaw = join(paths.home, "runtime", "releases");
	const releasesRoot = safeRealpath(releasesRootRaw) ?? releasesRootRaw;
	const currentPointsIntoReleases = currentReal !== undefined && isInsidePath(currentReal, releasesRoot);
	if (staged) {
		if (currentReal === undefined) reasons.push("runtime_current_missing");
		else if (currentReal !== (safeRealpath(selfReleaseDir) ?? selfReleaseDir)) reasons.push("runtime_current_mismatch");
		if (configBuildNumber !== buildNumber) reasons.push("config_build_number_mismatch");
	} else {
		if (currentPointsIntoReleases) reasons.push("runtime_current_points_into_releases");
		if (configBuildNumber !== buildNumber) reasons.push("config_build_number_mismatch");
	}
	return {
		activated: reasons.length === 0,
		staged,
		userVersion,
		...(selfReleaseDir ? { selfReleaseDir } : {}),
		reasons,
	};
}

export function isActivationActivated(paths: Paths, options: { entryPath?: string; buildNumber?: number } = {}): boolean {
	return evaluateActivationGate(paths, options).activated;
}

/**
 * Path to `$PIKA_NODE_HOME/file-review.json` (live `LocalReview` Document Review registry).
 * Passed to `commitNodeDbV2` solely so an empty v1 stub may be cleaned up once during the
 * one-shot `user_version = 1 → 2` transition; live or unreadable `LocalReview` registries are
 * always preserved, and normal v2 commits (`user_version >= 2`) never touch the file.
 */
export function fileReviewPath(paths: Pick<Paths, "home">): string {
	return join(paths.home, "file-review.json");
}

/**
 * Commits a Cloud controller write inside the atomic `user_version = 1 → 2` transaction (or a
 * normal v2 transaction once already at `user_version >= 2`). Re-verifies the unified 3-point
 * activation gate inside the SQLite transaction and throws retryable `upgrade_activation_pending`
 * while unactivated (keeping `bots` tables & `file-review.json` intact). Preserves live or
 * unreadable `LocalReview` registries across both the `1 → 2` transition and all subsequent v2
 * commits.
 */
export function commitCloudControllerActivation<T>(
	paths: Paths,
	write: (db: DatabaseSync) => T,
	options: { entryPath?: string; buildNumber?: number; db?: DatabaseSync } = {},
): T {
	const ownsDb = !options.db;
	const db = options.db ?? openNodeDb(paths.db);
	try {
		return commitNodeDbV2(db, {
			isActivated: (_db, userVersion) => {
				if (userVersion >= 2) return true;
				return evaluateActivationGate(paths, {
					entryPath: options.entryPath,
					buildNumber: options.buildNumber,
					userVersion,
				}).activated;
			},
			write,
			fileReviewPath: fileReviewPath(paths),
		});
	} finally {
		if (ownsDb) db.close();
	}
}

export interface StageOnlyCommitResult {
	committed: boolean;
	reason?: string;
	buildNumber?: number;
}

/** Commits a `0.11.0+` `"mode": "stage-only"` marker after live `daemon.sock` readiness + symlink check. */
export function commitStageOnlyUpgradeOnBoot(
	paths: Paths,
	runningVersion: string,
	runningBuildNumber: number,
	options: { entryPath?: string } = {},
): StageOnlyCommitResult {
	const pending = readPendingUpgradeMarker(paths);
	if (!pending) return { committed: false, reason: "no_pending_upgrade" };
	if (pending.mode !== "stage-only") {
		return { committed: false, reason: "legacy_unmarked_marker_requires_explicit_confirm" };
	}
	if (typeof pending.targetVersion !== "string" || typeof pending.targetBuildNumber !== "number") {
		return { committed: false, reason: "invalid_pending_upgrade" };
	}
	if (pending.targetVersion !== runningVersion || pending.targetBuildNumber !== runningBuildNumber) {
		return { committed: false, reason: "pending_upgrade_target_mismatch" };
	}
	const selfDir = selfReleaseDirForEntry(paths, options.entryPath);
	const currentReal = safeRealpath(paths.runtimeLink);
	if (!selfDir || currentReal !== (safeRealpath(selfDir) ?? selfDir)) {
		return { committed: false, reason: "runtime_current_mismatch" };
	}
	const cfg = loadConfig(paths);
	cfg.buildNumber = runningBuildNumber;
	saveConfig(paths, cfg);
	rmSync(paths.pendingUpgrade, { force: true });
	return { committed: true, buildNumber: runningBuildNumber };
}

/** Non-staged / Desktop-bundled daemons write `config.buildNumber` ONLY after startup + socket readiness. */
export function commitNonStagedBuildNumberOnBoot(paths: Paths, options: { entryPath?: string; buildNumber?: number } = {}): boolean {
	const buildNumber = options.buildNumber ?? BUILD_NUMBER;
	if (isStagedBinaryPath(paths, options.entryPath)) return false;
	if (existsSync(paths.pendingUpgrade)) return false;
	const currentReal = safeRealpath(paths.runtimeLink);
	const releasesRootRaw = join(paths.home, "runtime", "releases");
	const releasesRoot = safeRealpath(releasesRootRaw) ?? releasesRootRaw;
	if (currentReal !== undefined && isInsidePath(currentReal, releasesRoot)) return false;
	const cfg = loadConfig(paths);
	if (cfg.buildNumber === buildNumber) return false;
	cfg.buildNumber = buildNumber;
	saveConfig(paths, cfg);
	return true;
}

export interface ConfirmPendingUpgradeResult {
	confirmed: boolean;
	buildNumber?: number;
	reason?: string;
}

/**
 * Explicit `pika-node upgrade --confirm` recovery (legacy unmarked `0.10.0` `--stage-only` marker):
 * verifies `runtime/current` points at the running release dir AND the daemon socket answers live,
 * then writes `config.buildNumber` and removes `pending-upgrade.json`.
 */
export async function confirmPendingUpgrade(
	paths: Paths,
	options: {
		runningVersion: string;
		runningBuildNumber: number;
		entryPath?: string;
		isDaemonLive: () => Promise<boolean>;
	},
): Promise<ConfirmPendingUpgradeResult> {
	const pending = readPendingUpgradeMarker(paths);
	if (!pending) return { confirmed: false, reason: "no_pending_upgrade" };
	const targetVersion = typeof pending.targetVersion === "string" ? pending.targetVersion : undefined;
	const targetBuildNumber =
		typeof pending.targetBuildNumber === "number" && Number.isSafeInteger(pending.targetBuildNumber)
			? pending.targetBuildNumber
			: undefined;
	if (!targetVersion || !targetBuildNumber) return { confirmed: false, reason: "invalid_pending_upgrade" };
	if (targetVersion !== options.runningVersion || targetBuildNumber !== options.runningBuildNumber) {
		return { confirmed: false, reason: "pending_upgrade_target_mismatch" };
	}
	const selfDir = selfReleaseDirForEntry(paths, options.entryPath);
	const currentReal = safeRealpath(paths.runtimeLink);
	if (!selfDir || currentReal !== (safeRealpath(selfDir) ?? selfDir)) {
		return { confirmed: false, reason: "runtime_current_mismatch" };
	}
	const live = await options.isDaemonLive().catch(() => false);
	if (!live) return { confirmed: false, reason: "daemon_socket_not_live" };
	const cfg = loadConfig(paths);
	cfg.buildNumber = targetBuildNumber;
	saveConfig(paths, cfg);
	rmSync(paths.pendingUpgrade, { force: true });
	return { confirmed: true, buildNumber: targetBuildNumber };
}

export {
	allocateInactivePairing,
	beginAccountSwitch,
	currentPairingGen,
	recordWelcomePairing,
} from "./node-pairing.ts";

// ---------------------------------------------------------------------------------------------------------------
// Sole-writer `node.sqlite` helpers

export interface AgentControllerRow {
	session_id: string;
	agent_id: string;
	pairing_gen: number;
	controller_actor: string;
	bot_id: string | null;
	conversation_id: string | null;
	controller_generation: number;
	bot_epoch: number | null;
	trust_class: CloudAgentTrustClass;
	project_id: string | null;
	exec_floor: AgentExecFloor;
	allocation_id: string | null;
	allowed_tools_json: string;
	allowed_memory_scopes_json: string;
	max_turns: number | null;
	event_seq: number;
	updated_at: number;
}

export function readAgentController(db: DatabaseSync, sessionId: string, agentId?: string): AgentControllerRow | undefined {
	const row = agentId
		? (db
				.prepare("SELECT * FROM agent_controllers WHERE session_id = ? AND agent_id = ?")
				.get(sessionId, agentId) as AgentControllerRow | undefined)
		: (db
				.prepare("SELECT * FROM agent_controllers WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1")
				.get(sessionId) as AgentControllerRow | undefined);
	return row ?? undefined;
}

export function readAgentControllerByAgentId(db: DatabaseSync, agentId: string): AgentControllerRow | undefined {
	const row = db
		.prepare("SELECT * FROM agent_controllers WHERE agent_id = ? ORDER BY updated_at DESC LIMIT 1")
		.get(agentId) as AgentControllerRow | undefined;
	return row ?? undefined;
}

export interface UpsertAgentControllerInput {
	sessionId: string;
	agentId: string;
	pairingGen: number;
	controllerActor: string;
	botId?: string | null;
	conversationId?: string | null;
	controllerGeneration: number;
	botEpoch?: number | null;
	trustClass: CloudAgentTrustClass;
	projectId?: string | null;
	execFloor: AgentExecFloor;
	allocationId?: string | null;
	allowedTools: readonly string[];
	allowedMemoryScopes: readonly string[];
	maxTurns?: number | null;
}

export function upsertAgentController(db: DatabaseSync, input: UpsertAgentControllerInput): AgentControllerRow {
	const now = Date.now();
	db.prepare(
		`INSERT INTO agent_controllers (
			session_id, agent_id, pairing_gen, controller_actor, bot_id, conversation_id, controller_generation,
			bot_epoch, trust_class, project_id, exec_floor, allocation_id, allowed_tools_json,
			allowed_memory_scopes_json, max_turns, event_seq, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
		ON CONFLICT(session_id, agent_id) DO UPDATE SET
			pairing_gen = excluded.pairing_gen,
			controller_actor = excluded.controller_actor,
			bot_id = excluded.bot_id,
			conversation_id = excluded.conversation_id,
			controller_generation = excluded.controller_generation,
			bot_epoch = excluded.bot_epoch,
			trust_class = excluded.trust_class,
			project_id = excluded.project_id,
			exec_floor = excluded.exec_floor,
			allocation_id = excluded.allocation_id,
			allowed_tools_json = excluded.allowed_tools_json,
			allowed_memory_scopes_json = excluded.allowed_memory_scopes_json,
			max_turns = excluded.max_turns,
			updated_at = excluded.updated_at`,
	).run(
		input.sessionId,
		input.agentId,
		input.pairingGen,
		input.controllerActor,
		input.botId ?? null,
		input.conversationId ?? null,
		input.controllerGeneration,
		input.botEpoch ?? null,
		input.trustClass,
		input.projectId ?? null,
		input.execFloor,
		input.allocationId ?? null,
		JSON.stringify(input.allowedTools),
		JSON.stringify(input.allowedMemoryScopes),
		input.maxTurns ?? null,
		now,
	);
	return readAgentController(db, input.sessionId, input.agentId)!;
}

export function updateAgentControllerBotEpoch(db: DatabaseSync, sessionId: string, agentId: string, botEpoch: number): void {
	db.prepare("UPDATE agent_controllers SET bot_epoch = ?, updated_at = ? WHERE session_id = ? AND agent_id = ?").run(
		botEpoch,
		Date.now(),
		sessionId,
		agentId,
	);
}

export function readNodeBotMinEpoch(db: DatabaseSync, botId: string): number {
	const row = db.prepare("SELECT min_epoch FROM node_bot_min_epoch WHERE bot_id = ?").get(botId) as
		| { min_epoch: number }
		| undefined;
	return typeof row?.min_epoch === "number" ? row.min_epoch : 0;
}

export function setNodeBotMinEpoch(db: DatabaseSync, botId: string, pairingGen: number, minEpoch: number): number {
	const current = readNodeBotMinEpoch(db, botId);
	const next = Math.max(current, Math.floor(minEpoch));
	db.prepare(
		`INSERT INTO node_bot_min_epoch (bot_id, pairing_gen, min_epoch, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(bot_id) DO UPDATE SET
			pairing_gen = excluded.pairing_gen,
			min_epoch = MAX(node_bot_min_epoch.min_epoch, excluded.min_epoch),
			updated_at = excluded.updated_at`,
	).run(botId, pairingGen, next, Date.now());
	return next;
}

export interface CloudAgentOpRow {
	op_id: string;
	pairing_gen: number;
	op: string;
	run_epoch: number;
	task_id: string;
	payload_digest: string;
	expires_at: number;
	bot_epoch: number | null;
	unique_claim_id: string | null;
	status: "queued" | "dispatched" | "settled";
	agent_id: string | null;
	session_id: string | null;
	controller_generation: number | null;
	allocation_id: string | null;
	immutable_command_json: string | null;
	response_json: string | null;
	created_at: number;
}

export function readCloudAgentOp(db: DatabaseSync, opId: string): CloudAgentOpRow | undefined {
	return db.prepare("SELECT * FROM cloud_agent_ops WHERE op_id = ?").get(opId) as CloudAgentOpRow | undefined;
}

export function pruneExpiredSettledOps(db: DatabaseSync, now = Date.now()): number {
	const result = db.prepare("DELETE FROM cloud_agent_ops WHERE status = 'settled' AND expires_at <= ?").run(now);
	return Number(result.changes ?? 0);
}

/**
 * Hard reset invalidation (RFC-015 §6.2): drops prior-pairing controller/epoch/transition rows and
 * quarantines queued ops while keeping `cloud_agent_ops` dedup rows until each `expires_at`.
 */
export function invalidatePriorPairing(db: DatabaseSync, newPairingGen: number, now = Date.now()): void {
	runInTransaction(db, () => {
		db.prepare("DELETE FROM agent_controllers WHERE pairing_gen < ?").run(newPairingGen);
		db.prepare("DELETE FROM node_bot_min_epoch WHERE pairing_gen < ?").run(newPairingGen);
		db.prepare("DELETE FROM source_transitions WHERE pairing_gen < ?").run(newPairingGen);
		db.prepare(
			`UPDATE cloud_agent_ops
			 SET status = 'settled', response_json = ?
			 WHERE status = 'queued' AND pairing_gen < ? AND expires_at > ?`,
		).run(JSON.stringify({ outcome: "quarantined" }), newPairingGen, now);
		pruneExpiredSettledOps(db, now);
	});
}

export interface CloudAgentEventFrame {
	type: "cloud_agent.event";
	nodeId: string;
	sessionId: string;
	controllerGen: number;
	pairingGen?: number;
	eventType?: string;
	botEpoch?: number;
	eventSeq: number;
	handedOff?: boolean;
	humanHinted?: boolean;
	summary?: string;
	reason?: string;
	agentId?: string;
	admissionId?: string;
	opId?: string;
	/** Structured turn usage parsed by `parse_cloud_agent_event_usage` (`ws_hub/lifecycle.rs`). */
	usage?: CloudAgentEventUsage;
	/** Agent question events (`question_asked`/`question_closed`). */
	requestId?: string;
	questions?: unknown;
	answers?: string[];
	from?: string;
}

/**
 * Wire shape accepted by `parse_cloud_agent_event_usage` in
 * `crates/pika-backend/src/ws_hub/lifecycle.rs` (`turnUuid` is required; other fields default to 0/`""`).
 */
export interface CloudAgentEventUsage {
	turnUuid: string;
	usdMicros: number;
	tokens: number;
	pricingStatus: "priced" | "unpriced";
	priceSourceVersion: string;
	periodKey?: string;
}

export interface SourceTransitionRow {
	session_id: string;
	controller_generation: number;
	event_seq: number;
	pairing_gen: number;
	payload_json: string;
	acked: number;
	created_at: number;
}

export interface CloudAgentEventAckFrame {
	type: "cloud_agent.event_ack";
	sessionId: string;
	controllerGen: number;
	eventSeq: number;
}

export interface InsertCloudAgentOpInput {
	opId: string;
	pairingGen: number;
	op: string;
	runEpoch: number;
	taskId: string;
	payloadDigest: string;
	expiresAt: number;
	botEpoch?: number | null;
	uniqueClaimId?: string | null;
	status: "queued" | "dispatched" | "settled";
	agentId?: string | null;
	sessionId?: string | null;
	controllerGeneration?: number | null;
	allocationId?: string | null;
	immutableCommandJson?: string | null;
	responseJson?: string | null;
}

export function insertCloudAgentOp(db: DatabaseSync, input: InsertCloudAgentOpInput): CloudAgentOpRow {
	db.prepare(
		`INSERT INTO cloud_agent_ops (
			op_id, pairing_gen, op, run_epoch, task_id, payload_digest, expires_at, bot_epoch,
			unique_claim_id, status, agent_id, session_id, controller_generation, allocation_id,
			immutable_command_json, response_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		input.opId,
		input.pairingGen,
		input.op,
		input.runEpoch,
		input.taskId,
		input.payloadDigest,
		input.expiresAt,
		input.botEpoch ?? null,
		input.uniqueClaimId ?? null,
		input.status,
		input.agentId ?? null,
		input.sessionId ?? null,
		input.controllerGeneration ?? null,
		input.allocationId ?? null,
		input.immutableCommandJson ?? null,
		input.responseJson ?? null,
		Date.now(),
	);
	return readCloudAgentOp(db, input.opId)!;
}

export function nextQueuedCloudOp(
	db: DatabaseSync,
	sessionId: string,
	controllerGeneration: number,
): CloudAgentOpRow | undefined {
	return db
		.prepare(
			`SELECT * FROM cloud_agent_ops
			 WHERE status = 'queued' AND session_id = ? AND controller_generation = ?
			 ORDER BY created_at ASC, rowid ASC LIMIT 1`,
		)
		.get(sessionId, controllerGeneration) as CloudAgentOpRow | undefined;
}

export function settleCloudAgentOp(db: DatabaseSync, opId: string, response: Record<string, unknown>): void {
	db.prepare("UPDATE cloud_agent_ops SET status = 'settled', response_json = ? WHERE op_id = ?").run(
		JSON.stringify(response),
		opId,
	);
}

export function settleLatestDispatchedOp(
	db: DatabaseSync,
	sessionId: string,
	controllerGeneration: number,
	response: Record<string, unknown>,
): CloudAgentOpRow | undefined {
	const row = db
		.prepare(
			`SELECT * FROM cloud_agent_ops
			 WHERE status = 'dispatched' AND session_id = ? AND controller_generation = ?
			 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
		)
		.get(sessionId, controllerGeneration) as CloudAgentOpRow | undefined;
	if (!row) return undefined;
	settleCloudAgentOp(db, row.op_id, response);
	return row;
}

/** Appends a bounded `source_transitions` row and increments `agent_controllers.event_seq` monotonically. */
export function appendSourceTransition(
	db: DatabaseSync,
	sessionId: string,
	controllerGeneration: number,
	pairingGen: number,
	payload: Record<string, unknown>,
): number {
	const row = db
		.prepare("SELECT event_seq FROM agent_controllers WHERE session_id = ? AND controller_generation = ? LIMIT 1")
		.get(sessionId, controllerGeneration) as { event_seq?: number } | undefined;
	const nextSeq = (typeof row?.event_seq === "number" ? row.event_seq : 0) + 1;
	db.prepare(
		`UPDATE agent_controllers SET event_seq = ?, updated_at = ? WHERE session_id = ? AND controller_generation = ?`,
	).run(nextSeq, Date.now(), sessionId, controllerGeneration);
	db.prepare(
		`INSERT OR REPLACE INTO source_transitions (
			session_id, controller_generation, event_seq, pairing_gen, payload_json, acked, created_at
		) VALUES (?, ?, ?, ?, ?, 0, ?)`,
	).run(sessionId, controllerGeneration, nextSeq, pairingGen, JSON.stringify(payload), Date.now());
	return nextSeq;
}

/** Marks a durable `source_transitions` row as acknowledged by `PikaDO` (RFC-015 §4.4). */
export function ackSourceTransition(
	db: DatabaseSync,
	sessionId: string,
	controllerGeneration: number,
	eventSeq: number,
): number {
	const result = db
		.prepare(
			"UPDATE source_transitions SET acked = 1 WHERE session_id = ? AND controller_generation = ? AND event_seq = ?",
		)
		.run(sessionId, controllerGeneration, eventSeq);
	return Number(result.changes ?? 0);
}

/** Reads a single `source_transitions` row by its primary key. */
export function readSourceTransition(
	db: DatabaseSync,
	sessionId: string,
	controllerGeneration: number,
	eventSeq: number,
): SourceTransitionRow | undefined {
	const row = db
		.prepare(
			`SELECT session_id, controller_generation, event_seq, pairing_gen, payload_json, acked, created_at
			 FROM source_transitions
			 WHERE session_id = ? AND controller_generation = ? AND event_seq = ?`,
		)
		.get(sessionId, controllerGeneration, eventSeq) as SourceTransitionRow | undefined;
	return row ?? undefined;
}

/** Lists unacknowledged `source_transitions` rows for `pairingGen` in oldest-first delivery order. */
export function listUnackedSourceTransitions(
	db: DatabaseSync,
	pairingGen: number,
	limit = 64,
): SourceTransitionRow[] {
	const safeLimit = Math.max(1, Math.min(512, Math.floor(limit)));
	return db
		.prepare(
			`SELECT session_id, controller_generation, event_seq, pairing_gen, payload_json, acked, created_at
			 FROM source_transitions
			 WHERE pairing_gen = ? AND acked = 0
			 ORDER BY created_at ASC, controller_generation ASC, event_seq ASC
			 LIMIT ?`,
		)
		.all(pairingGen, safeLimit) as unknown as SourceTransitionRow[];
}

/** Returns whether any unacknowledged `source_transitions` rows remain for `pairingGen`. */
export function hasUnackedSourceTransitions(db: DatabaseSync, pairingGen: number): boolean {
	const row = db
		.prepare("SELECT 1 AS ok FROM source_transitions WHERE pairing_gen = ? AND acked = 0 LIMIT 1")
		.get(pairingGen) as { ok?: number } | undefined;
	return row?.ok === 1;
}

/** Deletes acknowledged `source_transitions` rows created at or before `olderThanMs` (used by GC). */
export function pruneAckedSourceTransitions(db: DatabaseSync, olderThanMs: number): number {
	const res = db
		.prepare("DELETE FROM source_transitions WHERE acked = 1 AND created_at <= ?")
		.run(olderThanMs);
	return Number(res.changes ?? 0);
}

/**
 * Pure serializer from a persisted `source_transitions` row to its exact `cloud_agent.event` wire
 * frame so initial emission and reconnect/retry resends produce identical payloads.
 */
export function buildCloudAgentEventFrameFromTransition(
	row: SourceTransitionRow,
	nodeId = "local",
): CloudAgentEventFrame {
	let payload: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(row.payload_json) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			payload = parsed as Record<string, unknown>;
		}
	} catch {
		payload = {};
	}
	const eventType = typeof payload.type === "string" && payload.type.length > 0 ? payload.type : undefined;
	const botEpoch =
		typeof payload.botEpoch === "number" && Number.isSafeInteger(payload.botEpoch) && payload.botEpoch >= 0
			? payload.botEpoch
			: undefined;
	const handedOff = payload.handedOff === true || eventType === "handed_off";
	const humanHinted = typeof payload.humanHinted === "boolean" ? payload.humanHinted : undefined;
	const summary = typeof payload.summary === "string" && payload.summary.length > 0 ? payload.summary : undefined;
	const reason = typeof payload.reason === "string" && payload.reason.length > 0 ? payload.reason.slice(0, 512) : undefined;
	const agentId = typeof payload.agentId === "string" && payload.agentId.length > 0 ? payload.agentId : undefined;
	const admissionId =
		typeof payload.admissionId === "string" && payload.admissionId.length > 0 ? payload.admissionId : undefined;
	const opId = typeof payload.opId === "string" && payload.opId.length > 0 ? payload.opId : undefined;
	const usage = parseCloudAgentEventUsage(payload.usage);
	const requestId =
		typeof payload.requestId === "string" && payload.requestId.length > 0 ? payload.requestId : undefined;
	const questions = Array.isArray(payload.questions) ? payload.questions : undefined;
	const answers = Array.isArray(payload.answers)
		? payload.answers.filter((value): value is string => typeof value === "string")
		: undefined;
	const from = typeof payload.from === "string" && payload.from.length > 0 ? payload.from : undefined;

	return {
		type: "cloud_agent.event",
		nodeId,
		sessionId: row.session_id,
		controllerGen: row.controller_generation,
		pairingGen: row.pairing_gen,
		...(eventType ? { eventType } : {}),
		...(botEpoch !== undefined ? { botEpoch } : {}),
		eventSeq: row.event_seq,
		...(handedOff ? { handedOff: true } : {}),
		...(humanHinted !== undefined ? { humanHinted } : {}),
		...(summary ? { summary } : {}),
		...(reason ? { reason } : {}),
		...(agentId ? { agentId } : {}),
		...(admissionId ? { admissionId } : {}),
		...(opId ? { opId } : {}),
		...(usage ? { usage } : {}),
		...(requestId ? { requestId } : {}),
		...(questions ? { questions } : {}),
		...(answers ? { answers } : {}),
		...(from ? { from } : {}),
	};
}

/**
 * Normalizes a persisted transition `usage` payload into the exact wire shape accepted by
 * `parse_cloud_agent_event_usage` (trimmed non-empty `turnUuid` required; numbers clamped to
 * non-negative safe integers; `pricingStatus` defaults from `usdMicros` like the Rust parser).
 */
export function parseCloudAgentEventUsage(raw: unknown): CloudAgentEventUsage | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const turnUuid = typeof obj.turnUuid === "string" ? obj.turnUuid.trim() : "";
	if (!turnUuid) return undefined;
	const nonNegSafeInt = (value: unknown): number =>
		typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
	const usdMicros = nonNegSafeInt(obj.usdMicros);
	const tokens = nonNegSafeInt(obj.tokens);
	const pricingStatus: "priced" | "unpriced" =
		obj.pricingStatus === "priced" || obj.pricingStatus === "unpriced"
			? obj.pricingStatus
			: usdMicros > 0
				? "priced"
				: "unpriced";
	const priceSourceVersion = typeof obj.priceSourceVersion === "string" ? obj.priceSourceVersion.trim() : "";
	const periodKey = typeof obj.periodKey === "string" && obj.periodKey.trim().length > 0 ? obj.periodKey.trim() : undefined;
	return {
		turnUuid,
		usdMicros,
		tokens,
		pricingStatus,
		priceSourceVersion,
		...(periodKey ? { periodKey } : {}),
	};
}

export function nodeCapabilitiesCheckoutFilter(
	checkouts: readonly Checkout[],
	mode: "off" | "propose-only" | "full",
	params: { repoKey?: unknown; folderKey?: unknown },
): { checkouts: Array<Record<string, unknown>>; truncated: boolean } {
	if (mode === "off") return { checkouts: [], truncated: false };
	const repoKey = typeof params.repoKey === "string" && params.repoKey.length > 0 ? params.repoKey : undefined;
	const folderKey = typeof params.folderKey === "string" && params.folderKey.length > 0 ? params.folderKey : undefined;
	const selected: Array<Record<string, unknown>> = [];
	for (const checkout of checkouts) {
		if (repoKey && checkout.repository !== repoKey) continue;
		if (folderKey && checkout.id !== folderKey) continue;
		selected.push({
			id: checkout.id,
			kind: checkout.kind,
			path: checkout.path,
			...(checkout.repository ? { repository: checkout.repository } : {}),
			project: checkout.project,
			name: checkout.name,
			worktrees: checkout.worktrees.map((wt) => ({
				path: wt.path,
				...(wt.branch ? { branch: wt.branch } : {}),
				...(wt.head ? { head: wt.head } : {}),
				isMain: wt.isMain,
			})),
			...(checkout.truncated ? { truncated: true } : {}),
		});
	}
	return { checkouts: selected, truncated: checkouts.some((c) => c.truncated === true) || Boolean(repoKey || folderKey) };
}

export { writeAtomic };
