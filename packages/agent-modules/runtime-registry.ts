/**
 * Typed internal runtime registry and host-bridge contract for Pika agent modules
 * and `packages/pika-node/src/agent-host.ts`.
 *
 * Agent modules never import each other; they share process-global state only
 * through this zero-dependency contract module backed by the canonical
 * `Symbol.for(...)` keys on `globalThis` (so multi-cwd reloads and tests
 * interacting directly with those symbols remain 100% compatible).
 */
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";

export const RUNTIME_REGISTRY_KEYS = {
	hostConfig: Symbol.for("pi-pika.host-config"),
	relayIpc: Symbol.for("pi-pika.relay-ipc"),
	structuredUi: Symbol.for("pi-pika.structured-ui"),
	browserHumanLease: Symbol.for("pi-pika.browser-human-lease"),
	desktopHumanLease: Symbol.for("pi-pika.desktop-human-lease"),
	fffBackend: Symbol.for("pi-extensions.fff.backend"),
	sessionModes: Symbol.for("pi-extensions.session-modes"),
	childSessionHooks: Symbol.for("pi-extensions.child-session-hooks"),
	standingApproval: Symbol.for("pi-extensions.standing-approval"),
	swarmBoards: Symbol.for("pi-extensions.swarm-boards"),
	externalAgents: Symbol.for("pi-extensions.external-agents"),
	subagentsHostStop: Symbol.for("pi-extensions.subagents.host-stop"),
	herderHostStop: Symbol.for("pi-extensions.herder.host-stop"),
	councilHostStop: Symbol.for("pi-extensions.council.host-stop"),
	activeDescendants: Symbol.for("pi-extensions.active-descendants"),
	orchestration: Symbol.for("pi-pika.orchestration"),
} as const;

export type GlobalSlotStore = Record<PropertyKey, unknown>;

const defaultStore = (): GlobalSlotStore => globalThis as GlobalSlotStore;

/** Reads an arbitrary process-global slot by symbol key. */
export function getProcessSlot<T>(key: symbol, store: GlobalSlotStore = defaultStore()): T | undefined {
	return store[key] as T | undefined;
}

/** Sets or clears an arbitrary process-global slot by symbol key. */
export function setProcessSlot<T>(key: symbol, value: T | undefined, store: GlobalSlotStore = defaultStore()): void {
	if (value === undefined) {
		delete store[key];
	} else {
		store[key] = value;
	}
}

/**
 * Returns a single-module reload-safe singleton stored under `key`,
 * creating it with `factory` on first access.
 */
export function getOrCreateProcessSingleton<T>(
	key: symbol,
	factory: () => T,
	store: GlobalSlotStore = defaultStore(),
): T {
	const existing = store[key] as T | undefined;
	if (existing !== undefined) return existing;
	const created = factory();
	store[key] = created;
	return created;
}

// ---------------------------------------------------------------------------
// 1. Host Config (`pi-pika.host-config`)

export type RuntimeSessionKind = "agent" | "conversation";

export interface RuntimeConversationTools {
	browser: boolean;
	mcp: boolean;
	memory: boolean;
	web: boolean;
}

export interface RuntimeHostConfig {
	url?: string;
	token?: string;
	exclude?: string[];
	disabled?: boolean;
	spoolDir?: string;
	nodeHome?: string;
	pikaNodeHome?: string;
	agentDir?: string;
	optionalModules?: readonly string[];
	sessionKind?: RuntimeSessionKind;
	conversationTools?: RuntimeConversationTools;
}

export function getHostConfig(store: GlobalSlotStore = defaultStore()): RuntimeHostConfig | undefined {
	const raw = store[RUNTIME_REGISTRY_KEYS.hostConfig];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	return raw as RuntimeHostConfig;
}

export function setHostConfig(config: RuntimeHostConfig | undefined, store: GlobalSlotStore = defaultStore()): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.hostConfig, config, store);
}

export function resolveHostNodeHome(store: GlobalSlotStore = defaultStore()): string | undefined {
	const cfg = getHostConfig(store);
	if (!cfg) return undefined;
	const raw =
		(typeof cfg.nodeHome === "string" && cfg.nodeHome.trim()) ||
		(typeof cfg.pikaNodeHome === "string" && cfg.pikaNodeHome.trim()) ||
		"";
	return raw || undefined;
}

export function resolveHostAgentDir(store: GlobalSlotStore = defaultStore()): string | undefined {
	const cfg = getHostConfig(store);
	const raw = typeof cfg?.agentDir === "string" ? cfg.agentDir.trim() : "";
	return raw || undefined;
}

// ---------------------------------------------------------------------------
// 2. Structured UI Bridge (`pi-pika.structured-ui`)

export type StructuredUiRequestFn = (
	kind: string,
	payload: unknown,
	options?: { signal?: AbortSignal },
) => Promise<unknown>;

export type StructuredUiBridge =
	| StructuredUiRequestFn
	| {
			request: StructuredUiRequestFn;
	  };

export function getStructuredUiRequest(store: GlobalSlotStore = defaultStore()): StructuredUiRequestFn | undefined {
	const raw = store[RUNTIME_REGISTRY_KEYS.structuredUi] as StructuredUiBridge | undefined;
	if (typeof raw === "function") return raw;
	if (raw && typeof raw === "object" && typeof raw.request === "function") {
		return raw.request.bind(raw);
	}
	return undefined;
}

export function setStructuredUiBridge(
	bridge: StructuredUiBridge | undefined,
	store: GlobalSlotStore = defaultStore(),
): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.structuredUi, bridge, store);
}

// ---------------------------------------------------------------------------
// 3. Relay IPC Bridge (`pi-pika.relay-ipc`)

export interface RuntimeRelayIpcHandle {
	send(frame: Record<string, unknown>): boolean | void;
	close(): void;
}

export interface RuntimeRelayIpcConnectOptions {
	credentials?: { url: string; token: string };
	hello: object;
	onFrame(frame: string | Record<string, unknown>): void;
	onState?(state: unknown): void;
	onUnsupported?(reason: string): void;
	onClose?(code?: number, reason?: string): void;
}

export interface RuntimeRelayIpcBridge {
	connect(options: RuntimeRelayIpcConnectOptions): RuntimeRelayIpcHandle | Promise<RuntimeRelayIpcHandle>;
	fetch?(options: Record<string, unknown>): Promise<unknown>;
}

export function getRelayIpcBridgeSlot<TBridge = RuntimeRelayIpcBridge>(
	store: GlobalSlotStore = defaultStore(),
): TBridge | undefined {
	const raw = store[RUNTIME_REGISTRY_KEYS.relayIpc];
	if (!raw) return undefined;
	if (typeof raw === "function") {
		return { connect: raw } as TBridge;
	}
	if (typeof raw === "object" && typeof (raw as { connect?: unknown }).connect === "function") {
		return raw as TBridge;
	}
	return undefined;
}

export function setRelayIpcBridge(
	bridge: RuntimeRelayIpcBridge | undefined,
	store: GlobalSlotStore = defaultStore(),
): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.relayIpc, bridge, store);
}

// ---------------------------------------------------------------------------
// 4 & 5. Live Human Leases (`pi-pika.browser-human-lease`, `pi-pika.desktop-human-lease`)

export function getBrowserHumanLeaseSlot(store: GlobalSlotStore = defaultStore()): unknown {
	return store[RUNTIME_REGISTRY_KEYS.browserHumanLease];
}

export function setBrowserHumanLeaseSlot(value: unknown, store: GlobalSlotStore = defaultStore()): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.browserHumanLease, value, store);
}

export function getDesktopHumanLeaseSlot(store: GlobalSlotStore = defaultStore()): unknown {
	return store[RUNTIME_REGISTRY_KEYS.desktopHumanLease];
}

export function setDesktopHumanLeaseSlot(value: unknown, store: GlobalSlotStore = defaultStore()): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.desktopHumanLease, value, store);
}

// ---------------------------------------------------------------------------
// 6. Shared FFF Backend (`pi-extensions.fff.backend`)

export interface RuntimeFffIpcTransport {
	call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
	getPid?(): number | null;
	dispose?(): Promise<void> | void;
}

export function getFffBackendSlot(store: GlobalSlotStore = defaultStore()): unknown {
	return store[RUNTIME_REGISTRY_KEYS.fffBackend];
}

export function setFffBackendSlot(value: unknown, store: GlobalSlotStore = defaultStore()): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.fffBackend, value, store);
}

// ---------------------------------------------------------------------------
// 7. Session Modes (`pi-extensions.session-modes`)

export interface SessionModesRegistry {
	modes: Map<string, Set<string>>;
	listeners: Set<(sessionId: string) => void>;
}

export function getSessionModesRegistry(store: GlobalSlotStore = defaultStore()): SessionModesRegistry | undefined {
	const existing = store[RUNTIME_REGISTRY_KEYS.sessionModes];
	if (
		existing &&
		typeof existing === "object" &&
		(existing as { modes?: unknown }).modes instanceof Map &&
		(existing as { listeners?: unknown }).listeners instanceof Set
	) {
		return existing as SessionModesRegistry;
	}
	return undefined;
}

export function getOrCreateSessionModesRegistry(store: GlobalSlotStore = defaultStore()): SessionModesRegistry {
	const existing = getSessionModesRegistry(store);
	if (existing) return existing;
	const created: SessionModesRegistry = { modes: new Map(), listeners: new Set() };
	store[RUNTIME_REGISTRY_KEYS.sessionModes] = created;
	return created;
}

/** Reads deduplicated, sanitized, sorted live session modes for `sessionId`. */
export function readSessionModes(
	sessionId: string | undefined,
	store: GlobalSlotStore = defaultStore(),
): string[] {
	if (!sessionId) return [];
	const reg = store[RUNTIME_REGISTRY_KEYS.sessionModes] as
		| { modes?: unknown; get?: (id: string) => unknown }
		| undefined;
	if (!reg || typeof reg !== "object") return [];
	const raw =
		reg.modes instanceof Map
			? reg.modes.get(sessionId)
			: typeof reg.get === "function"
				? reg.get(sessionId)
				: undefined;
	if (!raw) return [];
	const items = raw instanceof Set ? [...raw] : Array.isArray(raw) ? raw : [];
	const unique = new Set<string>();
	for (const item of items) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed.length > 0 && trimmed.length <= 64 && !/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) {
			unique.add(trimmed);
		}
	}
	return [...unique].sort((a, b) => a.localeCompare(b));
}

export function hasSessionMode(
	sessionId: string | undefined,
	mode: string,
	store: GlobalSlotStore = defaultStore(),
): boolean {
	if (!sessionId) return false;
	const reg = store[RUNTIME_REGISTRY_KEYS.sessionModes] as { modes?: Map<string, Set<string>> } | undefined;
	if (typeof reg?.modes?.get !== "function") return false;
	const modes = reg.modes.get(sessionId);
	return typeof modes?.has === "function" && modes.has(mode) === true;
}

export function hasAnySessionMode(mode: string, store: GlobalSlotStore = defaultStore()): boolean {
	const reg = store[RUNTIME_REGISTRY_KEYS.sessionModes] as { modes?: unknown } | undefined;
	if (!(reg?.modes instanceof Map)) return false;
	for (const modes of reg.modes.values()) {
		if (modes instanceof Set && modes.has(mode)) return true;
	}
	return false;
}

/**
 * Sets or clears `mode` for `sessionId`, notifying listeners only when state changes.
 * Swallows synchronous throws and rejected promises from listeners.
 */
export function setSessionMode(
	sessionId: string,
	mode: string,
	active: boolean,
	store: GlobalSlotStore = defaultStore(),
): boolean {
	const registry = getOrCreateSessionModesRegistry(store);
	const current = registry.modes.get(sessionId);
	const wasActive = current?.has(mode) ?? false;
	if (active === wasActive) return false;
	if (active) {
		let set = current;
		if (!set) {
			set = new Set<string>();
			registry.modes.set(sessionId, set);
		}
		set.add(mode);
	} else if (current) {
		current.delete(mode);
		if (current.size === 0) registry.modes.delete(sessionId);
	}
	for (const listener of [...registry.listeners]) {
		try {
			const result: unknown = listener(sessionId);
			if (result instanceof Promise) result.catch(() => {});
		} catch {
			// Listener failures must never break mode publishers.
		}
	}
	return true;
}

// ---------------------------------------------------------------------------
// 8. Child Session Hooks (`pi-extensions.child-session-hooks`)

export interface ChildSessionHook {
	name: string;
	extensionFactory: ExtensionFactory;
}

export function getOrCreateChildSessionHooks(store: GlobalSlotStore = defaultStore()): Set<ChildSessionHook> {
	const existing = store[RUNTIME_REGISTRY_KEYS.childSessionHooks];
	if (existing instanceof Set) return existing as Set<ChildSessionHook>;
	const created = new Set<ChildSessionHook>();
	store[RUNTIME_REGISTRY_KEYS.childSessionHooks] = created;
	return created;
}

/** Registered child-session hooks in insertion order; malformed members are skipped. */
export function getChildSessionHooks(store: GlobalSlotStore = defaultStore()): ChildSessionHook[] {
	const hooks = store[RUNTIME_REGISTRY_KEYS.childSessionHooks];
	if (!(hooks instanceof Set)) return [];
	return [...hooks].filter(
		(hook): hook is ChildSessionHook =>
			typeof hook === "object" &&
			hook !== null &&
			typeof (hook as Partial<ChildSessionHook>).name === "string" &&
			typeof (hook as Partial<ChildSessionHook>).extensionFactory === "function",
	);
}

/**
 * Replaces stale hooks sharing `name` and keeps `hook` registered iff `active` is true.
 */
export function syncNamedChildSessionHook(
	name: string,
	hook: ChildSessionHook | undefined,
	active: boolean,
	store: GlobalSlotStore = defaultStore(),
): void {
	const hooks = getOrCreateChildSessionHooks(store);
	for (const item of [...hooks]) {
		if (item.name === name && (!active || item !== hook)) {
			hooks.delete(item);
		}
	}
	if (active && hook) {
		hooks.add(hook);
	}
}

// ---------------------------------------------------------------------------
// 9. Standing Approval (`pi-extensions.standing-approval`)

export interface StandingApproval {
	/** The granting session's id; also the map key. */
	id: string;
	/** realpath of the repository's git common dir the grant covers. */
	commonDir: string;
	/** realpath of the main worktree's top level (the user's checkout). */
	toplevel: string;
	/** One paragraph: what the user confirmed. Journaled with each approval it gives. */
	text: string;
	/** ISO time the user granted it. */
	since: string;
	/** Returns the block reason if `command` run in `cwd` violates selfdrive's command guard, or undefined when allowed. */
	checkCommand?: (command: string, cwd: string) => string | undefined;
}

export interface StandingApprovalRegistry {
	grants: Map<string, StandingApproval>;
}

export function getStandingApprovalRegistry(
	store: GlobalSlotStore = defaultStore(),
): StandingApprovalRegistry | undefined {
	const existing = store[RUNTIME_REGISTRY_KEYS.standingApproval] as StandingApprovalRegistry | undefined;
	if (existing && typeof existing === "object" && existing.grants instanceof Map) {
		return existing;
	}
	return undefined;
}

export function getOrCreateStandingApprovalRegistry(store: GlobalSlotStore = defaultStore()): StandingApprovalRegistry {
	const existing = getStandingApprovalRegistry(store);
	if (existing) return existing;
	const created: StandingApprovalRegistry = { grants: new Map() };
	store[RUNTIME_REGISTRY_KEYS.standingApproval] = created;
	return created;
}

export function hasActiveStandingGrants(store: GlobalSlotStore = defaultStore()): boolean {
	const registry = getStandingApprovalRegistry(store);
	return registry !== undefined && registry.grants.size > 0;
}

/**
 * Evaluates `command` in `cwd` against every active standing-approval grant exposing `checkCommand`.
 * Fails closed if any guard throws.
 */
export function checkStandingApprovalCommands(
	command: string,
	cwd: string,
	store: GlobalSlotStore = defaultStore(),
): string | undefined {
	const registry = getStandingApprovalRegistry(store);
	if (!registry || registry.grants.size === 0) return undefined;
	for (const grant of registry.grants.values()) {
		if (!grant || typeof grant.checkCommand !== "function") continue;
		try {
			const reason = grant.checkCommand(command, cwd);
			if (typeof reason === "string" && reason.length > 0) return reason;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return `Blocked by self-driving mode: command guard failed (${message})`;
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// 10. Swarm Boards (`pi-extensions.swarm-boards`)

export type SwarmCardStatus = "todo" | "doing" | "blocked" | "done" | "failed" | "dropped";

export interface SwarmCard {
	id: string;
	title: string;
	status: SwarmCardStatus;
	agentId?: string;
	agent?: string;
	note?: string;
	createdBy: string;
	updatedBy: string;
	createdAt: number;
	updatedAt: number;
}

export interface SwarmBoard {
	version: 1;
	sessionId: string;
	updatedAt: number;
	cards: SwarmCard[];
	nextId?: number;
}

export interface SwarmCoordinatorInstance {
	isActive(): boolean;
}

export interface SwarmBoardsRegistry {
	version: 1;
	boards: Map<string, SwarmBoard>;
	listeners: Set<(board: SwarmBoard) => void>;
	/** Not part of the wire contract: each subagent session's coordinator session. */
	members?: Map<string, string>;
	/** Not part of the wire contract: open coordinator instances for child-hook sync. */
	coordinators?: Set<SwarmCoordinatorInstance>;
}

export function getOrCreateSwarmBoardsRegistry(store: GlobalSlotStore = defaultStore()): SwarmBoardsRegistry {
	const existing = store[RUNTIME_REGISTRY_KEYS.swarmBoards] as SwarmBoardsRegistry | undefined;
	if (existing && typeof existing === "object" && existing.boards instanceof Map && existing.listeners instanceof Set) {
		return existing;
	}
	const created: SwarmBoardsRegistry = { version: 1, boards: new Map(), listeners: new Set() };
	store[RUNTIME_REGISTRY_KEYS.swarmBoards] = created;
	return created;
}

// ---------------------------------------------------------------------------
// 11. External Agents (`pi-extensions.external-agents`)

export interface ExternalAgent {
	/** Unique across sources, e.g. `herder:<runId>:<stepKey>:<attempt>@<attemptStartMs>`. */
	id: string;
	source: string;
	/** The Pi session that started it; other sessions do not show it. */
	ownerSessionId?: string;
	/** Heading the agent is listed under, e.g. `Herder <runId> · launch 2`. */
	group?: string;
	name: string;
	role: string;
	/** The first line of the agent's prompt. */
	description?: string;
	model?: string;
	thinking?: string;
	status: "running" | "completed" | "failed" | "stopped";
	startedAt: number;
	completedAt?: number;
	/** The live session while the agent runs; removed once it is disposed. */
	session?: AgentSession;
	/** A persisted transcript, when the source keeps one. */
	sessionFile?: string;
}

export interface ExternalAgentRegistry {
	readonly agents: Map<string, ExternalAgent>;
	readonly listeners: Set<(id: string) => void>;
}

export function getOrCreateExternalAgentsRegistry(store: GlobalSlotStore = defaultStore()): ExternalAgentRegistry {
	const existing = store[RUNTIME_REGISTRY_KEYS.externalAgents] as ExternalAgentRegistry | undefined;
	if (existing && typeof existing === "object" && existing.agents instanceof Map && existing.listeners instanceof Set) {
		return existing;
	}
	const created: ExternalAgentRegistry = { agents: new Map(), listeners: new Set() };
	store[RUNTIME_REGISTRY_KEYS.externalAgents] = created;
	return created;
}

// ---------------------------------------------------------------------------
// 12. Trusted Host Stop Hooks (`subagentsHostStop`, `herderHostStop`, `councilHostStop`)

const CHAINED_STOP_HANDLERS = Symbol.for("pi-extensions.runtime-registry.chained-stop-handlers");

interface ChainedStopMeta<TFn> {
	handlers: Map<symbol, TFn>;
	directFallback?: TFn;
}

type ChainedStopFn<TFn> = TFn & {
	[CHAINED_STOP_HANDLERS]?: ChainedStopMeta<TFn>;
};

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
	return (
		value instanceof Promise ||
		(value !== null && typeof value === "object" && typeof (value as PromiseLike<T>).then === "function")
	);
}

function invokeBooleanStopChain<TArg>(
	meta: ChainedStopMeta<(arg: TArg) => Promise<boolean> | boolean>,
	arg: TArg,
): Promise<boolean> | boolean {
	const handlers: Array<(arg: TArg) => Promise<boolean> | boolean> = [
		...(meta.directFallback ? [meta.directFallback] : []),
		...meta.handlers.values(),
	];
	const step = (index: number): Promise<boolean> | boolean => {
		for (let i = index; i < handlers.length; i++) {
			const result = handlers[i]!(arg);
			if (isPromiseLike<boolean>(result)) {
				return Promise.resolve(result).then((matched) => (matched ? true : step(i + 1)));
			}
			if (result === true) return true;
		}
		return false;
	};
	return step(0);
}

function registerChainedBooleanStop<TArg>(
	key: symbol,
	handler: (arg: TArg) => Promise<boolean> | boolean,
	store: GlobalSlotStore,
): () => void {
	type StopFn = (arg: TArg) => Promise<boolean> | boolean;
	const existing = store[key] as ChainedStopFn<StopFn> | undefined;
	let dispatch: ChainedStopFn<StopFn>;
	let meta: ChainedStopMeta<StopFn>;
	if (typeof existing === "function" && existing[CHAINED_STOP_HANDLERS]) {
		dispatch = existing;
		meta = existing[CHAINED_STOP_HANDLERS];
	} else {
		meta = {
			handlers: new Map<symbol, StopFn>(),
			...(typeof existing === "function" ? { directFallback: existing } : {}),
		};
		dispatch = ((arg: TArg) => invokeBooleanStopChain(meta, arg)) as ChainedStopFn<StopFn>;
		dispatch[CHAINED_STOP_HANDLERS] = meta;
		store[key] = dispatch;
	}
	const token = Symbol("stop");
	meta.handlers.set(token, handler);
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		meta.handlers.delete(token);
		if (meta.handlers.size === 0 && store[key] === dispatch) {
			if (meta.directFallback) {
				store[key] = meta.directFallback;
			} else {
				delete store[key];
			}
		}
	};
}

/** Host-only trusted stop for a subagent and its full `parentAgentId` subtree (bypasses `isTopLevelAgent`). */
export type SubagentsHostStopFn = (subagentId: string) => string[];

export function getSubagentsHostStop(store: GlobalSlotStore = defaultStore()): SubagentsHostStopFn | undefined {
	const raw = store[RUNTIME_REGISTRY_KEYS.subagentsHostStop];
	return typeof raw === "function" ? (raw as SubagentsHostStopFn) : undefined;
}

export function setSubagentsHostStop(
	handler: SubagentsHostStopFn | undefined,
	store: GlobalSlotStore = defaultStore(),
): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.subagentsHostStop, handler, store);
}

/**
 * Registers `handler` as a host subagent stop hook without clobbering concurrent activations,
 * returning an idempotent disposer that removes only its own registration.
 */
export function registerSubagentsHostStop(
	handler: SubagentsHostStopFn,
	store: GlobalSlotStore = defaultStore(),
): () => void {
	const key = RUNTIME_REGISTRY_KEYS.subagentsHostStop;
	const existing = store[key] as ChainedStopFn<SubagentsHostStopFn> | undefined;
	let dispatch: ChainedStopFn<SubagentsHostStopFn>;
	let meta: ChainedStopMeta<SubagentsHostStopFn>;
	if (typeof existing === "function" && existing[CHAINED_STOP_HANDLERS]) {
		dispatch = existing;
		meta = existing[CHAINED_STOP_HANDLERS];
	} else {
		meta = {
			handlers: new Map<symbol, SubagentsHostStopFn>(),
			...(typeof existing === "function" ? { directFallback: existing } : {}),
		};
		dispatch = ((subagentId: string) => {
			const aborted: string[] = [];
			const seen = new Set<string>();
			const list: SubagentsHostStopFn[] = [
				...(meta.directFallback ? [meta.directFallback] : []),
				...meta.handlers.values(),
			];
			for (const fn of list) {
				for (const id of fn(subagentId)) {
					if (!seen.has(id)) {
						seen.add(id);
						aborted.push(id);
					}
				}
			}
			return aborted;
		}) as ChainedStopFn<SubagentsHostStopFn>;
		dispatch[CHAINED_STOP_HANDLERS] = meta;
		store[key] = dispatch;
	}
	const token = Symbol("subagents-stop");
	meta.handlers.set(token, handler);
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		meta.handlers.delete(token);
		if (meta.handlers.size === 0 && store[key] === dispatch) {
			if (meta.directFallback) {
				store[key] = meta.directFallback;
			} else {
				delete store[key];
			}
		}
	};
}

export interface HerderHostStopTarget {
	kind: "herder_launch" | "herder_run";
	runId: string;
}

/** Host-only trusted stop for an active Herder launch or run. */
export type HerderHostStopFn = (target: HerderHostStopTarget) => Promise<boolean> | boolean;

export function getHerderHostStop(store: GlobalSlotStore = defaultStore()): HerderHostStopFn | undefined {
	const raw = store[RUNTIME_REGISTRY_KEYS.herderHostStop];
	return typeof raw === "function" ? (raw as HerderHostStopFn) : undefined;
}

export function setHerderHostStop(
	handler: HerderHostStopFn | undefined,
	store: GlobalSlotStore = defaultStore(),
): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.herderHostStop, handler, store);
}

/**
 * Registers `handler` as a chained host Herder stop hook without clobbering concurrent activations,
 * returning an idempotent disposer that removes only its own registration.
 */
export function registerHerderHostStop(
	handler: HerderHostStopFn,
	store: GlobalSlotStore = defaultStore(),
): () => void {
	return registerChainedBooleanStop(RUNTIME_REGISTRY_KEYS.herderHostStop, handler, store);
}

/** Host-only trusted stop for an active Council deliberation. */
export type CouncilHostStopFn = (councilId: string) => Promise<boolean> | boolean;

export function getCouncilHostStop(store: GlobalSlotStore = defaultStore()): CouncilHostStopFn | undefined {
	const raw = store[RUNTIME_REGISTRY_KEYS.councilHostStop];
	return typeof raw === "function" ? (raw as CouncilHostStopFn) : undefined;
}

export function setCouncilHostStop(
	handler: CouncilHostStopFn | undefined,
	store: GlobalSlotStore = defaultStore(),
): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.councilHostStop, handler, store);
}

/**
 * Registers `handler` as a chained host Council stop hook without clobbering concurrent activations,
 * returning an idempotent disposer that removes only its own registration.
 */
export function registerCouncilHostStop(
	handler: CouncilHostStopFn,
	store: GlobalSlotStore = defaultStore(),
): () => void {
	return registerChainedBooleanStop(RUNTIME_REGISTRY_KEYS.councilHostStop, handler, store);
}

// ---------------------------------------------------------------------------
// 13. Active Descendants (`pi-extensions.active-descendants`)

export type ActiveDescendantsContributor = () => number;

export type ActiveDescendantsSourceEntry =
	| Map<symbol, ActiveDescendantsContributor>
	| ActiveDescendantsContributor;

export interface ActiveDescendantsRegistry {
	contributors: Map<string, ActiveDescendantsSourceEntry>;
	listeners: Set<(total: number) => void>;
}

export function getActiveDescendantsRegistry(
	store: GlobalSlotStore = defaultStore(),
): ActiveDescendantsRegistry | undefined {
	const existing = store[RUNTIME_REGISTRY_KEYS.activeDescendants] as ActiveDescendantsRegistry | undefined;
	if (
		existing &&
		typeof existing === "object" &&
		existing.contributors instanceof Map &&
		existing.listeners instanceof Set
	) {
		return existing;
	}
	return undefined;
}

export function getOrCreateActiveDescendantsRegistry(
	store: GlobalSlotStore = defaultStore(),
): ActiveDescendantsRegistry {
	const existing = getActiveDescendantsRegistry(store);
	if (existing) return existing;
	const created: ActiveDescendantsRegistry = { contributors: new Map(), listeners: new Set() };
	store[RUNTIME_REGISTRY_KEYS.activeDescendants] = created;
	return created;
}

function normalizeDescendantCount(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
	return Math.floor(raw);
}

function evaluateDescendantEntry(entry: ActiveDescendantsSourceEntry): number | undefined {
	if (entry instanceof Map) {
		if (entry.size === 0) return undefined;
		let sum = 0;
		for (const fn of entry.values()) {
			if (typeof fn !== "function") continue;
			try {
				sum += normalizeDescendantCount(fn());
			} catch {
				// Broken contributor degrades to 0 without affecting sibling registrations.
			}
		}
		return sum;
	}
	if (typeof entry === "function") {
		try {
			return normalizeDescendantCount(entry());
		} catch {
			return 0;
		}
	}
	return undefined;
}

/** Reads per-source active descendant counts (summing concurrent activations per source); throwing or invalid contributors degrade to 0. */
export function readActiveDescendantsBySource(store: GlobalSlotStore = defaultStore()): Record<string, number> {
	const reg = getActiveDescendantsRegistry(store);
	if (!reg) return {};
	const counts: Record<string, number> = {};
	for (const [source, entry] of reg.contributors.entries()) {
		const value = evaluateDescendantEntry(entry);
		if (value !== undefined) counts[source] = value;
	}
	return counts;
}

/** Reads total live active descendants across all registered contributors. */
export function readActiveDescendants(store: GlobalSlotStore = defaultStore()): number {
	const reg = getActiveDescendantsRegistry(store);
	if (!reg) return 0;
	let total = 0;
	for (const entry of reg.contributors.values()) {
		const value = evaluateDescendantEntry(entry);
		if (value !== undefined) total += value;
	}
	return total;
}

/** Notifies all active-descendants listeners with the latest total; swallows listener errors. */
export function notifyActiveDescendantsChanged(store: GlobalSlotStore = defaultStore()): number {
	const reg = getActiveDescendantsRegistry(store);
	const total = readActiveDescendants(store);
	if (!reg) return total;
	for (const listener of [...reg.listeners]) {
		try {
			const result: unknown = listener(total);
			if (result instanceof Promise) result.catch(() => {});
		} catch {
			// Listener failures must never break descendant publishers.
		}
	}
	return total;
}

/**
 * Registers an active-descendants contributor under `source` (e.g. `"subagents"`, `"herder"`, `"council"`)
 * without clobbering concurrent activations, and returns an idempotent disposer removing only its own token.
 */
export function registerActiveDescendantsContributor(
	source: string,
	contributor: ActiveDescendantsContributor,
	store: GlobalSlotStore = defaultStore(),
): () => void {
	const reg = getOrCreateActiveDescendantsRegistry(store);
	const existing = reg.contributors.get(source);
	let bucket: Map<symbol, ActiveDescendantsContributor>;
	if (existing instanceof Map) {
		bucket = existing;
	} else {
		bucket = new Map<symbol, ActiveDescendantsContributor>();
		if (typeof existing === "function") {
			bucket.set(Symbol("legacy"), existing);
		}
		reg.contributors.set(source, bucket);
	}
	const token = Symbol(source);
	bucket.set(token, contributor);
	notifyActiveDescendantsChanged(store);
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		bucket.delete(token);
		if (bucket.size === 0 && reg.contributors.get(source) === bucket) {
			reg.contributors.delete(source);
		}
		notifyActiveDescendantsChanged(store);
	};
}

/** Subscribes to active-descendant count updates and returns an unsubscribe function. */
export function subscribeActiveDescendants(
	listener: (total: number) => void,
	store: GlobalSlotStore = defaultStore(),
): () => void {
	const reg = getOrCreateActiveDescendantsRegistry(store);
	reg.listeners.add(listener);
	return () => {
		reg.listeners.delete(listener);
	};
}

// ---------------------------------------------------------------------------
// 14. Unified Orchestration Snapshot & Host Bridge (`pi-pika.orchestration`)

export const ORCHESTRATION_CARD_STATUSES = ["todo", "doing", "blocked", "done", "failed", "dropped"] as const;
export type OrchestrationBoardCardStatus = (typeof ORCHESTRATION_CARD_STATUSES)[number];

export const ORCHESTRATION_WORKER_KINDS = ["agent", "swarm", "herder", "council"] as const;
export type OrchestrationWorkerKind = (typeof ORCHESTRATION_WORKER_KINDS)[number];

export const ORCHESTRATION_WORKER_STATUSES = [
	"queued",
	"running",
	"waiting",
	"blocked",
	"done",
	"failed",
	"stopped",
] as const;
export type OrchestrationWorkerStatus = (typeof ORCHESTRATION_WORKER_STATUSES)[number];

export const ORCHESTRATION_WORKTREE_STATUSES = ["active", "merged", "conflict", "kept", "cleaned"] as const;
export type OrchestrationWorktreeStatus = (typeof ORCHESTRATION_WORKTREE_STATUSES)[number];

export const ORCHESTRATION_STOP_TARGET_KINDS = [
	"worker",
	"subagent",
	"herder_launch",
	"herder_run",
	"council",
] as const;
export type OrchestrationStopTargetKind = (typeof ORCHESTRATION_STOP_TARGET_KINDS)[number];

export const ORCHESTRATION_HERDER_STOP_SCOPES = ["launch", "run"] as const;
export type OrchestrationHerderStopScope = (typeof ORCHESTRATION_HERDER_STOP_SCOPES)[number];

export const ORCHESTRATION_COMMAND_ACTIONS = [
	"set_swarm",
	"set_selfdrive",
	"board_clear",
	"worker_steer",
	"worker_stop",
	"herder_stop",
	"council_stop",
] as const;
export type OrchestrationCommandAction = (typeof ORCHESTRATION_COMMAND_ACTIONS)[number];

export interface OrchestrationBoardCard {
	id: string;
	title: string;
	status: OrchestrationBoardCardStatus;
	workerId?: string;
	agent?: string;
	note?: string;
	createdBy?: string;
	updatedBy?: string;
	createdAt?: number;
	updatedAt?: number;
}

export interface OrchestrationBoard {
	version: 1;
	sessionId?: string;
	updatedAt?: number;
	cards: OrchestrationBoardCard[];
}

export interface OrchestrationWorkerWorktree {
	path: string;
	branch: string;
	baseHead?: string;
	status: OrchestrationWorktreeStatus;
	conflictFiles?: string[];
	diffStat?: string;
}

export interface OrchestrationWorker {
	id: string;
	parentId?: string;
	kind: OrchestrationWorkerKind;
	role: string;
	description?: string;
	status: OrchestrationWorkerStatus;
	model?: string;
	sessionId?: string;
	sessionFile?: string;
	activeTool?: string;
	output?: string;
	error?: string;
	cardId?: string;
	runId?: string;
	stepId?: string;
	councilId?: string;
	worktree?: OrchestrationWorkerWorktree;
	startedAt?: number;
	updatedAt?: number;
	finishedAt?: number;
}

export interface OrchestrationHerderStep {
	stepId: string;
	label: string;
	role?: string;
	status: string;
	running: boolean;
	attempt?: number;
	workerId?: string;
	sessionId?: string;
	summary?: string;
	worktreeBranch?: string;
}

export interface OrchestrationHerderRun {
	runId: string;
	title: string;
	status: string;
	running: boolean;
	launchActive: boolean;
	goal?: string;
	planSummary?: string;
	completedSteps?: number;
	totalSteps?: number;
	steps: OrchestrationHerderStep[];
}

export interface OrchestrationCouncilAdvisor {
	advisorId: string;
	label: string;
	role?: string;
	model?: string;
	status: string;
	running: boolean;
	workerId?: string;
	sessionId?: string;
	summary?: string;
}

export interface OrchestrationCouncil {
	councilId: string;
	title: string;
	status: string;
	running: boolean;
	phase?: string;
	advisors: OrchestrationCouncilAdvisor[];
}

export interface OrchestrationStateSnapshot {
	version: 1;
	sessionId: string;
	updatedAt: number;
	swarmActive: boolean;
	board: OrchestrationBoard;
	workers: OrchestrationWorker[];
	herderRuns: OrchestrationHerderRun[];
	councils: OrchestrationCouncil[];
}

export type OrchestrationControlCommand =
	| { type?: "orchestration"; action: "set_swarm"; enabled: boolean }
	| { type?: "orchestration"; action: "set_selfdrive"; enabled: boolean }
	| { type?: "orchestration"; action: "board_clear" }
	| { type?: "orchestration"; action: "worker_steer"; workerId: string; message: string }
	| { type?: "orchestration"; action: "worker_stop"; workerId: string }
	| { type?: "orchestration"; action: "herder_stop"; runId: string; scope?: OrchestrationHerderStopScope }
	| { type?: "orchestration"; action: "council_stop"; councilId: string };

export interface OrchestrationCommandResult {
	ok: boolean;
	error?: string;
	snapshot?: OrchestrationStateSnapshot;
}

export interface OrchestrationStopTarget {
	kind: OrchestrationStopTargetKind;
	id?: string;
	workerId?: string;
	subagentId?: string;
	runId?: string;
	councilId?: string;
}

export interface OrchestrationStopResult {
	ok: boolean;
	stopped: boolean;
	alreadyStopped?: boolean;
	error?: string;
}

export interface OrchestrationHostBridge {
	getSnapshot(sessionId: string): OrchestrationStateSnapshot | undefined;
	subscribe(listener: (snapshot: OrchestrationStateSnapshot) => void): () => void;
	dispatchCommand(sessionId: string, command: OrchestrationControlCommand): Promise<OrchestrationCommandResult>;
	stopTarget(sessionId: string, target: OrchestrationStopTarget): Promise<OrchestrationStopResult>;
	countActive(sessionId?: string): number;
}

export function getOrchestrationBridge(
	store: GlobalSlotStore = defaultStore(),
): OrchestrationHostBridge | undefined {
	const raw = store[RUNTIME_REGISTRY_KEYS.orchestration];
	if (!raw || typeof raw !== "object") return undefined;
	const candidate = raw as Partial<OrchestrationHostBridge>;
	if (
		typeof candidate.getSnapshot === "function" &&
		typeof candidate.subscribe === "function" &&
		typeof candidate.dispatchCommand === "function" &&
		typeof candidate.stopTarget === "function" &&
		typeof candidate.countActive === "function"
	) {
		return candidate as OrchestrationHostBridge;
	}
	return undefined;
}

export function setOrchestrationBridge(
	bridge: OrchestrationHostBridge | undefined,
	store: GlobalSlotStore = defaultStore(),
): void {
	setProcessSlot(RUNTIME_REGISTRY_KEYS.orchestration, bridge, store);
}
