import { afterEach, beforeEach, expect, vi } from "vitest";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { AgentHostContext } from "../../../../host-context.ts";
import { dreamSessionDir } from "../../../memory/dream/child.ts";
import { currentDream as rawCurrentDream, dreamRuntime } from "../../../memory/dream/index.ts";
import { type Batch, type ChildEvent, type DreamChild, dreamLimits, type DreamSession, type Grant, type Lease, type SpawnOptions, type Usage, WRAP_UP } from "../../../memory/dream/run.ts";
import { type Answer, FakePika, type Recorded, type Route } from "../../support/pika-server.ts";
import { RecordingUI } from "../../support/runtime.ts";
import { expectErr, expectHas, type Harness, type MemorySessionOptions, note, PROJECT, PROJECT_SCOPE, REPOSITORY, startSession, USER_SCOPE, Workspace } from "./runtime.ts";

let activeEnvHost: AgentHostContext | undefined;
export const currentDream = (host: AgentHostContext | undefined = activeEnvHost) => rawCurrentDream(host);
export { dreamLimits, dreamSessionDir, expectErr, expectHas, fauxAssistantMessage, fauxToolCall, note, PROJECT, PROJECT_SCOPE, RecordingUI, REPOSITORY, USER_SCOPE, WRAP_UP };
const [DEFAULT_LIMITS, DEFAULT_SPAWN] = [{ ...dreamLimits }, dreamRuntime.spawn];
export const MINUTE = 60_000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LEASE_ID = "lease-0001";
export const SAVE = { expectedRevision: 0, scope: "project", category: "project", title: "Pitfall", hook: "run npm ci first", body: "Tests need node_modules.", sources: [{ sessionId: "s-past-1", seq: 7 }] };
export const lsCall = () => fauxAssistantMessage([fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" });
const resetDreams = () => { Object.assign(dreamLimits, DEFAULT_LIMITS); dreamRuntime.spawn = DEFAULT_SPAWN; };
export const lease = (f: Partial<Lease> = {}): Lease => ({ id: LEASE_ID, scope: PROJECT_SCOPE, mode: "auto", deviceId: "laptop", sessionId: null, grantedAt: "2026-11-08T10:00:00Z", expiresAt: "2026-11-08T10:15:00Z", releasedAt: null, outcome: null, ...f });
export const dreamSession = (f: Partial<DreamSession> = {}): DreamSession => ({ id: "s-past-1", title: "Fix the flaky upload test", project: PROJECT, fromSeq: 3, toSeq: 41, lastAt: "2026-11-07T18:00:00Z", ...f });
export const batch = (f: Partial<Batch> = {}): Batch => ({
	id: "batch-0001", leaseId: LEASE_ID, scope: PROJECT_SCOPE, mode: "auto", at: "2026-11-08T10:05:00Z", deviceId: "laptop", sessionId: null, dreamSessionId: null,
	summary: null, sessions: [], changes: [{ noteId: "aaaaaaaaaaaa", revision: 1, action: "save", title: "Pitfall", created: true }], revertedAt: null, ...f,
});
interface ServeDreamOptions { grant?: Grant; lease?: Route; renew?: Route; commit?: Route; release?: Route }
export function serveDreams(pika: FakePika, options: ServeDreamOptions = {}): void {
	const grant = options.grant ?? { lease: lease(), sessions: [dreamSession()] };
	const id = grant.lease.id;
	pika.routes.set("POST memory/dream/lease", options.lease ?? ((r) => ({ body: { ...grant, lease: { ...grant.lease, mode: (r.body as { mode?: string }).mode ?? "auto" } } })));
	pika.routes.set(`POST memory/dream/${id}/renew`, options.renew ?? { body: { lease: { ...grant.lease, expiresAt: "2026-11-08T10:20:00Z" } } });
	pika.routes.set(`POST memory/dream/${id}/commit`, options.commit ?? { body: { batch: batch(), index: "# Project memory\n- Pitfall [aaaaaaaaaaaa]\n", indexBytes: 40, indexLines: 2 } });
	pika.routes.set(`POST memory/dream/${id}/release`, options.release ?? ((r) => ({ body: { lease: { ...grant.lease, releasedAt: "2026-11-08T10:30:00Z", outcome: (r.body as { outcome?: string }).outcome } } })));
}
export const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
export const emitInput = (h: Harness, text = "hello", source: "interactive" | "extension" = "interactive") => h.session.extensionRunner.emitInput(text, undefined, source);
export async function settle(check?: () => boolean, ms = check ? 5_000 : 150): Promise<boolean> {
	const deadline = performance.now() + ms;
	while (performance.now() < deadline) { if (check?.()) return true; await new Promise<void>((r) => setImmediate(r)); }
	return check?.() ?? true;
}
export async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> { if (!await settle(check, ms)) throw new Error(`timed out waiting for ${what}`); }
export async function advance(ms: number): Promise<void> { await vi.advanceTimersByTimeAsync(ms); await settle(); }

export interface SeenTurn { system: string; tools: string[]; model: string; userTexts: string[]; lastUser: string }
export const recordTurn = (seen: SeenTurn[], answer: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory => (ctx, _o, _s, model) => {
	const userTexts = ctx.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : m.content.map((p) => p.type === "text" ? p.text : "").join(""));
	seen.push({ system: getCurrentSystemPrompt(ctx.messages), tools: getCurrentTools(ctx.messages).map((t) => t.name).sort(), model: model.id, userTexts, lastUser: userTexts.at(-1) ?? "" });
	return answer();
};

export class FakeChild implements DreamChild {
	readonly sessionId = "dream-child-1"; readonly sessionFile = undefined; readonly model: string;
	readonly prompts: string[] = []; readonly steers: string[] = [];
	aborts = 0; shutdowns = 0; stop: { stopReason?: string; errorMessage?: string } = { stopReason: "stop" };
	private listeners = new Set<(e: ChildEvent) => void>(); private resolve?: () => void;
	constructor(readonly options: SpawnOptions) { this.model = `${options.model.provider}/${options.model.id}`; }
	subscribe(fn: (e: ChildEvent) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
	prompt(text: string) { this.prompts.push(text); return new Promise<void>((r) => { this.resolve = r; }); }
	async steer(text: string) { this.steers.push(text); }
	async abort() { this.aborts++; this.stop = { stopReason: "aborted" }; this.resolve?.(); }
	lastStop() { return this.stop; }
	async shutdown() { this.shutdowns++; }
	emit(e: ChildEvent): void { for (const fn of [...this.listeners]) fn(e); }
	turn(toolCalls = true): void { this.emit({ type: "turn_end", toolCalls }); }
	use(f: Partial<Usage>): void { this.emit({ type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...f } }); }
	finish(stop: { stopReason?: string; errorMessage?: string } = { stopReason: "stop" }): void { this.stop = stop; this.resolve?.(); }
	tool(name: string) { const t = this.options.customTools.find((c) => c.name === name); if (!t) throw new Error(`no tool ${name}`); return t; }
	async call(name: string, params: unknown): Promise<{ text: string; isError: boolean; details: unknown }> {
		const r = await this.tool(name).execute("call-1", params as never, undefined, undefined, undefined as never);
		return { text: r.content.map((p) => p.type === "text" ? p.text : "").join(""), isError: Boolean((r as { isError?: boolean }).isError), details: r.details };
	}
	save(extra: Record<string, unknown> = {}) { return this.call("dream_save", { ...SAVE, ...extra }); }
	forget(id: string, expectedRevision = 1, extra: Record<string, unknown> = {}) { return this.call("dream_forget", { id, expectedRevision, ...extra }); }
	commit(sessions: string[] = ["s-past-1"], extra: Record<string, unknown> = {}) { return this.call("dream_commit", { sessions, ...extra }); }
}
export function fakeSpawner(createChild: (o: SpawnOptions) => FakeChild = (o) => new FakeChild(o)) {
	const rec = { children: [] as FakeChild[], spawns: [] as SpawnOptions[] };
	dreamRuntime.spawn = async (o) => { rec.spawns.push(o); const c = createChild(o); rec.children.push(c); return c; };
	return rec;
}
type FakeSpawner = ReturnType<typeof fakeSpawner>;
interface DreamEnvOptions {
	memory?: Route; index?: string; routes?: ServeDreamOptions; spawner?: boolean | ((o: SpawnOptions) => FakeChild); session?: boolean | MemorySessionOptions; defaultUi?: boolean;
	beforeEach?: (e: DreamEnv) => void | Promise<void>; beforeTeardown?: (e: DreamEnv) => void | Promise<void>; afterTeardown?: (e: DreamEnv) => void | Promise<void>;
}
interface DreamEnv {
	readonly workspace: Workspace; readonly pika: FakePika; readonly ui: RecordingUI; readonly spawner: FakeSpawner; readonly h: Harness;
	readonly lastNote: { message: string; type?: string } | undefined; readonly lastMsg: string | undefined;
	start(options?: MemorySessionOptions): Promise<Harness>; addServer(server: FakePika): FakePika;
	cmd(sub: string, h?: Harness): Promise<void>; serve(options?: ServeDreamOptions): void;
	dream(): ReturnType<typeof currentDream>;
	leases(): Recorded[]; commits(leaseId?: string): Recorded[]; renewals(): Recorded[]; releases(): string[];
	waitLease(count?: number): Promise<Recorded[]>; released(count?: number, ms?: number): Promise<string[]>; done(count?: number, ms?: number): Promise<string[]>;
	finish(child: FakeChild, stop?: { stopReason?: string; errorMessage?: string }): Promise<string[]>;
	realDream(responses: (ReturnType<typeof fauxAssistantMessage> | FauxResponseFactory)[], h?: Harness): Promise<string[]>;
}
const envSpawners = new WeakMap<DreamEnv, () => FakeSpawner | undefined>();

export function useDreamEnv(options: DreamEnvOptions = {}): DreamEnv {
	let workspace!: Workspace; let pika!: FakePika; let ui!: RecordingUI; let spawner: FakeSpawner | undefined; let defaultHarness: Harness | undefined;
	const open: Harness[] = []; const extraServers: FakePika[] = [];
	const rels = () => pika.requestsTo(`memory/dream/${LEASE_ID}/release`).map((r) => (r.body as { outcome: string }).outcome);
	const env: DreamEnv = {
		get workspace() { return workspace; }, get pika() { return pika; }, get ui() { return ui; },
		get spawner() { if (!spawner) throw new Error("spawner: true required"); return spawner; },
		get h() { if (!defaultHarness) throw new Error("session: true required"); return defaultHarness; },
		get lastNote() { return ui.notes.at(-1); }, get lastMsg() { return ui.notes.at(-1)?.message; },
		async start(opts = {}) { const h = await startSession({ workspace, ...(options.defaultUi === false ? {} : { ui: ui.context() }), ...opts }); open.push(h); return h; },
		addServer(s) { extraServers.push(s); return s; },
		cmd: (sub, h = env.h) => h.session.prompt(`/memory ${sub}`), serve: (o = {}) => serveDreams(pika, o),
		dream: () => currentDream(workspace.host),
		leases: () => pika.requestsTo("memory/dream/lease"), commits: (id = LEASE_ID) => pika.requestsTo(`memory/dream/${id}/commit`), renewals: () => pika.requestsTo(`memory/dream/${LEASE_ID}/renew`), releases: rels,
		async waitLease(count = 1) { await until(() => env.leases().length === count, "lease request"); return env.leases(); },
		async released(count = 1, ms = 5_000) { await until(() => rels().length === count, "the release", ms); return rels(); },
		async done(count = 1, ms = 10_000) { const r = await env.released(count, ms); await currentDream(workspace.host)?.done; return r; },
		finish: (child, stop) => { child.finish(stop); return env.released(); },
		async realDream(responses, h = env.h) { h.faux.appendResponses(responses); await env.cmd("dream", h); return env.done(); },
	};
	envSpawners.set(env, () => spawner);
	beforeEach(async () => {
		workspace = await Workspace.create(); pika = await new FakePika().start();
		activeEnvHost = workspace.host;
		pika.routes.set("GET memory", options.memory ?? { body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes: [], index: options.index ?? "", tiers: true } });
		serveDreams(pika, options.routes);
		workspace.enable({ pika });
		resetDreams();
		spawner = typeof options.spawner === "function" ? fakeSpawner(options.spawner) : options.spawner ? fakeSpawner() : undefined;
		ui = new RecordingUI(); defaultHarness = undefined;
		await options.beforeEach?.(env);
		if (options.session) defaultHarness = await env.start(options.session === true ? {} : options.session);
	});
	afterEach(async () => {
		vi.useRealTimers(); await options.beforeTeardown?.(env);
		currentDream(workspace.host)?.stop("stopped", "the test ended"); await currentDream(workspace.host)?.done;
		for (const h of open.splice(0)) await h.shutdown();
		defaultHarness = undefined; spawner = undefined; activeEnvHost = undefined; resetDreams();
		for (const s of [pika, ...extraServers.splice(0)]) await s.stop();
		await options.afterTeardown?.(env); await workspace.cleanup();
	});
	return env;
}

export async function dream(target: DreamEnv | Harness, options: { session?: Harness; spawner?: FakeSpawner; createChild?: (o: SpawnOptions) => FakeChild; pika?: FakePika; memory?: Route; routes?: ServeDreamOptions; answers?: readonly Answer[] } = {}): Promise<FakeChild> {
	const env = envSpawners.has(target as DreamEnv) ? (target as DreamEnv) : undefined;
	const h = options.session ?? (env ? env.h : target as Harness);
	const pika = options.pika ?? env?.pika;
	if (options.memory !== undefined) pika!.routes.set("GET memory", options.memory);
	if (options.routes || options.answers) { let n = 0; const a = options.answers; serveDreams(pika!, { ...options.routes, ...(a ? { commit: () => a[Math.min(n++, a.length - 1)]! } : {}) }); }
	const spawner = options.spawner ?? (options.createChild ? fakeSpawner(options.createChild) : (env ? envSpawners.get(env)?.() : undefined) ?? fakeSpawner());
	const before = spawner.children.length;
	await h.session.prompt("/memory dream");
	await until(() => spawner.children.length > before && spawner.children.at(-1)?.prompts.length === 1, "the kickoff");
	return spawner.children.at(-1)!;
}
export async function runDreamCalls(env: DreamEnv, calls: ReturnType<typeof fauxToolCall>[]): Promise<Record<string, { text: string; isError: boolean; details: unknown }>> {
	const h = await env.start();
	const results: Record<string, { text: string; isError: boolean; details: unknown }> = {};
	await env.realDream([fauxAssistantMessage(calls, { stopReason: "toolUse" }), ({ messages }) => {
		for (const m of messages) if (m.role === "toolResult") results[m.toolCallId] = { text: m.content.map((p) => p.type === "text" ? p.text : "").join(""), isError: m.isError, details: m.details };
		return fauxAssistantMessage("Nothing to keep.");
	}], h);
	expect(Object.keys(results).sort()).toEqual(calls.map((c) => c.id).sort());
	return results;
}
