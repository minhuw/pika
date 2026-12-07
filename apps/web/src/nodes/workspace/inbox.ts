import { liveBridge, type NodeView } from "../client";
import { sanitize, type Activity, type AgentInfo, type TerminalInfo } from "../contract";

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
	const { status } = terminal;
	if (status?.state === "waiting") return "needs";
	if (status?.program?.state === "error") return "failed";
	if (status?.state === "busy") return "working";
	return status?.unread ? "done" : "quiet";
}

export function agentRawSection(agent: AgentInfo, unread = false): Section {
	if (agent.runState === "waiting_approval" || agent.pendingRequests.length > 0) return "needs";
	if (agent.runState === "interrupted") return "failed";
	if (agent.exited && ((agent.exited.code !== null && agent.exited.code !== undefined && agent.exited.code !== 0) || Boolean(agent.exited.signal))) {
		return "failed";
	}
	if (agent.runState === "running" || agent.runState === "queued") return "working";
	return unread ? "done" : "quiet";
}

const isAgentEntry = (entry: InboxEntry): entry is { key: string; agent: AgentInfo; unread?: boolean } => Boolean(entry.agent);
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
	if (isAgentEntry(entry)) return maxFinite(entry.agent.pendingRequests.map((r) => r.createdAt)) ?? entry.agent.updatedAt ?? entry.agent.createdAt;
	const status = entry.terminal?.status;
	return entry.terminal ? maxFinite([status?.program?.at, status?.bridge?.updatedAt]) : undefined;
}

function entrySignature(entry: InboxEntry): string {
	if (isAgentEntry(entry)) {
		const { agent } = entry;
		return JSON.stringify([agent.runState, agent.exited ?? null, agent.leafId ?? null, agent.generation, agent.pendingRequests.map((r) => r.id), Boolean(entry.unread)]);
	}
	if (!entry.terminal) return "empty";
	const { status, exited } = entry.terminal;
	const bridge = liveBridge(status);
	return JSON.stringify([
		exited ?? null, status?.state, status?.unread, status?.program?.state, status?.program?.kind, status?.program?.message, status?.program?.at,
		bridge?.state, bridge?.activityCount, bridge?.activities.map((a) => [a.id, a.state, a.progress?.completed]),
	]);
}

export interface InboxEntry {
	key: string;
	terminal?: TerminalInfo;
	agent?: AgentInfo;
	unread?: boolean;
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
			const since = !prev ? first : prev.section === section ? prev.since : now;
			this.#tracked.set(key, { section, since, changedAt, signature: sig, deadline: section === "working" ? deadline : null });
			placements.set(key, { section, since, changedAt, held, stale: section === "working" && !held && now - changedAt >= STALE_MS });
		}
		for (const key of this.#tracked.keys()) if (!present.has(key)) this.#tracked.delete(key);
		return { placements, nextAt };
	}
}

export type InboxLayout = Record<Section, string[]>;
export const emptyLayout = (): InboxLayout => ({ needs: [], failed: [], done: [], working: [], quiet: [] });
export const flatLayout = (layout: InboxLayout): string[] => SECTIONS.flatMap((section) => layout[section]);

export function layoutInbox(entries: readonly InboxEntry[], placements: ReadonlyMap<string, Placement>): InboxLayout {
	const layout = emptyLayout();
	const created = new Map(entries.map((entry) => [entry.key, entryCreatedAt(entry)]));
	for (const { key } of entries) {
		const p = placements.get(key);
		if (p) layout[p.section].push(key);
	}
	for (const section of SECTIONS) {
		layout[section].sort((l, r) =>
			(section === "working" ? created.get(l)! - created.get(r)! : placements.get(r)!.since - placements.get(l)!.since) || l.localeCompare(r),
		);
	}
	return layout;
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
		const method = target.pendingRequests[0]?.method;
		return method === "confirm" || method === "diff_review" || method === "herder_review" ? "permission" : "question";
	}
	return target.status?.program?.kind ?? "question";
}

export const NEED_LABELS = { permission: "Permission", question: "Question", auth: "Login" } as const;

export function attentionText(target: TerminalInfo | AgentInfo, placement: Placement, now: number): string | undefined {
	if ("agentId" in target) {
		if (placement.section === "needs") return sanitize(target.pendingRequests[0]?.title) || "Waiting for approval";
		if (placement.section === "failed") {
			if (target.runState === "interrupted") return "Worker exited · click Continue";
			if (target.exited?.code !== null && target.exited?.code !== undefined) return `Exited with code ${target.exited.code}`;
			return target.exited?.signal ? `Exited with ${sanitize(target.exited.signal)}` : "Agent interrupted";
		}
	} else {
		const { status } = target;
		if (placement.section === "needs") {
			const message = sanitize(status?.program?.message);
			if (message && status?.program?.state === "blocked") return message;
			const waiting = liveBridge(status)?.activities.find((item) => item.state === "waiting");
			return waiting ? `${sanitize(waiting.label)} is waiting` : message || undefined;
		}
		if (placement.section === "failed") {
			if (target.exited) return target.exited.code !== null ? `Exited with code ${target.exited.code}` : undefined;
			return sanitize(status?.program?.message) || "pi reported an error";
		}
	}
	return placement.stale ? `No update in ${shortAgo(placement.changedAt, now)}` : undefined;
}

export function childActivities(terminal: TerminalInfo): Activity[] {
	if (terminal.exited) return [];
	const activities = liveBridge(terminal.status)?.activities ?? [];
	return [...activities.filter((item) => item.state === "waiting"), ...activities.filter((item) => item.state !== "waiting")];
}

export type NodeLinkState = "online" | "connecting" | "offline" | "error" | "unpaired";

export function nodeLinkState(view: NodeView): NodeLinkState {
	const { link } = view;
	if (link.kind === "ready") return "online";
	if (!view.pin) return "unpaired";
	if (!view.info.online) return "offline";
	if (link.kind === "opening" || link.kind === "handshaking" || link.kind === "idle") return "connecting";
	if ((link.kind === "closed" || link.kind === "refused") && ["disconnected", "node_offline", "client_gone"].includes(link.code)) return "connecting";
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
