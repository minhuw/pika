import { join } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import {
	type ChildSessionHook, getHostConfig, getOrCreateChildSessionHooks, getOrCreateProcessSingleton, RUNTIME_REGISTRY_KEYS, type RuntimeSessionKind,
} from "../runtime-registry.ts";
import { boardExtension } from "./board.ts";
import { isAssistant, SessionCapture, type TimingEntryDraft } from "./capture.ts";
import { type ConfigResult, isExcluded, loadConfig } from "./config.ts";
import { publishCredentials } from "./credentials.ts";
import memoryExtension from "./memory/index.ts";
import { projectCommand, projectExtension } from "./project.ts";
import recallExtension from "./recall/index.ts";
import relayExtension from "./relay/index.ts";
import { type RepositoryInfo, resolveRepository } from "./repository.ts";
import { acquireUploader, currentUploader, releaseUploader, type Uploader, type UploaderOptions } from "./uploader.ts";
import { usageExtension } from "./usage.ts";
import { completeSubcommand, cwdOf, errorText, isChildLink, SESSION_LINK_TYPE } from "./util.ts";

export const CHILD_SESSION_HOOKS = RUNTIME_REGISTRY_KEYS.childSessionHooks;
export { SESSION_LINK_TYPE };
export const SESSION_KIND_TYPE = "pi-extensions.session-kind";
export type { ChildSessionHook };

const SHUTDOWN_FLUSH_MS = 2_000;
const USAGE = "Usage: /pika [status|login [url]|logout|project]";
const SUBCOMMANDS = ["status", "login", "logout", "project"];
const SHARED = Symbol.for("pi-extensions.pika");

interface Shared {
	members: Map<object, () => void>;
	detached: Map<object, () => void>;
	hook?: ChildSessionHook;
	captures: Map<string, SessionCapture>;
	excluded: Set<string>;
	open: Set<object>;
}

const shared = (): Shared =>
	getOrCreateProcessSingleton<Shared>(SHARED, () => ({
		members: new Map(), detached: new Map(), captures: new Map(), excluded: new Set(), open: new Set(),
	}));
const hooks = (): Set<ChildSessionHook> => getOrCreateChildSessionHooks();
const modelInfo = (ctx: ExtensionContext) => (ctx.model ? { provider: ctx.model.provider, api: ctx.model.api, model: ctx.model.id } : {});

export function sessionKindOf(ctx?: ExtensionContext): RuntimeSessionKind {
	const configured = getHostConfig()?.sessionKind;
	if (configured === "conversation" || configured === "agent") return configured;
	if (ctx) {
		const entries = ctx.sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type === "custom" && entry.customType === SESSION_KIND_TYPE) {
				const kind = (entry.data as { kind?: unknown } | undefined)?.kind;
				if (kind === "conversation" || kind === "agent") return kind;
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

export default function pikaExtension(pi: ExtensionAPI): void {
	boardExtension(pi, { captured: (id) => shared().captures.has(id), noteError: (message) => currentUploader()?.noteError(message) });
	const capture = captureExtension(pi);
	projectExtension(pi, capture.refresh);
	relayExtension(pi);
	recallExtension(pi);
	memoryExtension(pi);
	usageExtension(pi);
}

export interface Capture { refresh(ctx: ExtensionContext): Promise<void> }

/** Uploads every session entry and model request; the only part child sessions get through the hook. */
export function captureExtension(pi: ExtensionAPI): Capture {
	const self = {};
	let config: ConfigResult | undefined;
	let joined = false;
	let sessionId: string | undefined;
	let skipped: string | undefined;
	let excludedKeys: string[] = [];
	let attachedCtx: ExtensionContext | undefined;
	let ended = false;

	const guard = (fn: () => void) => { try { fn(); } catch (error) { currentUploader()?.noteError(`capture: ${errorText(error)}`); } };
	const owned = (ctx: ExtensionContext): SessionCapture | undefined => {
		if (!joined) return undefined;
		const capture = shared().captures.get(ctx.sessionManager.getSessionId());
		return capture?.owner === self ? capture : undefined;
	};
	const withOwned = (ctx: ExtensionContext, fn: (capture: SessionCapture) => void) => guard(() => { const c = owned(ctx); if (c) fn(c); });
	const enabledConfig = () => (config?.enabled ? config.config : undefined);
	const uploaderOptions = (): UploaderOptions => {
		const { url, token, spoolDir } = enabledConfig()!;
		return { url, token, dir: spoolDir ?? join(getAgentDir(), "pika"), piVersion: VERSION };
	};

	function enroll(): Uploader {
		const state = shared();
		const uploader = acquireUploader(uploaderOptions());
		if (!joined) {
			joined = true;
			state.members.set(self, detach);
			hooks().add((state.hook ??= { name: "pika", extensionFactory: (child) => { captureExtension(child); } }));
		}
		return uploader;
	}

	async function leave(): Promise<void> {
		if (!joined) return;
		joined = false;
		const state = shared();
		state.members.delete(self);
		if (state.members.size > 0) return;
		if (state.hook) hooks().delete(state.hook);
		const uploader = currentUploader();
		if (!uploader) return;
		await uploader.drain(SHUTDOWN_FLUSH_MS);
		if (shared().members.size === 0) await releaseUploader(uploader);
	}

	function detach(): void {
		joined = false;
		sessionId = skipped = undefined;
		const ctx = attachedCtx;
		if (ctx) shared().detached.set(self, () => guard(() => attach(ctx)));
	}

	async function stopProcess(): Promise<void> {
		const state = shared();
		for (const stop of state.members.values()) stop();
		state.members.clear();
		const openings = [...state.captures.values()].map((c) => c.opened).filter((p): p is Promise<void> => Boolean(p));
		for (const c of state.captures.values()) c.settle();
		state.captures.clear();
		if (state.hook) hooks().delete(state.hook);
		if (openings.length) await Promise.allSettled(openings);
		const uploader = currentUploader();
		if (uploader) await releaseUploader(uploader);
	}

	function exclusion(ctx: ExtensionContext): string | undefined {
		const manager = ctx.sessionManager;
		const cwd = cwdOf(ctx);
		if (isExcluded(cwd, enabledConfig()?.exclude ?? [])) return `${cwd} is excluded`;
		const excluded = shared().excluded;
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

	function sessionMeta(ctx: ExtensionContext, repository: RepositoryInfo, isConv = sessionKindOf(ctx) === "conversation"): Record<string, unknown> {
		const manager = ctx.sessionManager;
		const parentSession = manager.getHeader()?.parentSession;
		return { sessionId: manager.getSessionId(), cwd: cwdOf(ctx), ...(parentSession ? { parentSession } : {}), ...(isConv ? { kind: "conversation" } : repository) };
	}

	function start(ctx: ExtensionContext): void {
		const manager = ctx.sessionManager;
		const id = manager.getSessionId();
		const file = manager.getSessionFile();
		if (!file) { skipped = "this session has no session file"; return; }
		const captures = shared().captures;
		const existing = captures.get(id);
		if (existing) { existing.owner = self; return; }
		const key = `session:${id}`;
		const capture = new SessionCapture(id, key, currentUploader, self, (snapshot) => pi.appendEntry("pi-extensions.context-snapshot", snapshot));
		capture.seedSnapshotHash(latestSnapshotHash(ctx));
		captures.set(id, capture);
		const isConv = sessionKindOf(ctx) === "conversation";
		capture.opened = (isConv ? Promise.resolve<RepositoryInfo>({}) : resolveRepository(cwdOf(ctx)))
			.then((repository) => {
				if (shared().captures.get(id) !== capture) return;
				void currentUploader()?.openStream({ key, kind: "session", path: file, meta: sessionMeta(ctx, repository, isConv) });
			})
			.catch((error: unknown) => currentUploader()?.noteError(`capture: ${errorText(error)}`));
	}

	async function refresh(ctx: ExtensionContext): Promise<void> {
		const capture = owned(ctx);
		if (!capture) return;
		await capture.opened;
		const isConv = sessionKindOf(ctx) === "conversation";
		const repository = isConv ? {} : await resolveRepository(cwdOf(ctx));
		if (shared().captures.get(capture.sessionId) !== capture) return;
		await currentUploader()?.setMeta(capture.key, sessionMeta(ctx, repository, isConv));
	}

	function stampSessionKind(ctx: ExtensionContext): void {
		if (getHostConfig()?.sessionKind !== "conversation" || isChildLink(ctx)) return;
		const stamped = ctx.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === SESSION_KIND_TYPE && (e.data as { kind?: unknown } | undefined)?.kind === "conversation");
		if (!stamped) pi.appendEntry(SESSION_KIND_TYPE, { kind: "conversation" });
	}

	function attach(ctx: ExtensionContext): void {
		config = loadConfig(getAgentDir());
		publishCredentials(config);
		if (!config.enabled) return;
		attachedCtx = ctx;
		shared().detached.delete(self);
		sessionId = ctx.sessionManager.getSessionId();
		skipped = exclusion(ctx);
		if (skipped) {
			const file = ctx.sessionManager.getSessionFile();
			excludedKeys = file ? [sessionId, file] : [sessionId];
			for (const key of excludedKeys) shared().excluded.add(key);
			return;
		}
		enroll();
		start(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		ended = false;
		shared().open.add(self);
		guard(() => { stampSessionKind(ctx); attach(ctx); });
	});
	pi.on("context_with_system", (event, ctx) => { withOwned(ctx, (c) => c.onContext(event.messages, modelInfo(ctx))); return undefined; });
	pi.on("before_provider_request", (event, ctx) => { withOwned(ctx, (c) => c.onPayload(event.payload, modelInfo(ctx))); return undefined; });
	pi.on("after_provider_response", (_event, ctx) => withOwned(ctx, (c) => c.onResponse()));
	// Hot path per streamed token: skip `guard` closure.
	pi.on("message_update", (event, ctx) => {
		try { owned(ctx)?.onUpdate(event.message, event.assistantMessageEvent.type); } catch (e) { currentUploader()?.noteError(`capture: ${errorText(e)}`); }
	});
	pi.on("message_start", (event, ctx) => withOwned(ctx, (c) => { if (isAssistant(event.message)) c.onAssistantStart(event.message); }));
	pi.on("message_end", (event, ctx) => withOwned(ctx, (c) => { if (isAssistant(event.message)) c.onAssistant(event.message); currentUploader()?.poke(); }));

	const poke = (_event: unknown, ctx: ExtensionContext) => withOwned(ctx, () => currentUploader()?.poke());
	const resetSnapshotAndPoke = (_event: unknown, ctx: ExtensionContext) => withOwned(ctx, (c) => { c.resetSnapshot(); currentUploader()?.poke(); });
	pi.on("turn_end", (event, ctx) => {
		let timingEntry: TimingEntryDraft | undefined;
		withOwned(ctx, (c) => { timingEntry = c.onTurnEnd(event); currentUploader()?.poke(); });
		return timingEntry ? { entries: [...event.entries, timingEntry] } : undefined;
	});
	pi.on("agent_end", (_event, ctx) => withOwned(ctx, (c) => { c.settle(); currentUploader()?.poke(); }));
	pi.on("session_compact", resetSnapshotAndPoke);
	pi.on("session_tree", resetSnapshotAndPoke);
	pi.on("session_info_changed", poke);

	pi.on("session_shutdown", async (_event, ctx) => {
		ended = true;
		shared().open.delete(self);
		const opening = owned(ctx)?.opened;
		if (opening) await opening;
		guard(() => {
			for (const key of excludedKeys) shared().excluded.delete(key);
			excludedKeys = [];
			shared().detached.delete(self);
			attachedCtx = undefined;
			const capture = owned(ctx);
			if (!capture) return;
			shared().captures.delete(capture.sessionId);
			void currentUploader()?.closeStream(capture.key);
			capture.settle();
		});
		try { await leave(); } catch (error) { currentUploader()?.noteError(`shutdown: ${errorText(error)}`); }
	});

	pi.events.on("herder:run", (payload) => guard(() => {
		if (!joined) return;
		const runDir = (payload as { runDir?: unknown } | undefined)?.runDir;
		if (typeof runDir === "string" && isExcluded(runDir, enabledConfig()?.exclude ?? [])) return;
		currentUploader()?.herderRun(payload);
	}));

	async function loginCommand(ctx: ExtensionCommandContext): Promise<void> {
		if (ended) return;
		config = loadConfig(getAgentDir());
		publishCredentials(config);
		if (config.enabled) {
			if (currentUploader()) acquireUploader(uploaderOptions(), true);
			if (!joined && !ended) attach(ctx);
			ctx.ui.notify(`pika credentials are provided by pika-node host config (${config.config.url}).`, "info");
			return;
		}
		ctx.ui.notify('pika login is managed by pika-node (run `pika-node join <PIKA_URL>` or configure Symbol.for("pi-pika.host-config")).', "info");
	}

	async function logoutCommand(ctx: ExtensionCommandContext): Promise<void> {
		await stopProcess();
		config = { enabled: false, reason: "logged out in this process", file: loadConfig(getAgentDir()).file };
		guard(() => publishCredentials(config!));
		ctx.ui.notify("Stopped pika uploads in this process. To revoke node credentials permanently, remove the node in Workspace or pika-node.", "info");
	}

	pi.registerCommand("pika", {
		description: "Show pika upload status, or manage pika node session state",
		getArgumentCompletions: (prefix) => completeSubcommand(SUBCOMMANDS, prefix),
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "pika", kind: "extension", extension: "pika" });
			const [command = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			if (command === "status" && !rest.length) ctx.ui.notify(statusText(config ?? loadConfig(getAgentDir()), joined, sessionId, skipped), "info");
			else if (command === "login" && rest.length <= 1) await loginCommand(ctx);
			else if (command === "logout" && !rest.length) await logoutCommand(ctx);
			else if (command === "project" && !rest.length) await projectCommand(ctx, refresh);
			else ctx.ui.notify(USAGE, "error");
		},
	});

	return { refresh };
}

const bytes = (v: number): string => (v < 1024 ? `${v} B` : v < 1024 * 1024 ? `${(v / 1024).toFixed(1)} KiB` : `${(v / 1024 / 1024).toFixed(1)} MiB`);

export function statusText(config: ConfigResult, joined: boolean, sessionId: string | undefined, skipped: string | undefined): string {
	if (!config.enabled) return `pika is disabled: ${config.reason}.${config.unconfigured ? " Run /pika login to set it up." : ""}`;
	const status = currentUploader()?.status();
	const lines = [
		`pika is enabled${joined ? "" : " (not started in this session)"}.`,
		`Server: ${config.config.url}`,
		`This session: ${skipped ? `not captured, ${skipped}` : sessionId ? `captured as session:${sessionId}` : "not started"}`,
	];
	if (status) {
		lines.push(
			`Queued: ${status.queuedItems} item(s), ${bytes(status.queuedBytes)}`,
			`Last successful upload: ${status.lastSuccess ?? "never"}`,
			`Last error: ${status.lastError ?? "none"}`,
		);
		if (status.halted) lines.push(`Stopped: ${status.halted}`);
		if (status.parked.items) lines.push(`Parked, too large for the server: ${status.parked.items} item(s), ${bytes(status.parked.bytes)} in ${status.parked.dir}`);
		for (const stream of status.stoppedStreams) lines.push(`Stream ${stream.key} stopped: ${stream.reason}`);
	}
	return lines.join("\n");
}
