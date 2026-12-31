/**
 * Direct typed host-context contract for Pika agent modules (`createModule(ctx: AgentHostContext): ExtensionFactory`).
 *
 * Replaces all `Symbol.for("pi-extensions.*" | "pi-pika.*")` process-global slots and removes
 * duplicated domain types by importing canonical `Orchestration*` types directly from `@pika/protocol`.
 *
 * Security invariant: `AgentHostConfig` and `AgentHostContext` NEVER carry `pkn_` credentials or
 * direct server authorization tokens; all server HTTP/WS operations flow through typed daemon IPC (`ctx.daemon`).
 */
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	ORCHESTRATION_CARD_STATUSES,
	ORCHESTRATION_COMMAND_ACTIONS,
	ORCHESTRATION_HERDER_STOP_SCOPES,
	ORCHESTRATION_WORKER_KINDS,
	ORCHESTRATION_WORKER_STATUSES,
	ORCHESTRATION_WORKTREE_STATUSES,
	STOP_TASK_KINDS,
	type AgentKind,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
	type OrchestrationBoardCardStatus,
	type OrchestrationCommandAction,
	type OrchestrationControlCommand,
	type OrchestrationCouncil,
	type OrchestrationCouncilAdvisor,
	type OrchestrationHerderRun,
	type OrchestrationHerderStep,
	type OrchestrationHerderStopScope,
	type OrchestrationStateSnapshot,
	type OrchestrationWorker,
	type OrchestrationWorkerKind,
	type OrchestrationWorkerStatus,
	type OrchestrationWorkerWorktree,
	type OrchestrationWorktreeStatus,
	type StopTaskTarget,
} from "@pika/protocol/protocol";

export {
	ORCHESTRATION_CARD_STATUSES,
	ORCHESTRATION_COMMAND_ACTIONS,
	ORCHESTRATION_HERDER_STOP_SCOPES,
	ORCHESTRATION_WORKER_KINDS,
	ORCHESTRATION_WORKER_STATUSES,
	ORCHESTRATION_WORKTREE_STATUSES,
	STOP_TASK_KINDS as ORCHESTRATION_STOP_TARGET_KINDS,
	type AgentKind as RuntimeSessionKind,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
	type OrchestrationBoardCardStatus,
	type OrchestrationCommandAction,
	type OrchestrationControlCommand,
	type OrchestrationCouncil,
	type OrchestrationCouncilAdvisor,
	type OrchestrationHerderRun,
	type OrchestrationHerderStep,
	type OrchestrationHerderStopScope,
	type OrchestrationStateSnapshot,
	type OrchestrationWorker,
	type OrchestrationWorkerKind,
	type OrchestrationWorkerStatus,
	type OrchestrationWorkerWorktree,
	type OrchestrationWorktreeStatus,
	type StopTaskTarget,
};

export type OrchestrationStopTargetKind = (typeof STOP_TASK_KINDS)[number];

/** Every Pika runtime module exports a factory taking an `AgentHostContext` and returning a Pi `ExtensionFactory`. */
export type AgentModuleFactory = (host: AgentHostContext) => ExtensionFactory;

// ---------------------------------------------------------------------------
// 1. Host Config (zero credentials / zero `pkn_`)

export interface RuntimeHostMemoryConfig {
	autoDream?: boolean;
	dreamIdleMinutes?: number;
	dreamModel?: string;
}

export interface RuntimeHostRelayConfig {
	sideAnswers?: boolean;
	sideAnswerSeconds?: number;
}

export interface RuntimeHostSandboxConfig {
	/** Node-level default from `$PIKA_NODE_HOME/config.json` (`undefined` = platform default). */
	nodeDefaultEnabled?: boolean;
	/** Pending toggle made while hibernated; committed once to JSONL on wake and cleared in SQLite. */
	pendingSessionOverride?: boolean;
	/** Explicit invalid node-config error propagated so policy fails closed without crashing boot. */
	configError?: string;
	/** Protected node/agent state roots (`$PIKA_NODE_HOME`, `~/.pi/agent`) always placed in `readOnly` + `fixed`. */
	deniedRoots?: readonly string[];
	/**
	 * Execution floor derived from RFC-014 effective policy.
	 * Absent for interactive human-owned coding agents (equivalent to `"full"` with user-toggleable sandbox).
	 */
	execFloor?: "read-only" | "propose-only" | "full";
	/**
	 * Verified node-owned allocation record (`node_allocations` in `node.sqlite`) granting
	 * writable access strictly to the exact allocated worktree or `$PIKA_NODE_HOME/agent-scratch/<agentId>`
	 * plus private per-session temp dir `$PIKA_NODE_HOME/agent-tmp/<agentId>` (verified by `dev:ino:birthtimeNs`).
	 */
	verifiedAllocation?: {
		allocationId: string;
		kind: "agent_scratch" | "worktree";
		canonicalDest: string;
		dirIdentity: string;
		sessionTmpDir?: string;
		sessionTmpIdentity?: string;
	};
}

export interface SandboxHostStatus {
	enabled: boolean;
	source: "default" | "config" | "sandbox_json" | "user" | "fork" | "exec_floor" | "legacy";
	backend: "seatbelt" | "bubblewrap" | "unsupported";
	lockedByExecFloor?: "read-only" | "propose-only";
	blocked?: boolean;
	reason?: string;
	runningProcesses?: string[];
	committedPendingOverride?: boolean;
}

export interface SandboxHostBridge {
	getStatus(sessionId: string): SandboxHostStatus | undefined;
	subscribe(listener: (sessionId: string, status: SandboxHostStatus) => void): () => void;
	setEnabled(sessionId: string, enabled: boolean): Promise<SandboxHostStatus>;
	allowPath(
		sessionId: string,
		input: { path: string; scope: "project" | "session"; kind?: "file" | "directory"; createIfMissing?: boolean },
	): Promise<{ path: string; kind: "file" | "directory" }>;
	denyPath(sessionId: string, rawPath: string): Promise<{ removed: boolean }>;
	listGrants(sessionId: string): Promise<{
		projectGrants: Array<{ path: string; kind: "file" | "directory" }>;
		sessionGrants: Array<{ path: string; kind: "file" | "directory" }>;
		legacyPaths: string[];
	}>;
	/** Records a child/foreground process group that survived SIGKILL so worktree finalization keeps the worktree. */
	reportStuckProcessGroup(cwd: string, pgid: number): void;
	hasStuckProcessGroups(cwd: string): boolean;
}

export interface AgentHostConfig {
	/** Optional non-secret display URL of the connected Pika server (for `/pika status` display only). */
	serverUrl?: string;
	exclude?: string[];
	disabled?: boolean;
	nodeHome?: string;
	agentDir?: string;
	optionalModules?: readonly string[];
	sessionKind?: AgentKind;
	sandbox?: RuntimeHostSandboxConfig;
	memory?: RuntimeHostMemoryConfig;
	relay?: RuntimeHostRelayConfig;
	/** Optional client-selected default response language for brand-new sessions (overrides `<agentDir>/language.json` until `/language default ...` changes it). */
	defaultLanguage?: string;
	/**
	 * Explicit tri-state logical Project binding for this Agent session:
	 * - `string`: explicitly bound to logical Project `project:<id>` (never falls back to physical repo default)
	 * - `null`: explicitly Unscoped (no project memory scope; never falls back to physical repo default)
	 * - `undefined` (omitted): legacy default repo→project resolution
	 */
	projectId?: string | null;
}

// ---------------------------------------------------------------------------
// 2. Structured UI Bridge

export type StructuredUiRequestFn = (
	kind: string,
	payload: unknown,
	options?: { signal?: AbortSignal },
) => Promise<unknown>;

export interface StructuredUiBridge {
	request: StructuredUiRequestFn;
}

// ---------------------------------------------------------------------------
// 3. Shared FFF IPC Transport

export interface RuntimeFffIpcTransport {
	call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
	getPid?(): number | null;
	dispose?(): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// 4. Daemon IPC Bridge (zero `pkn_` tokens or direct server HTTP/WS in workers)

export interface DaemonAgentHttpRequest {
	method: "GET" | "POST" | "DELETE";
	/** Relative path under `/api/node/agent` (e.g. `"/memory"`, `"/memory/notes"`, `"/sessions/search"`). */
	path: string;
	query?: Record<string, string | number | boolean | undefined>;
	body?: unknown;
	/** Optional working directory so the daemon can resolve canonical `scopeKey` (`repo:...` | `local:<nodeId>:<16hex>`) and `projectName`. */
	cwd?: string;
	/** When true, daemon resolves project `scopeKey` + `projectName` from `cwd` and injects them into query/body unless already set. */
	resolveProjectScope?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface DaemonAgentHttpResponse<T = unknown> {
	ok: boolean;
	status: number;
	data?: T;
	error?: string;
	code?: string;
	body?: Record<string, unknown>;
	errorKind?: "aborted" | "timeout" | "network" | "unreadable" | "http";
	/** Canonical project scope resolved by daemon when `resolveProjectScope` was requested. */
	scopeKey?: string;
	projectName?: string;
}

export interface DaemonRelayHandle {
	send(frame: Record<string, unknown>): boolean;
	close(): void;
}

export interface DaemonRelayConnectOptions {
	hello: Record<string, unknown>;
	onFrame(frame: Record<string, unknown>): void;
	onState?(online: boolean): void;
	onUnsupported?(reason: string): void;
	onClose?(code?: number, reason?: string): void;
}

export interface DaemonRelayIpcBridge {
	connect(options: DaemonRelayConnectOptions): DaemonRelayHandle | Promise<DaemonRelayHandle>;
	http<T = unknown>(options: {
		path: string;
		method?: "GET" | "POST" | "PUT" | "DELETE";
		body?: unknown;
		timeoutMs?: number;
		signal?: AbortSignal;
	}): Promise<DaemonAgentHttpResponse<T>>;
}

export interface DaemonIngestStatus {
	enabled: boolean;
	serverUrl?: string;
	state: "idle" | "uploading" | "offline" | "halted" | "disabled";
	pendingBytes: number;
	trackedStreams: number;
	lastUploadedAt?: number;
	lastError?: string;
}

export interface DaemonIngestIpcBridge {
	openStream(params: { sessionId: string; sessionFile: string; cwd: string; meta?: Record<string, unknown> }): void;
	setMeta(params: { sessionId: string; meta: Record<string, unknown> }): void;
	poke(sessionId: string): void;
	closeStream(sessionId: string): void;
	herderRun(params: {
		runId: string;
		journalPath: string;
		goalPath?: string;
		planPath?: string;
		meta?: Record<string, unknown>;
	}): void;
	status(): Promise<DaemonIngestStatus>;
}

export interface DaemonDreamIpcBridge {
	notifyActivity(cwd: string): void;
	onPreempt(listener: (cwd: string) => void): () => void;
}

export interface DaemonIpcBridge {
	/** Proxies `/api/node/agent/*` HTTP requests via the daemon (daemon attaches `Bearer pkn_` and canonical `scopeKey`). */
	agentHttp<T = unknown>(request: DaemonAgentHttpRequest): Promise<DaemonAgentHttpResponse<T>>;
	/** Thin relay RPC bridge over the daemon's single multiplexed `/api/node/ws` connection. */
	relay?: DaemonRelayIpcBridge;
	/** Daemon-owned JSONL trajectory & Herder ingest notifications. */
	ingest?: DaemonIngestIpcBridge;
	/** Optional daemon dream-preemption coordination channel. */
	dream?: DaemonDreamIpcBridge;
}

// ---------------------------------------------------------------------------
// 5. Session Modes Store

export class SessionModesStore {
	readonly modes = new Map<string, Set<string>>();
	readonly listeners = new Set<(sessionId: string) => void>();

	read(sessionId: string | undefined): string[] {
		if (!sessionId) return [];
		const raw = this.modes.get(sessionId);
		if (!raw) return [];
		const unique = new Set<string>();
		for (const item of raw) {
			const trimmed = item.trim();
			if (trimmed.length > 0 && trimmed.length <= 64 && !/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) {
				unique.add(trimmed);
			}
		}
		return [...unique].sort((a, b) => a.localeCompare(b));
	}

	has(sessionId: string | undefined, mode: string): boolean {
		if (!sessionId) return false;
		return this.modes.get(sessionId)?.has(mode) === true;
	}

	hasAny(mode: string): boolean {
		for (const set of this.modes.values()) {
			if (set.has(mode)) return true;
		}
		return false;
	}

	set(sessionId: string, mode: string, active: boolean): boolean {
		const current = this.modes.get(sessionId);
		const wasActive = current?.has(mode) ?? false;
		if (active === wasActive) return false;
		if (active) {
			let set = current;
			if (!set) {
				set = new Set<string>();
				this.modes.set(sessionId, set);
			}
			set.add(mode);
		} else if (current) {
			current.delete(mode);
			if (current.size === 0) this.modes.delete(sessionId);
		}
		for (const listener of [...this.listeners]) {
			try {
				const result: unknown = listener(sessionId);
				if (result instanceof Promise) result.catch(() => {});
			} catch {
				// Listener failures must never break mode publishers.
			}
		}
		return true;
	}

	subscribe(listener: (sessionId: string) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
}

// ---------------------------------------------------------------------------
// 6. Child Session Hooks Store

export interface ChildSessionHook {
	name: string;
	extensionFactory: ExtensionFactory;
}

export class ChildSessionHooksStore {
	readonly #hooks = new Set<ChildSessionHook>();

	list(): ChildSessionHook[] {
		return [...this.#hooks];
	}

	add(hook: ChildSessionHook): void {
		this.#hooks.add(hook);
	}

	delete(hook: ChildSessionHook): boolean {
		return this.#hooks.delete(hook);
	}

	sync(name: string, hook: ChildSessionHook | undefined, active: boolean): void {
		for (const item of [...this.#hooks]) {
			if (item.name === name && (!active || item !== hook)) {
				this.#hooks.delete(item);
			}
		}
		if (active && hook) {
			this.#hooks.add(hook);
		}
	}
}

// ---------------------------------------------------------------------------
// 7. Propose-Only Policy Store

export interface ProposeOnlyPolicy {
	id: string;
	commonDir?: string;
	toplevel?: string;
	text: string;
	since: string;
	checkCommand?: (command: string, cwd: string) => string | undefined;
}

export class ProposeOnlyPolicyStore {
	readonly policies = new Map<string, ProposeOnlyPolicy>();

	set(policy: ProposeOnlyPolicy): void {
		this.policies.set(policy.id, policy);
	}

	clear(id: string): boolean {
		return this.policies.delete(id);
	}

	hasActive(): boolean {
		return this.policies.size > 0;
	}

	checkCommand(command: string, cwd: string): string | undefined {
		if (this.policies.size === 0) return undefined;
		for (const policy of this.policies.values()) {
			if (!policy || typeof policy.checkCommand !== "function") continue;
			try {
				const reason = policy.checkCommand(command, cwd);
				if (typeof reason === "string" && reason.length > 0) return reason;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return `Blocked by propose-only policy: command guard failed (${message})`;
			}
		}
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// 8. Active Descendants Store

export type ActiveDescendantsContributor = () => number;

function normalizeDescendantCount(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
	return Math.floor(raw);
}

export class ActiveDescendantsStore {
	readonly contributors = new Map<string, Map<symbol, ActiveDescendantsContributor>>();
	readonly listeners = new Set<(total: number) => void>();

	readBySource(): Record<string, number> {
		const counts: Record<string, number> = {};
		for (const [source, bucket] of this.contributors.entries()) {
			if (bucket.size === 0) continue;
			let sum = 0;
			for (const fn of bucket.values()) {
				try {
					sum += normalizeDescendantCount(fn());
				} catch {
					// Broken contributor degrades to 0 without affecting sibling registrations.
				}
			}
			counts[source] = sum;
		}
		return counts;
	}

	readTotal(): number {
		let total = 0;
		for (const count of Object.values(this.readBySource())) {
			total += count;
		}
		return total;
	}

	notify(): number {
		const total = this.readTotal();
		for (const listener of [...this.listeners]) {
			try {
				const result: unknown = listener(total);
				if (result instanceof Promise) result.catch(() => {});
			} catch {
				// Listener failures must never break descendant publishers.
			}
		}
		return total;
	}

	register(source: string, contributor: ActiveDescendantsContributor): () => void {
		let bucket = this.contributors.get(source);
		if (!bucket) {
			bucket = new Map<symbol, ActiveDescendantsContributor>();
			this.contributors.set(source, bucket);
		}
		const token = Symbol(source);
		bucket.set(token, contributor);
		this.notify();
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			bucket.delete(token);
			if (bucket.size === 0 && this.contributors.get(source) === bucket) {
				this.contributors.delete(source);
			}
			this.notify();
		};
	}

	subscribe(listener: (total: number) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
}

// ---------------------------------------------------------------------------
// 10. Unified Orchestration Host Bridge

export interface OrchestrationCommandResult {
	ok: boolean;
	error?: string;
	snapshot?: OrchestrationStateSnapshot;
	stopped?: boolean;
	scope?: OrchestrationStopTargetKind;
	abortedIds?: string[];
}

export interface OrchestrationStopTarget {
	kind: OrchestrationStopTargetKind;
	id?: string;
	workerId?: string;
	runId?: string;
	councilId?: string;
}

export interface OrchestrationStopResult {
	ok: boolean;
	stopped: boolean;
	alreadyStopped?: boolean;
	abortedIds?: string[];
	error?: string;
}

export interface OrchestrationHostBridge {
	getSnapshot(sessionId: string): OrchestrationStateSnapshot | undefined;
	subscribe(listener: (snapshot: OrchestrationStateSnapshot) => void): () => void;
	dispatchCommand(sessionId: string, command: OrchestrationControlCommand): Promise<OrchestrationCommandResult>;
	stopTarget(sessionId: string, target: OrchestrationStopTarget): Promise<OrchestrationStopResult>;
	countActive(sessionId?: string): number;
	/** Live child session ids (visible workers + hidden Foreman Arena candidates) owned by `sessionId`. */
	liveChildSessionIds?(sessionId: string): string[];
	/** Subscribes to live child session id changes for an owner session. */
	subscribeLiveChildSessionIds?(listener: (ownerSessionId: string) => void): () => void;
}

// ---------------------------------------------------------------------------
// 10b. Foreman Worker Pool & Quota Bridge (additive optional contracts)

export const FOREMAN_POOLS_STATE_KEY = "orchestration.foreman";
export const FOREMAN_QUOTA_STATE_KEY = "magpie.foremanQuota";

export interface ForemanWorkerSpec {
	provider: string;
	modelId: string;
}

export interface ForemanPool {
	workers: readonly ForemanWorkerSpec[];
	thinking?: string;
	arena?: true;
}

export interface ForemanQuotaSlot {
	slot: number;
	canonicalId?: string;
	providerGroup?: string;
	status: "available" | "exhausted" | "unknown";
}

export interface ForemanQuotaRequest {
	sessionId: string;
	pool: ForemanPool;
	ctx: ExtensionContext;
	signal: AbortSignal;
}

export type ForemanQuotaFetcher = (request: ForemanQuotaRequest) => Promise<readonly ForemanQuotaSlot[]>;

export interface ForemanQuotaBridge {
	fetchQuotaSlots: ForemanQuotaFetcher;
}

// ---------------------------------------------------------------------------
// 11. AgentHostContext (per-worker typed dependency container)

export interface AgentHostContext {
	config: AgentHostConfig;
	readonly sessionModes: SessionModesStore;
	readonly childSessionHooks: ChildSessionHooksStore;
	readonly proposeOnly: ProposeOnlyPolicyStore;
	readonly activeDescendants: ActiveDescendantsStore;
	structuredUi?: StructuredUiBridge;
	browserHumanLease?: unknown;
	desktopHumanLease?: unknown;
	fffBackend?: unknown;
	sandboxBridge?: SandboxHostBridge;
	orchestrationBridge?: OrchestrationHostBridge;
	foremanQuota?: ForemanQuotaBridge;
	daemon?: DaemonIpcBridge;
	/** Per-host typed state container replacing module-local `Symbol.for(...)` singletons. */
	readonly state: Map<string, unknown>;
	getState<T>(key: string): T | undefined;
	setState<T>(key: string, value: T | undefined): void;
	getOrCreateState<T>(key: string, factory: () => T): T;
}

export interface CreateAgentHostContextOptions {
	config?: AgentHostConfig;
	structuredUi?: StructuredUiBridge;
	browserHumanLease?: unknown;
	desktopHumanLease?: unknown;
	fffBackend?: unknown;
	sandboxBridge?: SandboxHostBridge;
	orchestrationBridge?: OrchestrationHostBridge;
	foremanQuota?: ForemanQuotaBridge;
	daemon?: DaemonIpcBridge;
}

/** Creates an isolated per-worker (or per-test) `AgentHostContext` with zero process-global state. */
export function createAgentHostContext(options: CreateAgentHostContextOptions = {}): AgentHostContext {
	const state = new Map<string, unknown>();
	const ctx: AgentHostContext = {
		config: options.config ?? {},
		sessionModes: new SessionModesStore(),
		childSessionHooks: new ChildSessionHooksStore(),
		proposeOnly: new ProposeOnlyPolicyStore(),
		activeDescendants: new ActiveDescendantsStore(),
		...(options.structuredUi ? { structuredUi: options.structuredUi } : {}),
		...(options.browserHumanLease !== undefined ? { browserHumanLease: options.browserHumanLease } : {}),
		...(options.desktopHumanLease !== undefined ? { desktopHumanLease: options.desktopHumanLease } : {}),
		...(options.fffBackend !== undefined ? { fffBackend: options.fffBackend } : {}),
		...(options.sandboxBridge ? { sandboxBridge: options.sandboxBridge } : {}),
		...(options.orchestrationBridge ? { orchestrationBridge: options.orchestrationBridge } : {}),
		...(options.foremanQuota ? { foremanQuota: options.foremanQuota } : {}),
		...(options.daemon ? { daemon: options.daemon } : {}),
		state,
		getState<T>(key: string): T | undefined {
			return state.get(key) as T | undefined;
		},
		setState<T>(key: string, value: T | undefined): void {
			if (value === undefined) state.delete(key);
			else state.set(key, value);
		},
		getOrCreateState<T>(key: string, factory: () => T): T {
			if (state.has(key)) return state.get(key) as T;
			const created = factory();
			state.set(key, created);
			return created;
		},
	};
	return ctx;
}

/** Convenience helper reading the host-scoped Foreman pools map (`sessionId -> ForemanPool`). */
export function getHostForemanPools(host: AgentHostContext): Map<string, ForemanPool> {
	return host.getOrCreateState<Map<string, ForemanPool>>(FOREMAN_POOLS_STATE_KEY, () => new Map());
}

/** Convenience helper reading `nodeHome` from an `AgentHostContext`. */
export function resolveHostNodeHome(host?: AgentHostContext): string | undefined {
	const raw = typeof host?.config.nodeHome === "string" ? host.config.nodeHome.trim() : "";
	return raw || undefined;
}

/** Convenience helper reading `agentDir` from an `AgentHostContext`. */
export function resolveHostAgentDir(host?: AgentHostContext): string | undefined {
	const raw = typeof host?.config.agentDir === "string" ? host.config.agentDir.trim() : "";
	return raw || undefined;
}
