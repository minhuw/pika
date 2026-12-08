import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseMagpieGatewayOrigin } from "./gateway-url.ts";
import type { MagpieModel } from "./model-aliases.ts";
import { isMagpieQuotaError, type MagpieConnection, queryMagpieQuotaWait } from "./quota.ts";

const ENTRY = "magpie-auto-continue";
const STATUS = "magpie-quota";
const GRACE_MS = 30_000;
const COMMAND = "/magpie-auto-continue";
const CONTINUE_PROMPT =
	"The retry time reported by Magpie's quota data has arrived. Continue the previously interrupted task from the existing conversation. Check completed tool results before repeating any action. If the task is already finished, report that instead.";

type Wait = { model: string; api: string; target: string; origin: string; retryAt: number; failedAt: number };
type Snapshot = { version: 1; enabled: boolean; wait?: Wait };
type RuntimeState = { ctx: ExtensionContext; enabled: boolean; epoch: number; uiDepth: number; closed: boolean; resuming: boolean };
type RuntimeWait = Partial<{ wait: Wait; candidate: Wait; authTag: string; last: AssistantMessage; reason: string }>;
type RuntimeHandles = Partial<{ phase: "checking" | "waiting" | "paused"; lookup: AbortController; timer: ReturnType<typeof setTimeout> }>;
type Runtime = RuntimeState & RuntimeWait & RuntimeHandles;

const eligible = (ctx: ExtensionContext) =>
	(ctx.mode === "tui" || ctx.mode === "rpc") &&
	!ctx.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === "pi-extensions.session-link");
const target = (m: MagpieModel) => m.magpieAliasTarget ?? m.id;
const matches = (ctx: ExtensionContext, w: Wait) =>
	ctx.model?.provider === "magpie" && ctx.model.id === w.model && ctx.model.api === w.api && target(ctx.model) === w.target;
function matchesWait(ctx: ExtensionContext, w: Wait): boolean {
	const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
	const last = entry?.type === "message" ? (entry.message as AssistantMessage) : undefined;
	return (
		matches(ctx, w) && last?.provider === "magpie" && last.model === w.model && last.timestamp === w.failedAt && last.stopReason === "error"
	);
}
function restore(ctx: ExtensionContext): Snapshot {
	const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === ENTRY);
	const data = entry?.type === "custom" ? (entry.data as Partial<Snapshot> | undefined) : undefined;
	if (data?.version !== 1 || typeof data.enabled !== "boolean") return { version: 1, enabled: true };
	const w = data.wait;
	const ok =
		w &&
		[w.model, w.api, w.target, w.origin].every((v) => typeof v === "string" && v.length > 0) &&
		Number.isFinite(w.retryAt) &&
		Number.isFinite(w.failedAt);
	return { version: 1, enabled: data.enabled, ...(ok ? { wait: w } : {}) };
}
function remaining(ms: number): string {
	const m = Math.max(1, Math.ceil(ms / 60_000));
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
const when = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const authTag = (c: MagpieConnection) => createHash("sha256").update(c.origin).update("\0").update(c.apiKey).digest("hex");

function quotaRequest(sessionId: string, model: MagpieModel, msg: AssistantMessage) {
	const physical = target(model);
	const canonical = model.magpieRoute?.canonicalId ?? physical;
	const direct = !(model.magpieRoute?.group || /^(?:auto|group)\//.test(canonical)) && canonical.includes("/");
	const base = { sessionId, modelIds: [...new Set([model.id, physical, canonical])], startedAt: msg.timestamp };
	return { physical, req: { ...base, ...(direct ? { directModel: canonical } : {}), errorMessage: msg.errorMessage ?? "" } };
}
async function connection(ctx: ExtensionContext): Promise<MagpieConnection> {
	if (ctx.model?.provider !== "magpie") throw new Error("Select the original Magpie model before resuming.");
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model).catch(() => undefined);
	if (!auth?.ok || !auth.apiKey) throw new Error("Magpie credentials are unavailable; check /login magpie.");
	const parsed = parseMagpieGatewayOrigin(auth.baseUrl ?? ctx.model.baseUrl, { allowV1: true });
	if (!parsed.ok) throw new Error("Magpie gateway configuration is invalid; check /login magpie.");
	return { origin: parsed.origin, apiKey: auth.apiKey };
}
function statusText(r: Runtime): string | undefined {
	if (r.phase === "checking") return "quota · checking reset time";
	if (r.phase === "paused") return `quota paused · ${r.reason ?? "resume manually"}`;
	if (r.phase !== "waiting" || !r.wait) return undefined;
	const left = Date.now() < r.wait.retryAt ? `retry in ${remaining(r.wait.retryAt - Date.now())}` : "waiting for idle";
	return `quota awaiting · ${left} · ${when(r.wait.retryAt)}`;
}

/** A quota wait belongs to one interactive session and one failed model call. */
export function registerMagpieAutoContinue(pi: ExtensionAPI): void {
	const runtimes = new Map<string, Runtime>();
	const isBusy = (r: Runtime) => !r.ctx.isIdle() || r.ctx.hasPendingMessages() || r.uiDepth > 0;
	const stale = (r: Runtime, epoch: number, signal?: AbortSignal) => Boolean(signal?.aborted || r.epoch !== epoch || r.closed);
	const get = (ctx: ExtensionContext) => {
		const r = runtimes.get(ctx.sessionManager.getSessionId());
		if (r) r.ctx = ctx;
		return r;
	};
	const onRuntime = (fn: (r: Runtime, ctx: ExtensionContext) => void) => (_e: unknown, ctx: ExtensionContext) => {
		const r = get(ctx);
		if (r) fn(r, ctx);
	};
	const persist = (r: Runtime) =>
		pi.appendEntry<Snapshot>(ENTRY, { version: 1, enabled: r.enabled, ...(r.wait ? { wait: { ...r.wait } } : {}) });
	const status = (r: Runtime) => r.ctx.ui.setStatus(STATUS, statusText(r));
	const commit = (r: Runtime, save = true) => {
		if (save) persist(r);
		status(r);
	};
	const invalidate = (r: Runtime) => {
		r.epoch++;
		r.lookup?.abort();
		if (r.timer) clearTimeout(r.timer);
		Object.assign(r, { lookup: undefined, timer: undefined, resuming: false });
	};
	const clear = (r: Runtime, save = true, resetLast = false) => {
		const hadState = Boolean(r.wait || r.candidate || r.phase);
		invalidate(r);
		Object.assign(r, { wait: undefined, candidate: undefined, authTag: undefined, reason: undefined, phase: undefined });
		if (resetLast) r.last = undefined;
		commit(r, save && hadState);
	};
	const pause = (r: Runtime, reason: string) => {
		invalidate(r);
		Object.assign(r, { candidate: undefined, phase: "paused", reason });
		commit(r);
	};
	const activateWait = (r: Runtime, patch?: Partial<Runtime>) => {
		Object.assign(r, { candidate: undefined, phase: "waiting", reason: undefined, ...patch });
		commit(r);
		arm(r);
	};
	const resolveConn = async (r: Runtime, epoch: number): Promise<MagpieConnection | undefined> => {
		try {
			return await connection(r.ctx);
		} catch {
			if (!stale(r, epoch)) pause(r, "check /login magpie, then resume");
			return undefined;
		}
	};
	function ensure(ctx: ExtensionContext): Runtime | undefined {
		if (!eligible(ctx)) return undefined;
		const known = get(ctx);
		if (known && !known.closed) return known;
		const saved = restore(ctx);
		const r: Runtime = { ctx, enabled: saved.enabled, epoch: 0, uiDepth: 0, closed: false, resuming: false };
		if (saved.enabled && saved.wait && matchesWait(ctx, saved.wait))
			Object.assign(r, { wait: saved.wait, phase: "paused", reason: `${COMMAND} resume` });
		runtimes.set(ctx.sessionManager.getSessionId(), r);
		status(r);
		return r;
	}
	function arm(r: Runtime): void {
		if (r.timer) clearTimeout(r.timer);
		r.timer = undefined;
		if (r.closed || r.phase !== "waiting" || !r.wait || r.resuming) return;
		const delay = Math.min(30_000, Math.max(isBusy(r) ? 1000 : 1, r.wait.retryAt - Date.now()));
		r.timer = setTimeout(() => {
			r.timer = undefined;
			void tick(r).catch(() => {
				if (r.closed) return;
				pause(r, "continuation failed; resume manually");
				r.ctx.ui.notify("Magpie auto-continue paused because continuation failed.", "error");
			});
		}, delay);
		r.timer.unref?.();
	}
	async function tick(r: Runtime): Promise<void> {
		const wait = r.wait;
		if (r.closed || r.phase !== "waiting" || !wait) return;
		if (!matchesWait(r.ctx, wait)) return clear(r);
		status(r);
		if (Date.now() < wait.retryAt || isBusy(r)) return arm(r);
		r.resuming = true;
		const epoch = r.epoch;
		const config = await resolveConn(r, epoch);
		if (!config || stale(r, epoch)) return;
		r.resuming = false;
		if (config.origin !== wait.origin || authTag(config) !== r.authTag) return pause(r, "gateway or credentials changed; resume manually");
		if (!matchesWait(r.ctx, wait)) return clear(r);
		if (isBusy(r)) return arm(r);
		clear(r);
		const message = { customType: ENTRY, content: CONTINUE_PROMPT, display: true, details: { kind: "continue", retryAt: wait.retryAt } };
		pi.sendMessage(message, { triggerTurn: true });
	}
	async function inspectFailure(r: Runtime, msg: AssistantMessage): Promise<void> {
		const model = r.ctx.model as MagpieModel | undefined;
		if (!r.enabled || r.closed || !model || (r.candidate && matches(r.ctx, r.candidate) && r.candidate.retryAt > Date.now())) return;
		invalidate(r);
		const epoch = r.epoch;
		const controller = (r.lookup = new AbortController());
		const signal = AbortSignal.any([controller.signal, ...(r.ctx.signal ? [r.ctx.signal] : [])]);
		r.phase = "checking";
		status(r);
		try {
			const config = await connection(r.ctx);
			if (stale(r, epoch, signal)) return;
			const { physical, req } = quotaRequest(r.ctx.sessionManager.getSessionId(), model, msg);
			const obs = await queryMagpieQuotaWait(config, req, signal);
			if (stale(r, epoch, signal)) return;
			if (obs) {
				const base = { model: model.id, api: model.api, target: physical, origin: config.origin };
				const candidate = { ...base, retryAt: obs.dueAt + GRACE_MS, failedAt: msg.timestamp };
				Object.assign(r, { candidate, authTag: authTag(config), reason: undefined });
			} else r.reason = "reset time unavailable";
		} catch (error) {
			if (stale(r, epoch, signal)) return;
			r.reason = error instanceof Error && /^Magpie (?:quotas|route) /.test(error.message) ? error.message : "quota lookup failed";
		} finally {
			if (r.epoch === epoch) r.lookup = undefined;
		}
	}
	const close = (id: string, r: Runtime, save: boolean) => {
		r.closed = true;
		runtimes.delete(id);
		clear(r, save);
	};
	const clearSession = onRuntime((r) => clear(r));
	const leave = onRuntime((r, ctx) => close(ctx.sessionManager.getSessionId(), r, true));
	const bumpUi = (delta: number) =>
		onRuntime((r) => {
			r.uiDepth = Math.max(0, r.uiDepth + delta);
			if (delta < 0) arm(r);
		});

	pi.on("session_start", (_e, ctx) => {
		const [id, canTrack] = [ctx.sessionManager.getSessionId(), eligible(ctx)];
		for (const [otherId, prior] of [...runtimes]) if (otherId !== id || !canTrack) close(otherId, prior, false);
		ensure(ctx);
	});
	pi.on("before_agent_start", (_e, ctx) => {
		const r = ensure(ctx);
		if (r) clear(r, true, true);
	});
	pi.on("message_end", async (event, ctx) => {
		const r = get(ctx);
		if (!r || r.closed || event.message.role !== "assistant") return;
		const m = (r.last = event.message);
		const isQuota =
			m.stopReason === "error" &&
			m.provider === "magpie" &&
			ctx.model?.provider === "magpie" &&
			m.model === ctx.model.id &&
			isMagpieQuotaError(m.errorMessage ?? "");
		if (!isQuota) return clear(r);
		await inspectFailure(r, m);
	});
	pi.on("agent_settled", (event, ctx) => {
		const r = get(ctx);
		if (!r || r.closed) return;
		if (event.aborted || r.last?.stopReason !== "error" || !r.enabled) return clear(r);
		if (r.candidate && matches(ctx, r.candidate)) {
			activateWait(r, { wait: { ...r.candidate, failedAt: r.last.timestamp } });
			ctx.ui.notify(`Magpie quota wait: retry at ${when(r.wait!.retryAt)}. ${COMMAND} cancel stops this wait.`, "info");
		} else if (r.reason) {
			pause(r, r.reason);
			ctx.ui.notify(`Magpie auto-continue paused: ${r.reason}. No retry time was guessed.`, "warning");
		} else clear(r);
	});
	pi.on("input", clearSession);
	pi.on("model_select", clearSession);
	pi.on("session_compact", clearSession);
	pi.on("session_before_switch", leave);
	pi.on("session_before_fork", leave);
	pi.on("ui_prompt_start", bumpUi(1));
	pi.on("ui_prompt_end", bumpUi(-1));
	const onTree = onRuntime((r, ctx) => {
		clear(r, false);
		r.enabled = restore(ctx).enabled;
		persist(r);
	});
	const onShutdown = onRuntime((r, ctx) => {
		invalidate(r);
		r.closed = true;
		runtimes.delete(ctx.sessionManager.getSessionId());
		if (r.wait) persist(r);
		ctx.ui.setStatus(STATUS, undefined);
	});
	pi.on("session_tree", onTree);
	pi.on("session_shutdown", onShutdown);
	const handleCommand = async (args: string, ctx: ExtensionContext) => {
		pi.appendEntry("pi-extensions.command", { command: "magpie-auto-continue", kind: "extension", extension: "magpie-provider" });
		const r = ensure(ctx);
		if (!r) return ctx.ui.notify("Magpie auto-continue requires a top-level TUI or RPC session.", "warning");
		const action = args.trim().toLowerCase() || "status";
		if (action === "status") {
			const msg = !r.enabled
				? "Magpie auto-continue is off for this session."
				: r.wait
					? `Magpie auto-continue ${r.phase}: retry at ${when(r.wait.retryAt)}. ${r.reason ?? ""}`.trim()
					: r.reason
						? `Magpie auto-continue paused: ${r.reason}.`
						: "Magpie auto-continue is on; no quota wait is pending.";
			return ctx.ui.notify(msg, "info");
		}
		if (action === "off" || action === "on" || action === "cancel") {
			clear(r, false);
			if (action !== "cancel") r.enabled = action === "on";
			persist(r);
			const msg = action === "cancel" ? "Magpie quota wait cancelled." : `Magpie auto-continue is ${action} for this session.`;
			return ctx.ui.notify(msg, "info");
		}
		if (action !== "resume") return ctx.ui.notify(`Usage: ${COMMAND} [status|on|off|cancel|resume]`, "warning");
		const wait = r.wait;
		if (!r.enabled || !wait || !matchesWait(ctx, wait))
			return ctx.ui.notify("No matching quota wait to resume. Send a message to retry the task.", "warning");
		const epoch = r.epoch;
		const config = await resolveConn(r, epoch);
		if (!config || stale(r, epoch) || !matchesWait(ctx, wait)) return;
		if (config.origin !== wait.origin) return pause(r, "gateway changed; send a message to retry");
		activateWait(r, { authTag: authTag(config) });
	};
	const description = "Show, disable, cancel, or resume Magpie quota waits";
	pi.registerCommand("magpie-auto-continue", { description, handler: handleCommand });
}
