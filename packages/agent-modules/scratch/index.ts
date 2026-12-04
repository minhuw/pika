import * as fs from "node:fs";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { releaseAndCollectScratch, runScheduledSweep, runScratchGc, summarizeGc, type GcResult } from "./gc.ts";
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
	legacyPolicyFilePath,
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
	heldScratchNames,
	inspectScratchSafety,
	legacyRegistryFilePath,
	markSessionScratchClosed,
	readRegistry,
	registryFilePath,
	SCRATCH_LIMITS,
	ScratchQuotaError,
	setScratchPin,
	syncScratchDirs,
	touchScratch,
	validateScratchName,
	type ScratchTouchResult,
} from "./registry.ts";

import {
	getOrCreateProcessSingleton,
	RUNTIME_REGISTRY_KEYS,
	syncNamedChildSessionHook,
	type ChildSessionHook,
} from "../runtime-registry.ts";

export const SCRATCH_SHARED_KEY = Symbol.for("pi-extensions.scratch");
export const CHILD_SESSION_HOOKS = RUNTIME_REGISTRY_KEYS.childSessionHooks;
export const SESSION_LINK_TYPE = "pi-extensions.session-link";
export const TELEMETRY_TYPE = "pi-extensions.scratch";

export type { ChildSessionHook };

export interface ScratchSharedState {
	activeSessionIds: Set<string>;
	sessionAllowedPaths: Map<string, Set<string>>;
	openInstances: Set<object>;
	sessionByFile: Map<string, string>;
	/** In-flight automatic sweeps by canonical project directory: one per project in this process. */
	sweeps: Map<string, Promise<void>>;
	hook?: ChildSessionHook;
}

const boundApis = new WeakSet<ExtensionAPI>();

function getSharedState(): ScratchSharedState {
	const state = getOrCreateProcessSingleton<ScratchSharedState>(SCRATCH_SHARED_KEY, () => ({
		activeSessionIds: new Set<string>(),
		sessionAllowedPaths: new Map<string, Set<string>>(),
		openInstances: new Set<object>(),
		sessionByFile: new Map<string, string>(),
		sweeps: new Map<string, Promise<void>>(),
	}));
	// State published by an older load of this module in the same process.
	state.sweeps ??= new Map<string, Promise<void>>();
	return state;
}

function syncChildSessionHook(): void {
	const state = getSharedState();
	state.hook ??= { name: "scratch", extensionFactory: scratchExtension };
	syncNamedChildSessionHook("scratch", state.hook, state.openInstances.size > 0);
}

/** Resolves when every automatic sweep running in this process has finished. */
export async function settleScratchSweeps(): Promise<void> {
	await Promise.all([...getSharedState().sweeps.values()]);
}

export function isChildSession(ctx: ExtensionContext): boolean {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return true;
	const entries = ctx.sessionManager?.getEntries?.() ?? [];
	return entries.some((entry) => entry.type === "custom" && entry.customType === SESSION_LINK_TYPE);
}

function resolveParentSessionIds(ctx: ExtensionContext): string[] {
	const state = getSharedState();
	const parents = new Set<string>();
	const entries = ctx.sessionManager?.getEntries?.() ?? [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SESSION_LINK_TYPE) continue;
		const data = entry.data as { parentSessionId?: unknown; parentSessionFile?: unknown } | undefined;
		if (typeof data?.parentSessionId === "string" && data.parentSessionId) {
			parents.add(data.parentSessionId);
		}
		if (typeof data?.parentSessionFile === "string" && data.parentSessionFile) {
			const mapped = state.sessionByFile.get(data.parentSessionFile);
			if (mapped) parents.add(mapped);
		}
	}
	const headerParent = ctx.sessionManager?.getHeader?.()?.parentSession;
	if (typeof headerParent === "string" && headerParent) {
		parents.add(headerParent);
		const mapped = state.sessionByFile.get(headerParent);
		if (mapped) parents.add(mapped);
	}
	return [...parents];
}

function getEffectiveSessionAllowedPaths(ctx: ExtensionContext): Set<string> {
	const state = getSharedState();
	const allowed = new Set<string>();
	const sessionId = ctx.sessionManager?.getSessionId?.();

	const visited = new Set<string>();
	const collectForSession = (id: string) => {
		if (visited.has(id)) return;
		visited.add(id);
		const set = state.sessionAllowedPaths.get(id);
		if (set) {
			for (const p of set) allowed.add(p);
		}
	};

	if (sessionId) {
		collectForSession(sessionId);
	}
	for (const parentId of resolveParentSessionIds(ctx)) {
		collectForSession(parentId);
	}
	if (isChildSession(ctx)) {
		for (const activeId of state.activeSessionIds) {
			collectForSession(activeId);
		}
	}

	return allowed;
}

function addSessionAllowedPath(ctx: ExtensionContext, allowedPath: string): void {
	const state = getSharedState();
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? "__default__";
	let set = state.sessionAllowedPaths.get(sessionId);
	if (!set) {
		set = new Set<string>();
		state.sessionAllowedPaths.set(sessionId, set);
	}
	set.add(allowedPath);
}

/**
 * Files protected by the scratch guard: the project allowlist, the scratch registry (both canonical
 * `.pi/scratch/` and legacy `.pi/workspaces/` transition state files), and `<cwd>/.git`.
 */
function managedStateFiles(cwd: string): string[] {
	return [
		policyFilePath(cwd),
		registryFilePath(cwd),
		legacyPolicyFilePath(cwd),
		legacyRegistryFilePath(cwd),
		projectGitFilePath(cwd),
	];
}

/**
 * Returns a managed state file or `<cwd>/.git` when one of `targetPaths` resolves to it.
 * Letter case is ignored: macOS resolves `POLICY.JSON` or `.GIT` to the same file. Each path is taken as written.
 */
function findManagedStateFile(targetPaths: string[], cwd: string): string | undefined {
	const resolvedTargets = targetPaths.map((targetPath) => resolveLiteralPath(targetPath, cwd).toLowerCase());
	return managedStateFiles(cwd).find((file) => resolvedTargets.includes(resolveCanonicalPath(file).toLowerCase()));
}

export function buildScratchSystemPromptSection(cwd: string): string {
	return `Scratch rules: Keep file writes inside the current project (${cwd}). When you need a side checkout, clone, worktree, or isolated experiment, create it under ${cwd}/.pi/scratch/<name> (which is git-ignored) or use the scratch tool. Ephemeral temporary files may use /tmp. Do not create or modify directories in ~/projects or other paths outside ${cwd} unless explicitly approved by the user.`;
}

export const ScratchToolParameters = Type.Object({
	action: Type.Union([
		Type.Literal("create"),
		Type.Literal("release"),
		Type.Literal("pin"),
		Type.Literal("unpin"),
		Type.Literal("list"),
	]),
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
	purpose: Type.Optional(Type.String({ maxLength: 500 })),
	ttlHours: Type.Optional(Type.Number({ minimum: 0 })),
});

export type ScratchTelemetry =
	| { event: "create"; name: string; source: "tool" | "guard"; held: number; projectTotal: number }
	| { event: "quota_refused"; name: string; held: string[]; limit: number }
	| {
			event: "release";
			name: string;
			status: string;
			removed: boolean;
			reasons: string[];
			sizeBytes: number;
			ageMs: number;
	  }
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
	return {
		event: "sweep",
		trigger,
		removed: result.removed.map((report) => report.entry.name),
		bytesFreed,
		counts,
		durationMs,
	};
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export default function scratchExtension(pi: ExtensionAPI): void {
	if (boundApis.has(pi)) return;
	boundApis.add(pi);

	// Deduplicate if loaded both by path and via CHILD_SESSION_HOOKS in the same ResourceLoader pass.
	let inLoadPass = true;
	if (pi.events && typeof pi.events.emit === "function" && typeof pi.events.on === "function") {
		const probe = { alreadyLoaded: false };
		pi.events.emit("pi-extensions.scratch.load-probe", probe);
		if (probe.alreadyLoaded) return;
		pi.events.on("pi-extensions.scratch.load-probe", (data) => {
			if (inLoadPass && data && typeof data === "object") {
				(data as { alreadyLoaded: boolean }).alreadyLoaded = true;
			}
		});
	}

	const instanceToken = {};
	// Whether a session is bound to this instance: telemetry and background notices need one.
	let bound = false;

	const emitTelemetry = (data: ScratchTelemetry) => {
		if (!bound) return;
		try {
			pi.appendEntry(TELEMETRY_TYPE, data);
		} catch (error) {
			// Telemetry never breaks the operation it records.
			console.error(`[scratch] telemetry entry "${data.event}" failed:`, error);
		}
	};

	const recordTouch = (result: ScratchTouchResult, source: "tool" | "guard") => {
		if (!result.acquired) return;
		emitTelemetry({
			event: "create",
			name: result.entry.name,
			source,
			held: result.held.length,
			projectTotal: result.projectTotal,
		});
	};

	const recordQuotaRefusal = (error: ScratchQuotaError) => {
		emitTelemetry({ event: "quota_refused", name: error.requested[0]!, held: error.held, limit: error.limit });
	};

	/** Starts the project's automatic sweep in the background, at most one per project in this process. */
	const startSweep = (ctx: ExtensionContext) => {
		const state = getSharedState();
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
				const { counts, reviewBytes } = summarizeGc(outcome.result);
				if (counts.REVIEW >= SCRATCH_LIMITS.reviewNoticeThreshold && bound && ctx.hasUI) {
					ctx.ui.notify(
						`${counts.REVIEW} scratch directories in ${scratchDir(projectCwd)} need review (${formatBytes(reviewBytes)}); run /scratch gc to review them.`,
						"info",
					);
				}
			} catch (error) {
				const message = `Scratch sweep of ${scratchDir(projectCwd)} failed: ${error instanceof Error ? error.message : String(error)}`;
				if (bound && ctx.hasUI) {
					ctx.ui.notify(message, "error");
				} else {
					console.error(`[scratch] ${message}`);
				}
			} finally {
				state.sweeps.delete(projectCwd);
			}
		})();
		state.sweeps.set(projectCwd, sweep);
	};

	pi.on("session_start", async (_event, ctx) => {
		inLoadPass = false;
		bound = true;
		const state = getSharedState();
		state.openInstances.add(instanceToken);
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (sessionId) {
			state.activeSessionIds.add(sessionId);
			const sessionFile = ctx.sessionManager?.getSessionFile?.();
			if (sessionFile) {
				state.sessionByFile.set(sessionFile, sessionId);
			}
		}
		syncChildSessionHook();
		try {
			if (ctx.cwd && fs.existsSync(ctx.cwd)) {
				await ensureScratchClosure(ctx.cwd);
			}
		} catch {
			// Ignore read-only or missing cwd on startup.
			return;
		}
		// Child sessions never sweep: their parent's session owns the project's cleanup.
		if (ctx.cwd && fs.existsSync(ctx.cwd) && !isChildSession(ctx)) {
			startSweep(ctx);
		}
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const state = getSharedState();
		state.openInstances.delete(instanceToken);
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (sessionId && fs.existsSync(registryFilePath(ctx.cwd))) {
			emitTelemetry({
				event: "session_end",
				reason: event.reason,
				held: heldScratchNames(await readRegistry(ctx.cwd), sessionId),
			});
		}
		bound = false;
		// A reloaded session starts again with the same id and still uses its scratch dirs: it stays active, unclosed.
		if (sessionId && event.reason !== "reload") {
			state.activeSessionIds.delete(sessionId);
			try {
				await markSessionScratchClosed(ctx.cwd, sessionId);
			} catch {
				// Ignore errors during shutdown.
			}
		}
		syncChildSessionHook();
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const state = getSharedState();
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (sessionId) {
			state.activeSessionIds.add(sessionId);
		}
		try {
			if (ctx.cwd && fs.existsSync(ctx.cwd)) {
				await ensureScratchClosure(ctx.cwd);
			}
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
		const state = getSharedState();
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (sessionId && state.openInstances.has(instanceToken)) {
			state.activeSessionIds.add(sessionId);
		}

		let targetPaths: string[] = [];
		// Every local write target, deletions included: the state-file block sees them all.
		let localWritePaths: string[] = [];
		// Targets that create or change files; a deletion (`rm`, `rmdir`) never registers a scratch directory.
		let scratchTouchPaths: string[] = [];
		let namedStateFile: string | undefined;
		const isFileTool = event.toolName === "write" || event.toolName === "edit";

		if (isFileTool) {
			const input = event.input as { path?: unknown; file_path?: unknown } | undefined;
			const rawPath = typeof input?.path === "string" ? input.path : typeof input?.file_path === "string" ? input.file_path : undefined;
			if (!rawPath) return undefined;
			// Judge the file Pi's tool will touch, not the raw argument (`@/x` and `file:///x` both mean `/x`).
			// Past this normalization Pi takes the path as written, so every check below reads it literally.
			let filePath: string;
			try {
				filePath = normalizeFileToolPath(rawPath);
			} catch (error) {
				return {
					block: true,
					reason: `Blocked write to "${rawPath}": ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			targetPaths = [filePath];
			localWritePaths = [filePath];
			scratchTouchPaths = [filePath];
		} else if (event.toolName === "bash") {
			const input = event.input as { command?: unknown } | undefined;
			const command = typeof input?.command === "string" ? input.command : undefined;
			if (!command || !command.trim()) return undefined;
			// The extractor reads each word the way bash does and resolves it, so every check below reads these paths literally too.
			// A command that names a state file counts whatever it is, not only the writes the extractor knows.
			const inspected = inspectBashCommand(command, ctx.cwd, ctx.cwd, managedStateFiles(ctx.cwd));
			localWritePaths = inspected.writeTargets.map((target) => target.path);
			scratchTouchPaths = inspected.writeTargets.filter((target) => !target.deletes).map((target) => target.path);
			namedStateFile = inspected.namedStateFile;
			targetPaths = localWritePaths;
		} else if (event.toolName === "process_start") {
			const input = event.input as { command?: unknown; cwd?: unknown } | undefined;
			const command = typeof input?.command === "string" ? input.command : undefined;
			const rawCwd = typeof input?.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
			const cleanedCwd = rawCwd ? (rawCwd.startsWith("@") ? rawCwd.slice(1) : rawCwd) : undefined;
			if ((!command || !command.trim()) && !cleanedCwd) return undefined;
			const targetCwd = cleanedCwd ? resolveLiteralPath(cleanedCwd, ctx.cwd) : ctx.cwd;
			if (command && command.trim()) {
				const inspected = inspectBashCommand(command, targetCwd, ctx.cwd, managedStateFiles(ctx.cwd));
				localWritePaths = inspected.writeTargets.map((target) => target.path);
				scratchTouchPaths = inspected.writeTargets.filter((target) => !target.deletes).map((target) => target.path);
				namedStateFile = inspected.namedStateFile;
			}
			// Keep raw `cleanedCwd` first so `isRelativeParentTraversal` still fires in `evaluatePathAccess`.
			targetPaths = [...(cleanedCwd ? [cleanedCwd] : []), ...localWritePaths];
		} else if (event.toolName === "agent_browser") {
			const input = event.input as { argv?: unknown; cwd?: unknown } | undefined;
			const argv = Array.isArray(input?.argv)
				? input.argv.filter((arg): arg is string => typeof arg === "string")
				: [];
			const rawCwd = typeof input?.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
			if (argv.length === 0 && !rawCwd) return undefined;
			const targetCwd = rawCwd ? resolveLiteralPath(rawCwd, ctx.cwd) : ctx.cwd;
			const writeTargets = extractAgentBrowserWriteTargets(argv, targetCwd);
			localWritePaths = writeTargets;
			scratchTouchPaths = writeTargets;
			// Keep raw `rawCwd` first so `isRelativeParentTraversal` still fires in `evaluatePathAccess`.
			targetPaths = [...(rawCwd ? [rawCwd] : []), ...localWritePaths];
		} else if (event.toolName === "agent_desktop") {
			const input = event.input as { argv?: unknown; cwd?: unknown } | undefined;
			const argv = Array.isArray(input?.argv)
				? input.argv.filter((arg): arg is string => typeof arg === "string" && arg.trim().length > 0)
				: [];
			const rawCwd = typeof input?.cwd === "string" ? input.cwd : undefined;
			if (argv.length === 0) return undefined;
			const normalizedCwd = normalizeAgentDesktopCwd(rawCwd);
			const targetCwd = normalizedCwd ? resolveLiteralPath(normalizedCwd, ctx.cwd) : ctx.cwd;
			const writeTargets = extractAgentDesktopWriteTargets(argv, targetCwd);
			if (writeTargets.length === 0) return undefined;
			localWritePaths = writeTargets;
			scratchTouchPaths = writeTargets;
			targetPaths = writeTargets;
		} else {
			return undefined;
		}

		// The guard's own state and <cwd>/.git are never a tool's to write: no prompt, and no allow list unblocks them.
		const managedFile = findManagedStateFile(localWritePaths, ctx.cwd) ?? namedStateFile;
		if (managedFile) {
			if (managedFile === projectGitFilePath(ctx.cwd)) {
				return {
					block: true,
					reason: `Blocked write to "${managedFile}": modifying the project ".git" entry directly is not allowed because it controls Git metadata path access.`,
				};
			}
			return {
				block: true,
				reason: `Blocked write to "${managedFile}": this file is managed by the scratch extension and tool calls cannot change it. The user changes it with "/scratch allow <path>" or "/scratch deny <path>".`,
			};
		}

		// Scratch directories this call touches; a path whose first segment is no valid scratch name registers nothing.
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
		// Refuse before any approval prompt: a call that would hold too many scratch directories never runs.
		if (sessionId && touchedScratchDirs.length > 0) {
			try {
				assertScratchQuota(
					await readRegistry(ctx.cwd),
					sessionId,
					touchedScratchDirs,
					SCRATCH_LIMITS.maxHeldPerSession,
					{ activeSessionIds: state.activeSessionIds },
				);
			} catch (error) {
				if (!(error instanceof ScratchQuotaError)) throw error;
				recordQuotaRefusal(error);
				return { block: true, reason: error.message };
			}
		}

		const policy = await readProjectPolicy(ctx.cwd);
		const sessionAllowed = getEffectiveSessionAllowedPaths(ctx);
		const seenResolved = new Set<string>();

		for (const rawTarget of targetPaths) {
			const check = evaluatePathAccess({
				targetPath: rawTarget,
				cwd: ctx.cwd,
				literal: true,
				sessionAllowed,
				projectAllowed: policy.allowedPaths,
			});

			const resolvedPath = check.resolvedPath;
			if (seenResolved.has(resolvedPath)) continue;
			seenResolved.add(resolvedPath);

			if (check.allowed) continue;

			const blockedReason = `Blocked write outside project working directory: "${resolvedPath}". Use "${scratchDir(ctx.cwd)}/<name>" for scratch directories or "/tmp" for temporary files, or ask the user to run "/scratch allow ${resolvedPath}".`;

			if (!ctx.hasUI || isChildSession(ctx) || typeof ctx.ui?.select !== "function") {
				return {
					block: true,
					reason: blockedReason,
				};
			}

			const choice = await ctx.ui.select(
				`Allow write outside project (${resolvedPath})?`,
				["Allow once", "Allow for this session", "Allow for this project", "Deny"],
			);

			if (choice === "Allow once") {
				continue;
			}

			// Both lasting choices cover exactly the path the prompt shows, never its parent directory.
			if (choice === "Allow for this session") {
				addSessionAllowedPath(ctx, resolvedPath);
				sessionAllowed.add(resolvedPath);
				continue;
			}

			if (choice === "Allow for this project") {
				const saved = await allowProjectPath(ctx.cwd, resolvedPath, true);
				policy.allowedPaths.push(saved);
				addSessionAllowedPath(ctx, saved);
				sessionAllowed.add(saved);
				continue;
			}

			return {
				block: true,
				reason: blockedReason,
			};
		}

		// Auto-register any scratch directory touched under <cwd>/.pi/scratch/<name>.
		for (const name of touchedScratchDirs) {
			const result = await touchScratch(ctx.cwd, {
				name,
				sessionId,
				sessionTitle: typeof pi.getSessionName === "function" ? pi.getSessionName() : undefined,
				pid: process.pid,
				activeSessionIds: state.activeSessionIds,
			});
			recordTouch(result, "guard");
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

			if (params.action === "create") {
				if (!params.name) {
					throw new Error('Scratch "name" is required for action "create".');
				}
				const ttlMs = typeof params.ttlHours === "number" ? Math.round(params.ttlHours * 3600_000) : undefined;
				let result: ScratchTouchResult;
				try {
					result = await touchScratch(ctx.cwd, {
						name: params.name,
						purpose: params.purpose,
						sessionId,
						sessionTitle,
						pid: process.pid,
						ttlMs,
						maxHeld: SCRATCH_LIMITS.maxHeldPerSession,
						activeSessionIds: getSharedState().activeSessionIds,
					});
				} catch (error) {
					if (error instanceof ScratchQuotaError) recordQuotaRefusal(error);
					throw error;
				}
				recordTouch(result, "tool");
				const entry = result.entry;
				return {
					content: [
						{
							type: "text",
							text: `Scratch "${entry.name}" ready at ${entry.path}${entry.purpose ? ` (${entry.purpose})` : ""}.${result.ownedByOther ? " Another active session owns it; it does not count toward this session's quota." : ""}`,
						},
					],
					details: { action: "create", scratch: entry },
				};
			}

			if (params.action === "release") {
				if (!params.name) {
					throw new Error('Scratch "name" is required for action "release".');
				}
				const outcome = await releaseAndCollectScratch({
					cwd: ctx.cwd,
					name: params.name,
					sessionId,
					activeSessionIds: getSharedState().activeSessionIds,
				});
				if (!outcome) {
					throw new Error(`Scratch "${params.name}" does not exist.`);
				}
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
				return {
					content: [{ type: "text", text }],
					details: { action: "release", scratch: entry, status: report.status, reasons: report.reasons, removed },
				};
			}

			if (params.action === "pin" || params.action === "unpin") {
				if (!params.name) {
					throw new Error(`Scratch "name" is required for action "${params.action}".`);
				}
				const pinned = params.action === "pin";
				const entry = await setScratchPin(ctx.cwd, params.name, pinned);
				if (!entry) {
					throw new Error(`Scratch "${params.name}" does not exist.`);
				}
				return {
					content: [
						{
							type: "text",
							text: `${pinned ? "Pinned" : "Unpinned"} scratch "${entry.name}" (${entry.path}).`,
						},
					],
					details: { action: params.action, scratch: entry },
				};
			}

			// action === "list"
			const entries = await syncScratchDirs(ctx.cwd);
			const activeIds = getSharedState().activeSessionIds;
			const reports = await Promise.all(
				entries.map((entry) => inspectScratchSafety(entry, { activeSessionIds: activeIds })),
			);
			if (reports.length === 0) {
				return {
					content: [{ type: "text", text: `No scratch directories in ${scratchDir(ctx.cwd)}.` }],
					details: { action: "list", scratchDirs: [] },
				};
			}
			const lines = reports.map(
				(r) =>
					`- ${r.entry.name}${r.entry.legacy ? " (legacy)" : ""} [${r.status}] (${r.reasons.join(", ")}) — ${r.entry.path}${r.entry.purpose ? ` (${r.entry.purpose})` : ""}`,
			);
			return {
				content: [{ type: "text", text: `Scratch directories in ${scratchDir(ctx.cwd)}:\n${lines.join("\n")}` }],
				details: { action: "list", scratchDirs: reports },
			};
		},
	});

	async function handleScratchCommand(args: string, ctx: ExtensionCommandContext, commandName: "scratch" | "workspace"): Promise<void> {
		pi.appendEntry("pi-extensions.command", { command: commandName, kind: "extension", extension: "scratch" });
		const trimmed = args.trim();
		const tokens = trimmed ? trimmed.split(/\s+/) : [];
		const subcommand = (tokens[0] ?? "list").toLowerCase();
		const rest = tokens.slice(1);

		if (!trimmed || subcommand === "list") {
			const entries = await syncScratchDirs(ctx.cwd);
			const activeIds = getSharedState().activeSessionIds;
			const reports = await Promise.all(
				entries.map((entry) => inspectScratchSafety(entry, { activeSessionIds: activeIds })),
			);
			const policy = await readProjectPolicy(ctx.cwd);
			const sessionAllowed = [...getEffectiveSessionAllowedPaths(ctx)];

			const lines: string[] = [];
			if (reports.length === 0) {
				lines.push(`No scratch directories in ${scratchDir(ctx.cwd)}.`);
			} else {
				lines.push(`Scratch directories in ${scratchDir(ctx.cwd)}:`);
				for (const report of reports) {
					const purposePart = report.entry.purpose ? ` — ${report.entry.purpose}` : "";
					const legacyTag = report.entry.legacy ? " [legacy]" : "";
					lines.push(
						`  ${report.entry.name}${legacyTag}: ${report.status} (${report.reasons.join(", ")}, ${formatBytes(report.sizeBytes)})${purposePart} [${report.entry.path}]`,
					);
				}
			}

			const allowedCombined = [...new Set([...policy.allowedPaths, ...sessionAllowed])];
			if (allowedCombined.length > 0) {
				lines.push(`Allowed external paths: ${allowedCombined.join(", ")}`);
			}

			ctx.ui.notify(lines.join("\n"), "info");
			return;
		}

		if (subcommand === "allow") {
			const rawPath = trimmed.slice(tokens[0]!.length).trim();
			if (!rawPath) {
				ctx.ui.notify("Usage: /scratch allow <path>", "warning");
				return;
			}
			const canonical = await allowProjectPath(ctx.cwd, rawPath);
			addSessionAllowedPath(ctx, canonical);
			ctx.ui.notify(`Allowed external path: ${canonical}`, "info");
			return;
		}

		if (subcommand === "deny") {
			const rawPath = trimmed.slice(tokens[0]!.length).trim();
			if (!rawPath) {
				ctx.ui.notify("Usage: /scratch deny <path>", "warning");
				return;
			}
			const canonical = await denyProjectPath(ctx.cwd, rawPath);
			const state = getSharedState();
			for (const set of state.sessionAllowedPaths.values()) {
				for (const entry of [...set]) {
					if (containsPath(canonical, resolveLiteralPath(entry, ctx.cwd))) {
						set.delete(entry);
					}
				}
			}
			ctx.ui.notify(`Denied external path: ${canonical}`, "info");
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
			if (!updated) {
				ctx.ui.notify(`Scratch "${name}" not found.`, "warning");
				return;
			}
			ctx.ui.notify(`${pinned ? "Pinned" : "Unpinned"} scratch "${name}".`, "info");
			return;
		}

		if (subcommand === "gc") {
			const dryRun = rest.includes("--dry-run");
			const yes = rest.includes("--yes");
			const allProjects = rest.includes("--all");
			const activeIds = getSharedState().activeSessionIds;

			const started = Date.now();
			const result = await runScratchGc({
				cwd: ctx.cwd,
				allProjects,
				dryRun,
				activeSessionIds: activeIds,
				confirmReview:
					ctx.hasUI && !yes && !dryRun && typeof ctx.ui?.select === "function"
						? async (report) => {
								const choice = await ctx.ui.select(
									`Scratch "${report.entry.name}" needs review (${report.reasons.join(", ")}). Action?`,
									["Keep for now", "Pin permanently", "Remove anyway"],
								);
								if (choice === "Remove anyway") return "remove";
								if (choice === "Pin permanently") return "pin";
								return "skip";
							}
						: undefined,
			});

			if (!dryRun) {
				emitTelemetry(sweepTelemetry("manual", result, Date.now() - started));
			}
			const removedNames = result.removed.map((r) => r.entry.name).join(", ") || "none";
			const keptNames = result.kept.map((r) => `${r.entry.name} (${r.status})`).join(", ") || "none";
			const pinnedNames = result.pinned.map((r) => r.entry.name).join(", ");
			const parts = [
				`${dryRun ? "[Dry run] " : ""}Scratch GC complete:`,
				`Removed (${result.removed.length}): ${removedNames}`,
				`Kept (${result.kept.length}): ${keptNames}`,
			];
			if (result.pinned.length > 0) {
				parts.push(`Newly pinned (${result.pinned.length}): ${pinnedNames}`);
			}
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
		handler: (args, ctx) => handleScratchCommand(args, ctx, "scratch"),
	});

	// Hidden transition-compatibility alias for one release cycle (RFC-008 §4.4).
	pi.registerCommand("workspace", {
		description: "Deprecated alias for /scratch; use /scratch instead",
		handler: async (args, ctx) => {
			ctx.ui.notify("Deprecated: /workspace has been renamed to /scratch. Use /scratch instead.", "warning");
			await handleScratchCommand(args, ctx, "workspace");
		},
	});
}
