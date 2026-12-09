import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	type AgentHostContext,
	type ChildSessionHook,
	createAgentHostContext,
	type DaemonIngestStatus,
	type RuntimeSessionKind,
} from "../host-context.ts";
import { isAssistant, SessionCapture, type TimingEntryDraft } from "./capture.ts";
import { type ConfigResult, isExcluded, loadConfig } from "./config.ts";
import memoryExtension from "./memory/index.ts";
import { projectCommand, projectExtension } from "./project.ts";
import recallExtension from "./recall/index.ts";
import relayExtension from "./relay/index.ts";
import { type RepositoryInfo, resolveRepository } from "./repository.ts";
import { usageExtension } from "./usage.ts";
import { completeSubcommand, cwdOf, isChildLink, isRecord, SESSION_LINK_TYPE } from "./util.ts";

export { SESSION_LINK_TYPE };
export const SESSION_KIND_TYPE = "pi-extensions.session-kind";
export type { ChildSessionHook };

const USAGE = "Usage: /pika [status|project]";
const SUBCOMMANDS = ["status", "project"];
const CAPTURE_STATE_KEY = "pika.capture";

interface SharedCaptureState {
	members: Set<object>;
	hook?: ChildSessionHook;
	captures: Map<string, SessionCapture>;
	excluded: Set<string>;
}

const shared = (host: AgentHostContext): SharedCaptureState =>
	host.getOrCreateState<SharedCaptureState>(CAPTURE_STATE_KEY, () => ({
		members: new Set(),
		captures: new Map(),
		excluded: new Set(),
	}));

export function sessionKindOf(ctx?: ExtensionContext, host?: AgentHostContext): RuntimeSessionKind {
	const configured = host?.config.sessionKind;
	if (configured === "conversation" || configured === "agent" || configured === "bot") return configured;
	if (ctx) {
		const entries = ctx.sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type === "custom" && entry.customType === SESSION_KIND_TYPE) {
				const kind = (entry.data as { kind?: unknown } | undefined)?.kind;
				if (kind === "conversation" || kind === "agent" || kind === "bot") return kind;
			}
		}
	}
	return "agent";
}

function latestSnapshotHash(ctx: ExtensionContext): string | undefined {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.type === "compaction") break;
		if (entry.type === "custom" && entry.customType === "pi-extensions.context-snapshot") {
			const hash = (entry.data as { hash?: unknown } | undefined)?.hash;
			if (typeof hash === "string" && hash.length > 0) return hash;
		}
	}
	return undefined;
}

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return function pikaExtension(pi: ExtensionAPI): void {
		const capture = captureExtension(pi, host);
		projectExtension(pi, capture.refresh, host);
		relayExtension(pi, host);
		recallExtension(pi, host);
		memoryExtension(pi, host);
		usageExtension(pi);
	};
}

export default function pikaExtension(pi: ExtensionAPI): void {
	createModule(createAgentHostContext())(pi);
}

export interface Capture { refresh(ctx: ExtensionContext): Promise<void> }

/** Emits inline timing + context snapshots and notifies daemon-owned ingest over IPC; also propagated to child sessions. */
export function captureExtension(pi: ExtensionAPI, host: AgentHostContext = createAgentHostContext()): Capture {
	const self = {};
	let config: ConfigResult | undefined;
	let joined = false;
	let sessionId: string | undefined;
	let skipped: string | undefined;
	let excludedKeys: string[] = [];

	const guard = (fn: () => void) => {
		try { fn(); } catch { /* capture never disrupts agent turns */ }
	};
	const owned = (ctx: ExtensionContext): SessionCapture | undefined => {
		if (!joined) return undefined;
		const capture = shared(host).captures.get(ctx.sessionManager.getSessionId());
		return capture?.owner === self ? capture : undefined;
	};
	const withOwned = (ctx: ExtensionContext, fn: (capture: SessionCapture) => void) => guard(() => { const c = owned(ctx); if (c) fn(c); });
	const enabledConfig = () => (config?.enabled ? config.config : undefined);

	function enroll(): void {
		const state = shared(host);
		if (!joined) {
			joined = true;
			state.members.add(self);
			host.childSessionHooks.add((state.hook ??= { name: "pika", extensionFactory: (child) => { captureExtension(child, host); } }));
		}
	}

	function leave(): void {
		if (!joined) return;
		joined = false;
		const state = shared(host);
		state.members.delete(self);
		if (state.members.size > 0) return;
		if (state.hook) host.childSessionHooks.delete(state.hook);
	}

	function exclusion(ctx: ExtensionContext): string | undefined {
		const manager = ctx.sessionManager;
		const cwd = cwdOf(ctx);
		if (isExcluded(cwd, enabledConfig()?.exclude ?? [])) return `${cwd} is excluded`;
		const excluded = shared(host).excluded;
		const parent = manager.getHeader()?.parentSession;
		if (parent && excluded.has(parent)) return "its parent session is excluded";
		for (const entry of manager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== SESSION_LINK_TYPE) continue;
			const link = entry.data as { parentSessionId?: unknown; parentSessionFile?: unknown } | undefined;
			if ((typeof link?.parentSessionId === "string" && excluded.has(link.parentSessionId)) || (typeof link?.parentSessionFile === "string" && excluded.has(link.parentSessionFile))) {
				return "its parent session is excluded";
			}
		}
		return undefined;
	}

	function sessionMeta(ctx: ExtensionContext, repository: RepositoryInfo, isConv = sessionKindOf(ctx, host) === "conversation"): Record<string, unknown> {
		const manager = ctx.sessionManager;
		const parentSession = manager.getHeader()?.parentSession;
		return { sessionId: manager.getSessionId(), cwd: cwdOf(ctx), ...(parentSession ? { parentSession } : {}), ...(isConv ? { kind: "conversation" } : repository) };
	}

	function start(ctx: ExtensionContext): void {
		const manager = ctx.sessionManager;
		const id = manager.getSessionId();
		const file = manager.getSessionFile();
		if (!file) { skipped = "this session has no session file"; return; }
		const captures = shared(host).captures;
		const existing = captures.get(id);
		if (existing) { existing.owner = self; return; }
		const key = `session:${id}`;
		const capture = new SessionCapture(id, key, self, (snapshot) => pi.appendEntry("pi-extensions.context-snapshot", snapshot));
		capture.seedSnapshotHash(latestSnapshotHash(ctx));
		captures.set(id, capture);
		const isConv = sessionKindOf(ctx, host) === "conversation";
		const cwd = cwdOf(ctx);
		capture.opened = (isConv ? Promise.resolve<RepositoryInfo>({}) : resolveRepository(cwd))
			.then((repository) => {
				if (shared(host).captures.get(id) !== capture) return;
				host.daemon?.ingest?.openStream({
					sessionId: id,
					sessionFile: file,
					cwd,
					meta: sessionMeta(ctx, repository, isConv),
				});
			})
			.catch(() => undefined);
	}

	async function refresh(ctx: ExtensionContext): Promise<void> {
		const capture = owned(ctx);
		if (!capture) return;
		await capture.opened;
		const isConv = sessionKindOf(ctx, host) === "conversation";
		const repository = isConv ? {} : await resolveRepository(cwdOf(ctx));
		if (shared(host).captures.get(capture.sessionId) !== capture) return;
		host.daemon?.ingest?.setMeta({ sessionId: capture.sessionId, meta: sessionMeta(ctx, repository, isConv) });
	}

	function stampSessionKind(ctx: ExtensionContext): void {
		if (host.config.sessionKind !== "conversation" || isChildLink(ctx)) return;
		const stamped = ctx.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === SESSION_KIND_TYPE && (e.data as { kind?: unknown } | undefined)?.kind === "conversation");
		if (!stamped) pi.appendEntry(SESSION_KIND_TYPE, { kind: "conversation" });
	}

	function attach(ctx: ExtensionContext): void {
		config = loadConfig(host);
		if (!config.enabled) return;
		sessionId = ctx.sessionManager.getSessionId();
		skipped = exclusion(ctx);
		if (skipped) {
			const file = ctx.sessionManager.getSessionFile();
			excludedKeys = file ? [sessionId, file] : [sessionId];
			for (const key of excludedKeys) shared(host).excluded.add(key);
			return;
		}
		enroll();
		start(ctx);
	}

	const pokeStream = (capture: SessionCapture) => host.daemon?.ingest?.poke(capture.sessionId);

	pi.on("session_start", (_event, ctx) => {
		guard(() => { stampSessionKind(ctx); attach(ctx); });
	});
	pi.on("context_with_system", (event, ctx) => { withOwned(ctx, (c) => c.onContext(event.messages)); return undefined; });
	pi.on("before_provider_request", (_event, ctx) => { withOwned(ctx, (c) => c.onPayload()); return undefined; });
	pi.on("after_provider_response", (_event, ctx) => withOwned(ctx, (c) => c.onResponse()));
	// Hot path per streamed token: skip `guard` closure.
	pi.on("message_update", (event, ctx) => {
		try { owned(ctx)?.onUpdate(event.message, event.assistantMessageEvent.type); } catch { /* ignore */ }
	});
	pi.on("message_end", (event, ctx) => withOwned(ctx, (c) => { if (isAssistant(event.message)) c.onAssistant(event.message); pokeStream(c); }));

	const poke = (_event: unknown, ctx: ExtensionContext) => withOwned(ctx, (c) => pokeStream(c));
	const resetSnapshotAndPoke = (_event: unknown, ctx: ExtensionContext) => withOwned(ctx, (c) => { c.resetSnapshot(); pokeStream(c); });
	pi.on("turn_end", (event, ctx) => {
		let timingEntry: TimingEntryDraft | undefined;
		withOwned(ctx, (c) => { timingEntry = c.onTurnEnd(event); pokeStream(c); });
		return timingEntry ? { entries: [...event.entries, timingEntry] } : undefined;
	});
	pi.on("agent_end", (_event, ctx) => withOwned(ctx, (c) => { c.settle(); pokeStream(c); }));
	pi.on("session_compact", resetSnapshotAndPoke);
	pi.on("session_tree", resetSnapshotAndPoke);
	pi.on("session_info_changed", poke);

	pi.on("session_shutdown", async (_event, ctx) => {
		const opening = owned(ctx)?.opened;
		if (opening) await opening;
		guard(() => {
			for (const key of excludedKeys) shared(host).excluded.delete(key);
			excludedKeys = [];
			const capture = owned(ctx);
			if (!capture) return;
			shared(host).captures.delete(capture.sessionId);
			host.daemon?.ingest?.closeStream(capture.sessionId);
			capture.settle();
		});
		leave();
	});

	pi.events.on("herder:run", (payload) => guard(() => {
		if (!joined || !isRecord(payload)) return;
		const runId = typeof payload.runId === "string" ? payload.runId : "";
		const journalPath = typeof payload.journalPath === "string" ? payload.journalPath : "";
		if (!runId || !journalPath) return;
		const runDir = typeof payload.runDir === "string" ? payload.runDir : undefined;
		if (runDir && isExcluded(runDir, enabledConfig()?.exclude ?? [])) return;
		const goalPath = typeof payload.goalPath === "string" ? payload.goalPath : undefined;
		const planPath = typeof payload.planPath === "string" ? payload.planPath : undefined;
		const meta: Record<string, unknown> = {};
		if (typeof payload.repo === "string" && payload.repo) meta.repo = payload.repo;
		if (typeof payload.title === "string") meta.title = payload.title;
		host.daemon?.ingest?.herderRun({
			runId,
			journalPath,
			...(goalPath ? { goalPath } : {}),
			...(planPath ? { planPath } : {}),
			...(Object.keys(meta).length ? { meta } : {}),
		});
	}));

	pi.registerCommand("pika", {
		description: "Show pika upload status or configure repository project identity",
		getArgumentCompletions: (prefix) => completeSubcommand(SUBCOMMANDS, prefix),
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "pika", kind: "extension", extension: "pika" });
			const [command = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			if (command === "status" && !rest.length) {
				const ingestStatus = await host.daemon?.ingest?.status().catch(() => undefined);
				ctx.ui.notify(statusText(config ?? loadConfig(host), joined, sessionId, skipped, ingestStatus), "info");
			} else if (command === "project" && !rest.length) {
				await projectCommand(ctx, refresh, host);
			} else {
				ctx.ui.notify(USAGE, "error");
			}
		},
	});

	return { refresh };
}

const bytes = (v: number): string => (v < 1024 ? `${v} B` : v < 1024 * 1024 ? `${(v / 1024).toFixed(1)} KiB` : `${(v / 1024 / 1024).toFixed(1)} MiB`);

export function statusText(
	config: ConfigResult,
	joined: boolean,
	sessionId: string | undefined,
	skipped: string | undefined,
	ingestStatus?: DaemonIngestStatus,
): string {
	if (!config.enabled) return `pika is disabled: ${config.reason}.`;
	const lines = [
		`pika is enabled${joined ? "" : " (not started in this session)"}.`,
		`Server: ${ingestStatus?.serverUrl ?? config.config.serverUrl ?? "connected via pika-node"}`,
		`This session: ${skipped ? `not captured, ${skipped}` : sessionId ? `captured as session:${sessionId}` : "not started"}`,
	];
	if (ingestStatus) {
		lines.push(
			`Daemon ingest: ${ingestStatus.state} (${ingestStatus.trackedStreams} stream(s), ${bytes(ingestStatus.pendingBytes)} pending)`,
			`Last successful upload: ${ingestStatus.lastUploadedAt ? new Date(ingestStatus.lastUploadedAt).toISOString() : "never"}`,
			`Last error: ${ingestStatus.lastError ?? "none"}`,
		);
	}
	return lines.join("\n");
}
