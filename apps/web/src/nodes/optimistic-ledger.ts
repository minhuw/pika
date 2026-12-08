import {
	sanitize,
	type AgentInfo,
	type AgentUIResponse,
	type Checkout,
	type ConversationTools,
	type PendingAgentUIRequest,
	type ServiceTier,
	type StopTaskTarget,
	type TerminalInfo,
} from "./contract";

export type OptimisticEntityKind = "agent" | "terminal" | "checkout";

export type ApprovalOutcomeTone = "positive" | "neutral" | "negative";

export interface ResolvedApprovalRecord {
	readonly requestId: string;
	readonly method: PendingAgentUIRequest["method"];
	readonly title: string;
	readonly summary?: string;
	readonly outcomeTone: ApprovalOutcomeTone;
	readonly decisionLabel: string;
	readonly note?: string;
	readonly anchorEntryId: string | null;
	readonly resolvedAt: number;
	readonly phase: "in_flight" | "settled";
	/** Retained ONLY while `phase === "in_flight"` for lossless rollback; dropped on ACK. */
	readonly pendingSnapshot?: PendingAgentUIRequest;
	readonly startedAt?: number;
	readonly rollbackError?: string;
}

export interface AgentRollbackInfo {
	readonly lane: string;
	readonly message: string;
	readonly at: number;
}

export interface AgentMutationMeta {
	readonly pendingLanes: ReadonlySet<string>;
	readonly oldestPendingAt?: number;
	readonly compactingSince?: number;
	readonly abortingSince?: number;
	readonly stoppingTasks: ReadonlyMap<string, number>;
	readonly inFlightRequestIds: ReadonlySet<string>;
	readonly lastRollback?: AgentRollbackInfo;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_STOPPING_TASKS: ReadonlyMap<string, number> = new Map<string, number>();

export const EMPTY_AGENT_MUTATION_META: AgentMutationMeta = Object.freeze({
	pendingLanes: EMPTY_STRING_SET,
	stoppingTasks: EMPTY_STOPPING_TASKS,
	inFlightRequestIds: EMPTY_STRING_SET,
});

export type OptimisticPatch =
	| { readonly kind: "model"; readonly provider: string; readonly model: string }
	| { readonly kind: "thinking"; readonly thinking: string }
	| { readonly kind: "serviceTier"; readonly serviceTier: ServiceTier }
	| { readonly kind: "archive"; readonly archived: boolean }
	| { readonly kind: "pin"; readonly pinned: boolean }
	| { readonly kind: "delete"; readonly deleted: true }
	| { readonly kind: "name"; readonly name: string | null }
	| { readonly kind: "workspaceId"; readonly workspaceId: string | null }
	| { readonly kind: "conversationTool"; readonly tool: keyof ConversationTools; readonly enabled: boolean }
	| { readonly kind: "selfdrive"; readonly enabled: boolean }
	| { readonly kind: "compact"; readonly compacting: true }
	| { readonly kind: "abort"; readonly aborting: true }
	| { readonly kind: "stopTask"; readonly targetKey: string }
	| { readonly kind: "respond"; readonly requestId: string }
	| { readonly kind: "termLabel"; readonly label: string | null }
	| { readonly kind: "checkoutName"; readonly name: string | null }
	| { readonly kind: "checkoutHide"; readonly hidden: true };

export interface OptimisticMutation<P extends OptimisticPatch = OptimisticPatch> {
	readonly id: string;
	readonly lane: string;
	readonly seq: number;
	readonly entityKind: OptimisticEntityKind;
	readonly entityId: string;
	readonly createdAt: number;
	readonly status: "pending" | "settling";
	readonly patch: P;
	readonly isConfirmedBy?: (raw: unknown) => boolean;
	readonly settleGraceMs?: number;
	readonly settledAt?: number;
}

export interface BeginMutationInput<P extends OptimisticPatch = OptimisticPatch> {
	readonly lane: string;
	readonly entityKind: OptimisticEntityKind;
	readonly entityId: string;
	readonly patch: P;
	readonly isConfirmedBy?: (raw: unknown) => boolean;
	readonly settleGraceMs?: number;
}

export interface OptimisticLedgerOptions {
	/** Monotonic millisecond clock (defaults to `performance.now()`). */
	now?: () => number;
	/** Wall-clock millisecond timestamp for user-facing timestamps (defaults to `Date.now()`). */
	wallNow?: () => number;
	/** Invoked when a `settling` mutation's grace window expires so owners can re-project & emit. */
	onExpire?: (mutation: OptimisticMutation) => void;
}

export const DEFAULT_SETTLE_GRACE_MS = 1_500;
export const MAX_APPROVAL_NOTE_CHARS = 240;
export const MAX_APPROVAL_SUMMARY_CHARS = 140;

const DEFAULT_CONVERSATION_TOOLS: ConversationTools = {
	memory: false,
	web: false,
	browser: false,
	mcp: false,
};

function defaultNow(): number {
	return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function entityKey(kind: OptimisticEntityKind, id: string): string {
	return `${kind}\0${id}`;
}

export function agentLane(agentId: string, field: string): string {
	return `agent:${agentId}:${field}`;
}

export function termLane(terminalId: string, field: string): string {
	return `term:${terminalId}:${field}`;
}

export function checkoutLane(checkoutId: string, field: string): string {
	return `checkout:${checkoutId}:${field}`;
}

export function stopTaskTargetKey(target: StopTaskTarget): string {
	switch (target.kind) {
		case "subagent":
			return `subagent:${target.subagentId}`;
		case "herder_launch":
			return `herder_launch:${target.runId}`;
		case "herder_run":
			return `herder_run:${target.runId}`;
		case "council":
			return `council:${target.councilId}`;
		case "worker":
			return `worker:${target.workerId}`;
	}
}

export function hasSelfdriveMode(agent: Pick<AgentInfo, "sessionModes"> | undefined): boolean {
	if (!agent?.sessionModes) return false;
	return agent.sessionModes.some((mode) => mode.trim().toLowerCase() === "selfdrive");
}

/**
 * Detects whether a slash prompt toggles or sets selfdrive mode.
 * Returns `true`/`false` for `/selfdrive`, `/selfdrive on [...]`, `/selfdrive off`,
 * and `undefined` for informational subcommands (`/selfdrive status`, `/selfdrive report`) or other prompts.
 */
export function parseSelfdrivePromptIntent(message: string, currentSelfdrive: boolean): boolean | undefined {
	const trimmed = message.trim();
	if (!/^\/selfdrive(?:\s|$)/i.test(trimmed)) return undefined;
	const rest = trimmed.slice("/selfdrive".length).trim();
	if (!rest) return !currentSelfdrive;
	const firstToken = rest.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
	if (firstToken === "on") return true;
	if (firstToken === "off") return false;
	if (firstToken === "status" || firstToken === "report") return undefined;
	// `/selfdrive <focus>` enables selfdrive mode with a focus directive.
	return true;
}

/**
 * Store-owned optimistic mutation ledger with strictly monotonic per-lane sequence guards.
 *
 * Server frames mutate only authoritative `raw*` collections; UI snapshots are derived purely
 * through `projectAgent` / `projectTerminal` / `projectCheckout`. Rollbacks remove only the failed
 * seq-matching lane and re-project from the latest `raw*`, preventing stale rollback snapshots
 * from clobbering concurrent server updates or newer user toggles.
 */
export class OptimisticLedger {
	readonly #now: () => number;
	readonly #wallNow: () => number;
	readonly #onExpire?: (mutation: OptimisticMutation) => void;
	#seqs = new Map<string, number>();
	#confirmedSeqs = new Map<string, number>();
	#mutations = new Map<string, OptimisticMutation>();
	#byEntity = new Map<string, Set<string>>();
	#rollbacks = new Map<string, AgentRollbackInfo>();
	#settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(options: OptimisticLedgerOptions = {}) {
		this.#now = options.now ?? defaultNow;
		this.#wallNow = options.wallNow ?? Date.now;
		this.#onExpire = options.onExpire;
	}

	now(): number {
		return this.#now();
	}

	wallNow(): number {
		return this.#wallNow();
	}

	/** Starts (or supersedes) an optimistic mutation on `input.lane` with a strictly monotonic seq. */
	begin<P extends OptimisticPatch>(input: BeginMutationInput<P>): OptimisticMutation<P> {
		this.#clearSettleTimer(input.lane);
		const seq = (this.#seqs.get(input.lane) ?? 0) + 1;
		this.#seqs.set(input.lane, seq);

		const mutation: OptimisticMutation<P> = {
			id: `${input.lane}#${seq}`,
			lane: input.lane,
			seq,
			entityKind: input.entityKind,
			entityId: input.entityId,
			createdAt: this.#now(),
			status: "pending",
			patch: input.patch,
			...(input.isConfirmedBy ? { isConfirmedBy: input.isConfirmedBy } : {}),
			...(input.settleGraceMs !== undefined ? { settleGraceMs: input.settleGraceMs } : {}),
		};
		this.#mutations.set(input.lane, mutation);
		const key = entityKey(input.entityKind, input.entityId);
		let lanes = this.#byEntity.get(key);
		if (!lanes) {
			lanes = new Set();
			this.#byEntity.set(key, lanes);
		}
		lanes.add(input.lane);
		if (input.entityKind === "agent") {
			const prevRollback = this.#rollbacks.get(input.entityId);
			if (prevRollback?.lane === input.lane) {
				this.#rollbacks.delete(input.entityId);
			}
		}
		return mutation;
	}

	currentSeq(lane: string): number {
		return this.#seqs.get(lane) ?? 0;
	}

	confirmedSeq(lane: string): number {
		return this.#confirmedSeqs.get(lane) ?? 0;
	}

	/**
	 * Returns `true` iff `seq` is strictly newer than the highest confirmed seq on `lane`
	 * so an out-of-order older ACK can never overwrite newer confirmed truth in `raw*`.
	 */
	canApplyConfirmed(lane: string, seq: number): boolean {
		return seq > (this.#confirmedSeqs.get(lane) ?? 0);
	}

	/**
	 * Advances the monotonic confirmed high-water mark for `lane` to `seq` iff `seq` is strictly
	 * newer than any previously confirmed seq on that lane. Returns `true` when the caller should
	 * apply its confirmed value to `raw*`, or `false` if a newer mutation already confirmed.
	 */
	markConfirmed(lane: string, seq: number): boolean {
		const prev = this.#confirmedSeqs.get(lane) ?? 0;
		if (seq <= prev) return false;
		this.#confirmedSeqs.set(lane, seq);
		return true;
	}

	get(lane: string): OptimisticMutation | undefined {
		return this.#mutations.get(lane);
	}

	isCurrent(lane: string, seq: number): boolean {
		const active = this.#mutations.get(lane);
		return active !== undefined && active.seq === seq;
	}

	/** Confirms and removes a mutation iff `seq` still matches the lane head; advances `#confirmedSeqs`. */
	confirm(lane: string, seq: number): boolean {
		if (seq > (this.#confirmedSeqs.get(lane) ?? 0)) {
			this.#confirmedSeqs.set(lane, seq);
		}
		const active = this.#mutations.get(lane);
		if (!active || active.seq !== seq) return false;
		this.#deleteActive(active);
		return true;
	}

	/**
	 * Moves an ACKed mutation into `"settling"` until `isConfirmedBy(raw)` returns true on an
	 * authoritative server update or `graceMs` elapses.
	 */
	settle(lane: string, seq: number, graceMs?: number): boolean {
		const active = this.#mutations.get(lane);
		if (!active || active.seq !== seq) return false;
		const effectiveGrace = Math.max(0, graceMs ?? active.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS);
		if (effectiveGrace === 0) {
			this.#deleteActive(active);
			return true;
		}
		const settling: OptimisticMutation = {
			...active,
			status: "settling",
			settleGraceMs: effectiveGrace,
			settledAt: this.#now(),
		};
		this.#mutations.set(lane, settling);
		this.#clearSettleTimer(lane);
		const timer = setTimeout(() => {
			this.#settleTimers.delete(lane);
			const latest = this.#mutations.get(lane);
			if (!latest || latest.seq !== seq) return;
			this.#deleteActive(latest);
			this.#onExpire?.(latest);
		}, effectiveGrace);
		this.#settleTimers.set(lane, timer);
		return true;
	}

	/** Rolls back a failed mutation iff `seq` still matches the lane head. */
	rollback(lane: string, seq: number, errorMessage?: string): boolean {
		const active = this.#mutations.get(lane);
		if (!active || active.seq !== seq) return false;
		this.#deleteActive(active);
		if (errorMessage && active.entityKind === "agent") {
			this.#rollbacks.set(active.entityId, {
				lane,
				message: sanitize(errorMessage),
				at: this.#wallNow(),
			});
		}
		return true;
	}

	/** Unconditionally drops an active mutation on `lane` without recording an error rollback. */
	dropLane(lane: string): boolean {
		const active = this.#mutations.get(lane);
		if (!active) return false;
		this.#deleteActive(active);
		return true;
	}

	/**
	 * Reconciles `"settling"` mutations for `(entityKind, entityId)` against authoritative server truth `raw`.
	 * Returns `true` if one or more mutations were retired.
	 */
	reconcile(entityKind: OptimisticEntityKind, entityId: string, raw: unknown): boolean {
		const lanes = this.#byEntity.get(entityKey(entityKind, entityId));
		if (!lanes || lanes.size === 0) return false;
		const now = this.#now();
		let retired = false;
		for (const lane of [...lanes]) {
			const mutation = this.#mutations.get(lane);
			if (!mutation || mutation.status !== "settling") continue;
			const confirmed = mutation.isConfirmedBy?.(raw) === true;
			const expired =
				mutation.settledAt !== undefined && mutation.settleGraceMs !== undefined && now - mutation.settledAt >= mutation.settleGraceMs;
			if (confirmed || expired) {
				this.#deleteActive(mutation);
				retired = true;
			}
		}
		return retired;
	}

	forEntity(entityKind: OptimisticEntityKind, entityId: string): readonly OptimisticMutation[] {
		const lanes = this.#byEntity.get(entityKey(entityKind, entityId));
		if (!lanes || lanes.size === 0) return [];
		const out: OptimisticMutation[] = [];
		for (const lane of lanes) {
			const mutation = this.#mutations.get(lane);
			if (mutation) out.push(mutation);
		}
		return out;
	}

	hasEntityMutations(entityKind: OptimisticEntityKind, entityId: string): boolean {
		const lanes = this.#byEntity.get(entityKey(entityKind, entityId));
		return lanes !== undefined && lanes.size > 0;
	}

	clearEntity(entityKind: OptimisticEntityKind, entityId: string): boolean {
		const key = entityKey(entityKind, entityId);
		const lanes = this.#byEntity.get(key);
		let changed = false;
		if (lanes) {
			for (const lane of [...lanes]) {
				const mutation = this.#mutations.get(lane);
				if (mutation) {
					this.#deleteActive(mutation);
					changed = true;
				}
			}
		}
		if (entityKind === "agent" && this.#rollbacks.delete(entityId)) {
			changed = true;
		}
		return changed;
	}

	clearRollback(agentId: string): boolean {
		return this.#rollbacks.delete(agentId);
	}

	getAgentMutationMeta(agentId: string): AgentMutationMeta {
		const mutations = this.forEntity("agent", agentId);
		const lastRollback = this.#rollbacks.get(agentId);
		if (mutations.length === 0 && !lastRollback) {
			return EMPTY_AGENT_MUTATION_META;
		}
		const pendingLanes = new Set<string>();
		const stoppingTasks = new Map<string, number>();
		const inFlightRequestIds = new Set<string>();
		let oldestPendingAt: number | undefined;
		let compactingSince: number | undefined;
		let abortingSince: number | undefined;

		for (const m of mutations) {
			pendingLanes.add(m.lane);
			if (m.status === "pending" && (oldestPendingAt === undefined || m.createdAt < oldestPendingAt)) {
				oldestPendingAt = m.createdAt;
			}
			switch (m.patch.kind) {
				case "compact":
					compactingSince = m.createdAt;
					break;
				case "abort":
					abortingSince = m.createdAt;
					break;
				case "stopTask":
					stoppingTasks.set(m.patch.targetKey, m.createdAt);
					break;
				case "respond":
					inFlightRequestIds.add(m.patch.requestId);
					break;
			}
		}

		return Object.freeze({
			pendingLanes,
			...(oldestPendingAt !== undefined ? { oldestPendingAt } : {}),
			...(compactingSince !== undefined ? { compactingSince } : {}),
			...(abortingSince !== undefined ? { abortingSince } : {}),
			stoppingTasks,
			inFlightRequestIds,
			...(lastRollback ? { lastRollback } : {}),
		});
	}

	buildAgentMutationMetaMap(): ReadonlyMap<string, AgentMutationMeta> {
		const agentIds = new Set<string>(this.#rollbacks.keys());
		for (const mutation of this.#mutations.values()) {
			if (mutation.entityKind === "agent") {
				agentIds.add(mutation.entityId);
			}
		}
		const map = new Map<string, AgentMutationMeta>();
		for (const id of agentIds) {
			const meta = this.getAgentMutationMeta(id);
			if (meta !== EMPTY_AGENT_MUTATION_META) {
				map.set(id, meta);
			}
		}
		return map;
	}

	clear(): void {
		for (const timer of this.#settleTimers.values()) clearTimeout(timer);
		this.#settleTimers.clear();
		this.#mutations.clear();
		this.#byEntity.clear();
		this.#rollbacks.clear();
	}

	dispose(): void {
		this.clear();
		this.#seqs.clear();
	}

	#clearSettleTimer(lane: string): void {
		const timer = this.#settleTimers.get(lane);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.#settleTimers.delete(lane);
		}
	}

	#deleteActive(mutation: OptimisticMutation): void {
		this.#clearSettleTimer(mutation.lane);
		this.#mutations.delete(mutation.lane);
		const key = entityKey(mutation.entityKind, mutation.entityId);
		const lanes = this.#byEntity.get(key);
		if (lanes) {
			lanes.delete(mutation.lane);
			if (lanes.size === 0) this.#byEntity.delete(key);
		}
	}
}

// =========================================================================
// Pure Entity Projections (`raw*` + `OptimisticLedger` -> UI snapshot)
// =========================================================================

/**
 * Pure projection for one `AgentInfo`.
 * Returns `null` if an active `delete` tombstone hides this agent from the projected list.
 * Returns `raw` referentially unchanged if no ledger mutations or `resolvedApprovals` affect it.
 */
export function projectAgent(
	raw: AgentInfo,
	ledger: OptimisticLedger,
	resolvedApprovals?: readonly ResolvedApprovalRecord[],
): AgentInfo | null {
	const mutations = ledger.forEntity("agent", raw.agentId);
	const hasResolved = resolvedApprovals !== undefined && resolvedApprovals.length > 0 && raw.pendingRequests.length > 0;
	if (mutations.length === 0 && !hasResolved) return raw;

	let hiddenRequestIds: Set<string> | undefined;
	let next: AgentInfo | undefined;
	const ensureNext = (): AgentInfo => {
		if (!next) next = { ...raw };
		return next;
	};

	for (const m of mutations) {
		const patch = m.patch;
		switch (patch.kind) {
			case "delete":
				return null;
			case "model": {
				const target = ensureNext();
				target.provider = sanitize(patch.provider);
				target.model = sanitize(patch.model);
				break;
			}
			case "thinking": {
				const target = ensureNext();
				target.thinking = sanitize(patch.thinking);
				break;
			}
			case "serviceTier": {
				const target = ensureNext();
				target.serviceTier = patch.serviceTier;
				break;
			}
			case "archive": {
				const target = ensureNext();
				target.archived = patch.archived;
				break;
			}
			case "pin": {
				const target = ensureNext();
				target.pinned = patch.pinned;
				break;
			}
			case "name": {
				const target = ensureNext();
				const cleaned = patch.name ? sanitize(patch.name).trim() : "";
				if (cleaned) target.name = cleaned;
				else delete target.name;
				break;
			}
			case "workspaceId": {
				if (raw.kind !== "conversation") {
					const target = ensureNext();
					const cleaned = patch.workspaceId ? sanitize(patch.workspaceId).trim() : "";
					if (cleaned) target.workspaceId = cleaned;
					else delete target.workspaceId;
				}
				break;
			}
			case "conversationTool": {
				const target = ensureNext();
				const base = target.conversationTools ?? raw.conversationTools ?? DEFAULT_CONVERSATION_TOOLS;
				target.conversationTools = { ...base, [patch.tool]: patch.enabled };
				break;
			}
			case "selfdrive": {
				const target = ensureNext();
				const current = (target.sessionModes ?? raw.sessionModes ?? [])
					.map((mode) => mode.trim())
					.filter((mode) => mode.length > 0 && mode.toLowerCase() !== "selfdrive");
				target.sessionModes = patch.enabled ? ["selfdrive", ...current.filter((m) => m.toLowerCase() !== "interactive")] : current;
				break;
			}
			case "respond": {
				hiddenRequestIds ??= new Set();
				hiddenRequestIds.add(patch.requestId);
				break;
			}
			case "compact":
			case "abort":
			case "stopTask":
			case "termLabel":
			case "checkoutName":
			case "checkoutHide":
				break;
		}
	}

	if (resolvedApprovals && resolvedApprovals.length > 0 && raw.pendingRequests.length > 0) {
		for (const rec of resolvedApprovals) {
			hiddenRequestIds ??= new Set();
			hiddenRequestIds.add(rec.requestId);
		}
	}

	if (hiddenRequestIds && raw.pendingRequests.length > 0) {
		const filtered = raw.pendingRequests.filter((req) => !hiddenRequestIds!.has(req.id));
		if (filtered.length !== raw.pendingRequests.length) {
			const target = ensureNext();
			target.pendingRequests = filtered;
			if (filtered.length === 0 && target.runState === "waiting_approval") {
				target.runState = "running";
			}
		}
	}

	return next ?? raw;
}

export function projectAgents(
	rawAgents: readonly AgentInfo[],
	ledger: OptimisticLedger,
	threads?: ReadonlyMap<string, { resolvedApprovals?: readonly ResolvedApprovalRecord[] }>,
): AgentInfo[] {
	const out: AgentInfo[] = [];
	for (const raw of rawAgents) {
		const projected = projectAgent(raw, ledger, threads?.get(raw.agentId)?.resolvedApprovals);
		if (projected !== null) out.push(projected);
	}
	return out;
}

export function projectTerminal(raw: TerminalInfo, ledger: OptimisticLedger): TerminalInfo {
	const mutations = ledger.forEntity("terminal", raw.terminalId);
	if (mutations.length === 0) return raw;
	let next: TerminalInfo | undefined;
	for (const m of mutations) {
		if (m.patch.kind === "termLabel") {
			next ??= { ...raw };
			const label = m.patch.label ? sanitize(m.patch.label).trim() : "";
			if (label) next.label = label;
			else delete next.label;
		}
	}
	return next ?? raw;
}

export function projectTerminals(rawTerminals: readonly TerminalInfo[], ledger: OptimisticLedger): TerminalInfo[] {
	return rawTerminals.map((raw) => projectTerminal(raw, ledger));
}

function compareCheckoutsStable(a: Checkout, b: Checkout): number {
	const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
	return byName || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function projectCheckout(raw: Checkout, ledger: OptimisticLedger): Checkout | null {
	const mutations = ledger.forEntity("checkout", raw.id);
	if (mutations.length === 0) return raw;
	let next: Checkout | undefined;
	for (const m of mutations) {
		if (m.patch.kind === "checkoutHide") return null;
		if (m.patch.kind === "checkoutName") {
			next ??= { ...raw };
			const cleaned = m.patch.name ? sanitize(m.patch.name).trim() : "";
			if (cleaned) {
				next.name = cleaned;
				next.named = true;
			} else {
				const fallback = raw.path.slice(raw.path.lastIndexOf("/") + 1) || raw.path;
				next.name = fallback;
				delete next.named;
			}
		}
	}
	return next ?? raw;
}

export function projectCheckouts(rawCheckouts: readonly Checkout[], ledger: OptimisticLedger): Checkout[] {
	let renamed = false;
	const out: Checkout[] = [];
	for (const raw of rawCheckouts) {
		const projected = projectCheckout(raw, ledger);
		if (projected === null) continue;
		if (projected !== raw && projected.name !== raw.name) renamed = true;
		out.push(projected);
	}
	return renamed ? out.sort(compareCheckoutsStable) : out;
}

// =========================================================================
// Dual-View Persistent Approval Lifecycle Helpers (Locked Decision #2)
// =========================================================================

function truncateText(value: string, maxChars: number): string {
	const clean = sanitize(value).replace(/\s+/g, " ").trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function buildResolvedApprovalRecord(params: {
	requestId: string;
	request?: PendingAgentUIRequest;
	response: AgentUIResponse;
	anchorEntryId: string | null;
	now?: number;
	wallNow?: number;
}): ResolvedApprovalRecord {
	const { requestId, request, response, anchorEntryId } = params;
	const method: PendingAgentUIRequest["method"] = request?.method ?? "confirm";
	const title = sanitize(request?.title?.trim() || "Approval request");
	const startedAt = params.now ?? defaultNow();
	const resolvedAt = params.wallNow ?? Date.now();

	let outcomeTone: ApprovalOutcomeTone = "positive";
	let decisionLabel = "Submitted";
	let summary: string | undefined;
	let note: string | undefined;

	if ("note" in response && typeof response.note === "string") {
		const cleanNote = truncateText(response.note, MAX_APPROVAL_NOTE_CHARS);
		if (cleanNote) note = cleanNote;
	}

	if ("cancelled" in response && response.cancelled === true) {
		outcomeTone = "neutral";
		decisionLabel = "Cancelled";
	} else if ("choice" in response) {
		if (response.choice === "apply") {
			outcomeTone = "positive";
			decisionLabel = "Applied";
		} else if (response.choice === "approve") {
			outcomeTone = "positive";
			decisionLabel = "Approved";
		} else {
			outcomeTone = "negative";
			decisionLabel = "Denied";
		}
	} else if ("confirmed" in response) {
		if (response.confirmed) {
			outcomeTone = "positive";
			decisionLabel = "Approved";
		} else {
			outcomeTone = "negative";
			decisionLabel = "Denied";
		}
	} else if ("selected" in response) {
		outcomeTone = "positive";
		decisionLabel = "Submitted";
		const total = request?.method === "findings_picker" ? request.payload.findings.length : undefined;
		summary = total !== undefined ? `${response.selected.length} of ${total} selected` : `${response.selected.length} selected`;
	} else if ("value" in response) {
		outcomeTone = "positive";
		decisionLabel = method === "select" ? "Selected" : "Submitted";
		const trimmed = truncateText(response.value, MAX_APPROVAL_SUMMARY_CHARS);
		if (trimmed) summary = trimmed;
	}

	if (!summary && request) {
		switch (request.method) {
			case "diff_review":
				summary = truncateText(request.payload.path, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			case "herder_review": {
				const text = request.payload.summary || (request.payload.kind ? `${request.payload.kind} review` : undefined);
				if (text) summary = truncateText(text, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			}
			case "confirm":
				if (request.message) summary = truncateText(request.message, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			case "findings_picker":
				if (request.payload.title) summary = truncateText(request.payload.title, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			case "select":
			case "input":
			case "editor":
				break;
		}
	}

	return Object.freeze({
		requestId,
		method,
		title,
		...(summary ? { summary } : {}),
		outcomeTone,
		decisionLabel,
		...(note ? { note } : {}),
		anchorEntryId,
		resolvedAt,
		phase: "in_flight",
		...(request ? { pendingSnapshot: request } : {}),
		startedAt,
	});
}

/** Transitions an `in_flight` approval record to permanent `settled` and drops `pendingSnapshot` RAM. */
export function settleApprovalRecord(record: ResolvedApprovalRecord): ResolvedApprovalRecord {
	const { pendingSnapshot: _drop, rollbackError: _err, ...rest } = record;
	return Object.freeze({
		...rest,
		phase: "settled",
	});
}

/** Settles an approval record neutrally when the node replies `not_found` (expired or handled elsewhere). */
export function settleApprovalRecordNotFound(record: ResolvedApprovalRecord, wallNow?: number): ResolvedApprovalRecord {
	const { pendingSnapshot: _drop, rollbackError: _err, note: _note, ...rest } = record;
	return Object.freeze({
		...rest,
		outcomeTone: "neutral",
		decisionLabel: "Handled elsewhere",
		summary: "Expired or already resolved",
		resolvedAt: wallNow ?? Date.now(),
		phase: "settled",
	});
}

/** Extracts `requestId` from a Phase 4 `pika.approval_resolution` (`v: 1`) custom session entry for zero-flicker dedup. */
export function extractApprovalResolutionRequestId(entry: unknown): string | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const rec = entry as Record<string, unknown>;
	if (rec.type !== "custom" || rec.customType !== "pika.approval_resolution") return undefined;
	const data = rec.data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const payload = data as Record<string, unknown>;
	if (payload.v !== 1) return undefined;
	const requestId = payload.requestId;
	return typeof requestId === "string" && requestId.length > 0 ? requestId : undefined;
}
