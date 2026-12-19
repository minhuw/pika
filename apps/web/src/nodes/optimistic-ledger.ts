import {
	DEFAULT_CONVERSATION_TOOLS,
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
	/** Retained only while `phase === "in_flight"` for lossless rollback; dropped on ACK. */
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
	| { readonly kind: "compact"; readonly compacting: true }
	| { readonly kind: "abort"; readonly aborting: true }
	| { readonly kind: "stopTask"; readonly targetKey: string }
	| { readonly kind: "respond"; readonly requestId: string }
	| { readonly kind: "termLabel"; readonly label: string | null }
	| { readonly kind: "checkoutName"; readonly name: string | null }
	| { readonly kind: "checkoutHide"; readonly hidden: true };

export interface OptimisticMutation<P extends OptimisticPatch = OptimisticPatch> {
	readonly lane: string;
	readonly seq: number;
	readonly entityKind: OptimisticEntityKind;
	readonly entityId: string;
	readonly createdAt: number;
	readonly patch: P;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_MAP: ReadonlyMap<string, number> = new Map();
const EMPTY_MUTATIONS: readonly OptimisticMutation[] = Object.freeze([]);
const MAX_NOTE_CHARS = 240;
const MAX_SUMMARY_CHARS = 140;

export const EMPTY_AGENT_MUTATION_META: AgentMutationMeta = Object.freeze({
	pendingLanes: EMPTY_SET,
	stoppingTasks: EMPTY_MAP,
	inFlightRequestIds: EMPTY_SET,
});

const defaultNow = (): number => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
const cleanTrimmed = (value: string | null): string => (value ? sanitize(value).trim() : "");

export const agentLane = (agentId: string, field: string): string => `agent:${agentId}:${field}`;
export const termLane = (terminalId: string, field: string): string => `term:${terminalId}:${field}`;
export const checkoutLane = (checkoutId: string, field: string): string => `checkout:${checkoutId}:${field}`;

export function stopTaskTargetKey(target: StopTaskTarget): string {
	if (target.kind === "herder_launch" || target.kind === "herder_run") return `${target.kind}:${target.runId}`;
	if (target.kind === "council") return `council:${target.councilId}`;
	return `worker:${String((target as { workerId?: string }).workerId ?? "")}`;
}

function buildMetaFromMutations(mutations: readonly OptimisticMutation[], lastRollback?: AgentRollbackInfo): AgentMutationMeta {
	if (mutations.length === 0 && !lastRollback) return EMPTY_AGENT_MUTATION_META;
	const pendingLanes = new Set<string>();
	const stoppingTasks = new Map<string, number>();
	const inFlightRequestIds = new Set<string>();
	let oldestPendingAt: number | undefined;
	let compactingSince: number | undefined;
	let abortingSince: number | undefined;
	for (const m of mutations) {
		pendingLanes.add(m.lane);
		if (oldestPendingAt === undefined || m.createdAt < oldestPendingAt) oldestPendingAt = m.createdAt;
		if (m.patch.kind === "compact") compactingSince = m.createdAt;
		else if (m.patch.kind === "abort") abortingSince = m.createdAt;
		else if (m.patch.kind === "stopTask") stoppingTasks.set(m.patch.targetKey, m.createdAt);
		else if (m.patch.kind === "respond") inFlightRequestIds.add(m.patch.requestId);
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

/** Per-lane optimistic overlay ledger with strictly monotonic sequence guards over authoritative `raw*` state. */
export class OptimisticLedger {
	readonly #now: () => number;
	readonly #wallNow: () => number;
	#seqs = new Map<string, number>();
	#confirmedSeqs = new Map<string, number>();
	#mutations = new Map<string, OptimisticMutation>();
	#rollbacks = new Map<string, AgentRollbackInfo>();

	constructor(options: { now?: () => number; wallNow?: () => number } = {}) {
		this.#now = options.now ?? defaultNow;
		this.#wallNow = options.wallNow ?? Date.now;
	}

	now = (): number => this.#now();
	wallNow = (): number => this.#wallNow();

	begin<P extends OptimisticPatch>(input: Omit<OptimisticMutation<P>, "seq" | "createdAt">): OptimisticMutation<P> {
		const seq = (this.#seqs.get(input.lane) ?? 0) + 1;
		this.#seqs.set(input.lane, seq);
		const mutation: OptimisticMutation<P> = { ...input, seq, createdAt: this.#now() };
		this.#mutations.set(input.lane, mutation);
		if (input.entityKind === "agent" && this.#rollbacks.get(input.entityId)?.lane === input.lane) {
			this.#rollbacks.delete(input.entityId);
		}
		return mutation;
	}

	get(lane: string): OptimisticMutation | undefined {
		return this.#mutations.get(lane);
	}

	/** Advances confirmed high-water mark iff `seq` is strictly newer; blocks stale out-of-order ACKs from clobbering `raw*`. */
	markConfirmed(lane: string, seq: number): boolean {
		if (seq <= (this.#confirmedSeqs.get(lane) ?? 0)) return false;
		this.#confirmedSeqs.set(lane, seq);
		return true;
	}

	confirm(lane: string, seq: number): boolean {
		this.markConfirmed(lane, seq);
		if (this.#mutations.get(lane)?.seq !== seq) return false;
		this.#mutations.delete(lane);
		return true;
	}

	rollback(lane: string, seq: number, errorMessage?: string): boolean {
		const active = this.#mutations.get(lane);
		if (!active || active.seq !== seq) return false;
		this.#mutations.delete(lane);
		if (errorMessage && active.entityKind === "agent") {
			this.#rollbacks.set(active.entityId, { lane, message: sanitize(errorMessage), at: this.#wallNow() });
		}
		return true;
	}

	forEntity(entityKind: OptimisticEntityKind, entityId: string): readonly OptimisticMutation[] {
		if (this.#mutations.size === 0) return EMPTY_MUTATIONS;
		const out: OptimisticMutation[] = [];
		for (const m of this.#mutations.values()) {
			if (m.entityKind === entityKind && m.entityId === entityId) out.push(m);
		}
		return out.length > 0 ? out : EMPTY_MUTATIONS;
	}

	clearEntity(entityKind: OptimisticEntityKind, entityId: string): void {
		for (const [lane, m] of this.#mutations) {
			if (m.entityKind === entityKind && m.entityId === entityId) this.#mutations.delete(lane);
		}
		if (entityKind === "agent") this.#rollbacks.delete(entityId);
	}

	getAgentMutationMeta(agentId: string): AgentMutationMeta {
		return buildMetaFromMutations(this.forEntity("agent", agentId), this.#rollbacks.get(agentId));
	}

	buildAgentMutationMetaMap(): ReadonlyMap<string, AgentMutationMeta> {
		if (this.#mutations.size === 0 && this.#rollbacks.size === 0) return new Map();
		const grouped = new Map<string, OptimisticMutation[]>();
		for (const m of this.#mutations.values()) {
			if (m.entityKind !== "agent") continue;
			const list = grouped.get(m.entityId);
			if (list) list.push(m);
			else grouped.set(m.entityId, [m]);
		}
		for (const id of this.#rollbacks.keys()) if (!grouped.has(id)) grouped.set(id, []);
		const out = new Map<string, AgentMutationMeta>();
		for (const [id, list] of grouped) {
			const meta = buildMetaFromMutations(list, this.#rollbacks.get(id));
			if (meta !== EMPTY_AGENT_MUTATION_META) out.set(id, meta);
		}
		return out;
	}

	clear(): void {
		this.#mutations.clear();
		this.#rollbacks.clear();
	}

	dispose(): void {
		this.clear();
		this.#seqs.clear();
		this.#confirmedSeqs.clear();
	}
}

// --- Pure entity projections (`raw*` + `OptimisticLedger` -> UI snapshot) ---

function projectAgent(raw: AgentInfo, ledger: OptimisticLedger, resolvedApprovals?: readonly ResolvedApprovalRecord[]): AgentInfo | null {
	const mutations = ledger.forEntity("agent", raw.agentId);
	const hasResolved = Boolean(resolvedApprovals?.length && raw.pendingRequests.length);
	if (mutations.length === 0 && !hasResolved) return raw;

	let hiddenRequestIds: Set<string> | undefined;
	let next: AgentInfo | undefined;
	const target = (): AgentInfo => (next ??= { ...raw });

	for (const { patch } of mutations) {
		switch (patch.kind) {
			case "delete":
				return null;
			case "model":
				target().provider = sanitize(patch.provider);
				target().model = sanitize(patch.model);
				break;
			case "thinking":
				target().thinking = sanitize(patch.thinking);
				break;
			case "serviceTier":
				target().serviceTier = patch.serviceTier;
				break;
			case "archive":
				target().archived = patch.archived;
				break;
			case "pin":
				target().pinned = patch.pinned;
				break;
			case "name": {
				const cleaned = cleanTrimmed(patch.name);
				if (cleaned) target().name = cleaned;
				else delete target().name;
				break;
			}
			case "workspaceId":
				if (raw.kind !== "conversation") {
					const cleaned = cleanTrimmed(patch.workspaceId);
					if (cleaned) target().workspaceId = cleaned;
					else delete target().workspaceId;
				}
				break;
			case "conversationTool":
				target().conversationTools = { ...(target().conversationTools ?? raw.conversationTools ?? DEFAULT_CONVERSATION_TOOLS), [patch.tool]: patch.enabled };
				break;
			case "respond":
				(hiddenRequestIds ??= new Set()).add(patch.requestId);
				break;
		}
	}

	if (hasResolved && resolvedApprovals) {
		hiddenRequestIds ??= new Set();
		for (const rec of resolvedApprovals) hiddenRequestIds.add(rec.requestId);
	}
	if (hiddenRequestIds && raw.pendingRequests.length > 0) {
		const filtered = raw.pendingRequests.filter((req) => !hiddenRequestIds!.has(req.id));
		if (filtered.length !== raw.pendingRequests.length) {
			const t = target();
			t.pendingRequests = filtered;
			if (filtered.length === 0 && t.runState === "waiting_approval") t.runState = "running";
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

export function projectTerminals(rawTerminals: readonly TerminalInfo[], ledger: OptimisticLedger): TerminalInfo[] {
	return rawTerminals.map((raw) => {
		const mutations = ledger.forEntity("terminal", raw.terminalId);
		if (mutations.length === 0) return raw;
		let next: TerminalInfo | undefined;
		for (const { patch } of mutations) {
			if (patch.kind !== "termLabel") continue;
			next ??= { ...raw };
			const label = cleanTrimmed(patch.label);
			if (label) next.label = label;
			else delete next.label;
		}
		return next ?? raw;
	});
}

export function projectCheckouts(rawCheckouts: readonly Checkout[], ledger: OptimisticLedger): Checkout[] {
	let renamed = false;
	const out: Checkout[] = [];
	for (const raw of rawCheckouts) {
		const mutations = ledger.forEntity("checkout", raw.id);
		if (mutations.length === 0) {
			out.push(raw);
			continue;
		}
		let hidden = false;
		let next: Checkout | undefined;
		for (const { patch } of mutations) {
			if (patch.kind === "checkoutHide") {
				hidden = true;
				break;
			}
			if (patch.kind === "checkoutName") {
				next ??= { ...raw };
				const cleaned = cleanTrimmed(patch.name);
				if (cleaned) {
					next.name = cleaned;
					next.named = true;
				} else {
					next.name = raw.path.slice(raw.path.lastIndexOf("/") + 1) || raw.path;
					delete next.named;
				}
			}
		}
		if (hidden) continue;
		const projected = next ?? raw;
		if (projected !== raw && projected.name !== raw.name) renamed = true;
		out.push(projected);
	}
	return renamed
		? out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
		: out;
}

// --- Persistent approval lifecycle helpers ---

const truncateText = (value: string, maxChars: number): string => {
	const clean = sanitize(value).replace(/\s+/g, " ").trim();
	return clean.length <= maxChars ? clean : `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
};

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
	const note = "note" in response && typeof response.note === "string" ? truncateText(response.note, MAX_NOTE_CHARS) || undefined : undefined;
	let outcomeTone: ApprovalOutcomeTone = "positive";
	let decisionLabel = "Submitted";
	let summary: string | undefined;

	if ("cancelled" in response && response.cancelled === true) {
		outcomeTone = "neutral";
		decisionLabel = "Cancelled";
	} else if ("choice" in response) {
		outcomeTone = response.choice === "reject" ? "negative" : "positive";
		decisionLabel = response.choice === "apply" ? "Applied" : response.choice === "approve" ? "Approved" : "Denied";
	} else if ("confirmed" in response) {
		outcomeTone = response.confirmed ? "positive" : "negative";
		decisionLabel = response.confirmed ? "Approved" : "Denied";
	} else if ("selected" in response) {
		const total = request?.method === "findings_picker" ? request.payload.findings.length : undefined;
		summary = total !== undefined ? `${response.selected.length} of ${total} selected` : `${response.selected.length} selected`;
	} else if ("answers" in response) {
		decisionLabel = "Answered";
		if (request?.method === "ask_user") {
			const byId = new Map(response.answers.map((ans) => [ans.questionId, ans]));
			const parts: string[] = [];
			for (const q of request.payload.questions) {
				const ans = byId.get(q.id);
				if (!ans) continue;
				const labels = (ans.selected ?? [])
					.map((optId) => q.options?.find((o) => o.id === optId)?.label ?? optId)
					.filter(Boolean);
				const custom = ans.otherText?.trim();
				const vals = [...labels, ...(custom ? [custom] : [])];
				if (vals.length === 0) continue;
				const text = vals.join(", ");
				parts.push(request.payload.questions.length === 1 ? text : q.header?.trim() ? `${q.header.trim()}: ${text}` : text);
			}
			summary = truncateText(parts.join(" · ") || `${response.answers.length} answered`, MAX_SUMMARY_CHARS) || undefined;
		} else {
			summary = `${response.answers.length} answered`;
		}
	} else if ("value" in response) {
		decisionLabel = method === "select" ? "Selected" : "Submitted";
		summary = truncateText(response.value, MAX_SUMMARY_CHARS) || undefined;
	}

	if (!summary && request) {
		const rawSummary =
			request.method === "diff_review"
				? request.payload.path
				: request.method === "herder_review"
					? request.payload.summary || (request.payload.kind ? `${request.payload.kind} review` : undefined)
					: request.method === "confirm"
						? request.message
						: request.method === "findings_picker"
							? request.payload.title
							: request.method === "ask_user"
								? `${request.payload.questions.length} ${request.payload.questions.length === 1 ? "question" : "questions"}`
								: undefined;
		if (rawSummary) summary = truncateText(rawSummary, MAX_SUMMARY_CHARS) || undefined;
	}

	return Object.freeze({
		requestId,
		method,
		title: sanitize(request?.title?.trim() || "Approval request"),
		...(summary ? { summary } : {}),
		outcomeTone,
		decisionLabel,
		...(note ? { note } : {}),
		anchorEntryId,
		resolvedAt: params.wallNow ?? Date.now(),
		phase: "in_flight",
		...(request ? { pendingSnapshot: request } : {}),
		startedAt: params.now ?? defaultNow(),
	});
}

export function settleApprovalRecord(record: ResolvedApprovalRecord): ResolvedApprovalRecord {
	const { pendingSnapshot: _drop, rollbackError: _err, ...rest } = record;
	return Object.freeze({ ...rest, phase: "settled" });
}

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

export function extractApprovalResolutionRequestId(entry: unknown): string | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const rec = entry as Record<string, unknown>;
	if (rec.type !== "custom" || rec.customType !== "pika.approval_resolution") return undefined;
	const data = rec.data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const payload = data as Record<string, unknown>;
	const id = payload.v === 1 && typeof payload.requestId === "string" ? payload.requestId.trim() : "";
	return id || undefined;
}
