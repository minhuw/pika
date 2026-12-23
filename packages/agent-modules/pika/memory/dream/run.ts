import type { CreateAgentSessionOptions, ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext } from "../../../host-context.ts";
import { checkDaemonAccess } from "../../config.ts";
import { errorText, omitUndefined, plural, unrefTimer } from "../../util.ts";
import { MemoryServerError } from "../client.ts";
import type { DreamRecord } from "../entries.ts";
import type { Category, Scope, ScopeKind, Tier } from "../format.ts";
import { type LeaseServer, send } from "./server.ts";

export type DreamMode = "auto" | "manual";
export type Outcome = "completed" | "aborted" | "failed";
export type Ending = "stopped" | "limit" | "failed" | "finished";

export interface Lease {
	id: string; scope: Scope; mode: DreamMode; deviceId: string; sessionId: string | null;
	grantedAt: string; expiresAt: string; releasedAt: string | null; outcome: Outcome | null;
}
export interface DreamSession { id: string; title: string | null; project: string | null; fromSeq: number; toSeq: number; lastAt: string }
export interface Grant { lease: Lease; sessions: DreamSession[] }
export interface Source { sessionId: string; seq: number }
/** The scopes a dream may change; it never touches a room's notes. */
export type DreamScope = Exclude<ScopeKind, "room">;
export type Change =
	| { op: "save"; id?: string; expectedRevision: number; scope: DreamScope; category: Category; tier?: Tier; title: string; hook: string; body: string; reason?: string; sources: Source[] }
	| { op: "forget"; id: string; expectedRevision: number; reason?: string; sources?: Source[] };
export interface Batch {
	id: string; leaseId: string; scope: Scope; mode: DreamMode; at: string; deviceId: string; sessionId: string | null; dreamSessionId: string | null;
	summary: string | null; sessions: string[]; changes: { noteId: string; revision: number; action: "save" | "forget"; title: string; created: boolean }[]; revertedAt: string | null;
}
export interface CommitBody { commitId: string; dreamSessionId?: string; summary?: string; sessions: string[]; changes: Change[] }
export interface CommitAnswer { batch: Batch; index: string; indexBytes: number; indexLines: number }
export interface PendingCommit { body: CommitBody }
export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

/** Cache reads count at a tenth so re-reading cached context does not grow budget quadratically. */
const budgetTokens = (u: Usage): number => u.input + u.output + u.cacheWrite + Math.ceil(u.cacheRead / 10);
const contextTokens = (u: Usage): number => u.input + u.cacheRead + u.cacheWrite;

export const dreamLimits = {
	wrapUpTurns: 40, abortTurns: 43, maxTokens: 300_000, wrapUpContext: 120_000,
	maxMs: 10 * 60_000, wrapUpShare: 0.7, renewMs: 5 * 60_000, shutdownMs: 3_000,
};
export const MAX_CHANGES = 50;
export const MAX_SOURCES = 20;
export const WRAP_UP = "This dream is close to one of its limits (turns, tokens, context, or time): wrap up now. Commit what you have with dream_commit, naming the sessions you finished, and finish with a short summary; changes still staged when the dream ends are discarded.";

export interface DreamChild {
	readonly sessionId: string; readonly sessionFile: string | undefined; readonly model: string;
	subscribe(listener: (event: ChildEvent) => void): () => void;
	prompt(text: string): Promise<void>;
	steer(text: string): Promise<void>;
	abort(): Promise<void>;
	lastStop(): { stopReason?: string; errorMessage?: string };
	shutdown(): Promise<void>;
}
export type ChildEvent = { type: "turn_start" } | { type: "turn_end"; toolCalls: boolean; failed?: boolean } | { type: "usage"; usage: Usage };

export interface SpawnOptions {
	cwd: string; agentDir: string; parentSessionId: string; parentSessionFile?: string; persist: boolean;
	model: NonNullable<CreateAgentSessionOptions["model"]>; thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	modelRuntime?: ModelRuntime; customTools: ToolDefinition[];
	host?: AgentHostContext;
}
export interface DreamUi { setStatus(text: string | undefined): void; notify(text: string, type: "info" | "warning" | "error"): void }
export interface DreamRunOptions {
	owner: object; host?: AgentHostContext; mode: DreamMode; grant: Grant; server: LeaseServer; cwd: string;
	parentSessionId: string; parentSessionFile?: string; agentDir: string;
	model: SpawnOptions["model"]; thinkingLevel?: SpawnOptions["thinkingLevel"]; modelRuntime?: ModelRuntime; ui?: DreamUi;
	spawn(options: SpawnOptions): Promise<DreamChild>;
	tools(run: DreamRun): ToolDefinition[];
	kickoff(run: DreamRun): string;
	onEnd(run: DreamRun): void;
}

export function daemonAccessChange(host: AgentHostContext | undefined, server: LeaseServer, cwd: string): string | undefined {
	if (!host) return undefined;
	const access = checkDaemonAccess(host, cwd);
	if (!access.ok) {
		if (access.kind === "excluded") return `pika's exclude list now covers ${cwd}`;
		return access.kind === "disabled" ? `pika is disabled: ${access.cause}` : "pika disconnected";
	}
	if (access.daemon !== server.daemon) return "pika daemon connection changed";
	return undefined;
}

export function outcomeOf(ending: Ending, wrote: boolean, failing: boolean): Outcome {
	if (ending === "stopped") return "aborted";
	if (ending === "failed") return "failed";
	if (ending === "limit" || failing) return wrote ? "aborted" : "failed";
	return "completed";
}

export class DreamRun {
	readonly startedAt = new Date().toISOString();
	readonly lease: Lease;
	readonly sessions: DreamSession[];
	readonly usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	readonly batches: Batch[] = [];
	staged: Change[] = [];
	turns = 0;
	tokens = 0;
	context = 0;
	discarded = 0;
	failedCommits = 0;
	uncertain = 0;
	ended = false;
	pending?: PendingCommit;
	ending?: Ending;
	outcome?: Outcome;
	reason?: string;
	endedAt?: string;
	child?: DreamChild;
	done: Promise<void> = Promise.resolve();
	released?: Promise<void>;
	private steered = false;
	private wrapUpDue = false;
	private inFlight = 0;
	private settled?: () => void;
	private spawned?: Promise<DreamChild | undefined>;
	private readonly cleanups: (() => void)[] = [];

	readonly options: DreamRunOptions;

	constructor(options: DreamRunOptions) {
		this.options = options;
		this.lease = options.grant.lease;
		this.sessions = options.grant.sessions;
	}

	get owner(): object { return this.options.owner; }
	get mode(): DreamMode { return this.options.mode; }
	get notesChanged(): number { return this.batches.reduce((sum, batch) => sum + batch.changes.length, 0); }
	get committing(): boolean { return this.inFlight > 0; }

	async start(): Promise<void> {
		if (this.ended) return;
		this.uiSafe((ui) => ui.setStatus("dreaming…"));
		const addTimer = (t: ReturnType<typeof setTimeout>) => { unrefTimer(t); this.cleanups.push(() => clearTimeout(t)); };
		const { maxMs } = dreamLimits;
		addTimer(setTimeout(() => this.stop("limit", `reached its ${Math.round(maxMs / 60_000)}-minute limit`), maxMs));
		addTimer(setTimeout(() => this.wrapUp(), maxMs * dreamLimits.wrapUpShare));
		addTimer(setInterval(() => void this.renew(), dreamLimits.renewMs));
		const { options } = this;
		this.spawned = options.spawn(omitUndefined({
			cwd: options.cwd, agentDir: options.agentDir, parentSessionId: options.parentSessionId,
			parentSessionFile: options.parentSessionFile || undefined, persist: Boolean(options.parentSessionFile),
			model: options.model, thinkingLevel: options.thinkingLevel || undefined, modelRuntime: options.modelRuntime,
			customTools: options.tools(this), host: options.host,
		})).then((child) => child, (error: unknown) => { this.stop("failed", `could not start its session: ${errorText(error)}`); return undefined; });
		const child = await this.spawned;
		// `abort()` before a run starts does nothing, so a dream stopped meanwhile must not prompt.
		if (!child || this.ended) return;
		this.child = child;
		this.cleanups.push(child.subscribe((event) => this.observe(event)));
		void child.prompt(options.kickoff(this)).then(() => {
			const { stopReason, errorMessage } = child.lastStop();
			if (stopReason === "error") this.stop("failed", `its model failed: ${errorMessage ?? "provider error"}`);
			else if (stopReason === "aborted") this.stop("stopped", "its session was aborted");
			else this.stop("finished", "finished");
		}, (error: unknown) => this.stop("failed", errorText(error)));
	}

	stop(ending: Ending, reason: string): void {
		if (this.ended) return;
		this.ended = true;
		this.ending = ending;
		this.reason = reason;
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		const aborted = this.spawned?.then(async (child) => { try { await child?.abort(); } catch { /* shut down anyway */ } });
		const complete = async () => {
			this.finish();
			await aborted;
			try { await (await this.spawned)?.shutdown(); } catch { /* disposed anyway */ }
		};
		this.done = this.inFlight ? new Promise<void>((resolve) => { this.settled = resolve; }).then(complete) : complete();
	}

	beginCommit(): () => void {
		this.inFlight++;
		let open = true;
		return () => { if (open) { open = false; if (--this.inFlight === 0) this.settled?.(); } };
	}

	stage(change: Change): number { return this.staged.push(change); }
	takeStaged(): Change[] { return this.staged.splice(0); }
	restage(changes: Change[]): void { this.staged = [...changes, ...this.staged]; }
	dropped(count: number): void { this.discarded += count; }
	commitFailed(): void { this.failedCommits++; }
	committed(batch: Batch): void { this.batches.push(batch); this.failedCommits = 0; }

	describe(): string {
		const where = this.lease.scope?.label ? ` of ${this.lease.scope.label}` : "";
		const pending = this.pending ? this.pending.body.changes.length : 0;
		const head = this.outcome
			? `Last dream${where} (${this.mode}): ${this.outcome} at ${this.endedAt}, ${this.reason}.`
			: this.ended
				? `Dream${where} (${this.mode}) stopping, ${this.reason}: waiting for its commit's answer.`
				: `Dreaming${where} (${this.mode}) since ${this.startedAt}: ${plural(this.sessions.length, "session")}, ${this.turns} of ${dreamLimits.abortTurns} turns, ${this.tokens} of ${dreamLimits.maxTokens} budget tokens, ${plural(this.staged.length, "change")} staged${pending ? ` (${pending} from a commit whose outcome is unknown)` : ""}.`;
		const { input, output, cacheRead, cacheWrite } = this.usage;
		return [
			head,
			`  ${this.countsText()}${this.discarded ? `, ${plural(this.discarded, "uncommitted change")} discarded` : ""}${this.outcome && this.pending ? `, and the outcome of a commit of ${plural(this.uncertain, "change")} is unknown` : ""}.`,
			`  Tokens: ${input} input, ${output} output, ${cacheRead} cache read, ${cacheWrite} cache write; budget tokens count cache reads at a tenth; the latest context had ${this.context}.`,
			`  Lease ${this.lease.id}${this.child ? `, session ${this.child.sessionId} on ${this.child.model}` : ""}.`,
		].join("\n");
	}

	record(): DreamRecord {
		const { model } = this.options;
		return omitUndefined({
			leaseId: this.lease.id, mode: this.mode, outcome: this.outcome ?? "aborted", reason: this.reason ?? "",
			startedAt: this.startedAt, endedAt: this.endedAt ?? new Date().toISOString(),
			scope: this.lease.scope?.label || undefined, sessions: this.sessions.map((s) => s.id),
			batches: this.batches.length, notesChanged: this.notesChanged, discarded: this.discarded,
			uncertain: this.uncertain, turns: this.turns, tokens: this.tokens, childSessionId: this.child?.sessionId,
			model: this.child?.model ?? `${model.provider}/${model.id}`,
			// Omit note titles because the server exposes this entry where it omits memory.
			changes: this.batches.flatMap((b) => b.changes.map(({ noteId, revision, action, created }) => ({ noteId, revision, action, created }))),
		});
	}

	private countsText = () => `${plural(this.batches.length, "batch", "batches")} committed, ${plural(this.notesChanged, "note")} changed`;
	private leasePost = <T>(action: string, body: unknown) => send<T>(this.options.server, "POST", `memory/dream/${encodeURIComponent(this.lease.id)}/${action}`, { body });
	private uiSafe = (fn: (ui: DreamUi) => void) => { try { if (this.options.ui) fn(this.options.ui); } catch { /* closed UI */ } };

	private finish(): void {
		this.endedAt = new Date().toISOString();
		this.uncertain = this.pending ? this.pending.body.changes.length : 0;
		this.discarded += this.staged.length - this.uncertain;
		this.staged = [];
		if (this.ending === "finished" && this.failedCommits) {
			this.reason = this.pending ? "finished with a commit whose outcome is unknown" : "finished after a failed commit";
		}
		const outcome = (this.outcome = outcomeOf(this.ending ?? "stopped", this.batches.length > 0, this.failedCommits > 0));
		this.released = this.leasePost("release", { outcome }).then(() => {}, () => {});
		this.uiSafe((ui) => ui.setStatus(undefined));
		const dropped = this.discarded ? `; discarded ${plural(this.discarded, "uncommitted change")}` : "";
		const unknown = this.pending ? `; the outcome of a commit of ${plural(this.uncertain, "change")} is unknown, so the server may have written it` : "";
		const text = outcome === "completed"
			? `pika memory: the dream finished: ${this.countsText()}${dropped}.`
			: `pika memory: the dream ${outcome === "failed" ? "failed" : "stopped"}, ${this.reason}: ${this.countsText()}${dropped}${unknown}.`;
		this.uiSafe((ui) => ui.notify(text, outcome === "failed" ? "warning" : "info"));
		try { this.options.onEnd(this); } catch { /* controller's own */ }
	}

	private observe(event: ChildEvent): void {
		if (this.ended) return;
		const hitTurnLimit = () => {
			if (this.turns < dreamLimits.abortTurns) return false;
			this.stop("limit", `reached its ${dreamLimits.abortTurns}-turn limit`);
			return true;
		};
		if (event.type === "turn_start") hitTurnLimit();
		else if (event.type === "usage") {
			const { usage } = event;
			for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) this.usage[k] += usage[k];
			this.tokens += budgetTokens(usage);
			this.context = contextTokens(usage);
			if (this.tokens > dreamLimits.maxTokens) this.stop("limit", `used more than ${dreamLimits.maxTokens} budget tokens`);
			else if (this.tokens >= dreamLimits.maxTokens * dreamLimits.wrapUpShare || this.context > dreamLimits.wrapUpContext) this.wrapUpDue = true;
		} else if (!event.failed) {
			this.turns++;
			if (event.toolCalls && !hitTurnLimit() && (this.wrapUpDue || this.turns >= dreamLimits.wrapUpTurns)) this.wrapUp();
		}
	}

	private wrapUp(): void {
		if (this.ended || this.steered) return;
		if (!this.child) { this.wrapUpDue = true; return; }
		this.steered = true;
		void this.child.steer(WRAP_UP).catch(() => {});
	}

	private async renew(): Promise<void> {
		if (this.ended) return;
		try {
			const answer = await this.leasePost<{ lease?: Lease }>("renew", {});
			if (answer.lease?.expiresAt) this.lease.expiresAt = answer.lease.expiresAt;
		} catch (error) {
			if (error instanceof MemoryServerError && error.status === 409) this.stop("stopped", "lost its lease");
		}
	}
}
