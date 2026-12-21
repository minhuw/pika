import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionFactory, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	createAgentHostContext,
	type AgentHostContext,
	type ChildSessionHook,
} from "../host-context.ts";
import { type GcResult, releaseAndCollectScratch, runScheduledSweep, runScratchGc, summarizeGc } from "./gc.ts";
import {
	allowProjectPath,
	containsPath,
	denyProjectPath,
	ensureScratchClosure,
	evaluatePathAccess,
	extractAgentBrowserWriteTargets,
	extractAgentDesktopWriteTargets,
	extractScratchNameFromPath,
	inspectBashCommand,
	normalizeAgentDesktopCwd,
	normalizeFileToolPath,
	policyFilePath,
	projectGitFilePath,
	readProjectPolicy,
	resolveCanonicalPath,
	resolveLiteralPath,
	scratchDir,
} from "./policy.ts";
import {
	assertScratchQuota,
	computeDirectorySizeBytes,
	heldScratchNames,
	inspectScratchSafety,
	markSessionScratchClosed,
	readRegistry,
	registryFilePath,
	SCRATCH_LIMITS,
	ScratchQuotaError,
	type ScratchSafetyReport,
	type ScratchTouchResult,
	setScratchPin,
	syncScratchDirs,
	touchScratch,
	validateScratchName,
} from "./registry.ts";

export const SESSION_LINK_TYPE = "pi-extensions.session-link";
export const TELEMETRY_TYPE = "pi-extensions.scratch";

export type { ChildSessionHook };

export interface ScratchSharedState {
	activeSessionIds: Set<string>;
	sessionAllowedPaths: Map<string, Set<string>>;
	sessionByFile: Map<string, string>;
	sweeps: Map<string, Promise<void>>;
	boundApis: WeakSet<ExtensionAPI>;
}

const SCRATCH_STATE_KEY = "scratch.state";

function createScratchState(): ScratchSharedState {
	return {
		activeSessionIds: new Set<string>(),
		sessionAllowedPaths: new Map<string, Set<string>>(),
		sessionByFile: new Map<string, string>(),
		sweeps: new Map<string, Promise<void>>(),
		boundApis: new WeakSet<ExtensionAPI>(),
	};
}

let defaultHost: AgentHostContext = createAgentHostContext();

export function getScratchState(host: AgentHostContext = defaultHost): ScratchSharedState {
	return host.getOrCreateState(SCRATCH_STATE_KEY, createScratchState);
}

export function resetDefaultScratchHost(): void {
	defaultHost = createAgentHostContext();
}

export async function settleScratchSweeps(host?: AgentHostContext): Promise<void> {
	await Promise.all([...getScratchState(host).sweeps.values()]);
}

interface SessionLinkCacheEntry {
	sessionId: string | undefined;
	headerParent: string | undefined;
	hasSessionLink: boolean;
	parentIds: string[];
	parentFiles: string[];
}

const sessionLinkCache = new WeakMap<object, SessionLinkCacheEntry>();

function getSessionLinkInfo(ctx: ExtensionContext): SessionLinkCacheEntry {
	const sm = ctx.sessionManager;
	if (!sm) {
		return { sessionId: undefined, headerParent: undefined, hasSessionLink: false, parentIds: [], parentFiles: [] };
	}
	const sessionId = sm.getSessionId?.();
	const headerParent = sm.getHeader?.()?.parentSession;
	const cached = sessionLinkCache.get(sm);
	if (cached && cached.sessionId === sessionId && cached.headerParent === headerParent) {
		return cached;
	}
	let hasSessionLink = false;
	const parentIds = new Set<string>();
	const parentFiles = new Set<string>();
	for (const entry of sm.getEntries?.() ?? []) {
		if (entry.type !== "custom" || entry.customType !== SESSION_LINK_TYPE) continue;
		hasSessionLink = true;
		const data = entry.data as { parentSessionId?: unknown; parentSessionFile?: unknown } | undefined;
		if (typeof data?.parentSessionId === "string" && data.parentSessionId) parentIds.add(data.parentSessionId);
		if (typeof data?.parentSessionFile === "string" && data.parentSessionFile) parentFiles.add(data.parentSessionFile);
	}
	if (typeof headerParent === "string" && headerParent) {
		parentIds.add(headerParent);
		parentFiles.add(headerParent);
	}
	const info: SessionLinkCacheEntry = {
		sessionId,
		headerParent,
		hasSessionLink,
		parentIds: [...parentIds],
		parentFiles: [...parentFiles],
	};
	sessionLinkCache.set(sm, info);
	return info;
}

export function isChildSession(ctx: ExtensionContext): boolean {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return true;
	return getSessionLinkInfo(ctx).hasSessionLink;
}

function resolveParentSessionIds(ctx: ExtensionContext, state: ScratchSharedState): string[] {
	const info = getSessionLinkInfo(ctx);
	if (info.parentIds.length === 0 && info.parentFiles.length === 0) return [];
	const parents = new Set<string>(info.parentIds);
	for (const file of info.parentFiles) {
		const mapped = state.sessionByFile.get(file);
		if (mapped) parents.add(mapped);
	}
	return [...parents];
}

function getEffectiveSessionAllowedPaths(ctx: ExtensionContext, state: ScratchSharedState): Set<string> {
	const allowed = new Set<string>();
	if (state.sessionAllowedPaths.size === 0) return allowed;
	const visited = new Set<string>();
	const collect = (id: string) => {
		if (visited.has(id)) return;
		visited.add(id);
		for (const p of state.sessionAllowedPaths.get(id) ?? []) allowed.add(p);
	};

	const sessionId = ctx.sessionManager?.getSessionId?.();
	if (sessionId) collect(sessionId);
	for (const parentId of resolveParentSessionIds(ctx, state)) collect(parentId);
	if (isChildSession(ctx)) {
		for (const activeId of state.activeSessionIds) collect(activeId);
	}
	return allowed;
}

function addSessionAllowedPath(ctx: ExtensionContext, state: ScratchSharedState, allowedPath: string): void {
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? "__default__";
	let set = state.sessionAllowedPaths.get(sessionId);
	if (!set) {
		set = new Set<string>();
		state.sessionAllowedPaths.set(sessionId, set);
	}
	set.add(allowedPath);
}

function managedStateFiles(cwd: string): string[] {
	return [policyFilePath(cwd), registryFilePath(cwd), projectGitFilePath(cwd)];
}

function findManagedStateFile(targetPaths: string[], cwd: string): string | undefined {
	const resolvedTargets = targetPaths.map((targetPath) => resolveLiteralPath(targetPath, cwd).toLowerCase());
	return managedStateFiles(cwd).find((file) => resolvedTargets.includes(resolveCanonicalPath(file).toLowerCase()));
}

export function buildScratchSystemPromptSection(cwd: string): string {
	return `Scratch rules: Keep file writes inside the current project (${cwd}). When you need a side checkout, clone, worktree, or isolated experiment, create it under ${cwd}/.pi/scratch/<name> (which is git-ignored) or use the scratch tool. Ephemeral temporary files may use /tmp. Do not create or modify directories in ~/projects or other paths outside ${cwd} unless explicitly approved by the user.`;
}

export const ScratchToolParameters = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("release"), Type.Literal("pin"), Type.Literal("unpin"), Type.Literal("list")]),
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
	purpose: Type.Optional(Type.String({ maxLength: 500 })),
	ttlHours: Type.Optional(Type.Number({ minimum: 0 })),
});

export type ScratchTelemetry =
	| { event: "create"; name: string; source: "tool" | "guard"; held: number; projectTotal: number }
	| { event: "quota_refused"; name: string; held: string[]; limit: number }
	| { event: "release"; name: string; status: string; removed: boolean; reasons: string[]; sizeBytes: number; ageMs: number }
	| {
			event: "sweep";
			trigger: "session_start" | "manual";
			removed: string[];
			bytesFreed: number;
			counts: Record<string, number>;
			durationMs: number;
	  }
	| { event: "session_end"; reason: string; held: string[] };

function sweepTelemetry(trigger: "session_start" | "manual", result: GcResult, durationMs: number): ScratchTelemetry {
	const { counts, bytesFreed } = summarizeGc(result);
	return { event: "sweep", trigger, removed: result.removed.map((r) => r.entry.name), bytesFreed, counts, durationMs };
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

interface ExtractedToolTargets {
	targetPaths: string[];
	localWritePaths: string[];
	scratchTouchPaths: string[];
	namedStateFile?: string;
}

function inspectShellTargets(command: string, targetCwd: string, projectCwd: string) {
	const inspected = inspectBashCommand(command, targetCwd, projectCwd, managedStateFiles(projectCwd));
	return {
		localWritePaths: inspected.writeTargets.map((t) => t.path),
		scratchTouchPaths: inspected.writeTargets.filter((t) => !t.deletes).map((t) => t.path),
		namedStateFile: inspected.namedStateFile,
	};
}

function extractToolTargets(
	toolName: string,
	rawInput: unknown,
	cwd: string,
): { targets?: ExtractedToolTargets; block?: ToolCallEventResult } {
	if (toolName === "write" || toolName === "edit") {
		const input = rawInput as { path?: unknown; file_path?: unknown } | undefined;
		const rawPath = typeof input?.path === "string" ? input.path : typeof input?.file_path === "string" ? input.file_path : undefined;
		if (!rawPath) return {};
		try {
			const filePath = normalizeFileToolPath(rawPath);
			return { targets: { targetPaths: [filePath], localWritePaths: [filePath], scratchTouchPaths: [filePath] } };
		} catch (error) {
			return { block: { block: true, reason: `Blocked write to "${rawPath}": ${error instanceof Error ? error.message : String(error)}` } };
		}
	}

	if (toolName === "bash") {
		const command = (rawInput as { command?: unknown } | undefined)?.command;
		if (typeof command !== "string" || !command.trim()) return {};
		const shell = inspectShellTargets(command, cwd, cwd);
		return { targets: { targetPaths: shell.localWritePaths, ...shell } };
	}

	if (toolName === "process_start") {
		const input = rawInput as { command?: unknown; cwd?: unknown } | undefined;
		const command = typeof input?.command === "string" ? input.command : undefined;
		const rawCwd = typeof input?.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
		const cleanedCwd = rawCwd ? (rawCwd.startsWith("@") ? rawCwd.slice(1) : rawCwd) : undefined;
		if (!command?.trim() && !cleanedCwd) return {};
		const targetCwd = cleanedCwd ? resolveLiteralPath(cleanedCwd, cwd) : cwd;
		const shell = command?.trim()
			? inspectShellTargets(command, targetCwd, cwd)
			: { localWritePaths: [], scratchTouchPaths: [], namedStateFile: undefined };
		return { targets: { targetPaths: [...(cleanedCwd ? [cleanedCwd] : []), ...shell.localWritePaths], ...shell } };
	}

	if (toolName === "agent_browser") {
		const input = rawInput as { argv?: unknown; cwd?: unknown } | undefined;
		const argv = Array.isArray(input?.argv) ? input.argv.filter((arg): arg is string => typeof arg === "string") : [];
		const rawCwd = typeof input?.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
		if (argv.length === 0 && !rawCwd) return {};
		const writeTargets = extractAgentBrowserWriteTargets(argv, rawCwd ? resolveLiteralPath(rawCwd, cwd) : cwd);
		return {
			targets: {
				targetPaths: [...(rawCwd ? [rawCwd] : []), ...writeTargets],
				localWritePaths: writeTargets,
				scratchTouchPaths: writeTargets,
			},
		};
	}

	if (toolName === "agent_desktop") {
		const input = rawInput as { argv?: unknown; cwd?: unknown } | undefined;
		const argv = Array.isArray(input?.argv)
			? input.argv.filter((arg): arg is string => typeof arg === "string" && arg.trim().length > 0)
			: [];
		if (argv.length === 0) return {};
		const normalizedCwd = normalizeAgentDesktopCwd(typeof input?.cwd === "string" ? input.cwd : undefined);
		const writeTargets = extractAgentDesktopWriteTargets(argv, normalizedCwd ? resolveLiteralPath(normalizedCwd, cwd) : cwd);
		if (writeTargets.length === 0) return {};
		return { targets: { targetPaths: writeTargets, localWritePaths: writeTargets, scratchTouchPaths: writeTargets } };
	}

	return {};
}

async function listScratchReports(
	cwd: string,
	state: ScratchSharedState,
	options?: { includeSize?: boolean },
): Promise<ScratchSafetyReport[]> {
	const entries = await syncScratchDirs(cwd);
	return Promise.all(
		entries.map((entry) =>
			inspectScratchSafety(entry, { activeSessionIds: state.activeSessionIds, includeSize: options?.includeSize }),
		),
	);
}

const textToolResult = (text: string, details: Record<string, unknown>) => ({
	content: [{ type: "text" as const, text }],
	details,
});

export function createModule(host: AgentHostContext = defaultHost): ExtensionFactory {
	const state = getScratchState(host);
	const factory: ExtensionFactory = function scratchExtension(pi: ExtensionAPI): void {
		if (state.boundApis.has(pi)) return;
		state.boundApis.add(pi);

		const hook: ChildSessionHook = { name: "scratch", extensionFactory: factory };
		let bound = false;

		const emitTelemetry = (data: ScratchTelemetry) => {
			if (!bound) return;
			try {
				pi.appendEntry(TELEMETRY_TYPE, data);
			} catch (error) {
				console.error(`[scratch] telemetry entry "${data.event}" failed:`, error);
			}
		};

		const recordTouch = (result: ScratchTouchResult, source: "tool" | "guard") => {
			if (result.acquired) {
				emitTelemetry({ event: "create", name: result.entry.name, source, held: result.held.length, projectTotal: result.projectTotal });
			}
		};

		const recordQuotaRefusal = (error: ScratchQuotaError) => {
			emitTelemetry({ event: "quota_refused", name: error.requested[0]!, held: error.held, limit: error.limit });
		};

		const startSweep = (ctx: ExtensionContext) => {
			const projectCwd = resolveCanonicalPath(ctx.cwd);
			if (state.sweeps.has(projectCwd)) return;
			const sweep = (async () => {
				try {
					const outcome = await runScheduledSweep({
						cwd: projectCwd,
						intervalMs: SCRATCH_LIMITS.sweepIntervalMs,
						activeSessionIds: state.activeSessionIds,
					});
					if (!outcome) return;
					emitTelemetry(sweepTelemetry("session_start", outcome.result, outcome.durationMs));
					const { counts } = summarizeGc(outcome.result);
					if (counts.REVIEW >= SCRATCH_LIMITS.reviewNoticeThreshold && bound) {
						let reviewBytes = 0;
						for (const report of outcome.result.kept) {
							if (report.status === "REVIEW") {
								reviewBytes += report.sizeBytes > 0 ? report.sizeBytes : await computeDirectorySizeBytes(report.entry.path);
							}
						}
						ctx.ui?.notify?.(
							`${counts.REVIEW} scratch directories in ${scratchDir(projectCwd)} need review (${formatBytes(reviewBytes)}); run /scratch gc to review them.`,
							"info",
						);
					}
				} catch (error) {
					const message = `Scratch sweep of ${scratchDir(projectCwd)} failed: ${error instanceof Error ? error.message : String(error)}`;
					if (bound && ctx.ui?.notify) ctx.ui.notify(message, "error");
					else console.error(`[scratch] ${message}`);
				} finally {
					state.sweeps.delete(projectCwd);
				}
			})();
			state.sweeps.set(projectCwd, sweep);
		};

		pi.on("session_start", async (_event, ctx) => {
			bound = true;
			if (ctx.sessionManager) sessionLinkCache.delete(ctx.sessionManager);
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (sessionId) {
				state.activeSessionIds.add(sessionId);
				const sessionFile = ctx.sessionManager?.getSessionFile?.();
				if (sessionFile) state.sessionByFile.set(sessionFile, sessionId);
			}
			host.childSessionHooks.sync("scratch", hook, true);
			try {
				if (ctx.cwd && fs.existsSync(ctx.cwd)) await ensureScratchClosure(ctx.cwd);
			} catch {
				return;
			}
			if (ctx.cwd && fs.existsSync(ctx.cwd) && !isChildSession(ctx)) startSweep(ctx);
		});

		pi.on("session_shutdown", async (event, ctx) => {
			if (ctx.sessionManager) sessionLinkCache.delete(ctx.sessionManager);
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (sessionId && fs.existsSync(registryFilePath(ctx.cwd))) {
				emitTelemetry({ event: "session_end", reason: event.reason, held: heldScratchNames(await readRegistry(ctx.cwd), sessionId) });
			}
			bound = false;
			if (sessionId && event.reason !== "reload") {
				state.activeSessionIds.delete(sessionId);
				try {
					await markSessionScratchClosed(ctx.cwd, sessionId);
				} catch {
					// Ignore errors during shutdown.
				}
			}
			host.childSessionHooks.sync("scratch", hook, state.activeSessionIds.size > 0);
		});

		pi.on("before_agent_start", async (event, ctx) => {
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (sessionId) state.activeSessionIds.add(sessionId);
			try {
				if (ctx.cwd && fs.existsSync(ctx.cwd)) await ensureScratchClosure(ctx.cwd);
			} catch {
				// Ignore closure creation failure on read-only fs.
			}
			if (event?.systemPromptOptions) {
				event.systemPromptOptions.sections ??= {};
				event.systemPromptOptions.sections.scratch = buildScratchSystemPromptSection(ctx.cwd);
			}
			return undefined;
		});

		pi.on("tool_call", async (event, ctx) => {
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (sessionId && bound) state.activeSessionIds.add(sessionId);

		const extracted = extractToolTargets(event.toolName, event.input, ctx.cwd);
		if (extracted.block) return extracted.block;
		if (!extracted.targets) return undefined;
		const { targetPaths, localWritePaths, scratchTouchPaths, namedStateFile } = extracted.targets;

		const managedFile = findManagedStateFile(localWritePaths, ctx.cwd) ?? namedStateFile;
		if (managedFile) {
			return {
				block: true,
				reason:
					managedFile === projectGitFilePath(ctx.cwd)
						? `Blocked write to "${managedFile}": modifying the project ".git" entry directly is not allowed because it controls Git metadata path access.`
						: `Blocked write to "${managedFile}": this file is managed by the scratch extension and tool calls cannot change it. The user changes it with "/scratch allow <path>" or "/scratch deny <path>".`,
			};
		}

		const touchedScratchDirs = [
			...new Set(
				scratchTouchPaths.flatMap((touchPath) => {
					const name = extractScratchNameFromPath(touchPath, ctx.cwd, true);
					if (!name) return [];
					try {
						return [validateScratchName(name)];
					} catch {
						return [];
					}
				}),
			),
		];
		if (sessionId && touchedScratchDirs.length > 0) {
			try {
				assertScratchQuota(await readRegistry(ctx.cwd), sessionId, touchedScratchDirs, SCRATCH_LIMITS.maxHeldPerSession, {
					activeSessionIds: state.activeSessionIds,
				});
			} catch (error) {
				if (!(error instanceof ScratchQuotaError)) throw error;
				recordQuotaRefusal(error);
				return { block: true, reason: error.message };
			}
		}

		const policy = await readProjectPolicy(ctx.cwd);
		const sessionAllowed = getEffectiveSessionAllowedPaths(ctx, state);
		const seenResolved = new Set<string>();

		for (const rawTarget of targetPaths) {
			const { allowed, resolvedPath } = evaluatePathAccess({
				targetPath: rawTarget,
				cwd: ctx.cwd,
				literal: true,
				sessionAllowed,
				projectAllowed: policy.allowedPaths,
			});
			if (seenResolved.has(resolvedPath)) continue;
			seenResolved.add(resolvedPath);
			if (allowed) continue;

			const blockedReason = `Blocked write outside project working directory: "${resolvedPath}". Use "${scratchDir(ctx.cwd)}/<name>" for scratch directories or "/tmp" for temporary files, or ask the user to run "/scratch allow ${resolvedPath}".`;
			if (!ctx.hasUI || isChildSession(ctx) || typeof ctx.ui?.select !== "function") {
				return { block: true, reason: blockedReason };
			}

			const choice = await ctx.ui.select(`Allow write outside project (${resolvedPath})?`, [
				"Allow once",
				"Allow for this session",
				"Allow for this project",
				"Deny",
			]);
			if (choice === "Allow once") continue;
			if (choice === "Allow for this session") {
				addSessionAllowedPath(ctx, state, resolvedPath);
				sessionAllowed.add(resolvedPath);
				continue;
			}
			if (choice === "Allow for this project") {
				const saved = await allowProjectPath(ctx.cwd, resolvedPath, true);
				policy.allowedPaths.push(saved);
				addSessionAllowedPath(ctx, state, saved);
				sessionAllowed.add(saved);
				continue;
			}
			return { block: true, reason: blockedReason };
		}

		const sessionTitle = typeof pi.getSessionName === "function" ? pi.getSessionName() : undefined;
		for (const name of touchedScratchDirs) {
			recordTouch(
				await touchScratch(ctx.cwd, { name, sessionId, sessionTitle, pid: process.pid, activeSessionIds: state.activeSessionIds }),
				"guard",
			);
		}
		return undefined;
	});

	pi.registerTool({
		name: "scratch",
		label: "Scratch",
		description:
			"Create, list, pin, unpin, or release isolated project scratch directories under <cwd>/.pi/scratch/<name>. Use this for side git clones, worktrees, or scratch directories that belong to this project.",
		promptSnippet: "Manage isolated scratch directories under .pi/scratch/<name> (create, list, pin, unpin, release).",
		parameters: ScratchToolParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionId = ctx.sessionManager?.getSessionId?.();
			const sessionTitle = typeof pi.getSessionName === "function" ? pi.getSessionName() : undefined;
			const requireName = () => {
				if (!params.name) throw new Error(`Scratch "name" is required for action "${params.action}".`);
				return params.name;
			};

			if (params.action === "create") {
				const name = requireName();
				const ttlMs = typeof params.ttlHours === "number" ? Math.round(params.ttlHours * 3600_000) : undefined;
				let result: ScratchTouchResult;
				try {
					result = await touchScratch(ctx.cwd, {
						name,
						purpose: params.purpose,
						sessionId,
						sessionTitle,
						pid: process.pid,
						ttlMs,
						maxHeld: SCRATCH_LIMITS.maxHeldPerSession,
						activeSessionIds: state.activeSessionIds,
					});
				} catch (error) {
					if (error instanceof ScratchQuotaError) recordQuotaRefusal(error);
					throw error;
				}
				recordTouch(result, "tool");
				const { entry } = result;
				return textToolResult(
					`Scratch "${entry.name}" ready at ${entry.path}${entry.purpose ? ` (${entry.purpose})` : ""}.${result.ownedByOther ? " Another active session owns it; it does not count toward this session's quota." : ""}`,
					{ action: "create", scratch: entry },
				);
			}

			if (params.action === "release") {
				const name = requireName();
				const outcome = await releaseAndCollectScratch({
					cwd: ctx.cwd,
					name,
					sessionId,
					activeSessionIds: state.activeSessionIds,
				});
				if (!outcome) throw new Error(`Scratch "${name}" does not exist.`);
				const { entry, report, removed } = outcome;
				const createdAt = Date.parse(entry.createdAt);
				emitTelemetry({
					event: "release",
					name: entry.name,
					status: report.status,
					removed,
					reasons: report.reasons,
					sizeBytes: report.sizeBytes,
					ageMs: Number.isFinite(createdAt) ? Date.now() - createdAt : 0,
				});
				const text = removed
					? `Released and removed scratch "${entry.name}" (${entry.path}).`
					: `Released scratch "${entry.name}" but kept it (${entry.path}): ${report.status} — ${report.reasons.join(", ")}. It no longer counts toward this session's quota. To have it removed, commit and push its work or delete its scratch files, then release it again; or pin it to keep it.`;
				return textToolResult(text, { action: "release", scratch: entry, status: report.status, reasons: report.reasons, removed });
			}

			if (params.action === "pin" || params.action === "unpin") {
				const name = requireName();
				const pinned = params.action === "pin";
				const entry = await setScratchPin(ctx.cwd, name, pinned);
				if (!entry) throw new Error(`Scratch "${name}" does not exist.`);
				return textToolResult(`${pinned ? "Pinned" : "Unpinned"} scratch "${entry.name}" (${entry.path}).`, {
					action: params.action,
					scratch: entry,
				});
			}

			const reports = await listScratchReports(ctx.cwd, state, { includeSize: false });
			if (reports.length === 0) {
				return textToolResult(`No scratch directories in ${scratchDir(ctx.cwd)}.`, { action: "list", scratchDirs: [] });
			}
			const lines = reports.map(
				(r) =>
					`- ${r.entry.name} [${r.status}] (${r.reasons.join(", ")}) — ${r.entry.path}${r.entry.purpose ? ` (${r.entry.purpose})` : ""}`,
			);
			return textToolResult(`Scratch directories in ${scratchDir(ctx.cwd)}:\n${lines.join("\n")}`, {
				action: "list",
				scratchDirs: reports,
			});
		},
	});

	async function handleScratchCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
		pi.appendEntry("pi-extensions.command", { command: "scratch", kind: "extension", extension: "scratch" });
		const trimmed = args.trim();
		const tokens = trimmed ? trimmed.split(/\s+/) : [];
		const subcommand = (tokens[0] ?? "list").toLowerCase();
		const rest = tokens.slice(1);

		if (!trimmed || subcommand === "list") {
			const reports = await listScratchReports(ctx.cwd, state, { includeSize: true });
			const policy = await readProjectPolicy(ctx.cwd);
			const lines =
				reports.length === 0
					? [`No scratch directories in ${scratchDir(ctx.cwd)}.`]
					: [
							`Scratch directories in ${scratchDir(ctx.cwd)}:`,
							...reports.map((r) => {
								const sizeSuffix = r.status === "PINNED" || r.status === "ACTIVE" ? "" : `, ${formatBytes(r.sizeBytes)}`;
								return `  ${r.entry.name}: ${r.status} (${r.reasons.join(", ")}${sizeSuffix})${r.entry.purpose ? ` — ${r.entry.purpose}` : ""} [${r.entry.path}]`;
							}),
						];
			const allowedCombined = [...new Set([...policy.allowedPaths, ...getEffectiveSessionAllowedPaths(ctx, state)])];
			if (allowedCombined.length > 0) lines.push(`Allowed external paths: ${allowedCombined.join(", ")}`);
			ctx.ui.notify(lines.join("\n"), "info");
			return;
		}

		if (subcommand === "allow" || subcommand === "deny") {
			const rawPath = trimmed.slice(tokens[0]!.length).trim();
			if (!rawPath) {
				ctx.ui.notify(`Usage: /scratch ${subcommand} <path>`, "warning");
				return;
			}
			if (subcommand === "allow") {
				const canonical = await allowProjectPath(ctx.cwd, rawPath);
				addSessionAllowedPath(ctx, state, canonical);
				ctx.ui.notify(`Allowed external path: ${canonical}`, "info");
			} else {
				const canonical = await denyProjectPath(ctx.cwd, rawPath);
				for (const set of state.sessionAllowedPaths.values()) {
					for (const entry of [...set]) {
						if (containsPath(canonical, resolveLiteralPath(entry, ctx.cwd))) set.delete(entry);
					}
				}
				ctx.ui.notify(`Denied external path: ${canonical}`, "info");
			}
			return;
		}

		if (subcommand === "pin" || subcommand === "unpin") {
			const name = rest[0];
			if (!name) {
				ctx.ui.notify(`Usage: /scratch ${subcommand} <name>`, "warning");
				return;
			}
			const pinned = subcommand === "pin";
			const updated = await setScratchPin(ctx.cwd, name, pinned);
			ctx.ui.notify(
				updated ? `${pinned ? "Pinned" : "Unpinned"} scratch "${name}".` : `Scratch "${name}" not found.`,
				updated ? "info" : "warning",
			);
			return;
		}

		if (subcommand === "gc") {
			const dryRun = rest.includes("--dry-run");
			const yes = rest.includes("--yes");
			const started = Date.now();
			const result = await runScratchGc({
				cwd: ctx.cwd,
				allProjects: rest.includes("--all"),
				dryRun,
				activeSessionIds: state.activeSessionIds,
				confirmReview:
					ctx.hasUI && !yes && !dryRun && typeof ctx.ui?.select === "function"
						? async (report) => {
								const choice = await ctx.ui.select(`Scratch "${report.entry.name}" needs review (${report.reasons.join(", ")}). Action?`, [
									"Keep for now",
									"Pin permanently",
									"Remove anyway",
								]);
								return choice === "Remove anyway" ? "remove" : choice === "Pin permanently" ? "pin" : "skip";
							}
						: undefined,
			});

			if (!dryRun) emitTelemetry(sweepTelemetry("manual", result, Date.now() - started));
			const parts = [
				`${dryRun ? "[Dry run] " : ""}Scratch GC complete:`,
				`Removed (${result.removed.length}): ${result.removed.map((r) => r.entry.name).join(", ") || "none"}`,
				`Kept (${result.kept.length}): ${result.kept.map((r) => `${r.entry.name} (${r.status})`).join(", ") || "none"}`,
			];
			if (result.pinned.length > 0)
				parts.push(`Newly pinned (${result.pinned.length}): ${result.pinned.map((r) => r.entry.name).join(", ")}`);
			if (result.prunedProjects.length > 0) {
				parts.push(`Pruned missing projects (${result.prunedProjects.length}): ${result.prunedProjects.join(", ")}`);
			}
			ctx.ui.notify(parts.join("\n"), "info");
			return;
		}

		ctx.ui.notify(
			"Usage: /scratch [list | gc [--dry-run] [--yes] [--all] | allow <path> | deny <path> | pin <name> | unpin <name>]",
			"warning",
		);
	}

	pi.registerCommand("scratch", {
		description:
			"Manage project scratch directories and external path permissions: /scratch [list | gc [--dry-run] [--yes] [--all] | allow <path> | deny <path> | pin <name> | unpin <name>]",
		handler: (args, ctx) => handleScratchCommand(args, ctx),
	});
	};
	return factory;
}

export default function scratchExtension(pi: ExtensionAPI): void {
	createModule()(pi);
}
