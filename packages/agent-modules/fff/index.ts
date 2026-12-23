/**
 * pi-fff: FFF-powered file search extension for pi.
 * Runs against a shared out-of-process IPC sidecar across sessions, /reload, and subagents.
 */

import fs from "node:fs";
import nodePath from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GrepCursor, GrepMode, GrepResult, SearchResult } from "@ff-labs/fff-node";
import { type Static, type TSchema, Type } from "typebox";
import {
	createAgentHostContext,
	resolveHostAgentDir,
	type AgentHostContext,
	type ChildSessionHook,
} from "../host-context.ts";
import { type EnsureRootResult, type FffBackend, getSharedFffBackend, SCAN_TIMEOUT_MS } from "./client.ts";
import { type FffMode, loadConfig, VALID_MODES } from "./config.ts";
import { canonicalRoot, type DbPaths, HOME_DIR, isFsRoot, isHomeDir, piDataDir, resolveDbPaths } from "./paths.ts";
import { buildQuery, rootCovers, routePathConstraint } from "./query.ts";

// ---------------------------------------------------------------------------
// Constants & per-host state
// ---------------------------------------------------------------------------

const SESSION_LINK_TYPE = "pi-extensions.session-link";
const LOAD_PROBE_EVENT = "pi-fff:load-probe";

export type { ChildSessionHook };

interface FffHostState {
	boundApis: WeakSet<object>;
	openInstances: Set<object>;
	cursors: CursorStore;
}

interface ToolNames {
	grep: string;
	find: string;
	multiGrep: string;
}

interface FindCursor {
	query: string;
	pattern: string;
	pageSize: number;
	nextPageIndex: number;
	auxRoot?: string;
}

interface CursorStore {
	grep: Map<string, GrepCursor>;
	find: Map<string, FindCursor>;
	seq: number;
}

const DEFAULT_GREP_LIMIT = 20;
const DEFAULT_FIND_LIMIT = 30;
export const FIND_LIMIT_MAX = 200;
export const FIND_MAX_OUTPUT_BYTES = 32 * 1024;
const GREP_PAGE_SIZE_MAX = 50;
// Keep decoupled from pageSize so same-file overflow stays reachable via cursor (#825).
const GREP_MAX_MATCHES_PER_FILE = 200;
const GREP_CONTEXT_MAX = 20;
const GREP_MAX_LINE_LENGTH = 500;
const GREP_TIME_BUDGET_MS = 10_000;
const CURSOR_CACHE_MAX = 1_000;
const HOT_FRECENCY = 25;
const WARM_FRECENCY = 20;
const FIND_WEAK_SAMPLE_SIZE = 5;

const HOME_SCAN_STATUS_KEY = "fff";
const HOME_SCAN_POLL_MS = 1_000;
const HOME_SCAN_DISABLE_HINT =
	'You can prevent home dir indexing with --fff-enable-home-scan=false, FFF_ENABLE_HOME_SCAN=0, or "enableHomeDirScanning": false in pi-fff.json. ' +
	'To keep indexing but silence this warning use --fff-warn-home-scan=false, FFF_WARN_HOME_SCAN=0, or "warnOnHomeDirScan": false in pi-fff.json.';

const FFF_TOOL_NAMES: ToolNames = { grep: "ffgrep", find: "fffind", multiGrep: "fff-multi-grep" };
const OVERRIDE_TOOL_NAMES: ToolNames = { grep: "grep", find: "find", multiGrep: "multi_grep" };

const FFF_FLAGS: readonly [string, "string" | "boolean", string][] = [
	["fff-mode", "string", "FFF mode: tools-and-ui | tools-only | override"],
	["fff-frecency-db", "string", "Path to the frecency database (overrides FFF_FRECENCY_DB env)"],
	["fff-history-db", "string", "Path to the query history database (overrides FFF_HISTORY_DB env)"],
	["fff-enable-root-scan", "boolean", "Allow indexing when launched from the filesystem root (also: FFF_ENABLE_ROOT_SCAN env)"],
	[
		"fff-enable-home-scan",
		"boolean",
		"Index the home dir when launched from $HOME (default true; disable with --fff-enable-home-scan=false or FFF_ENABLE_HOME_SCAN=0)",
	],
	[
		"fff-follow-symlinks",
		"boolean",
		"Index through directory symlinks, e.g. a git worktree or stow layout (default true; disable with --fff-follow-symlinks=false or FFF_FOLLOW_SYMLINKS=0)",
	],
	[
		"fff-warn-home-scan",
		"boolean",
		"Warn when indexing $HOME (default true; silence with --fff-warn-home-scan=false or FFF_WARN_HOME_SCAN=0)",
	],
];

const WILDCARD_ONLY_RE = /^(?:[.^$]*(?:[.][*+?]|\*|\+)[.^$]*|[.^$\s]*|\.\*\??|\.\*[+?]?|\.\+\??|\.|\*|\?)$/;
const FILE_EXT_RE = /\.[a-zA-Z][a-zA-Z0-9]{0,9}$/;

const errMsg = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const resolveToolNames = (mode: FffMode): ToolNames => (mode === "override" ? OVERRIDE_TOOL_NAMES : FFF_TOOL_NAMES);
const toolNameList = (names: ToolNames): string[] => [names.grep, names.find, names.multiGrep];

const getHostFffState = (host: AgentHostContext): FffHostState =>
	host.getOrCreateState("fff.state", () => ({
		boundApis: new WeakSet(),
		openInstances: new Set(),
		cursors: { grep: new Map(), find: new Map(), seq: 0 },
	}));

function hasAnyTool(pi: ExtensionAPI, names: readonly string[], fallback: boolean): boolean {
	const api = pi as { getAllTools?: () => Array<{ name?: unknown }> };
	if (typeof api.getAllTools !== "function") return fallback;
	try {
		const allTools = api.getAllTools();
		if (!Array.isArray(allTools)) return fallback;
		return allTools.some((tool) => typeof tool?.name === "string" && names.includes(tool.name));
	} catch {
		return fallback;
	}
}

function isChildSession(ctx: Pick<ExtensionContext, "mode" | "sessionManager">): boolean {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return true;
	const entries = ctx.sessionManager?.getEntries?.() ?? [];
	return entries.some((entry) => entry.type === "custom" && entry.customType === SESSION_LINK_TYPE);
}

function isLinkedGitWorktree(dir: string): boolean {
	let current = canonicalRoot(dir);
	for (;;) {
		try {
			return fs.statSync(nodePath.join(current, ".git")).isFile();
		} catch {
			// Walk up to parent directory.
		}
		const parent = nodePath.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

function putCursor<K extends "grep" | "find">(
	store: CursorStore,
	kind: K,
	prefix: string,
	value: CursorStore[K] extends Map<string, infer V> ? V : never,
): string {
	const map = store[kind] as Map<string, unknown>;
	const id = `${prefix}${++store.seq}`;
	map.delete(id);
	map.set(id, value);
	while (map.size > CURSOR_CACHE_MAX) {
		const first = map.keys().next().value;
		if (first === undefined) break;
		map.delete(first);
	}
	return id;
}

// ---------------------------------------------------------------------------
// Formatting & parsing helpers
// ---------------------------------------------------------------------------

function truncateLine(line: string, max = GREP_MAX_LINE_LENGTH): string {
	const trimmed = line.trim();
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}...`;
}

function clampContext(context: number | undefined): number {
	return !context || context < 0 ? 0 : Math.min(Math.floor(context), GREP_CONTEXT_MAX);
}

// Single-tag annotation shared by find and grep file headers: git-dirty beats frecency.
export function fffFileAnnotation(item: { gitStatus?: string; totalFrecencyScore?: number; accessFrecencyScore?: number }): string {
	const git = item.gitStatus;
	if (git && git !== "clean" && git !== "unknown") return `  [${git} in git]`;
	const frecency = item.totalFrecencyScore ?? item.accessFrecencyScore ?? 0;
	if (frecency >= HOT_FRECENCY) return "  [VERY often touched file]";
	if (frecency >= WARM_FRECENCY) return "  [often touched file]";
	return "";
}

// DO NOT RESORT OUTPUT — preserves native frecency ordering across files.
function formatGrepOutput(result: GrepResult): string {
	if (result.items.length === 0) return "No matches found";
	const lines: string[] = [];
	let currentFile = "";
	for (const match of result.items) {
		if (match.relativePath !== currentFile) {
			if (lines.length > 0) lines.push("");
			currentFile = match.relativePath;
			lines.push(`${currentFile}${fffFileAnnotation(match)}`);
		}
		match.contextBefore?.forEach((line, i) => {
			lines.push(` ${match.lineNumber - match.contextBefore!.length + i}- ${truncateLine(line)}`);
		});
		lines.push(` ${match.lineNumber}: ${truncateLine(match.lineContent)}`);
		match.contextAfter?.forEach((line, i) => {
			lines.push(` ${match.lineNumber + 1 + i}- ${truncateLine(line)}`);
		});
	}
	return lines.join("\n");
}

function clampFindLimit(limit: number | undefined): number {
	if (limit === undefined || Number.isNaN(limit) || limit === 0) return DEFAULT_FIND_LIMIT;
	if (limit <= 1) return 1;
	if (limit >= FIND_LIMIT_MAX) return FIND_LIMIT_MAX;
	return Math.floor(limit);
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const suffix = "...";
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	const budget = Math.max(0, maxBytes - suffixBytes);
	if (budget === 0) return suffix.slice(0, maxBytes);
	let end = 0;
	let bytes = 0;
	for (const ch of text) {
		const chBytes = Buffer.byteLength(ch, "utf8");
		if (bytes + chBytes > budget) break;
		bytes += chBytes;
		end += ch.length;
	}
	return `${text.slice(0, end)}${suffix}`;
}

function formatFindOutput(
	result: SearchResult,
	limit: number,
	pattern: string,
	maxBytes = FIND_MAX_OUTPUT_BYTES,
): { output: string; weak: boolean; shownCount: number; candidateCount: number; byteCapped: boolean } {
	if (result.items.length === 0) {
		return { output: "No files found matching pattern", weak: false, shownCount: 0, candidateCount: 0, byteCapped: false };
	}
	const topScore = result.scores[0]?.total ?? 0;
	const weak = topScore < Math.floor((pattern.length * 12 * 50) / 100);
	const candidates = result.items.slice(0, weak ? Math.min(FIND_WEAK_SAMPLE_SIZE, limit) : limit);
	const lines: string[] = [];
	let usedBytes = 0;
	let byteCapped = false;
	for (const item of candidates) {
		const line = `${item.relativePath}${fffFileAnnotation(item)}`;
		const sepBytes = lines.length > 0 ? 1 : 0;
		const lineBytes = Buffer.byteLength(line, "utf8");
		if (lines.length === 0 && lineBytes > maxBytes) {
			lines.push(truncateUtf8Bytes(line, maxBytes));
			byteCapped = true;
			break;
		}
		if (usedBytes + sepBytes + lineBytes > maxBytes) {
			byteCapped = true;
			break;
		}
		lines.push(line);
		usedBytes += sepBytes + lineBytes;
	}
	return {
		output: lines.join("\n"),
		weak,
		shownCount: lines.length,
		candidateCount: candidates.length,
		byteCapped,
	};
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (value === "1" || value === "true") return true;
	if (value === "0" || value === "false") return false;
	return undefined;
}

function parseMode(value: unknown): FffMode | undefined {
	return typeof value === "string" && VALID_MODES.includes(value as FffMode) ? (value as FffMode) : undefined;
}

function appendNotices(output: string, notices: string[]): string {
	return notices.length > 0 ? `${output}\n\n[${notices.join(". ")}]` : output;
}

function textResult<T>(text: string, details: T): AgentToolResult<T> {
	return { content: [{ type: "text", text }], details };
}

function grepPaging(cursors: CursorStore, params: { limit?: number; context?: number; cursor?: string }) {
	const rawLimit = !params.limit || Number.isNaN(params.limit) ? DEFAULT_GREP_LIMIT : params.limit;
	const effectiveLimit = Math.max(1, Math.floor(rawLimit));
	return {
		effectiveLimit,
		pageSize: Math.min(effectiveLimit, GREP_PAGE_SIZE_MAX),
		context: clampContext(params.context),
		cursor: (params.cursor ? cursors.grep.get(params.cursor) : null) ?? null,
	};
}

// ---------------------------------------------------------------------------
// Tool parameter schemas
// ---------------------------------------------------------------------------

const pathConstraintSchema = Type.Optional(
	Type.String({
		description:
			"Path constraint. Directory prefix (src/ or src/foo/), bare filename with extension (main.rs), existing file without one (docker/Dockerfile), or glob (*.ts, src/**/*.cc, {src,lib}/**). Applied to the full repo-relative path. Absolute, ~/, and ../ paths outside the workspace are also supported and searched with a separate index.",
	}),
);

const excludePathsSchema = Type.Optional(
	Type.Union([Type.String(), Type.Array(Type.String())], {
		description:
			"Exclude paths (comma/space-separated or array). Same syntax as path: directory prefix ('test/'), filename with extension ('config.json'), or glob ('*.min.js', '**/*.{rs,go}'). A leading '!' is optional and ignored — both 'test/' and '!test/' work. Example: 'test/,*.min.js,!vendor/'.",
	}),
);

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (literal text or regex)" }),
	path: pathConstraintSchema,
	exclude: excludePathsSchema,
	caseSensitive: Type.Optional(
		Type.Boolean({
			description: "Force case-sensitive matching. Default uses smart-case (case-insensitive when pattern is all lowercase).",
		}),
	),
	context: Type.Optional(Type.Number({ description: `Context lines before+after each match (0-${GREP_CONTEXT_MAX})` })),
	limit: Type.Optional(Type.Number({ description: `Max matches (default ${DEFAULT_GREP_LIMIT})` })),
	cursor: Type.Optional(Type.String({ description: "Pagination cursor from previous result" })),
});

const findSchema = Type.Object({
	pattern: Type.String({
		description:
			"Fuzzy filename search and glob search. Frecency-ranked, git-aware. Multi-word = narrower (AND) not bound to order, use for multi word related concept search. Prefer this over ls/find/bash as the first exploration step whenever the user names a concept, feature, or symbol — it surfaces the relevant files in one call. Only use ls/read on a directory when you specifically need the alphabetical layout of an unknown repo, or when a concept search returned nothing.",
	}),
	path: pathConstraintSchema,
	exclude: excludePathsSchema,
	limit: Type.Optional(Type.Number({ description: `Max results per page (default ${DEFAULT_FIND_LIMIT}, max ${FIND_LIMIT_MAX})` })),
	cursor: Type.Optional(Type.String({ description: "Pagination cursor from previous result" })),
});

const multiGrepSchema = Type.Object({
	patterns: Type.Array(Type.String(), {
		description: "Literal patterns (OR). Include snake_case/camelCase/PascalCase variants.",
	}),
	constraints: Type.Optional(Type.String({ description: "File filter, e.g. '*.{ts,tsx} !test/'" })),
	context: Type.Optional(Type.Number({ description: `Context lines before+after (0-${GREP_CONTEXT_MAX})` })),
	limit: Type.Optional(Type.Number({ description: `Max matches (default ${DEFAULT_GREP_LIMIT})` })),
	cursor: Type.Optional(Type.String({ description: "Pagination cursor" })),
});

type ToolExecuteFn = ToolDefinition<TSchema, unknown, unknown>["execute"];
type PendingToolDefinition<TParams extends TSchema, TDetails = unknown, TState = unknown> = Omit<
	ToolDefinition<TSchema, TDetails, TState>,
	"name" | "label" | "parameters" | "promptGuidelines" | "execute" | "renderCall" | "renderResult"
> & {
	parameters: TParams;
	promptGuidelines?: (names: ToolNames) => string[];
	execute: (
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: Parameters<ToolDefinition<TSchema, TDetails, TState>["execute"]>[3],
		ctx: Parameters<ToolExecuteFn>[4],
	) => Promise<AgentToolResult<TDetails>>;
};

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export interface FffExtensionOptions {
	backend?: FffBackend;
	agentDir?: string;
	host?: AgentHostContext;
}

export function createFffExtension(options?: FffExtensionOptions): ExtensionFactory {
	const host = options?.host ?? createAgentHostContext();
	const hostState = getHostFffState(host);
	const cursors = hostState.cursors;
	const storeCursor = (cursor: GrepCursor): string => putCursor(cursors, "grep", "fff_c", cursor);
	const storeFindCursor = (cursor: FindCursor): string => putCursor(cursors, "find", "", cursor);
	const getFindCursor = (id: string): FindCursor | undefined => cursors.find.get(id);

	const childHook: ChildSessionHook = {
		name: "fff",
		extensionFactory: (childPi: ExtensionAPI) => activateFffExtension(childPi, true),
	};

	function activateFffExtension(pi: ExtensionAPI, fromChildHook: boolean): void {
		if (hostState.boundApis.has(pi)) return;
		if (fromChildHook && hasAnyTool(pi, [FFF_TOOL_NAMES.find, FFF_TOOL_NAMES.grep], false)) return;

		// Deduplicate when a child session loads `fff` both directly and via `childSessionHooks`.
		let inLoadPass = true;
		const events = (
			pi as {
				events?: {
					emit?: (channel: string, data: unknown) => void;
					on?: (channel: string, handler: (data: unknown) => void) => unknown;
				};
			}
		).events;
		if (events && typeof events.emit === "function" && typeof events.on === "function") {
			const probe = { alreadyLoaded: false };
			events.emit(LOAD_PROBE_EVENT, probe);
			if (probe.alreadyLoaded) return;
			events.on(LOAD_PROBE_EVENT, (data) => {
				if (inLoadPass && data && typeof data === "object") {
					(data as { alreadyLoaded: boolean }).alreadyLoaded = true;
				}
			});
		}

		hostState.boundApis.add(pi);
		const instanceToken = {};
		const resolveBackend = (): FffBackend => options?.backend ?? getSharedFffBackend(host);
		const agentDir = options?.agentDir ?? resolveHostAgentDir(host) ?? piDataDir();
		const config = loadConfig(agentDir);

		let activeCwd = "";
		let currentWorkspaceRoot: string | null = null;
		let childSession = fromChildHook;
		let startupConfigResolved = false;

		let currentMode: FffMode = "tools-and-ui";
		let toolNames = resolveToolNames(currentMode);
		let resolvedDbPaths: DbPaths | undefined;
		let enableFsRootScanning = false;
		let enableHomeDirScanning = true;
		let warnOnHomeDirScan = true;
		let followSymlinks = true;

		let uiCtx: {
			mode?: string;
			ui: {
				notify: (message: string, type?: "info" | "warning" | "error") => void;
				setStatus?: (key: string, text: string | undefined) => void;
			};
		} | null = null;
		let reportedDbFallback = false;
		let homeScanTimer: ReturnType<typeof setInterval> | null = null;
		let homeScanGeneration = 0;
		let homeScanInFlight = false;

		// Startup option precedence: CLI flag > env var > pi-fff.json > fallback.
		function getConfigValue<T>(
			flagName: string,
			envName: string,
			fileValue: T | undefined,
			fallback: T,
			parse: (value: unknown) => T | undefined = (value) => value as T,
		): T {
			for (const raw of [pi.getFlag(flagName), process.env[envName]]) {
				if (raw !== undefined) {
					const parsed = parse(raw);
					if (parsed !== undefined) return parsed;
				}
			}
			return fileValue ?? fallback;
		}

		function setMode(mode: FffMode): void {
			currentMode = mode;
			toolNames = resolveToolNames(mode);
		}

		function resolveStartupConfig(): DbPaths {
			setMode(fromChildHook ? "tools-only" : getConfigValue("fff-mode", "PI_FFF_MODE", config.mode, "tools-and-ui", parseMode));
			resolvedDbPaths = resolveDbPaths(
				{
					frecency: getConfigValue("fff-frecency-db", "FFF_FRECENCY_DB", config.frecencyDbPath, undefined),
					history: getConfigValue("fff-history-db", "FFF_HISTORY_DB", config.historyDbPath, undefined),
				},
				agentDir,
			);
			enableFsRootScanning = getConfigValue(
				"fff-enable-root-scan",
				"FFF_ENABLE_ROOT_SCAN",
				config.enableFsRootScanning,
				false,
				parseBoolean,
			);
			enableHomeDirScanning = getConfigValue(
				"fff-enable-home-scan",
				"FFF_ENABLE_HOME_SCAN",
				config.enableHomeDirScanning,
				true,
				parseBoolean,
			);
			warnOnHomeDirScan = getConfigValue("fff-warn-home-scan", "FFF_WARN_HOME_SCAN", config.warnOnHomeDirScan, true, parseBoolean);
			followSymlinks = getConfigValue("fff-follow-symlinks", "FFF_FOLLOW_SYMLINKS", config.followSymlinks, true, parseBoolean);
			startupConfigResolved = true;
			return resolvedDbPaths;
		}

		function warnHomeDirScan(root: string): void {
			if (childSession || !warnOnHomeDirScan) return;
			uiCtx?.ui.notify(
				`(fff): Your cwd (${root}) is too large. Indexing will take additional time and resources.\n${HOME_SCAN_DISABLE_HINT}`,
				"warning",
			);
		}

		function notifyDbFallback(error: string): void {
			if (childSession || reportedDbFallback || !uiCtx) return;
			reportedDbFallback = true;
			uiCtx.ui.notify(`(fff): Failed to open frecency/history database (${error}). Continuing without frecency persistence.`, "error");
		}

		function scanOptOutReason(cwd: string): string | null {
			if (!enableHomeDirScanning && isHomeDir(cwd)) {
				return `(fff): cwd is $HOME and "enableHomeDirScanning" is false, so FFF search is disabled for this session. Start pi from a project directory, or set "enableHomeDirScanning": true / --fff-enable-home-scan=true to index $HOME.`;
			}
			if (!enableFsRootScanning && isFsRoot(cwd)) {
				return `(fff): cwd is the filesystem root and "enableFsRootScanning" is false, so FFF search is disabled for this session. Start pi from a project directory, or set "enableFsRootScanning": true / --fff-enable-root-scan=true to index it.`;
			}
			return null;
		}

		async function ensureConfiguredRoot(
			basePath: string,
			kind: "workspace" | "aux",
			signal?: AbortSignal,
			exact?: boolean,
		): Promise<EnsureRootResult> {
			const dbPaths = startupConfigResolved && resolvedDbPaths ? resolvedDbPaths : resolveStartupConfig();
			const res = await resolveBackend().ensureRoot(
				{
					basePath,
					kind,
					...(exact ? { exact: true } : {}),
					frecencyDbPath: dbPaths.frecency,
					historyDbPath: dbPaths.history,
					enableHomeDirScanning,
					enableFsRootScanning,
					followSymlinks,
					waitTimeoutMs: SCAN_TIMEOUT_MS,
				},
				signal,
			);
			if (res.dbFallbackError && !childSession) notifyDbFallback(res.dbFallbackError);
			return res;
		}

		async function ensureWorkspaceRoot(cwd: string, signal?: AbortSignal): Promise<string> {
			if (!startupConfigResolved) resolveStartupConfig();
			const optOut = scanOptOutReason(cwd);
			if (optOut) throw new Error(optOut);
			const ephemeral = childSession || isLinkedGitWorktree(cwd);
			const res = await ensureConfiguredRoot(cwd, ephemeral ? "aux" : "workspace", signal, ephemeral ? true : undefined);
			if (cwd === activeCwd) currentWorkspaceRoot = res.root;
			return res.root;
		}

		function stopHomeScanStatus(): void {
			homeScanGeneration++;
			homeScanInFlight = false;
			if (homeScanTimer) {
				clearInterval(homeScanTimer);
				homeScanTimer = null;
			}
			if (!childSession) uiCtx?.ui.setStatus?.(HOME_SCAN_STATUS_KEY, undefined);
		}

		function trackHomeScanStatus(root: string): void {
			stopHomeScanStatus();
			if (childSession || uiCtx?.mode !== "tui" || !uiCtx?.ui.setStatus) return;

			const gen = homeScanGeneration;
			const tick = async () => {
				if (gen !== homeScanGeneration || homeScanInFlight) return;
				homeScanInFlight = true;
				try {
					const progress = await resolveBackend().getScanProgress(root);
					if (gen !== homeScanGeneration) return;
					if (!progress.ok || !progress.value.isScanning) {
						stopHomeScanStatus();
						return;
					}
					uiCtx?.ui.setStatus?.(
						HOME_SCAN_STATUS_KEY,
						`Agent is indexing $HOME (${progress.value.scannedFilesCount} files), this can lead to high CPU`,
					);
				} catch {
					if (gen === homeScanGeneration) stopHomeScanStatus();
				} finally {
					if (gen === homeScanGeneration) homeScanInFlight = false;
				}
			};

			homeScanTimer = setInterval(() => void tick(), HOME_SCAN_POLL_MS);
			(homeScanTimer as { unref?: () => void }).unref?.();
			void tick();
		}

		async function resolveSearchTarget(
			pathParam: string | undefined,
			pattern: string,
			exclude: string | string[] | undefined,
			cwd: string,
			signal?: AbortSignal,
		): Promise<{ root: string; query: string; auxRoot?: string }> {
			const route = routePathConstraint(pathParam, cwd);
			if (!route) {
				return {
					root: await ensureWorkspaceRoot(cwd, signal),
					query: buildQuery(pathParam, pattern, exclude, cwd),
				};
			}
			const canonRouteRoot = canonicalRoot(route.root);
			const aux = await ensureConfiguredRoot(route.root, "aux", signal);
			if (aux.created === true && !childSession && enableHomeDirScanning && rootCovers(aux.root, canonicalRoot(HOME_DIR))) {
				warnHomeDirScan(aux.root);
			}
			const rebase = nodePath.relative(aux.root, canonRouteRoot).replaceAll(nodePath.sep, "/");
			const suffix = [rebase, route.suffix].filter(Boolean).join("/");
			return { root: aux.root, query: buildQuery(suffix || undefined, pattern, exclude, aux.root), auxRoot: aux.root };
		}

		const pendingTools: (() => string)[] = [];
		const registeredToolNames = new Set<string>();
		let toolsRegistered = false;

		function registerTool<TParams extends TSchema, TDetails = unknown, TState = unknown>(
			resolveName: () => string,
			definition: PendingToolDefinition<TParams, TDetails, TState>,
		): string {
			const resolvedName = resolveName();
			if (registeredToolNames.has(resolvedName)) return resolvedName;
			const { promptGuidelines, execute, ...tool } = definition;
			pi.registerTool<TSchema, TDetails, TState>({
				...tool,
				name: resolvedName,
				label: resolvedName,
				promptGuidelines: promptGuidelines?.(toolNames),
				execute: (toolCallId, params, signal, onUpdate, ctx) => execute(toolCallId, params as Static<TParams>, signal, onUpdate, ctx),
			});
			registeredToolNames.add(resolvedName);
			return resolvedName;
		}

		function queueTool<TParams extends TSchema, TDetails = unknown, TState = unknown>(
			resolveName: () => string,
			definition: PendingToolDefinition<TParams, TDetails, TState>,
		): void {
			pendingTools.push(() => registerTool(resolveName, definition));
			// Register upfront so Pi resolves historical tool rows before session_start; pruned in registerPendingTools.
			registerTool(resolveName, definition);
		}

		function registerPendingTools(staleNames: readonly string[]): void {
			if (toolsRegistered) return;
			const registeredNames = new Set(pendingTools.map((register) => register()));
			const stale = new Set(staleNames.filter((name) => !registeredNames.has(name)));
			pi.setActiveTools([...new Set([...pi.getActiveTools().filter((name) => !stale.has(name)), ...registeredNames])]);
			toolsRegistered = true;
		}

		// --- Flags / lifecycle ---

		for (const [name, type, description] of FFF_FLAGS) {
			pi.registerFlag(name, { description, type });
		}

		function reportInitFailure(ctx: ExtensionContext, error: unknown): void {
			if (!childSession) ctx.ui.notify(`FFF init failed: ${errMsg(error)}`, "error");
		}

		function prepareSession(ctx: ExtensionContext): void {
			activeCwd = ctx.cwd;
			childSession = fromChildHook || isChildSession(ctx);
			uiCtx = ctx;
			if (toolsRegistered) return;

			resolveStartupConfig();
			const staleNames = toolNameList(FFF_TOOL_NAMES);
			let usedOverride = currentMode === "override";

			if (!fromChildHook) {
				const modes = sessionModes(ctx.sessionManager?.getEntries?.());
				if (modes.length > 0) {
					const restored = modes[modes.length - 1]!;
					if (restored !== currentMode) setMode(restored);
					usedOverride = usedOverride || modes.includes("override");
				}
			}

			// In override mode with an opted-out cwd, keep built-in grep/find active (#857).
			const keepBuiltins = currentMode === "override" && scanOptOutReason(activeCwd) !== null;
			if (keepBuiltins) toolNames = FFF_TOOL_NAMES;
			if (usedOverride && !keepBuiltins) staleNames.push(...toolNameList(OVERRIDE_TOOL_NAMES));

			registerPendingTools(staleNames);
		}

		pi.on("session_start", async (_event, ctx) => {
			inLoadPass = false;
			const isChild = fromChildHook || isChildSession(ctx);
			if (!isChild) {
				hostState.openInstances.add(instanceToken);
				host.childSessionHooks.sync("fff", childHook, true);
			}
			currentWorkspaceRoot = null;
			stopHomeScanStatus();
			try {
				prepareSession(ctx);
				if (childSession && !hasAnyTool(pi, toolNameList(toolNames), true)) return;

				const optOut = scanOptOutReason(activeCwd);
				if (optOut) {
					if (!childSession) ctx.ui.notify(optOut, "warning");
					return;
				}

				if (childSession || isLinkedGitWorktree(activeCwd)) return;

				const root = await ensureWorkspaceRoot(activeCwd);
				if (!childSession && enableHomeDirScanning && isHomeDir(activeCwd)) {
					warnHomeDirScan(activeCwd);
					ctx.ui.setStatus?.(HOME_SCAN_STATUS_KEY, "Agent is indexing $HOME, this can lead to high CPU");
					trackHomeScanStatus(root);
				}
			} catch (error: unknown) {
				reportInitFailure(ctx, error);
			}
		});

		pi.on("before_agent_start", (_event, ctx) => {
			if (toolsRegistered) return;
			try {
				prepareSession(ctx);
			} catch (error: unknown) {
				reportInitFailure(ctx, error);
			}
		});

		pi.on("session_shutdown", async () => {
			stopHomeScanStatus();
			currentWorkspaceRoot = null;
			uiCtx = null;
			if (!childSession) {
				hostState.openInstances.delete(instanceToken);
				host.childSessionHooks.sync("fff", childHook, hostState.openInstances.size > 0);
			}
		});

		// --- grep tool ---

		queueTool(() => toolNames.grep, {
			description: `Grep file contents. Smart-case, auto-detects regex vs literal, git-aware. Results are ranked by frecency (most-accessed files first); matches within a file stay in source order. Default limit ${DEFAULT_GREP_LIMIT}.`,
			promptSnippet: "Grep contents",
			promptGuidelines: (names) => [
				`${names.grep}: prefer bare identifiers as patterns. Literal queries are most efficient.`,
				`${names.grep}: use path for include ('src/', '*.ts') and exclude for noise ('test/,*.min.js').`,
				`${names.grep}: caseSensitive: true when you need exact case (smart-case otherwise).`,
				`${names.grep}: after 1-2 greps, read the top match instead of more greps.`,
			],
			parameters: grepSchema,

			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				if (signal?.aborted) throw new Error("Operation aborted");

				const toolCwd = ctx?.cwd || activeCwd;
				const { pattern } = params;
				const { root, query } = await resolveSearchTarget(params.path, pattern, params.exclude, toolCwd, signal);
				const { pageSize, context, cursor } = grepPaging(cursors, params);

				const hasRegexSyntax = pattern !== pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				let mode: GrepMode = hasRegexSyntax ? "regex" : "plain";
				if (mode === "regex") {
					try {
						new RegExp(pattern);
					} catch {
						mode = "plain";
					}
				}

				if (hasRegexSyntax && WILDCARD_ONLY_RE.test(pattern.trim())) {
					return textResult(
						`Pattern '${params.pattern}' matches everything — grep needs a concrete substring or identifier. Example: \`pattern: 'MyClass'\` or \`pattern: 'export function'\`.`,
						{ totalMatched: 0, totalFiles: 0 },
					);
				}

				const smartCase = params.caseSensitive !== true;
				const baseOpts = {
					smartCase,
					maxMatchesPerFile: GREP_MAX_MATCHES_PER_FILE,
					pageSize,
					classifyDefinitions: true,
					timeBudgetMs: GREP_TIME_BUDGET_MS,
				};
				const grepResult = await resolveBackend().grep(
					root,
					query,
					{ ...baseOpts, mode, cursor, beforeContext: context, afterContext: context },
					signal,
				);
				if (!grepResult.ok) throw new Error(grepResult.error);

				let result = grepResult.value;
				let fuzzyNotice: string | null = null;

				if (result.items.length === 0 && !result.nextCursor && !params.cursor && mode !== "regex") {
					const pathTargetsFile = FILE_EXT_RE.test(params.path?.split(/[\\/]/).pop() ?? "");
					const fuzzy = await resolveBackend().grep(
						root,
						pathTargetsFile ? pattern : query,
						{ ...baseOpts, mode: "fuzzy", cursor: null, beforeContext: 0, afterContext: 0 },
						signal,
					);
					if (fuzzy.ok && fuzzy.value.items.length > 0) {
						fuzzyNotice = "0 exact matches. Maybe you meant this?";
						result = fuzzy.value;
					}
				}

				const notices: string[] = [];
				if (result.regexFallbackError) notices.push(`Invalid regex: ${result.regexFallbackError}, used literal match`);
				if (result.nextCursor) notices.push(`Continue with cursor="${storeCursor(result.nextCursor)}"`);

				let output = appendNotices(formatGrepOutput(result), notices);
				if (fuzzyNotice) output = `[${fuzzyNotice}]\n${output}`;
				return textResult(output, { totalMatched: result.totalMatched, totalFiles: result.totalFiles });
			},
		});

		// --- find tool ---

		queueTool(() => toolNames.find, {
			description: `Fuzzy path search and glob search. Matches against the whole repo-relative path, not just the filename. Frecency-ranked, git-aware. Multi-word = narrower (AND). Default limit ${DEFAULT_FIND_LIMIT}.`,
			promptSnippet: "Find files by path or glob",
			promptGuidelines: (names) => [
				`${names.find}: matches the WHOLE path, not just the filename — \`profile\` hits \`chrome/browser/profiles/x.cc\` too.`,
				`${names.find}: keep queries to 1-2 terms; extra words narrow.`,
				`${names.find}: use for paths, not content. Use ${names.grep} for content.`,
				`${names.find}: for exact path matches use a glob in \`path\` — e.g. path: '**/profile.h' for exact filename, or path: 'src/**/profile.h' scoped to a subtree. Bare patterns are fuzzy.`,
				`${names.find}: to list everything inside a directory, pass path: 'dir/**' with an empty or wildcard pattern instead of using pattern alone.`,
				`${names.find}: use exclude: 'test/,*.min.js' to cut noise in large repos.`,
			],
			parameters: findSchema,

			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				if (signal?.aborted) throw new Error("Operation aborted");

				const toolCwd = ctx?.cwd || activeCwd;
				const resumed = params.cursor ? getFindCursor(params.cursor) : undefined;
				let root: string;
				let query: string;
				let pattern: string;
				let effectiveLimit: number;
				let pageIndex: number;
				let auxRoot: string | undefined;

				if (resumed) {
					root = resumed.auxRoot
						? (await ensureConfiguredRoot(resumed.auxRoot, "aux", signal, true)).root
						: await ensureWorkspaceRoot(toolCwd, signal);
					({ pageSize: effectiveLimit, query, pattern, nextPageIndex: pageIndex, auxRoot } = resumed);
					effectiveLimit = clampFindLimit(effectiveLimit);
				} else {
					({ root, query, auxRoot } = await resolveSearchTarget(params.path, params.pattern, params.exclude, toolCwd, signal));
					effectiveLimit = clampFindLimit(params.limit);
					pattern = params.pattern;
					pageIndex = 0;
				}

				const searchResult = await resolveBackend().fileSearch(root, query, { pageIndex, pageSize: effectiveLimit }, signal);
				if (!searchResult.ok) throw new Error(searchResult.error);

				const result = searchResult.value;
				const formatted = formatFindOutput(result, effectiveLimit, pattern);
				const shownSoFar = pageIndex * effectiveLimit + result.items.length;
				const hasMore = result.items.length >= effectiveLimit && result.totalMatched > shownSoFar;

				const notices: string[] = [];
				if (formatted.weak && formatted.shownCount > 0) {
					notices.push(
						`Query "${pattern}" produced only weak scattered fuzzy matches. Output capped at ${formatted.shownCount}/${result.totalMatched}.`,
					);
				}
				if (formatted.byteCapped) {
					notices.push(
						`Output truncated to ${Math.round(FIND_MAX_OUTPUT_BYTES / 1024)} KiB (${formatted.shownCount}/${formatted.candidateCount} items shown on this page; narrow pattern/path or lower limit)`,
					);
				}
				if (!formatted.weak && hasMore) {
					const remaining = result.totalMatched - shownSoFar;
					const cursorId = storeFindCursor({ query, pattern, pageSize: effectiveLimit, nextPageIndex: pageIndex + 1, auxRoot });
					notices.push(`${remaining} more match${remaining === 1 ? "" : "es"} available. cursor="${cursorId}" to continue`);
				}

				return textResult(appendNotices(formatted.output, notices), {
					totalMatched: result.totalMatched,
					totalFiles: result.totalFiles,
					pageIndex,
					hasMore,
					...(formatted.byteCapped ? { truncated: true } : {}),
				});
			},
		});

		// --- multi_grep tool ---

		if (process.env.PI_FFF_MULTIGREP === "1") {
			queueTool(() => toolNames.multiGrep, {
				description: "Search file contents for ANY of multiple literal patterns (OR, SIMD Aho-Corasick). Faster than regex alternation.",
				promptSnippet: "Multi-pattern OR content search",
				promptGuidelines: (names) => [
					`${names.multiGrep}: use when searching for several identifiers at once.`,
					`${names.multiGrep}: include all naming-convention variants (snake/camel/Pascal).`,
					`${names.multiGrep}: patterns are literal. Use constraints for file filters.`,
				],
				parameters: multiGrepSchema,

				async execute(_toolCallId, params, signal, _onUpdate, ctx) {
					if (signal?.aborted) throw new Error("Operation aborted");
					if (!params.patterns?.length) throw new Error("patterns array must have at least 1 element");

					const root = await ensureWorkspaceRoot(ctx?.cwd || activeCwd, signal);
					const { effectiveLimit, pageSize, context, cursor } = grepPaging(cursors, params);
					const grepResult = await resolveBackend().multiGrep(
						root,
						{
							patterns: params.patterns,
							constraints: params.constraints,
							maxMatchesPerFile: GREP_MAX_MATCHES_PER_FILE,
							pageSize,
							smartCase: true,
							cursor,
							beforeContext: context,
							afterContext: context,
						},
						signal,
					);
					if (!grepResult.ok) throw new Error(grepResult.error);

					const result = grepResult.value;
					const notices: string[] = [];
					if (result.items.length >= effectiveLimit) notices.push(`${effectiveLimit}+ matches (refine patterns)`);
					if (result.nextCursor) notices.push(`More available. cursor="${storeCursor(result.nextCursor)}" to continue`);

					return textResult(appendNotices(formatGrepOutput(result), notices), {
						totalMatched: result.totalMatched,
						totalFiles: result.totalFiles,
						patterns: params.patterns,
					});
				},
			});
		}

		// --- commands ---

		const recordCommand = (command: string) => pi.appendEntry("pi-extensions.command", { command, kind: "extension", extension: "fff" });

		function ensureCommandPrepared(ctx: ExtensionContext): boolean {
			if (toolsRegistered) return true;
			try {
				prepareSession(ctx);
				return true;
			} catch (error: unknown) {
				ctx.ui.notify(`FFF init failed: ${errMsg(error)}`, "error");
				return false;
			}
		}

		async function resolveCommandRoot(ctx: ExtensionContext): Promise<string | undefined> {
			if (!ensureCommandPrepared(ctx)) return undefined;
			try {
				return currentWorkspaceRoot ?? (await ensureWorkspaceRoot(ctx.cwd));
			} catch (error: unknown) {
				ctx.ui.notify(`FFF not initialized: ${errMsg(error)}`, "warning");
				return undefined;
			}
		}

		pi.registerCommand("fff-mode", {
			description: "Show or set FFF mode: /fff-mode [tools-and-ui | tools-only | override]",
			handler: async (args, ctx) => {
				recordCommand("fff-mode");
				if (!ensureCommandPrepared(ctx)) return;

				const arg = (args || "").trim();
				if (!arg) {
					ctx.ui.notify(`Current mode: '${currentMode}' (flag: ${pi.getFlag("fff-mode") ?? "unset"})`, "info");
					return;
				}
				if (!VALID_MODES.includes(arg as FffMode)) {
					ctx.ui.notify(`Usage: /fff-mode [${VALID_MODES.join(" | ")}]`, "warning");
					return;
				}

				const newMode = arg as FffMode;
				const oldMode = currentMode;
				pi.appendEntry("fff-mode", { mode: newMode });
				if ((oldMode === "override") !== (newMode === "override")) {
					ctx.ui.notify(`Mode '${newMode}' saved. Run /reload to apply the tool name change.`, "info");
					return;
				}
				setMode(newMode);
				ctx.ui.notify(`Mode changed: '${oldMode}' → '${newMode}'`, "info");
			},
		});

		pi.registerCommand("fff-health", {
			description: "Show FFF file finder health and status",
			handler: async (_args, ctx) => {
				recordCommand("fff-health");
				const root = await resolveCommandRoot(ctx);
				if (root === undefined) return;

				let health: Awaited<ReturnType<FffBackend["healthCheck"]>>;
				try {
					health = await resolveBackend().healthCheck(root);
				} catch (error: unknown) {
					ctx.ui.notify(`Health check failed: ${errMsg(error)}`, "error");
					return;
				}
				if (!health.ok) {
					ctx.ui.notify(`Health check failed: ${health.error}`, "error");
					return;
				}

				const h = health.value;
				const lines = [
					`FFF v${h.version}`,
					`Mode: ${currentMode}`,
					`Sidecar PID: ${h.pid ?? "in-process"} (${h.sharedRoots ?? 1} shared root(s))`,
					`Git: ${h.git.repositoryFound ? `yes (${h.git.workdir ?? "unknown"})` : "no"}`,
					`Picker: ${h.filePicker.initialized ? `${h.filePicker.indexedFiles ?? 0} files` : "not initialized"}`,
					`Frecency: ${h.frecency.initialized ? "active" : "disabled"}`,
					`Query tracker: ${h.queryTracker.initialized ? "active" : "disabled"}`,
				];
				try {
					const progress = await resolveBackend().getScanProgress(root);
					if (progress.ok) lines.push(`Scanning: ${progress.value.isScanning ? "yes" : "no"} (${progress.value.scannedFilesCount} files)`);
				} catch {
					// Best-effort scan progress snapshot.
				}
				ctx.ui.notify(lines.join("\n"), "info");
			},
		});

		pi.registerCommand("fff-rescan", {
			description: "Trigger FFF to rescan files",
			handler: async (_args, ctx) => {
				recordCommand("fff-rescan");
				const root = await resolveCommandRoot(ctx);
				if (root === undefined) return;

				try {
					const result = await resolveBackend().scanFiles(root);
					if (!result.ok) {
						ctx.ui.notify(`Rescan failed: ${result.error}`, "error");
						return;
					}
					ctx.ui.notify("FFF rescan triggered", "info");
				} catch (error: unknown) {
					ctx.ui.notify(`Rescan failed: ${errMsg(error)}`, "error");
				}
			},
		});
	}

	return function setupFffExtension(pi: ExtensionAPI): void {
		activateFffExtension(pi, false);
	};
}

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return createFffExtension({ host });
}

export default function fffExtension(pi: ExtensionAPI): void {
	createFffExtension()(pi);
}

// Every mode this session selected via /fff-mode, oldest first.
function sessionModes(entries: unknown): FffMode[] {
	if (!Array.isArray(entries)) return [];
	const modes: FffMode[] = [];
	for (const entry of entries as { type?: string; customType?: string; data?: unknown }[]) {
		if (entry?.type !== "custom" || entry.customType !== "fff-mode") continue;
		const mode = (entry.data as { mode?: unknown } | undefined)?.mode;
		if (typeof mode === "string" && VALID_MODES.includes(mode as FffMode)) modes.push(mode as FffMode);
	}
	return modes;
}
