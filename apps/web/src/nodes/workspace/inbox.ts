import type { NodeView } from "../client";
import { type AgentInfo, type InterruptedByRestart, type PendingAgentUIRequest, sanitize, type TerminalInfo } from "../contract";
import { deriveAgentActor } from "./cloudCollaboration";

export type Section = "needs" | "failed" | "done" | "working" | "quiet";
export const SECTIONS: readonly Section[] = ["needs", "failed", "done", "working", "quiet"];
export const SECTION_LABELS: Record<Section, string> = {
	needs: "Needs you",
	failed: "Failed",
	done: "Done",
	working: "Working",
	quiet: "Recents",
};
export const WORKING_EXIT_GRACE_MS = 2_000;
export const STALE_MS = 30 * 60_000;

export function rawSection(terminal: TerminalInfo): Section {
	if (terminal.exited) return terminal.exited.code !== null && terminal.exited.code !== 0 ? "failed" : "quiet";
	return "quiet";
}

/** The restart that cut the agent off, until the owner acts on it. Another agent may wake this one: then it works. */
export const cutOffByRestart = (agent: AgentInfo): InterruptedByRestart | undefined =>
	agent.runState === "interrupted" ? agent.interruptedByRestart : undefined;

/** How a turn ended that the owner has not read. One that failed is told as such until it is read, also after a later good one. */
export type UnreadTurn = "finished" | "failed";

/** Pending UI requests that go straight to the owner (omitting `ask_user` for a Bot-controlled Agent, which routes via `agent_question`). */
export function ownerPendingRequests(agent: AgentInfo): readonly PendingAgentUIRequest[] {
	if (deriveAgentActor(agent).kind !== "bot") return agent.pendingRequests;
	return agent.pendingRequests.filter((req) => req.method !== "ask_user");
}

/** True when a Bot-controlled Agent is waiting solely on an `ask_user` question (handled by the Bot first via `agent_question`). */
export function isBotControlledAskOnly(agent: AgentInfo): boolean {
	return (
		deriveAgentActor(agent).kind === "bot" &&
		agent.pendingRequests.length > 0 &&
		agent.pendingRequests.every((req) => req.method === "ask_user")
	);
}

export function agentRawSection(agent: AgentInfo, unread?: UnreadTurn): Section {
	const ownerRequests = ownerPendingRequests(agent);
	if (ownerRequests.length > 0) return "needs";
	if (agent.runState === "waiting_approval" && !isBotControlledAskOnly(agent)) return "needs";
	// Only the owner can say whether it goes on.
	if (cutOffByRestart(agent)) return "needs";
	if (agent.runState === "interrupted") return "failed";
	if (
		agent.exited &&
		((agent.exited.code !== null && agent.exited.code !== undefined && agent.exited.code !== 0) || Boolean(agent.exited.signal))
	) {
		return "failed";
	}
	if (
		agent.runState === "running" ||
		agent.runState === "queued" ||
		isBotControlledAskOnly(agent) ||
		(agent.subagents ?? 0) > 0
	) {
		return "working";
	}
	if (unread === "failed") return "failed";
	return unread ? "done" : "quiet";
}

const failedTurnText = (agent: AgentInfo): string => ["A turn failed", sanitize(agent.failedTurn?.reason)].filter(Boolean).join(". ");

/** What an interrupted agent did since for another agent, and the owner has not read. */
export const unreadBesideCutOff = (agent: AgentInfo, unread: UnreadTurn | undefined): string | undefined =>
	unread && cutOffByRestart(agent) ? (unread === "failed" ? failedTurnText(agent) : "Finished a turn you have not read") : undefined;

const isAgentEntry = (entry: InboxEntry): entry is { key: string; agent: AgentInfo; unread?: UnreadTurn } => Boolean(entry.agent);
const entryRawSection = (entry: InboxEntry): Section =>
	isAgentEntry(entry) ? agentRawSection(entry.agent, entry.unread) : entry.terminal ? rawSection(entry.terminal) : "quiet";
const entryExited = (entry: InboxEntry): boolean =>
	isAgentEntry(entry) ? entry.agent.runState === "interrupted" || Boolean(entry.agent.exited) : Boolean(entry.terminal?.exited);
const entryCreatedAt = (entry: InboxEntry): number =>
	isAgentEntry(entry) ? (entry.agent.createdAt ?? entry.agent.updatedAt ?? 0) : (entry.terminal?.createdAt ?? 0);

const maxFinite = (values: readonly (number | undefined)[]): number | undefined => {
	const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	return nums.length ? Math.max(...nums) : undefined;
};

function entryReportedAt(entry: InboxEntry): number | undefined {
	if (isAgentEntry(entry))
		return maxFinite(entry.agent.pendingRequests.map((r) => r.createdAt)) ?? entry.agent.updatedAt ?? entry.agent.createdAt;
	return undefined;
}

/** Since when an agent waits for the owner: its oldest open request, or the restart. Unknown when it waits without one. */
function entryWaitingSince(entry: InboxEntry): number | undefined {
	const cutOff = entry.agent && cutOffByRestart(entry.agent);
	if (cutOff) return cutOff.at;
	const asked = entry.agent ? ownerPendingRequests(entry.agent).map((r) => r.createdAt).filter(Number.isFinite) : [];
	return asked.length > 0 ? Math.min(...asked) : undefined;
}

function entrySignature(entry: InboxEntry): string {
	if (isAgentEntry(entry)) {
		const { agent } = entry;
		const reqs = agent.pendingRequests;
		const reqIds = reqs.length === 0 ? "" : reqs.length === 1 ? reqs[0]!.id : reqs.map((r) => r.id).join(",");
		const exited = agent.exited ? `${agent.exited.code ?? ""}:${agent.exited.signal ?? ""}` : "";
		return `${agent.runState}|${exited}|${agent.leafId ?? ""}|${agent.generation}|${reqIds}|${entry.unread ?? ""}|${agent.subagents ?? 0}`;
	}
	if (!entry.terminal) return "empty";
	return entry.terminal.exited ? `${entry.terminal.exited.code ?? ""}:${entry.terminal.exited.signal ?? ""}` : "";
}

export interface InboxEntry {
	key: string;
	terminal?: TerminalInfo;
	agent?: AgentInfo;
	unread?: UnreadTurn;
}

export interface Placement {
	section: Section;
	since: number;
	changedAt: number;
	held: boolean;
	stale: boolean;
}

interface Tracked {
	section: Section;
	since: number;
	changedAt: number;
	signature: string;
	deadline: number | null;
}

export interface Observed {
	placements: ReadonlyMap<string, Placement>;
	nextAt: number | undefined;
}

export class InboxTracker {
	#tracked = new Map<string, Tracked>();

	observe(entries: readonly InboxEntry[], now: number, selected?: string): Observed {
		const present = new Set<string>();
		const placements = new Map<string, Placement>();
		let nextAt: number | undefined;
		for (const entry of entries) {
			const { key } = entry;
			present.add(key);
			const prev = this.#tracked.get(key);
			const raw = entryRawSection(entry);
			const sig = entrySignature(entry);
			const first = Math.min(now, entryReportedAt(entry) ?? entryCreatedAt(entry));
			const changedAt = !prev ? first : prev.signature === sig ? prev.changedAt : now;
			let section = raw;
			let held = false;
			let deadline: number | null = null;
			if (prev?.section === "working" && (raw === "done" || raw === "quiet") && !entryExited(entry)) {
				deadline = prev.deadline ?? now + WORKING_EXIT_GRACE_MS;
				if (deadline > now) {
					section = "working";
					held = true;
					nextAt = Math.min(nextAt ?? deadline, deadline);
				} else {
					deadline = null;
				}
			}
			if (key === selected && prev?.section === "done" && section === "quiet") {
				section = "done";
				held = true;
			}
			const waitingSince = section === "needs" ? entryWaitingSince(entry) : undefined;
			const since = waitingSince !== undefined ? Math.min(now, waitingSince) : !prev ? first : prev.section === section ? prev.since : now;
			const hasSubagents = isAgentEntry(entry) && (entry.agent.subagents ?? 0) > 0;
			this.#tracked.set(key, { section, since, changedAt, signature: sig, deadline: section === "working" ? deadline : null });
			placements.set(key, {
				section,
				since,
				changedAt,
				held,
				stale: section === "working" && !held && !hasSubagents && now - changedAt >= STALE_MS,
			});
		}
		for (const key of this.#tracked.keys()) if (!present.has(key)) this.#tracked.delete(key);
		return { placements, nextAt };
	}
}

export type InboxLayout = Record<Section, string[]>;
export const emptyLayout = (): InboxLayout => ({ needs: [], failed: [], done: [], working: [], quiet: [] });
export const flatLayout = (layout: InboxLayout): string[] => SECTIONS.flatMap((section) => layout[section]);

/** Who needs the owner comes in the order of waiting, the longest first; what came back, the newest first. */
export function layoutInbox(entries: readonly InboxEntry[], placements: ReadonlyMap<string, Placement>): InboxLayout {
	const layout = emptyLayout();
	const created = new Map(entries.map((entry) => [entry.key, entryCreatedAt(entry)]));
	for (const { key } of entries) {
		const p = placements.get(key);
		if (p) layout[p.section].push(key);
	}
	const since = (key: string) => placements.get(key)!.since;
	for (const section of SECTIONS) {
		layout[section].sort(
			(l, r) =>
				(section === "working" ? created.get(l)! - created.get(r)! : section === "needs" ? since(l) - since(r) : since(r) - since(l)) ||
				l.localeCompare(r),
		);
	}
	return layout;
}

/** How many that need the owner are listed before the rest folds into one row. */
export const NEEDS_SHOWN = 5;

/** The first of `needs`; the `selected` one takes the last place when it would be hidden. */
export function shortNeeds(needs: readonly string[], selected: string | undefined): readonly string[] {
	if (needs.length <= NEEDS_SHOWN) return needs;
	const hidden = selected !== undefined && needs.indexOf(selected) >= NEEDS_SHOWN;
	return hidden ? [...needs.slice(0, NEEDS_SHOWN - 1), selected] : needs.slice(0, NEEDS_SHOWN);
}

export function holdLayout(previous: InboxLayout, next: InboxLayout): InboxLayout {
	const present = new Set(flatLayout(next));
	const out = emptyLayout();
	const placed = new Set<string>();
	for (const section of SECTIONS) {
		for (const key of previous[section]) {
			if (!present.has(key) || placed.has(key)) continue;
			out[section].push(key);
			placed.add(key);
		}
	}
	for (const section of SECTIONS) for (const key of next[section]) if (!placed.has(key)) out[section].push(key);
	return out;
}

export const inboxKey = (node: string, terminalId: string): string => `${node}\n${terminalId}`;
export const agentInboxKey = (node: string, agentId: string): string => `${node}\nagent:${agentId}`;
export const agentIdOfKey = (key: string): string | undefined => {
	const { terminalId } = splitKey(key);
	return terminalId.startsWith("agent:") ? terminalId.slice(6) : undefined;
};

export function splitKey(key: string): { node: string; terminalId: string } {
	const at = key.indexOf("\n");
	return { node: key.slice(0, at), terminalId: key.slice(at + 1) };
}

export function stepKey(order: readonly string[], current: string | undefined, step: 1 | -1): string | undefined {
	if (order.length === 0) return undefined;
	const at = current === undefined ? -1 : order.indexOf(current);
	return at < 0 ? (step === 1 ? order[0] : order.at(-1)) : order[(at + step + order.length) % order.length];
}

export function nextNeeding(layout: InboxLayout, current: string | undefined): string | undefined {
	const order = flatLayout(layout);
	const needing = new Set(layout.needs);
	const at = current === undefined ? -1 : order.indexOf(current);
	for (let offset = 1; offset <= order.length; offset++) {
		const key = order[(at + offset + order.length) % order.length]!;
		if (needing.has(key) && key !== current) return key;
	}
	return undefined;
}

export function shortAgo(at: number, now: number): string {
	const delta = now - at;
	if (delta < 60_000) return "now";
	const minutes = Math.floor(delta / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function elapsed(from: number, now: number): string {
	const seconds = Math.max(0, Math.floor((now - from) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours}h${String(minutes % 60).padStart(2, "0")}m` : `${Math.floor(hours / 24)}d${hours % 24}h`;
}

export const clockInterval = (layout: InboxLayout): number => (layout.working.length > 0 ? 1_000 : 30_000);

export function needKind(target: TerminalInfo | AgentInfo): "permission" | "question" | "auth" {
	if ("agentId" in target) {
		const reqs = ownerPendingRequests(target);
		const method = reqs[0]?.method;
		if (method === "confirm" || method === "diff_review" || method === "herder_review") return "permission";
		// A waiting_approval agent may have its pending request compacted away; it is still waiting for permission.
		if (reqs.length === 0 && target.runState === "waiting_approval") return "permission";
		return "question";
	}
	return "question";
}

export const NEED_LABELS = { permission: "Permission", question: "Question", auth: "Login" } as const;

export function attentionText(target: TerminalInfo | AgentInfo, placement: Placement, now: number): string | undefined {
	if ("agentId" in target) {
		const cutOff = cutOffByRestart(target);
		if (cutOff) return ["Interrupted by a restart", cutOff.doing].filter(Boolean).join(" · ");
		if (placement.section === "needs") return sanitize(ownerPendingRequests(target)[0]?.title) || "Waiting for approval";
		if (placement.section === "failed") {
			if (target.runState === "interrupted") return "Worker exited · click Continue";
			if (!target.exited && target.failedTurn) return failedTurnText(target);
			if (target.exited?.code !== null && target.exited?.code !== undefined) return `Exited with code ${target.exited.code}`;
			return target.exited?.signal ? `Exited with ${sanitize(target.exited.signal)}` : "Agent interrupted";
		}
	} else if (placement.section === "failed" && target.exited) {
		return target.exited.code !== null ? `Exited with code ${target.exited.code}` : undefined;
	}
	return placement.stale ? `No update in ${shortAgo(placement.changedAt, now)}` : undefined;
}

export type NodeLinkState = "online" | "connecting" | "offline" | "error" | "unpaired";

export function nodeLinkState(view: NodeView): NodeLinkState {
	const { link } = view;
	if (link.kind === "ready") return "online";
	if (!view.pin) return "unpaired";
	if (!view.info.online) return "offline";
	if (link.kind === "opening" || link.kind === "handshaking" || link.kind === "idle") return "connecting";
	if ((link.kind === "closed" || link.kind === "refused") && ["disconnected", "node_offline", "client_gone"].includes(link.code))
		return "connecting";
	return "error";
}

export const NODE_STATE_LABELS: Record<NodeLinkState, string> = {
	online: "Online",
	connecting: "Connecting",
	offline: "Offline",
	error: "Needs attention",
	unpaired: "Not paired",
};

export function inboxBadge(layout: InboxLayout): { kind: "attention" | "working"; count: number } | undefined {
	const attention = layout.needs.length + layout.failed.length;
	if (attention > 0) return { kind: "attention", count: attention };
	return layout.working.length > 0 ? { kind: "working", count: layout.working.length } : undefined;
}
