/**
 * Live Agent View HUD telemetry aggregation, Service Tier forwarding, and throttled snapshot
 * broadcasting for `agent-host` workers.
 *
 * Historical telemetry across hibernate/restart is persisted compactly in `$PIKA_NODE_HOME/node.sqlite`
 * (`sessions.telemetry_summary_json`) and restored via `AgentTelemetryTracker.restoreSnapshot()`.
 * Relay chatroom summaries live on daemon relay state (`relay.ts` / `agent.ts`).
 */
import {
	sanitize,
	utf8Length,
	type AgentContextBreakdown,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentContextMessageItem,
	type AgentContextSystemSection,
	type AgentContextToolDefinition,
	type AgentContextUsage,
	type AgentRecentStep,
	type AgentTelemetrySnapshot,
	type AgentToolHotspot,
	type AgentTurnTelemetry,
	type ServiceTier,
} from "@pika/protocol/protocol";
import { classifyFailure } from "./agent-summary.ts";
import { redactSecrets } from "./diagnostics.ts";

export const MAX_SPARKLINE_SAMPLES = 12;
export const MAX_TELEMETRY_TURNS = 16;
export const MAX_TOOL_HOTSPOTS = 6;
export const MAX_TOOL_STATS_BY_TOOL = 32;
export const DEFAULT_TELEMETRY_THROTTLE_MS = 250;
export const DEFAULT_SPARKLINE_INTERVAL_MS = 250;

const STREAM_RATE_WINDOW_MS = 2_000;
const MIN_LIVE_RATE_WINDOW_MS = 250;
const STREAM_RATE_EMA_TAU_MS = 500;
const MAX_STREAM_RATE_EMA_ALPHA = 0.45;
const MIN_FINAL_GEN_MS = 100;
const BUFFERED_FLUSH_TPS_THRESHOLD = 1_500;
const MAX_TOOL_SUMMARY_CHARS = 120;
const MAX_TURN_DETAIL_CHARS = 240;
const IMAGE_TOKEN_ESTIMATE = 1_000;
export const MAX_RECENT_STEPS = 4;
export const MAX_RECENT_BYTES = 450;
export const MAX_RECENT_MODELS = 5;
const MAX_RECENT_MODEL_STORE = 8;
const MAX_RECENT_WHAT_CHARS = 40;

// ---------------------------------------------------------------------------------------------------------------
// Service Tier support (retained while upstream `@earendil-works/pi-coding-agent` lacks native `setServiceTier`)

export type ProviderServiceTierValue = "default" | "priority" | "flex";
export const OPENAI_SERVICE_TIER_APIS = new Set([
	"openai-responses",
	"openai-codex-responses",
	"cliproxyapi-codex-responses",
	"azure-openai-responses",
]);
const SERVICE_TIER_MAP: Record<ServiceTier, ProviderServiceTierValue> = { standard: "default", fast: "priority", flex: "flex" };

export const serviceTierToProviderValue = (tier: ServiceTier): ProviderServiceTierValue => SERVICE_TIER_MAP[tier];
export const modelSupportsServiceTier = (model: { api?: string } | undefined | null): boolean =>
	Boolean(model?.api && OPENAI_SERVICE_TIER_APIS.has(model.api));

export type ServiceTierStreamFn = (model: { api?: string } & Record<string, unknown>, context: unknown, options?: Record<string, unknown>) => unknown;
export interface ServiceTierSessionLike {
	setServiceTier?: (tier: ServiceTier) => unknown;
	agent?: { setServiceTier?: (tier: ServiceTier) => unknown; streamFunction?: ServiceTierStreamFn };
}

const WRAPPED_STREAM_FNS = new WeakSet<ServiceTierStreamFn>();

/** Installs a single non-stacking `streamFunction` wrapper forwarding `ServiceTier` for supported APIs. */
export function installServiceTierWrapper(session: ServiceTierSessionLike | undefined, getTier: () => ServiceTier | undefined): void {
	const agent = session?.agent;
	if (!agent || typeof agent.streamFunction !== "function" || WRAPPED_STREAM_FNS.has(agent.streamFunction)) return;
	const base = agent.streamFunction;
	const wrapped: ServiceTierStreamFn = (model, context, options) => {
		const tier = getTier();
		if (!tier || tier === "standard" || !modelSupportsServiceTier(model)) return base(model, context, options);
		const providerTier = serviceTierToProviderValue(tier);
		const prevOnPayload = typeof options?.onPayload === "function" ? (options.onPayload as (p: unknown, m: unknown) => unknown) : undefined;
		return base(model, context, {
			...(options ?? {}),
			serviceTier: providerTier,
			onPayload: async (payload: unknown, payloadModel: unknown) => {
				const next = prevOnPayload ? await prevOnPayload(payload, payloadModel) : undefined;
				const final = next === undefined ? payload : next;
				return final && typeof final === "object" && !Array.isArray(final) ? { ...(final as Record<string, unknown>), service_tier: providerTier } : final;
			},
		});
	};
	WRAPPED_STREAM_FNS.add(wrapped);
	agent.streamFunction = wrapped;
}

/** Applies `tier` to a live Pi `AgentSession` via native `setServiceTier` (when present) and the stream wrapper. */
export function forwardServiceTierToSession(
	session: ServiceTierSessionLike | undefined,
	tier: ServiceTier,
	getTier: () => ServiceTier | undefined = () => tier,
): void {
	if (!session) return;
	installServiceTierWrapper(session, getTier);
	try {
		const fn = typeof session.setServiceTier === "function" ? session.setServiceTier.bind(session) : session.agent?.setServiceTier?.bind(session.agent);
		if (fn) void Promise.resolve(fn(tier)).catch(() => {});
	} catch {
		// Older Pi builds or providers without native setServiceTier degrade gracefully.
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Numeric, text, cost & tool summary helpers

export interface ModelCostRatesLike { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface ModelCostLike extends ModelCostRatesLike { tiers?: readonly (ModelCostRatesLike & { inputTokensAbove: number })[] }
interface RawUsageLike {
	input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number; totalTokens?: number;
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
}
interface AssistantMessageLike { role?: string; content?: unknown; usage?: RawUsageLike; durationMs?: number; model?: unknown; stopReason?: unknown }

const nonNegInt = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
const nonNegFloat = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const roundUsd = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.round(v * 1_000_000) / 1_000_000 : 0);
const roundTps = (v: number): number => (!Number.isFinite(v) || v <= 0 ? 0 : v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);
const estTokens = (text: string): number => (text.length > 0 ? Math.round(utf8Length(text) / 4) : 0);
const fmtSec = (ms: number): string => { const s = Math.max(0, ms) / 1000; return s < 1 ? `${s.toFixed(2)}s` : s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`; };
const fmtTok = (t: number): string => (t >= 1_000_000 ? `${(t / 1_000_000).toFixed(2)}M` : t >= 1_000 ? `${(t / 1_000).toFixed(1)}k` : `${Math.round(t)}`);
const fmtCost = (u: number): string => (u >= 10 ? `$${u.toFixed(1).replace(/\.0$/, "")}` : u < 0.01 ? `$${u.toFixed(4)}` : `$${u.toFixed(2)}`);

function cleanText(raw: unknown, maxChars: number, maxBytes = maxChars): string {
	const cleaned = sanitize(raw).replace(/\s+/g, " ").trim();
	if (!cleaned || maxBytes <= 0) return "";
	const text = cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1))}…` : cleaned;
	if (utf8Length(text) <= maxBytes) return text;
	let out = "";
	for (let bytes = 0, i = 0; i < text.length; ) {
		const cp = text.codePointAt(i)!;
		const ch = String.fromCodePoint(cp);
		const b = utf8Length(ch);
		if (bytes + b > maxBytes) break;
		out += ch;
		bytes += b;
		i += ch.length;
	}
	return out;
}

function resolveModelCostRates(cost: ModelCostLike | undefined, totalInputTokens: number): ModelCostRatesLike | undefined {
	if (!cost) return undefined;
	let rates: ModelCostRatesLike = cost;
	let matched = -1;
	for (const tier of cost.tiers ?? []) {
		if (totalInputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matched) {
			rates = tier;
			matched = tier.inputTokensAbove;
		}
	}
	return rates;
}

function countThinkingChars(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const b of content) {
		if (!b || typeof b !== "object" || (b as { type?: unknown }).type !== "thinking") continue;
		const r = b as { thinking?: unknown; text?: unknown };
		chars += typeof r.thinking === "string" ? r.thinking.length : typeof r.text === "string" ? r.text.length : 0;
	}
	return chars;
}

const TOOL_ARG_KEYS: ReadonlyArray<[(lower: string) => boolean, readonly string[]]> = [
	[(l) => l === "bash" || l === "powershell" || l.startsWith("process_"), ["command", "cmd", "script", "id", "name"]],
	[(l) => l === "read" || l === "edit" || l === "write" || l === "ls", ["path", "file_path", "filePath", "target"]],
	[(l) => l.startsWith("relay_"), ["room", "to", "target", "sessionId"]],
	[(l) => l === "agent" || l.includes("subagent"), ["description", "agent", "subagent_type", "prompt"]],
];

/** Extracts a concise, sanitized single-line summary of a tool call's primary argument. */
export function summarizeToolArgs(toolName: string, args: unknown): string {
	if (typeof args === "string") return cleanText(args, MAX_TOOL_SUMMARY_CHARS);
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	const rec = args as Record<string, unknown>;
	const lower = toolName.toLowerCase();
	const pick = (keys: readonly string[]): string => {
		for (const k of keys) if (typeof rec[k] === "string" && rec[k]!.trim().length > 0) return cleanText(rec[k], MAX_TOOL_SUMMARY_CHARS);
		return "";
	};
	for (const [match, keys] of TOOL_ARG_KEYS) {
		if (match(lower)) {
			const hit = pick(keys);
			if (hit) return hit;
		}
	}
	if (lower.includes("grep") || lower.includes("find") || lower.includes("search")) {
		const pat = pick(["pattern", "query", "glob"]);
		const dir = pick(["path", "dir", "cwd"]);
		if (pat && dir) return cleanText(`${pat} in ${dir}`, MAX_TOOL_SUMMARY_CHARS);
		if (pat || dir) return pat || dir;
	}
	const common = pick(["path", "file_path", "command", "pattern", "query", "url", "room", "description", "name", "title", "id"]);
	if (common) return common;
	for (const v of Object.values(rec)) if (typeof v === "string" && v.trim().length > 0) return cleanText(v, MAX_TOOL_SUMMARY_CHARS);
	try {
		const raw = JSON.stringify(rec);
		if (raw && raw !== "{}") return cleanText(raw, MAX_TOOL_SUMMARY_CHARS);
	} catch { /* ignore */ }
	return "";
}

// ---------------------------------------------------------------------------------------------------------------
// Privacy-safe recent-step descriptors (Hover Card / live phase rings)

const CREDENTIAL_FILE_RE = /(?:secret|key|token|credential|password|passwd|auth\.json|id_rsa|id_ed25519|\.pem$|\.p12$)/i;
const WRAPPER_TOKENS = new Set(["sudo", "timeout", "env", "nohup", "command", "exec", "nice", "ionice", "stdbuf"]);
const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "ash", "csh", "tcsh", "cmd", "cmd.exe", "pwsh", "powershell", "powershell.exe"]);
const SCRIPT_RUNNERS = new Set(["node", "nodejs", "bun", "deno", "python", "python2", "python3", "ruby", "perl", "php", "lua", "luajit", "tsx", "ts-node"]);
const KNOWN_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
	cargo: new Set(["test", "build", "check", "clippy", "fmt", "run", "bench", "doc", "add", "remove", "update", "install", "new", "init", "clean", "publish", "tree", "metadata"]),
	pnpm: new Set(["test", "lint", "build", "typecheck", "dev", "start", "install", "add", "remove", "run", "exec", "fmt", "format", "check", "why", "list", "outdated", "update"]),
	npm: new Set(["test", "run", "start", "install", "ci", "build", "lint", "exec", "init", "publish", "ls", "outdated", "update", "audit"]),
	yarn: new Set(["test", "lint", "build", "dev", "start", "install", "add", "remove", "run", "exec", "why", "list", "outdated", "update"]),
	bun: new Set(["test", "run", "install", "add", "remove", "build", "x", "pm", "lint", "fmt", "typecheck"]),
	git: new Set(["status", "diff", "log", "show", "branch", "checkout", "switch", "add", "commit", "push", "pull", "fetch", "merge", "rebase", "reset", "restore", "stash", "worktree", "rev-parse", "remote", "tag", "clone", "init", "config", "apply", "cherry-pick", "bisect", "blame", "reflog", "submodule", "describe", "ls-files", "show-ref", "symbolic-ref"]),
	docker: new Set(["build", "run", "ps", "logs", "compose", "pull", "push", "exec", "images", "rm", "stop", "start", "restart", "inspect", "network", "volume", "system", "cp", "tag", "login"]),
	go: new Set(["test", "build", "run", "vet", "fmt", "mod", "get", "install", "generate", "list"]),
};

/** Last path component, only when it is a plain, non-dot, non-credential file name. */
export function safeRecentBasename(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = sanitize(raw).replace(/\s+/g, " ").trim();
	if (!cleaned) return undefined;
	const segments = cleaned.split(/[\\/]/).filter(Boolean);
	if (segments.length === 0 || segments.some((segment) => segment.startsWith("."))) return undefined;
	const base = segments.pop() ?? "";
	if (!base || base.length > 160) return undefined;
	if (CREDENTIAL_FILE_RE.test(base)) return undefined;
	return cleanText(base, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) || undefined;
}

function shellTokens(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: string | undefined;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (quote) {
			current += ch;
			if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
				current += segment[++i]!;
				continue;
			}
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			current += ch + segment[++i]!;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) { tokens.push(current); current = ""; }
		} else current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

function unquoteToken(token: string): string {
	if (token.length < 2) return token;
	const first = token[0];
	const last = token[token.length - 1];
	if ((first === '"' && last === '"') || (first === "'" && last === "'")) return token.slice(1, -1);
	return token;
}

function stripCommandPrefixes(input: readonly string[]): string[] {
	let i = 0;
	for (;;) {
		while (i < input.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(input[i]!)) i++;
		if (i >= input.length) return [];
		const token = input[i]!;
		const base = token.split(/[\\/]/).filter(Boolean).pop() ?? "";
		if (base === "cd") return [];
		if (!WRAPPER_TOKENS.has(base)) break;
		i++;
		if (base === "timeout") {
			while (i < input.length && input[i]!.startsWith("-")) i++;
			if (i < input.length && /^\d+(?:\.\d+)?[smhd]?$/.test(input[i]!)) i++;
		} else if (base === "sudo" || base === "env") {
			while (i < input.length && input[i]!.startsWith("-")) {
				const flag = input[i]!;
				i++;
				if ((flag === "-u" || flag === "-g" || flag === "--user" || flag === "--group") && i < input.length) i++;
			}
		} else {
			while (i < input.length && input[i]!.startsWith("-")) i++;
		}
	}
	return input.slice(i);
}

/** Splits on `&&`, `||`, `;`, and `|` only outside single/double quotes. */
function splitCommandSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: string | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			current += ch;
			if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				current += command[++i]!;
				continue;
			}
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i]!;
			continue;
		}
		const two = command.slice(i, i + 2);
		if (two === "&&" || two === "||") {
			segments.push(current);
			current = "";
			i++;
			continue;
		}
		if (ch === ";" || ch === "|") {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	if (current) segments.push(current);
	return segments;
}

const SCRIPT_EXTENSION_RE = /\.(?:py|js|mjs|cjs|ts|mts|sh|bash|zsh|rb|pl|ps1)$/i;

/** One opaque-input rule for interpreters/shells: inline-code flags, stdin, `--`, or short-flag clusters. */
function isOpaqueInterpreterFlag(program: string, token: string): boolean {
	const lowerProgram = program.toLowerCase();
	if (lowerProgram === "cmd" || lowerProgram === "cmd.exe") return /^\/[cks]$/i.test(token);
	if (token === "-" || token.startsWith("--")) return true;
	if (!token.startsWith("-")) return false;
	if (/^-(?:c|e|m|p|r|s)/i.test(token)) return true;
	const shortFlags = /^-([A-Za-z]{1,4})/.exec(token)?.[1]?.toLowerCase();
	return Boolean(shortFlags && /[ces]/.test(shortFlags));
}

interface InterpreterOutcome {
	opaque: boolean;
	positional: boolean;
	script?: string;
}

function interpreterOutcome(program: string, tokens: readonly string[]): InterpreterOutcome {
	for (let j = 1; j < tokens.length; j++) {
		const token = tokens[j]!;
		if (isOpaqueInterpreterFlag(program, token)) return { opaque: true, positional: false };
		if (token.startsWith("-")) continue;
		const script = unquoteToken(token);
		if (!script || /\s|[;&|<>$`]/.test(script) || !SCRIPT_EXTENSION_RE.test(script)) {
			return { opaque: false, positional: true };
		}
		return { opaque: false, positional: true, script: safeRecentBasename(script) };
	}
	return { opaque: false, positional: false };
}

function safeProgramLabel(program: string): string | undefined {
	return cleanText(program, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) || undefined;
}

/** Redacts secrets first, then extracts only a safe program + allowlisted subcommand or script basename. */
export function safeRecentCommand(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const redacted = sanitize(redactSecrets(raw)).replace(/\s+/g, " ").trim();
	if (!redacted) return undefined;
	for (const segment of splitCommandSegments(redacted)) {
		const tokens = stripCommandPrefixes(shellTokens(segment));
		if (tokens.length === 0) continue;
		const programToken = tokens[0]!;
		if (programToken.includes("[REDACTED]")) continue;
		const program = programToken.split(/[\\/]/).filter(Boolean).pop() ?? "";
		if (!/^[A-Za-z0-9._+-]{1,40}$/.test(program) || program.startsWith(".") || program.includes("[REDACTED]")) continue;
		const lower = program.toLowerCase();
		if (SHELL_RUNNERS.has(lower) || SCRIPT_RUNNERS.has(lower)) {
			const isShell = SHELL_RUNNERS.has(lower);
			const outcome = interpreterOutcome(program, tokens);
			if (outcome.script) return outcome.script;
			if (outcome.opaque || !outcome.positional) {
				const label = safeProgramLabel(isShell ? "shell" : program);
				if (label) return label;
			}
			continue;
		}
		const allow = KNOWN_SUBCOMMANDS[lower];
		if (allow) {
			const sub = tokens.slice(1).find((t) => !t.startsWith("-"));
			if (sub && allow.has(sub)) return cleanText(`${program} ${sub}`, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS);
			return cleanText(program, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) || undefined;
		}
		return cleanText(program, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) || undefined;
	}
	return undefined;
}

export interface RecentToolDescriptor { kind: string; what?: string }

function recordArg(args: unknown): Record<string, unknown> | undefined {
	return args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
}

/** Maps a tool call to a privacy-safe recent-step descriptor (never args, paths, patterns or URLs). */
export function recentToolDescriptor(toolName: unknown, args: unknown): RecentToolDescriptor {
	const name = typeof toolName === "string" ? sanitize(toolName).trim() : "";
	const lower = name.toLowerCase();
	const rec = recordArg(args);
	const pickString = (keys: readonly string[]): string | undefined => {
		for (const key of keys) {
			const value = rec?.[key];
			if (typeof value === "string" && value.trim()) return value;
		}
		return undefined;
	};
	const withBasename = (kind: string): RecentToolDescriptor => {
		const what = safeRecentBasename(pickString(["path", "file_path", "filePath", "target", "file"]));
		return what ? { kind, what } : { kind };
	};
	if (lower === "edit" || lower === "write" || lower === "multi_edit" || lower === "apply_patch") return withBasename("edit");
	if (lower === "read") return withBasename("read");
	if (lower === "ls" || lower === "grep" || lower === "find" || lower === "ffgrep" || lower === "fffind") return { kind: "read" };
	if (lower === "bash" || lower === "powershell" || lower === "process_start") {
		const command = typeof args === "string" ? args : pickString(["command", "cmd", "script"]);
		const what = safeRecentCommand(command);
		return what ? { kind: "run", what } : { kind: "run" };
	}
	if (lower === "web_search" || lower === "web_fetch" || lower === "agent_browser" || lower.includes("web_search") || lower.includes("web_fetch") || lower.includes("browser")) return { kind: "web" };
	if (lower === "agent" || lower === "worker" || lower.includes("subagent") || lower === "spawn_agent") return { kind: "agent" };
	const what = cleanText(name, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS);
	return what ? { kind: "tool", what } : { kind: "tool" };
}

function hasAssistantText(content: unknown): boolean {
	if (typeof content === "string") return content.trim().length > 0;
	if (!Array.isArray(content)) return false;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const block = part as { type?: unknown; text?: unknown };
		if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------------------------------------------
// Live semantic context-window composition estimator

export interface SessionContextComposition {
	systemPrompt: number; toolDefinitions: number; userMessages: number;
	assistantText: number; toolCalls: number; toolResults: number; thinking: number;
}

const COMP_KEYS = [
	"systemPrompt", "toolDefinitions", "userMessages", "assistantText", "toolCalls", "toolResults", "thinking",
] as const satisfies readonly (keyof SessionContextComposition)[];

const TOOL_LIST_CACHE = new WeakMap<readonly unknown[], number>();
const TOOL_DEF_CACHE = new WeakMap<object, number>();
const MSG_COMP_CACHE = new WeakMap<object, SessionContextComposition>();

const emptyComp = (): SessionContextComposition => ({
	systemPrompt: 0, toolDefinitions: 0, userMessages: 0, assistantText: 0, toolCalls: 0, toolResults: 0, thinking: 0,
});

function jsonBytes(v: unknown): number {
	if (v === undefined || v === null) return 0;
	if (typeof v === "string") return utf8Length(v);
	try { const s = JSON.stringify(v); return typeof s === "string" ? utf8Length(s) : 0; } catch { return 0; }
}

function estimateToolDefTokens(tool: unknown): number {
	if (!tool || typeof tool !== "object") return 0;
	const cached = TOOL_DEF_CACHE.get(tool);
	if (cached !== undefined) return cached;
	const r = tool as { name?: unknown; description?: unknown; parameters?: unknown; inputSchema?: unknown };
	const bytes = 48 + (typeof r.name === "string" ? utf8Length(r.name) : 0) + (typeof r.description === "string" ? utf8Length(r.description) : 0)
		+ jsonBytes(r.parameters !== undefined ? r.parameters : r.inputSchema);
	const tokens = Math.max(1, Math.round(bytes / 4));
	TOOL_DEF_CACHE.set(tool, tokens);
	return tokens;
}

function measureContent(content: unknown): number {
	if (typeof content === "string") return estTokens(content);
	if (!Array.isArray(content)) return 0;
	let bytes = 0, images = 0;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const r = part as { type?: unknown; text?: unknown; thinking?: unknown };
		if (r.type === "image") images += IMAGE_TOKEN_ESTIMATE;
		else if (typeof r.text === "string") bytes += utf8Length(r.text);
		else if (typeof r.thinking === "string") bytes += utf8Length(r.thinking);
	}
	return (bytes > 0 ? Math.round(bytes / 4) : 0) + images;
}

function estimateMsgComp(msg: unknown): SessionContextComposition {
	const out = emptyComp();
	if (!msg || typeof msg !== "object") return out;
	const r = msg as { role?: unknown; content?: unknown; summary?: unknown; output?: unknown; command?: unknown; sections?: Record<string, unknown> };
	if (r.role === "system") {
		let secB = 0;
		if (r.sections && typeof r.sections === "object") for (const v of Object.values(r.sections)) if (typeof v === "string") secB += utf8Length(v);
		out.systemPrompt = measureContent(r.content) + Math.round(secB / 4);
	} else if (r.role === "user" || r.role === "compactionSummary" || r.role === "branchSummary" || r.role === "custom") {
		out.userMessages = measureContent(r.content) + (typeof r.summary === "string" ? estTokens(r.summary) : 0);
	} else if (r.role === "toolResult" || r.role === "bashExecution") {
		out.toolResults = measureContent(r.content) + (typeof r.command === "string" ? estTokens(r.command) : 0) + (typeof r.output === "string" ? estTokens(r.output) : 0);
	} else if (r.role === "assistant") {
		if (typeof r.content === "string") {
			out.assistantText = estTokens(r.content);
		} else if (Array.isArray(r.content)) {
			let textB = 0, thinkB = 0, callB = 0;
			for (const part of r.content) {
				if (!part || typeof part !== "object") continue;
				const b = part as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
				if (b.type === "thinking") thinkB += typeof b.thinking === "string" ? utf8Length(b.thinking) : typeof b.text === "string" ? utf8Length(b.text) : 0;
				else if (b.type === "toolCall") callB += 32 + (typeof b.name === "string" ? utf8Length(b.name) : 0) + jsonBytes(b.arguments);
				else if (b.type === "image") out.assistantText += IMAGE_TOKEN_ESTIMATE;
				else if (typeof b.text === "string") textB += utf8Length(b.text);
			}
			out.assistantText += textB > 0 ? Math.round(textB / 4) : 0;
			out.thinking = thinkB > 0 ? Math.round(thinkB / 4) : 0;
			out.toolCalls = callB > 0 ? Math.round(callB / 4) : 0;
		}
	}
	return out;
}

/** Estimates semantic context composition from a live `AgentSession` without I/O. */
export function estimateSessionContextComposition(session: unknown): SessionContextComposition | undefined {
	if (!session || typeof session !== "object") return undefined;
	const s = session as {
		systemPrompt?: unknown; messages?: readonly unknown[];
		getActiveToolNames?: () => string[]; getAllTools?: () => readonly unknown[];
		agent?: { state?: { systemPrompt?: unknown; tools?: readonly unknown[]; messages?: readonly unknown[] } };
	};
	const totals = emptyComp();
	const sys = typeof s.systemPrompt === "string" ? s.systemPrompt : typeof s.agent?.state?.systemPrompt === "string" ? s.agent.state.systemPrompt : undefined;
	if (sys) totals.systemPrompt = estTokens(sys);

	if (Array.isArray(s.agent?.state?.tools)) {
		const tools = s.agent.state.tools;
		let tok = TOOL_LIST_CACHE.get(tools);
		if (tok === undefined) {
			tok = tools.reduce<number>((sum, t) => sum + estimateToolDefTokens(t), 0);
			TOOL_LIST_CACHE.set(tools, tok);
		}
		totals.toolDefinitions = tok;
	} else if (typeof s.getAllTools === "function") {
		try {
			const allTools = s.getAllTools();
			if (Array.isArray(allTools) && allTools.length > 0) {
				const active = typeof s.getActiveToolNames === "function" ? new Set(s.getActiveToolNames()) : undefined;
				for (const t of allTools) {
					const name = t && typeof t === "object" ? (t as { name?: unknown }).name : undefined;
					if (!active || (typeof name === "string" && active.has(name))) totals.toolDefinitions += estimateToolDefTokens(t);
				}
			}
		} catch { /* teardown safe */ }
	}

	const messages = Array.isArray(s.agent?.state?.messages) ? s.agent.state.messages : Array.isArray(s.messages) ? s.messages : undefined;
	if (messages && messages.length > 0) {
		const includeSystem = totals.systemPrompt === 0;
		const lastIdx = messages.length - 1;
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i];
			if (!msg || typeof msg !== "object") continue;
			let est = i < lastIdx ? MSG_COMP_CACHE.get(msg) : undefined;
			if (!est) {
				est = estimateMsgComp(msg);
				if (i < lastIdx) MSG_COMP_CACHE.set(msg, est);
			}
			if (includeSystem) totals.systemPrompt += est.systemPrompt;
			totals.userMessages += est.userMessages;
			totals.assistantText += est.assistantText;
			totals.toolCalls += est.toolCalls;
			totals.toolResults += est.toolResults;
			totals.thinking += est.thinking;
		}
	}
	return COMP_KEYS.reduce((a, k) => a + totals[k], 0) > 0 ? totals : undefined;
}

function normalizeComposition(raw: SessionContextComposition, targetTotal: number): SessionContextComposition {
	const out = emptyComp();
	const target = nonNegInt(targetTotal);
	const rawSum = COMP_KEYS.reduce((a, k) => a + nonNegInt(raw[k]), 0);
	if (target <= 0 || rawSum <= 0) return out;
	let scaledSum = 0, maxKey: keyof SessionContextComposition = "systemPrompt", maxVal = -1;
	for (const k of COMP_KEYS) {
		const v = nonNegInt(raw[k]);
		out[k] = v > 0 ? Math.round((v / rawSum) * target) : 0;
		scaledSum += out[k];
		if (v > maxVal) { maxVal = v; maxKey = k; }
	}
	if (target !== scaledSum) out[maxKey] = Math.max(0, out[maxKey] + (target - scaledSum));
	return out;
}

function computeGuardedTps(totalGenTokens: number, genMs: number, wallMs?: number): number | undefined {
	if (totalGenTokens <= 0 || genMs <= 0) return undefined;
	const effMs = genMs < MIN_FINAL_GEN_MS && (totalGenTokens * 1000) / genMs > BUFFERED_FLUSH_TPS_THRESHOLD && wallMs !== undefined && wallMs > genMs
		? wallMs
		: genMs;
	const tps = roundTps((totalGenTokens * 1000) / effMs);
	return tps > 0 ? tps : undefined;
}

function buildTurnTelemetry(p: {
	id: string; turnIndex: number; ttftMs: number; thinkingMs: number; outputMs: number; toolMs: number;
	tokensPerSec?: number; thinkingTokens?: number; outputTokens?: number; toolCount: number; toolNames: readonly string[]; costUsd?: number;
}): AgentTurnTelemetry {
	const ttftMs = Math.max(0, Math.round(p.ttftMs));
	const thinkingMs = Math.max(0, Math.round(p.thinkingMs));
	const outputMs = Math.max(0, Math.round(p.outputMs));
	const toolMs = Math.max(0, Math.round(p.toolMs));
	const parts = [`Turn #${p.turnIndex}`];
	if (ttftMs > 0) parts.push(`TTFT ${fmtSec(ttftMs)}`);
	if (thinkingMs > 0 || (p.thinkingTokens ?? 0) > 0) parts.push(`Thinking ${fmtSec(thinkingMs)}${p.thinkingTokens ? ` (${fmtTok(p.thinkingTokens)})` : ""}`);
	if (outputMs > 0 || (p.outputTokens ?? 0) > 0) parts.push(`Output ${fmtSec(outputMs)}${p.tokensPerSec ? ` (${p.tokensPerSec} tok/s)` : ""}`);
	if (p.toolCount > 0 || toolMs > 0) {
		const names = [...new Set(p.toolNames)].slice(0, 2).join(" + ");
		parts.push(`Tools ${fmtSec(toolMs)}${names ? ` (${names})` : ""}`);
	}
	if (p.costUsd !== undefined && p.costUsd > 0) parts.push(fmtCost(p.costUsd));
	return {
		id: p.id, turnIndex: p.turnIndex, ttftMs, thinkingMs, outputMs, toolMs, toolCount: p.toolCount,
		...(p.tokensPerSec !== undefined ? { tokensPerSec: roundTps(p.tokensPerSec) } : {}),
		...(p.thinkingTokens !== undefined ? { thinkingTokens: Math.max(0, Math.round(p.thinkingTokens)) } : {}),
		...(p.outputTokens !== undefined ? { outputTokens: Math.max(0, Math.round(p.outputTokens)) } : {}),
		...(p.costUsd !== undefined ? { costUsd: roundUsd(p.costUsd) } : {}),
		detail: cleanText(parts.join("  "), MAX_TURN_DETAIL_CHARS),
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Live telemetry tracker

interface ActiveTurnState {
	id: string; turnIndex: number; startedAt: number; firstTokenAt?: number; streamAnchorAt?: number;
	ttftMs: number; thinkingStartedAt?: number; thinkingMs: number; outputStartedAt?: number; outputMs: number;
	toolMs: number; activeToolCount: number; toolIntervalStartedAt?: number; toolIntervalMaxDurationMs: number;
	toolCount: number; toolNames: string[]; thinkingChars: number; outputChars: number;
	thinkingTokens?: number; outputTokens?: number; tokensPerSec?: number; costUsd?: number; usageFinalized: boolean;
}

interface RecentStepState {
	kind: string;
	what?: string;
	at: number;
	live?: boolean;
	n?: number;
	bad?: boolean;
	callIds?: string[];
}

export interface TelemetryContextInfo { contextUsage?: AgentContextUsage; contextWindow?: number; composition?: SessionContextComposition }
export interface TelemetryTrackerOptions {
	now?: () => number; sparklineIntervalMs?: number;
	modelCostProvider?: () => ModelCostLike | undefined; contextProvider?: () => TelemetryContextInfo;
	modelProvider?: () => string | undefined;
}
export interface TelemetryEventInput {
	type: string; message?: unknown; messages?: readonly unknown[];
	assistantMessageEvent?: { type?: string; delta?: string; contentIndex?: number; content?: string; message?: unknown; error?: unknown; partial?: unknown };
	toolCallId?: string; toolName?: string; args?: unknown; isError?: boolean; durationMs?: number;
	errorMessage?: string; finalError?: string; success?: boolean; aborted?: boolean; attempt?: number; maxAttempts?: number; delayMs?: number; willRetry?: boolean; reason?: string;
}
export interface TelemetryEventOutcome { durationMs?: number; isBarrier: boolean; changed: boolean }

function freshState() {
	return {
		turnCounter: 0, currentTurn: undefined as ActiveTurnState | undefined, completedTurns: [] as AgentTurnTelemetry[],
		tokensPerSec: undefined as number | undefined, turnSmoothedTps: undefined as number | undefined, prevSmoothedTps: undefined as number | undefined,
		lastRateAt: undefined as number | undefined, lastRateDtMs: 0, ttftMs: undefined as number | undefined,
		sparkline: [] as number[], lastSparkAt: -Infinity, streamSamples: [] as Array<{ at: number; tokens: number }>,
		usage: { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0, cacheSavedUsd: 0, hasUsage: false, hasCost: false },
		latestReq: { input: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, output: 0, hasData: false },
		activeTools: new Map<string, { callId: string; name: string; startedAt: number; summary: string }>(),
		toolTotalCalls: 0, toolErrorCount: 0, toolTotalDurationMs: 0,
		byTool: new Map<string, { name: string; calls: number; errors: number; totalMs: number }>(),
		hotspots: [] as AgentToolHotspot[],
		recent: [] as RecentStepState[],
		compactions: 0,
		models: [] as string[],
	};
}

export class AgentTelemetryTracker {
	#now: () => number;
	#sparklineIntervalMs: number;
	#modelCostProvider: () => ModelCostLike | undefined;
	#contextProvider: () => TelemetryContextInfo;
	#modelProvider: () => string | undefined;
	#s = freshState();

	constructor(options: TelemetryTrackerOptions = {}) {
		this.#now = options.now ?? (() => Date.now());
		this.#sparklineIntervalMs = options.sparklineIntervalMs ?? DEFAULT_SPARKLINE_INTERVAL_MS;
		this.#modelCostProvider = options.modelCostProvider ?? (() => undefined);
		this.#contextProvider = options.contextProvider ?? (() => ({}));
		this.#modelProvider = options.modelProvider ?? (() => undefined);
	}

	reset(): void { this.#s = freshState(); }

	/** Restores cumulative telemetry from persisted `node.sqlite` `sessions.telemetry_summary_json` on wake. */
	restoreSnapshot(snap: AgentTelemetrySnapshot | undefined): void {
		this.reset();
		if (!snap) return;
		const s = this.#s;
		if (typeof snap.tokensPerSec === "number" && Number.isFinite(snap.tokensPerSec) && snap.tokensPerSec > 0) s.tokensPerSec = roundTps(snap.tokensPerSec);
		if (Array.isArray(snap.sparkline)) s.sparkline = snap.sparkline.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0).slice(-MAX_SPARKLINE_SAMPLES);
		if (typeof snap.ttftMs === "number" && Number.isFinite(snap.ttftMs) && snap.ttftMs >= 0) s.ttftMs = Math.round(snap.ttftMs);
		if (snap.usage) {
			s.usage = {
				input: nonNegInt(snap.usage.input), output: nonNegInt(snap.usage.output), thinking: nonNegInt(snap.usage.thinking),
				cacheRead: nonNegInt(snap.usage.cacheRead), cacheWrite: nonNegInt(snap.usage.cacheWrite), totalTokens: nonNegInt(snap.usage.totalTokens),
				costUsd: nonNegFloat(snap.usage.costUsd), cacheSavedUsd: nonNegFloat(snap.usage.cacheSavedUsd),
				hasUsage: true, hasCost: snap.usage.costUsd !== undefined,
			};
		}
		if (Array.isArray(snap.turns) && snap.turns.length > 0) {
			s.completedTurns = snap.turns.slice(-MAX_TELEMETRY_TURNS).map((t) => ({ ...t }));
			s.turnCounter = s.completedTurns.reduce((max, t) => Math.max(max, nonNegInt(t.turnIndex)), 0);
		}
		if (snap.toolStats) {
			s.toolTotalCalls = nonNegInt(snap.toolStats.totalCalls);
			s.toolErrorCount = nonNegInt(snap.toolStats.errorCount);
			s.toolTotalDurationMs = nonNegInt(snap.toolStats.totalDurationMs);
			for (const e of snap.toolStats.byTool.slice(0, MAX_TOOL_STATS_BY_TOOL)) {
				s.byTool.set(e.name, { name: e.name, calls: nonNegInt(e.calls), errors: nonNegInt(e.errors), totalMs: nonNegInt(e.totalMs) });
			}
			s.hotspots = snap.toolStats.hotspots.slice(0, MAX_TOOL_HOTSPOTS).map((h) => ({ ...h }));
		}
		if (typeof snap.compactions === "number" && Number.isSafeInteger(snap.compactions) && snap.compactions >= 0) {
			s.compactions = snap.compactions;
		}
		if (Array.isArray(snap.models)) {
			for (const raw of snap.models) {
				if (typeof raw !== "string") continue;
				const id = cleanText(raw, 160, 160);
				if (!id || s.models.includes(id)) continue;
				s.models.push(id);
				if (s.models.length >= MAX_RECENT_MODEL_STORE) break;
			}
		}
		if (Array.isArray(snap.recent)) {
			for (const raw of snap.recent) {
				if (!raw || typeof raw !== "object") continue;
				const r = raw as Record<string, unknown>;
				const kind = typeof r.kind === "string" ? cleanText(r.kind, 24, 24) : "";
				if (!kind) continue;
				const at = typeof r.at === "number" && Number.isFinite(r.at) && r.at >= 0 ? Math.round(r.at) : 0;
				const what = typeof r.what === "string" ? cleanText(r.what, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) : "";
				const n = typeof r.n === "number" && Number.isSafeInteger(r.n) && r.n >= 1 ? r.n : undefined;
				const bad = r.bad === true ? true : undefined;
				s.recent.push({ kind, ...(what ? { what } : {}), at, ...(n !== undefined && n > 1 ? { n } : {}), ...(bad ? { bad } : {}) });
				while (s.recent.length > MAX_RECENT_STEPS) s.recent.shift();
			}
		}
	}

	onEvent(event: TelemetryEventInput): TelemetryEventOutcome {
		if (!event || typeof event.type !== "string") return { isBarrier: false, changed: false };
		const now = this.#now();
		const s = this.#s;
		switch (event.type) {
			case "turn_start":
				if (s.currentTurn) this.#finalizeTurn(now);
				this.#startTurn(now);
				return { isBarrier: true, changed: true };
			case "message_start": {
				const msg = event.message as AssistantMessageLike | undefined;
				if (msg?.role === "assistant") {
					this.#recordModel(msg.model);
					if (!s.currentTurn) { this.#startTurn(now); return { isBarrier: false, changed: true }; }
				}
				return { isBarrier: false, changed: false };
			}
			case "message_update":
				return { isBarrier: false, changed: this.#onMessageUpdate(event, now) };
			case "tool_execution_start": {
				const callId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : `tc-${now}-${s.toolTotalCalls + 1}`;
				const toolName = cleanText(event.toolName, 256) || "tool";
				const turn = s.currentTurn ?? this.#startTurn(now);
				this.#closeGen(turn, now);
				s.streamSamples = [];
				turn.streamAnchorAt = undefined;
				if (turn.activeToolCount === 0) { turn.toolIntervalStartedAt = now; turn.toolIntervalMaxDurationMs = 0; }
				turn.activeToolCount++;
				turn.toolCount++;
				turn.toolNames.push(toolName);
				s.activeTools.set(callId, { callId, name: toolName, startedAt: now, summary: summarizeToolArgs(toolName, event.args) });
				this.#startRecentTool(callId, toolName, event.args, now);
				return { isBarrier: true, changed: true };
			}
			case "tool_execution_end": {
				const callId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : `tc-${now}-${s.toolTotalCalls + 1}`;
				const active = s.activeTools.get(callId);
				if (active) s.activeTools.delete(callId);
				const toolName = cleanText(event.toolName, 256) || active?.name || "tool";
				const durationMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0
					? Math.round(event.durationMs) : active ? Math.max(0, Math.round(now - active.startedAt)) : 0;
				const turn = s.currentTurn;
				if (turn) {
					if (durationMs > turn.toolIntervalMaxDurationMs) turn.toolIntervalMaxDurationMs = durationMs;
					if (turn.activeToolCount > 0) {
						if (--turn.activeToolCount === 0) {
							turn.toolMs += Math.max(turn.toolIntervalStartedAt !== undefined ? Math.max(0, Math.round(now - turn.toolIntervalStartedAt)) : 0, turn.toolIntervalMaxDurationMs);
							turn.toolIntervalStartedAt = undefined;
							turn.toolIntervalMaxDurationMs = 0;
						}
					} else turn.toolMs += durationMs;
				}
				this.#recordTool(callId, toolName, active?.summary ?? "", durationMs, event.isError === true);
				this.#finishRecentTool(callId, toolName, now, event.isError === true);
				return { durationMs, isBarrier: true, changed: true };
			}
			case "message_end": {
				const msg = event.message as AssistantMessageLike | undefined;
				if (msg?.role !== "assistant") return { isBarrier: false, changed: false };
				this.#recordModel(msg.model);
				const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
				let recentChanged = false;
				if (stopReason === "error" || stopReason === "aborted") {
					recentChanged = this.#clearLiveRecent(now);
				} else if (stopReason === "stop" && hasAssistantText(msg.content)) {
					this.#startEventStep("reply", undefined, now, true);
					this.#completeEventStep("reply", now, false, false);
					recentChanged = true;
				}
				if (s.currentTurn) {
					this.#closeGen(s.currentTurn, now);
					if (!s.currentTurn.usageFinalized) this.#applyTurnUsage(s.currentTurn, msg, now);
					return { isBarrier: true, changed: true };
				}
				const applied = Boolean(this.#accumulateUsage(msg, 0));
				return { isBarrier: applied || recentChanged, changed: applied || recentChanged };
			}
			case "turn_end": {
				const msg = event.message as AssistantMessageLike | undefined;
				if (s.currentTurn) {
					if (msg?.role === "assistant" && !s.currentTurn.usageFinalized) this.#applyTurnUsage(s.currentTurn, msg, now);
					this.#finalizeTurn(now);
					return { isBarrier: true, changed: true };
				}
				const cleared = this.#clearLiveRecent(now);
				const applied = Boolean(msg?.role === "assistant" && this.#accumulateUsage(msg, 0));
				return { isBarrier: true, changed: applied || cleared };
			}
			case "agent_end":
			case "agent_settled": {
				if (!s.currentTurn) {
					const cleared = this.#clearLiveRecent(now);
					return { isBarrier: true, changed: cleared };
				}
				if (!s.currentTurn.usageFinalized && Array.isArray(event.messages)) {
					for (let i = event.messages.length - 1; i >= 0; i--) {
						const c = event.messages[i] as AssistantMessageLike | undefined;
						if (c?.role === "assistant") { this.#applyTurnUsage(s.currentTurn, c, now); break; }
					}
				}
				this.#finalizeTurn(now);
				return { isBarrier: true, changed: true };
			}
			case "compaction_start":
				this.#startEventStep("compact", undefined, now, true);
				return { isBarrier: true, changed: true };
			case "compaction_end": {
				const failed = Boolean(event.errorMessage) || event.aborted === true;
				this.#completeEventStep("compact", now, Boolean(event.errorMessage), true);
				if (!failed) s.compactions += 1;
				return { isBarrier: true, changed: true };
			}
			case "auto_retry_start": {
				const kind = classifyFailure(typeof event.errorMessage === "string" ? event.errorMessage : undefined).kind;
				this.#startEventStep("retry", kind ?? "error", now, true);
				return { isBarrier: true, changed: true };
			}
			case "auto_retry_end":
				this.#completeEventStep("retry", now, event.success === false, false);
				return { isBarrier: true, changed: true };
			default:
				return { isBarrier: false, changed: false };
		}
	}

	snapshot(): AgentTelemetrySnapshot | undefined {
		const now = this.#now();
		const s = this.#s;
		this.#recordModel(this.#modelProvider());
		const snap: AgentTelemetrySnapshot = {};
		if (s.tokensPerSec !== undefined) snap.tokensPerSec = roundTps(s.tokensPerSec);
		if (s.sparkline.length > 0) snap.sparkline = s.sparkline.slice(-MAX_SPARKLINE_SAMPLES);
		if (s.ttftMs !== undefined) snap.ttftMs = Math.max(0, Math.round(s.ttftMs));

		const inflightThink = s.currentTurn && !s.currentTurn.usageFinalized ? Math.round(s.currentTurn.thinkingChars / 4) : 0;
		const inflightOut = s.currentTurn && !s.currentTurn.usageFinalized ? Math.round(s.currentTurn.outputChars / 4) : 0;
		if (s.usage.hasUsage || inflightThink > 0 || inflightOut > 0) {
			const thinking = s.usage.thinking + inflightThink;
			const output = s.usage.output + inflightOut;
			const { input, cacheRead, cacheWrite } = s.usage;
			snap.usage = {
				input, output, thinking, cacheRead, cacheWrite,
				totalTokens: Math.max(s.usage.totalTokens + inflightThink + inflightOut, input + output + thinking + cacheRead + cacheWrite),
				...(s.usage.hasCost ? { costUsd: roundUsd(s.usage.costUsd) } : {}),
				...(s.usage.cacheSavedUsd > 0 ? { cacheSavedUsd: roundUsd(s.usage.cacheSavedUsd) } : {}),
			};
		}

		const contextBreakdown = this.#buildContextBreakdown(inflightThink, inflightOut);
		if (contextBreakdown) snap.contextBreakdown = contextBreakdown;

		const turns = [...s.completedTurns];
		if (s.currentTurn) turns.push(this.#materializeTurn(s.currentTurn, now, true));
		if (turns.length > 0) snap.turns = turns.slice(-MAX_TELEMETRY_TURNS);

		const recent = this.#recentSnapshot();
		if (recent) snap.recent = recent;
		if (s.compactions > 0) snap.compactions = s.compactions;
		if (s.models.length > 0) snap.models = s.models.slice(0, MAX_RECENT_MODELS);

		if (s.toolTotalCalls > 0) {
			snap.toolStats = {
				totalCalls: s.toolTotalCalls,
				errorCount: s.toolErrorCount,
				totalDurationMs: Math.max(0, Math.round(s.toolTotalDurationMs)),
				byTool: [...s.byTool.values()]
					.sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls || a.name.localeCompare(b.name))
					.slice(0, MAX_TOOL_STATS_BY_TOOL)
					.map((e) => ({ name: e.name, calls: e.calls, errors: e.errors, totalMs: Math.max(0, Math.round(e.totalMs)) })),
				hotspots: s.hotspots.slice(0, MAX_TOOL_HOTSPOTS).map((h) => ({ ...h })),
			};
		}
		return Object.keys(snap).length > 0 ? snap : undefined;
	}

	#startTurn(now: number): ActiveTurnState {
		const s = this.#s;
		const turnIndex = ++s.turnCounter;
		const turn: ActiveTurnState = {
			id: `turn-${turnIndex}`, turnIndex, startedAt: now, ttftMs: 0, thinkingMs: 0, outputMs: 0, toolMs: 0,
			activeToolCount: 0, toolIntervalMaxDurationMs: 0, toolCount: 0, toolNames: [], thinkingChars: 0, outputChars: 0, usageFinalized: false,
		};
		s.currentTurn = turn;
		s.streamSamples = [];
		s.turnSmoothedTps = s.prevSmoothedTps = s.lastRateAt = undefined;
		s.lastRateDtMs = 0;
		return turn;
	}

	#onMessageUpdate(event: TelemetryEventInput, now: number): boolean {
		const ame = event.assistantMessageEvent;
		const kind = typeof ame?.type === "string" ? ame.type : undefined;
		if (!kind || kind === "start") return false;
		const delta = typeof ame?.delta === "string" ? ame.delta : "";
		const turn = this.#s.currentTurn ?? this.#startTurn(now);

		if (kind === "thinking_start" || kind === "thinking_delta") {
			this.#markFirstToken(turn, now);
			this.#closeOutput(turn, now);
			turn.thinkingStartedAt ??= now;
			turn.streamAnchorAt ??= now;
			if (kind === "thinking_delta" && delta.length > 0) { turn.thinkingChars += delta.length; this.#recordDelta(turn, now, utf8Length(delta) / 4); }
			return true;
		}
		if (kind === "thinking_end") { this.#closeThinking(turn, now); return true; }
		if (kind === "text_start" || kind === "toolcall_start" || kind === "text_delta" || kind === "toolcall_delta") {
			this.#markFirstToken(turn, now);
			this.#closeThinking(turn, now);
			turn.outputStartedAt ??= now;
			turn.streamAnchorAt ??= now;
			if ((kind === "text_delta" || kind === "toolcall_delta") && delta.length > 0) { turn.outputChars += delta.length; this.#recordDelta(turn, now, utf8Length(delta) / 4); }
			return true;
		}
		if (kind === "text_end" || kind === "toolcall_end") { this.#closeOutput(turn, now); return true; }
		if (kind === "done" || kind === "error") {
			this.#closeGen(turn, now);
			const finalMsg = (ame?.message ?? ame?.error) as AssistantMessageLike | undefined;
			if (finalMsg && !turn.usageFinalized) this.#applyTurnUsage(turn, finalMsg, now);
			if (kind === "error") this.#clearLiveRecent(now);
			return true;
		}
		return false;
	}

	#markFirstToken(turn: ActiveTurnState, now: number): void {
		if (turn.firstTokenAt !== undefined) return;
		turn.firstTokenAt = now;
		this.#s.ttftMs = turn.ttftMs = Math.max(0, Math.round(now - turn.startedAt));
	}
	#closeThinking(turn: ActiveTurnState, now: number): void {
		if (turn.thinkingStartedAt !== undefined) { turn.thinkingMs += Math.max(0, Math.round(now - turn.thinkingStartedAt)); turn.thinkingStartedAt = undefined; }
	}
	#closeOutput(turn: ActiveTurnState, now: number): void {
		if (turn.outputStartedAt !== undefined) { turn.outputMs += Math.max(0, Math.round(now - turn.outputStartedAt)); turn.outputStartedAt = undefined; }
	}
	#closeGen(turn: ActiveTurnState, now: number): void { this.#closeThinking(turn, now); this.#closeOutput(turn, now); }

	#recordDelta(turn: ActiveTurnState, now: number, deltaTokens: number): void {
		if (deltaTokens <= 0) return;
		const s = this.#s;
		turn.streamAnchorAt ??= turn.firstTokenAt ?? now;
		const cutoff = now - STREAM_RATE_WINDOW_MS;
		while (s.streamSamples.length > 0 && s.streamSamples[0]!.at < cutoff) s.streamSamples.shift();
		if (s.streamSamples.length === 0 && now - turn.streamAnchorAt >= STREAM_RATE_WINDOW_MS) turn.streamAnchorAt = now;
		s.streamSamples.push({ at: now, tokens: deltaTokens });

		const burstMs = Math.max(0, now - turn.streamAnchorAt);
		if (burstMs < MIN_LIVE_RATE_WINDOW_MS) return;
		const effMs = Math.min(burstMs, STREAM_RATE_WINDOW_MS);
		const tokens = s.streamSamples.reduce((sum, x) => sum + x.tokens, 0);
		if (effMs <= 0 || tokens <= 0) return;

		const rawTps = (tokens * 1000) / effMs;
		if (s.lastRateAt === undefined) { s.prevSmoothedTps = undefined; s.lastRateAt = now; s.lastRateDtMs = 0; }
		else if (now > s.lastRateAt) { s.prevSmoothedTps = s.turnSmoothedTps; s.lastRateDtMs = now - s.lastRateAt; s.lastRateAt = now; }
		const alpha = s.lastRateDtMs > 0 ? Math.min(MAX_STREAM_RATE_EMA_ALPHA, 1 - Math.exp(-s.lastRateDtMs / STREAM_RATE_EMA_TAU_MS)) : 1;
		s.turnSmoothedTps = s.prevSmoothedTps === undefined || s.lastRateDtMs <= 0 ? rawTps : s.prevSmoothedTps * (1 - alpha) + rawTps * alpha;
		const tps = roundTps(s.turnSmoothedTps);
		if (tps > 0) {
			s.tokensPerSec = turn.tokensPerSec = tps;
			if (now - s.lastSparkAt >= this.#sparklineIntervalMs) this.#pushSpark(tps, now);
		}
	}

	#pushSpark(tps: number, now: number): void {
		const s = this.#s;
		s.sparkline.push(roundTps(tps));
		while (s.sparkline.length > MAX_SPARKLINE_SAMPLES) s.sparkline.shift();
		s.lastSparkAt = now;
	}

	#accumulateUsage(msg: AssistantMessageLike, streamedThinkChars: number) {
		const raw = msg.usage;
		if (!raw || typeof raw !== "object") return undefined;
		const input = nonNegInt(raw.input), rawOut = nonNegInt(raw.output), cacheRead = nonNegInt(raw.cacheRead), cacheWrite = nonNegInt(raw.cacheWrite);
		const thinkingTokens = typeof raw.reasoning === "number" && Number.isFinite(raw.reasoning) && raw.reasoning >= 0
			? Math.min(rawOut, Math.round(raw.reasoning))
			: (countThinkingChars(msg.content) || streamedThinkChars) > 0 && rawOut > 0
				? Math.min(rawOut, Math.round((countThinkingChars(msg.content) || streamedThinkChars) / 4))
				: 0;
		const outputTokens = Math.max(0, rawOut - thinkingTokens);
		const totalTokens = Math.max(nonNegInt(raw.totalTokens), input + cacheRead + cacheWrite + thinkingTokens + outputTokens);
		if (totalTokens === 0 && !raw.cost) return undefined;

		const rates = resolveModelCostRates(this.#modelCostProvider(), input + cacheRead + cacheWrite);
		const repTotal = nonNegFloat(raw.cost?.total);
		const repSum = nonNegFloat(raw.cost?.input) + nonNegFloat(raw.cost?.output) + nonNegFloat(raw.cost?.cacheRead) + nonNegFloat(raw.cost?.cacheWrite);
		const costUsd = repTotal > 0 ? repTotal : repSum > 0 ? repSum
			: rates ? ((input * rates.input + rawOut * rates.output + cacheRead * rates.cacheRead + cacheWrite * rates.cacheWrite) / 1_000_000 || undefined)
			: raw.cost && typeof raw.cost.total === "number" && Number.isFinite(raw.cost.total) && raw.cost.total >= 0 ? raw.cost.total : undefined;

		let cacheSavedUsd = 0;
		if (cacheRead > 0) {
			const repIn = nonNegFloat(raw.cost?.input), repCr = nonNegFloat(raw.cost?.cacheRead);
			if (input > 0 && repIn > 0) cacheSavedUsd = Math.max(0, cacheRead * (repIn / input) - (repCr > 0 ? repCr : rates ? (cacheRead * rates.cacheRead) / 1_000_000 : 0));
			else if (rates) cacheSavedUsd = Math.max(0, (cacheRead * rates.input) / 1_000_000 - (repCr > 0 ? repCr : (cacheRead * rates.cacheRead) / 1_000_000));
		}

		const u = this.#s.usage;
		u.input += input; u.output += outputTokens; u.thinking += thinkingTokens; u.cacheRead += cacheRead; u.cacheWrite += cacheWrite; u.totalTokens += totalTokens; u.hasUsage = true;
		if (costUsd !== undefined) { u.costUsd += costUsd; u.hasCost = true; }
		if (cacheSavedUsd > 0) u.cacheSavedUsd += cacheSavedUsd;
		this.#s.latestReq = { input, cacheRead, cacheWrite, thinking: thinkingTokens, output: outputTokens, hasData: true };
		return { thinkingTokens, outputTokens, ...(costUsd !== undefined ? { costUsd: roundUsd(costUsd) } : {}) };
	}

	#applyTurnUsage(turn: ActiveTurnState, msg: AssistantMessageLike, now: number): void {
		turn.usageFinalized = true;
		const applied = this.#accumulateUsage(msg, turn.thinkingChars);
		if (!applied) return;
		turn.thinkingTokens = applied.thinkingTokens;
		turn.outputTokens = applied.outputTokens;
		if (applied.costUsd !== undefined) turn.costUsd = applied.costUsd;

		let genMs = turn.thinkingMs + turn.outputMs;
		if (genMs <= 0 && typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs > 0) {
			genMs = Math.max(1, Math.round(msg.durationMs - turn.ttftMs));
			const totalTok = applied.thinkingTokens + applied.outputTokens;
			turn.thinkingMs = totalTok > 0 ? Math.round(genMs * (applied.thinkingTokens / totalTok)) : 0;
			turn.outputMs = Math.max(0, genMs - turn.thinkingMs);
		}
		const wallMs = typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs > genMs
			? Math.round(msg.durationMs) : Math.max(genMs, Math.round(now - turn.startedAt));
		const tps = computeGuardedTps(applied.thinkingTokens + applied.outputTokens, genMs, wallMs);
		if (tps !== undefined) { turn.tokensPerSec = this.#s.tokensPerSec = tps; this.#pushSpark(tps, now); }
	}

	#finalizeTurn(now: number): void {
		const s = this.#s, turn = s.currentTurn;
		if (!turn) { this.#clearLiveRecent(now); return; }
		this.#closeGen(turn, now);
		this.#clearLiveRecent(now);
		if (turn.activeToolCount > 0 && turn.toolIntervalStartedAt !== undefined) {
			turn.toolMs += Math.max(Math.max(0, Math.round(now - turn.toolIntervalStartedAt)), turn.toolIntervalMaxDurationMs);
			turn.activeToolCount = 0; turn.toolIntervalStartedAt = undefined; turn.toolIntervalMaxDurationMs = 0;
		}
		const fin = this.#materializeTurn(turn, now, false);
		if (fin.tokensPerSec && s.sparkline.at(-1) !== fin.tokensPerSec) this.#pushSpark(fin.tokensPerSec, now);
		s.completedTurns.push(fin);
		while (s.completedTurns.length > MAX_TELEMETRY_TURNS) s.completedTurns.shift();
		s.currentTurn = undefined;
		s.streamSamples = [];
	}

	#materializeTurn(turn: ActiveTurnState, now: number, isLive: boolean): AgentTurnTelemetry {
		const thinkingMs = turn.thinkingMs + (isLive && turn.thinkingStartedAt !== undefined ? Math.max(0, Math.round(now - turn.thinkingStartedAt)) : 0);
		const outputMs = turn.outputMs + (isLive && turn.outputStartedAt !== undefined ? Math.max(0, Math.round(now - turn.outputStartedAt)) : 0);
		const toolMs = turn.toolMs + (isLive && turn.activeToolCount > 0 && turn.toolIntervalStartedAt !== undefined
			? Math.max(Math.max(0, Math.round(now - turn.toolIntervalStartedAt)), turn.toolIntervalMaxDurationMs) : 0);
		const ttftMs = turn.firstTokenAt !== undefined ? turn.ttftMs : isLive && turn.toolCount === 0 ? Math.max(0, Math.round(now - turn.startedAt)) : turn.ttftMs;
		const thinkingTokens = turn.thinkingTokens ?? (turn.thinkingChars > 0 ? Math.round(turn.thinkingChars / 4) : undefined);
		const outputTokens = turn.outputTokens ?? (turn.outputChars > 0 ? Math.round(turn.outputChars / 4) : undefined);
		const genTok = (thinkingTokens ?? 0) + (outputTokens ?? 0);
		const tokensPerSec = turn.tokensPerSec ?? (genTok > 0 && thinkingMs + outputMs > 0 ? roundTps((genTok * 1000) / (thinkingMs + outputMs)) : undefined);
		return buildTurnTelemetry({
			id: turn.id, turnIndex: turn.turnIndex, ttftMs, thinkingMs, outputMs, toolMs, toolCount: turn.toolCount, toolNames: turn.toolNames,
			...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
			...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
			...(outputTokens !== undefined ? { outputTokens } : {}),
			...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
		});
	}

	#recordModel(raw: unknown): void {
		if (typeof raw !== "string") return;
		const id = cleanText(raw, 160, 160);
		if (!id) return;
		const s = this.#s;
		if (s.models[0] === id) return;
		const existing = s.models.indexOf(id);
		if (existing >= 0) s.models.splice(existing, 1);
		s.models.unshift(id);
		if (s.models.length > MAX_RECENT_MODEL_STORE) s.models.length = MAX_RECENT_MODEL_STORE;
	}

	#startRecentTool(callId: string, toolName: string, args: unknown, now: number): void {
		const s = this.#s;
		const descriptor = recentToolDescriptor(toolName, args);
		const kind = cleanText(descriptor.kind, 24, 24) || "tool";
		const what = descriptor.what ? cleanText(descriptor.what, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) || undefined : undefined;
		const last = s.recent.at(-1);
		const mergeable = last !== undefined && (
			(kind === "read" && last.kind === "read") ||
			(last.kind === kind && last.what === what)
		);
		if (mergeable) {
			last.callIds ??= [];
			last.callIds.push(callId);
			last.live = true;
			last.at = now;
			last.n = (last.n ?? 1) + 1;
			if (kind === "read" && what) last.what = what;
			return;
		}
		s.recent.push({ kind, ...(what ? { what } : {}), at: now, live: true, callIds: [callId] });
		this.#trimRecentInternal();
	}

	#finishRecentTool(callId: string, toolName: string, now: number, isError: boolean): void {
		const s = this.#s;
		for (let i = s.recent.length - 1; i >= 0; i--) {
			const step = s.recent[i]!;
			if (!step.callIds?.includes(callId)) continue;
			step.callIds = step.callIds.filter((id) => id !== callId);
			if (step.callIds.length === 0) {
				delete step.callIds;
				step.live = undefined;
				step.at = now;
			}
			if (isError) step.bad = true;
			return;
		}
		const descriptor = recentToolDescriptor(toolName, undefined);
		this.#appendCompletedStep(descriptor.kind, descriptor.what, now, isError);
	}

	#appendCompletedStep(kind: string, what: string | undefined, now: number, bad: boolean): void {
		const s = this.#s;
		const cleanKind = cleanText(kind, 24, 24) || "tool";
		const cleanWhat = what ? cleanText(what, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) || undefined : undefined;
		const last = s.recent.at(-1);
		if (last && ((cleanKind === "read" && last.kind === "read") || (last.kind === cleanKind && last.what === cleanWhat))) {
			last.at = now;
			last.n = (last.n ?? 1) + 1;
			if (cleanKind === "read" && cleanWhat) last.what = cleanWhat;
			if (bad) last.bad = true;
			return;
		}
		s.recent.push({ kind: cleanKind, ...(cleanWhat ? { what: cleanWhat } : {}), at: now, ...(bad ? { bad: true } : {}) });
		this.#trimRecentInternal();
	}

	#startEventStep(kind: string, what: string | undefined, now: number, live: boolean): void {
		const s = this.#s;
		const cleanWhat = what ? cleanText(what, MAX_RECENT_WHAT_CHARS, MAX_RECENT_WHAT_CHARS) || undefined : undefined;
		const last = s.recent.at(-1);
		if (last && last.kind === kind && last.what === cleanWhat) {
			last.at = now;
			last.n = (last.n ?? 1) + 1;
			if (live) last.live = true;
			return;
		}
		s.recent.push({ kind, ...(cleanWhat ? { what: cleanWhat } : {}), at: now, ...(live ? { live: true } : {}) });
		this.#trimRecentInternal();
	}

	#completeEventStep(kind: string, now: number, bad: boolean, createIfMissing: boolean): void {
		const s = this.#s;
		let found = false;
		for (let i = s.recent.length - 1; i >= 0; i--) {
			const step = s.recent[i]!;
			if (step.kind !== kind) continue;
			found = true;
			if (step.live) {
				step.live = undefined;
				step.at = now;
			}
			if (bad) step.bad = true;
			if (!step.callIds) break;
		}
		if (!found && createIfMissing) {
			s.recent.push({ kind, at: now, ...(bad ? { bad: true } : {}) });
			this.#trimRecentInternal();
		}
	}

	#trimRecentInternal(): void {
		const limit = MAX_RECENT_STEPS * 2;
		const recent = this.#s.recent;
		while (recent.length > limit) {
			const oldestCompleted = recent.findIndex((step) => !step.live);
			if (oldestCompleted < 0) break;
			recent.splice(oldestCompleted, 1);
		}
	}

	#clearLiveRecent(now: number): boolean {
		let changed = false;
		for (const step of this.#s.recent) {
			if (!step.live) continue;
			step.live = undefined;
			step.at = now;
			delete step.callIds;
			changed = true;
		}
		return changed;
	}

	#recentSnapshot(): AgentRecentStep[] | undefined {
		const s = this.#s;
		const liveKept = s.recent.filter((step) => step.live).slice(-MAX_RECENT_STEPS);
		const remaining = MAX_RECENT_STEPS - liveKept.length;
		const completedKept = remaining > 0 ? s.recent.filter((step) => !step.live).slice(-remaining) : [];
		const keep = new Set<RecentStepState>([...liveKept, ...completedKept]);
		const steps: AgentRecentStep[] = s.recent.filter((step) => keep.has(step)).map((step) => {
			const out: AgentRecentStep = { kind: step.kind, at: Math.max(0, Math.round(step.at)) };
			if (step.what) out.what = step.what;
			if (step.live) out.live = true;
			if (step.n !== undefined && step.n > 1) out.n = step.n;
			if (step.bad) out.bad = true;
			return out;
		});
		const fits = (arr: AgentRecentStep[]): boolean => utf8Length(JSON.stringify({ recent: arr })) <= MAX_RECENT_BYTES;
		while (steps.length > 1 && !fits(steps)) {
			const oldestCompleted = steps.findIndex((step) => !step.live);
			if (oldestCompleted >= 0) steps.splice(oldestCompleted, 1);
			else break;
		}
		for (const step of steps) {
			if (fits(steps)) break;
			if (step.what !== undefined) delete step.what;
		}
		while (steps.length > 1 && !fits(steps)) steps.shift();
		if (steps.length === 0) return undefined;
		return fits(steps) ? steps : undefined;
	}

	#buildContextBreakdown(inflightThink: number, inflightOut: number): AgentContextBreakdown | undefined {
		const ctx = this.#contextProvider();
		if (!ctx.composition) return undefined;
		const window = nonNegInt(ctx.contextUsage?.contextWindow ?? ctx.contextWindow);
		const lr = this.#s.latestReq;
		if (window <= 0 || !((ctx.contextUsage?.tokens ?? 0) > 0 || lr.hasData || inflightThink > 0 || inflightOut > 0)) return undefined;

		const streaming = Boolean(this.#s.currentTurn && !this.#s.currentTurn.usageFinalized && (inflightThink > 0 || inflightOut > 0));
		const latestTotal = lr.input + lr.cacheRead + lr.cacheWrite + lr.thinking + lr.output;
		let semantic: SessionContextComposition;
		if (streaming) {
			const budget = ctx.contextUsage ? nonNegInt(ctx.contextUsage.tokens) : lr.hasData ? latestTotal : 0;
			const base = budget > 0 ? normalizeComposition(ctx.composition, budget) : {
				systemPrompt: nonNegInt(ctx.composition.systemPrompt), toolDefinitions: nonNegInt(ctx.composition.toolDefinitions),
				userMessages: nonNegInt(ctx.composition.userMessages), assistantText: nonNegInt(ctx.composition.assistantText),
				toolCalls: nonNegInt(ctx.composition.toolCalls), toolResults: nonNegInt(ctx.composition.toolResults), thinking: nonNegInt(ctx.composition.thinking),
			};
			semantic = { ...base, thinking: base.thinking + inflightThink, assistantText: base.assistantText + inflightOut };
		} else {
			semantic = normalizeComposition(ctx.composition, Math.max(ctx.contextUsage ? nonNegInt(ctx.contextUsage.tokens) : latestTotal, lr.thinking + lr.output));
		}
		return { window, ...semantic };
	}

	#recordTool(callId: string, name: string, summary: string, durationMs: number, isError: boolean): void {
		const s = this.#s;
		s.toolTotalCalls += 1;
		if (isError) s.toolErrorCount += 1;
		s.toolTotalDurationMs += durationMs;
		const existing = s.byTool.get(name);
		if (existing) { existing.calls += 1; if (isError) existing.errors += 1; existing.totalMs += durationMs; }
		else s.byTool.set(name, { name, calls: 1, errors: isError ? 1 : 0, totalMs: durationMs });
		s.hotspots.push({ callId: cleanText(callId, 256) || `tc-${s.toolTotalCalls}`, name, summary: cleanText(summary, MAX_TOOL_SUMMARY_CHARS), durationMs, ...(isError ? { isError: true } : {}) });
		s.hotspots.sort((a, b) => b.durationMs - a.durationMs || a.callId.localeCompare(b.callId));
		if (s.hotspots.length > MAX_TOOL_HOTSPOTS) s.hotspots.length = MAX_TOOL_HOTSPOTS;
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Throttled telemetry broadcaster

export class TelemetryBroadcaster {
	#emit: (snapshot: AgentTelemetrySnapshot) => void;
	#throttleMs: number;
	#now: () => number;
	#lastEmitAt = -Infinity;
	#timer: NodeJS.Timeout | undefined;
	#pendingGetter: (() => AgentTelemetrySnapshot | undefined) | undefined;

	constructor(emit: (snapshot: AgentTelemetrySnapshot) => void, throttleMs = DEFAULT_TELEMETRY_THROTTLE_MS, now = () => Date.now()) {
		this.#emit = emit;
		this.#throttleMs = Math.max(0, throttleMs);
		this.#now = now;
	}

	#emitFrom(getter: (() => AgentTelemetrySnapshot | undefined) | undefined): void {
		const snap = getter?.();
		if (!snap) return;
		this.#lastEmitAt = this.#now();
		this.#emit(snap);
	}

	schedule(getSnapshot: () => AgentTelemetrySnapshot | undefined, immediate = false): void {
		if (immediate || this.#throttleMs === 0) { this.cancel(); this.#emitFrom(getSnapshot); return; }
		const elapsed = this.#now() - this.#lastEmitAt;
		if (elapsed >= this.#throttleMs && !this.#timer) { this.#emitFrom(getSnapshot); return; }
		this.#pendingGetter = getSnapshot;
		if (this.#timer) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const getter = this.#pendingGetter;
			this.#pendingGetter = undefined;
			this.#emitFrom(getter);
		}, Math.max(1, this.#throttleMs - Math.max(0, elapsed)));
		this.#timer.unref();
	}

	flush(getSnapshot?: () => AgentTelemetrySnapshot | undefined): void { const g = getSnapshot ?? this.#pendingGetter; this.cancel(); this.#emitFrom(g); }
	cancel(): void { if (this.#timer) { clearTimeout(this.#timer); this.#timer = undefined; } this.#pendingGetter = undefined; }
}

// ---------------------------------------------------------------------------------------------------------------
// Live & snapshot context window detail extraction (`agent.context_details`)

const DEFAULT_CONTEXT_DETAILS_MAX_BYTES = 512 * 1024;
const CONTEXT_DETAILS_MIN_BYTES = 8 * 1024;

type MessageContextCategory = Exclude<AgentContextCategory, "systemPrompt" | "toolDefinitions">;

interface NormalizedToolLike {
	name: string;
	description?: string;
	parameters?: unknown;
	tokens: number;
}

interface ExtractedSystemPrompt {
	text: string;
	sections?: AgentContextSystemSection[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Truncates `text` so `utf8Length(JSON.stringify(result)) <= maxJsonBytes` without splitting UTF-16 surrogates. */
function truncateTextToJsonBytes(text: string, maxJsonBytes: number): { text: string; truncated: boolean } {
	if (maxJsonBytes <= 4) return { text: "", truncated: text.length > 0 };
	if (utf8Length(JSON.stringify(text)) <= maxJsonBytes) return { text, truncated: false };
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		let cut = mid;
		if (cut > 0 && cut < text.length) {
			const code = text.charCodeAt(cut - 1);
			if (code >= 0xd800 && code <= 0xdbff) cut--;
		}
		if (utf8Length(JSON.stringify(text.slice(0, cut))) <= maxJsonBytes) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	let cut = lo;
	if (cut > 0 && cut < text.length) {
		const code = text.charCodeAt(cut - 1);
		if (code >= 0xd800 && code <= 0xdbff) cut--;
	}
	return { text: text.slice(0, cut), truncated: cut < text.length };
}

function safeJsonPretty(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return content === undefined || content === null ? "" : safeJsonPretty(content);
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			if (part) parts.push(part);
			continue;
		}
		if (!isPlainRecord(part)) continue;
		if (part.type === "image") {
			const mime = typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image";
			parts.push(`[image: ${mime}]`);
		} else if (typeof part.text === "string" && part.text.length > 0) {
			parts.push(part.text);
		} else if (typeof part.thinking === "string" && part.thinking.length > 0) {
			parts.push(part.thinking);
		} else if (typeof part.content === "string" && part.content.length > 0) {
			parts.push(part.content);
		}
	}
	return parts.join("\n");
}

function sectionsRecordToPrompt(sections: Record<string, unknown>, leadingContent?: string): ExtractedSystemPrompt {
	const outSections: AgentContextSystemSection[] = [];
	const parts: string[] = [];
	if (typeof leadingContent === "string" && leadingContent.length > 0) {
		parts.push(leadingContent);
		outSections.push({ title: "preamble", text: leadingContent, tokens: estTokens(leadingContent) });
	}
	for (const [name, value] of Object.entries(sections)) {
		if (value === null || value === undefined) continue;
		let text: string | undefined;
		if (typeof value === "string" && value.length > 0) {
			text = value;
		} else if (isPlainRecord(value) && value.omitted === "memory") {
			text = name === "preamble" ? "[memory omitted]" : `<${name}>\n[memory omitted]\n</${name}>`;
		}
		if (!text) continue;
		parts.push(text);
		outSections.push({ title: name, text, tokens: estTokens(text) });
	}
	return {
		text: parts.join("\n\n"),
		...(outSections.length > 0 ? { sections: outSections } : {}),
	};
}

function normalizeToolList(rawTools: readonly unknown[]): NormalizedToolLike[] {
	const out: NormalizedToolLike[] = [];
	for (const raw of rawTools) {
		if (!isPlainRecord(raw)) continue;
		const fn = isPlainRecord(raw.function) ? raw.function : raw;
		const name = typeof fn.name === "string" && fn.name ? fn.name : typeof raw.type === "string" ? raw.type : undefined;
		if (!name) continue;
		const description = typeof fn.description === "string" && fn.description.length > 0 ? fn.description : undefined;
		const parameters = fn.parameters !== undefined ? fn.parameters : fn.inputSchema !== undefined ? fn.inputSchema : undefined;
		const tokens = estimateToolDefTokens({ name, description, parameters });
		out.push({
			name,
			...(description !== undefined ? { description } : {}),
			...(parameters !== undefined ? { parameters } : {}),
			tokens,
		});
	}
	return out;
}

function extractMessageItemsForCategory(messages: readonly unknown[], category: MessageContextCategory): AgentContextMessageItem[] {
	// Pre-index paired tool calls & tool results by `toolCallId` so both tabs can display call + response together.
	const toolCallsById = new Map<string, { toolName: string; text: string; chars: number; tokens: number }>();
	const toolResultsById = new Map<string, { toolName?: string; text: string; chars: number; tokens: number; isError?: boolean }>();
	if (category === "toolCalls" || category === "toolResults") {
		for (const msg of messages) {
			if (!isPlainRecord(msg)) continue;
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (!isPlainRecord(part) || part.type !== "toolCall") continue;
					const id = typeof part.id === "string" && part.id ? part.id : undefined;
					if (!id) continue;
					const toolName = typeof part.name === "string" && part.name ? part.name : "tool";
					const text = safeJsonPretty(part.arguments ?? {});
					const callBytes = 32 + utf8Length(toolName) + jsonBytes(part.arguments);
					toolCallsById.set(id, { toolName, text, chars: text.length, tokens: callBytes > 0 ? Math.round(callBytes / 4) : 0 });
				}
			} else if (msg.role === "toolResult") {
				const id = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : undefined;
				if (!id) continue;
				const text = contentToText(msg.content);
				const toolName = typeof msg.toolName === "string" && msg.toolName ? msg.toolName : undefined;
				toolResultsById.set(id, {
					...(toolName ? { toolName } : {}),
					text,
					chars: text.length,
					tokens: measureContent(msg.content),
					...(msg.isError === true ? { isError: true } : {}),
				});
			}
		}
	}

	const items: AgentContextMessageItem[] = [];
	let itemIdx = 0;
	for (const msg of messages) {
		if (!isPlainRecord(msg)) continue;
		const role = typeof msg.role === "string" ? msg.role : "unknown";
		if (category === "userMessages") {
			if (role !== "user" && role !== "compactionSummary" && role !== "branchSummary" && role !== "custom") continue;
			const text =
				role === "compactionSummary" || role === "branchSummary"
					? typeof msg.summary === "string"
						? msg.summary
						: contentToText(msg.content)
					: contentToText(msg.content);
			const tokens = measureContent(msg.content) + (typeof msg.summary === "string" ? estTokens(msg.summary) : 0);
			if (!text && tokens === 0) continue;
			const label =
				role === "compactionSummary"
					? "Compaction summary"
					: role === "branchSummary"
						? "Branch summary"
						: role === "custom"
							? typeof msg.customType === "string" && msg.customType
								? msg.customType
								: "Custom"
							: "User";
			items.push({ index: ++itemIdx, role, label, text, chars: text.length, tokens });
			continue;
		}
		if (category === "toolResults") {
			if (role === "toolResult") {
				const text = contentToText(msg.content);
				const tokens = measureContent(msg.content);
				const toolCallId = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : undefined;
				const pairedCall = toolCallId ? toolCallsById.get(toolCallId) : undefined;
				const toolName =
					typeof msg.toolName === "string" && msg.toolName ? msg.toolName : pairedCall?.toolName;
				const isError = msg.isError === true ? true : undefined;
				items.push({
					index: ++itemIdx,
					role,
					...(toolName ? { toolName } : {}),
					...(toolCallId ? { toolCallId } : {}),
					...(isError ? { isError } : {}),
					text,
					chars: text.length,
					tokens,
					...(pairedCall
						? {
								pairedText: pairedCall.text,
								pairedChars: pairedCall.chars,
								pairedTokens: pairedCall.tokens,
							}
						: {}),
				});
			} else if (role === "bashExecution") {
				const command = typeof msg.command === "string" ? msg.command : "";
				const output = typeof msg.output === "string" ? msg.output : "";
				const cmdText = command ? safeJsonPretty({ command }) : "";
				const outText = output || contentToText(msg.content);
				const cmdTokens = typeof msg.command === "string" ? estTokens(msg.command) : 0;
				const outTokens = measureContent(msg.content) + (typeof msg.output === "string" ? estTokens(msg.output) : 0);
				items.push({
					index: ++itemIdx,
					role,
					toolName: "bash",
					text: outText,
					chars: outText.length,
					tokens: outTokens,
					...(cmdText
						? {
								pairedText: cmdText,
								pairedChars: cmdText.length,
								pairedTokens: cmdTokens,
							}
						: {}),
				});
			}
			continue;
		}
		if (role !== "assistant") continue;
		if (category === "assistantText") {
			if (typeof msg.content === "string") {
				if (msg.content.length > 0) {
					items.push({
						index: ++itemIdx,
						role: "assistant",
						label: "Assistant",
						text: msg.content,
						chars: msg.content.length,
						tokens: estTokens(msg.content),
					});
				}
			} else if (Array.isArray(msg.content)) {
				const parts: string[] = [];
				let textBytes = 0;
				let imgTokens = 0;
				for (const part of msg.content) {
					if (!isPlainRecord(part)) continue;
					if (part.type === "thinking" || part.type === "toolCall") continue;
					if (part.type === "image") {
						const mime = typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image";
						parts.push(`[image: ${mime}]`);
						imgTokens += IMAGE_TOKEN_ESTIMATE;
					} else if (typeof part.text === "string" && part.text.length > 0) {
						parts.push(part.text);
						textBytes += utf8Length(part.text);
					}
				}
				const text = parts.join("\n");
				const tokens = (textBytes > 0 ? Math.round(textBytes / 4) : 0) + imgTokens;
				if (text.length > 0 || tokens > 0) {
					items.push({ index: ++itemIdx, role: "assistant", label: "Assistant", text, chars: text.length, tokens });
				}
			}
			continue;
		}
		if (!Array.isArray(msg.content)) continue;
		if (category === "toolCalls") {
			for (const part of msg.content) {
				if (!isPlainRecord(part) || part.type !== "toolCall") continue;
				const toolName = typeof part.name === "string" && part.name ? part.name : "tool";
				const toolCallId = typeof part.id === "string" && part.id ? part.id : undefined;
				const text = safeJsonPretty(part.arguments ?? {});
				const callBytes = 32 + utf8Length(toolName) + jsonBytes(part.arguments);
				const tokens = callBytes > 0 ? Math.round(callBytes / 4) : 0;
				const pairedResult = toolCallId ? toolResultsById.get(toolCallId) : undefined;
				items.push({
					index: ++itemIdx,
					role: "assistant",
					toolName,
					...(toolCallId ? { toolCallId } : {}),
					text,
					chars: text.length,
					tokens,
					...(pairedResult
						? {
								pairedText: pairedResult.text,
								pairedChars: pairedResult.chars,
								pairedTokens: pairedResult.tokens,
								...(pairedResult.isError ? { pairedIsError: true } : {}),
							}
						: {}),
				});
			}
			continue;
		}
		if (category === "thinking") {
			for (const part of msg.content) {
				if (!isPlainRecord(part) || part.type !== "thinking") continue;
				const rawText = typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "";
				const redacted = part.redacted === true;
				const text = rawText || (redacted ? "[redacted thinking block]" : "");
				const tokens = rawText.length > 0 ? Math.round(utf8Length(rawText) / 4) : 0;
				if (!text && tokens === 0) continue;
				items.push({
					index: ++itemIdx,
					role: "assistant",
					label: redacted ? "Thinking (redacted)" : "Thinking",
					text,
					chars: rawText.length,
					tokens,
				});
			}
		}
	}
	return items;
}

function packSystemPrompt(
	prompt: ExtractedSystemPrompt,
	tokens: number,
	budgetBytes: number,
): NonNullable<AgentContextDetailsResult["systemPrompt"]> {
	const fullChars = prompt.text.length;
	const textBudget = Math.max(1_024, budgetBytes - 512);
	if (prompt.sections && prompt.sections.length > 0) {
		// Fit both sections and full text only if tiny; otherwise store sections inside `sections` and keep `text` bounded.
		const sectionsBudget = Math.floor(textBudget * 0.55);
		const packedSections: AgentContextSystemSection[] = [];
		let usedSecBytes = 0;
		let anyTrunc = false;
		for (const sec of prompt.sections) {
			const shell = utf8Length(JSON.stringify({ title: sec.title, text: "", tokens: sec.tokens, truncated: true })) + 8;
			if (usedSecBytes + shell >= sectionsBudget) {
				anyTrunc = true;
				break;
			}
			const rem = sectionsBudget - usedSecBytes - shell;
			const cut = truncateTextToJsonBytes(sec.text, rem);
			if (cut.truncated) anyTrunc = true;
			const entry: AgentContextSystemSection = {
				title: sec.title,
				text: cut.text,
				tokens: sec.tokens,
				...(cut.truncated ? { truncated: true } : {}),
			};
			packedSections.push(entry);
			usedSecBytes += utf8Length(JSON.stringify(entry)) + 2;
		}
		const remainingForText = Math.max(1_024, textBudget - usedSecBytes - 256);
		const fullCut = truncateTextToJsonBytes(prompt.text, remainingForText);
		return {
			text: fullCut.text,
			chars: fullChars,
			tokens,
			...(packedSections.length > 0 ? { sections: packedSections } : {}),
			...(fullCut.truncated || anyTrunc ? { truncated: true } : {}),
		};
	}
	const cut = truncateTextToJsonBytes(prompt.text, textBudget);
	return {
		text: cut.text,
		chars: fullChars,
		tokens,
		...(cut.truncated ? { truncated: true } : {}),
	};
}

function packToolDefinitions(
	tools: readonly NormalizedToolLike[],
	tokens: number,
	budgetBytes: number,
): NonNullable<AgentContextDetailsResult["toolDefinitions"]> {
	const out: AgentContextToolDefinition[] = [];
	let usedBytes = 256;
	let anyTruncated = false;
	const maxPerToolParamsBytes = Math.max(8 * 1024, Math.floor(budgetBytes / Math.max(1, Math.min(tools.length, 16))));
	for (const tool of tools) {
		const descCut = tool.description ? truncateTextToJsonBytes(tool.description, 8 * 1024) : undefined;
		let params: unknown = tool.parameters;
		let toolTruncated = Boolean(descCut?.truncated);
		if (params !== undefined) {
			let paramBytes = 0;
			try {
				paramBytes = utf8Length(JSON.stringify(params) ?? "");
			} catch {
				params = undefined;
				toolTruncated = true;
			}
			if (paramBytes > maxPerToolParamsBytes) {
				params = undefined;
				toolTruncated = true;
			}
		}
		let candidate: AgentContextToolDefinition = {
			name: tool.name,
			...(descCut?.text ? { description: descCut.text } : {}),
			...(params !== undefined ? { parameters: params } : {}),
			tokens: tool.tokens,
			...(toolTruncated ? { truncated: true } : {}),
		};
		let entryBytes = utf8Length(JSON.stringify(candidate)) + 2;
		if (usedBytes + entryBytes > budgetBytes && candidate.parameters !== undefined) {
			candidate = {
				name: tool.name,
				...(descCut?.text ? { description: descCut.text } : {}),
				tokens: tool.tokens,
				truncated: true,
			};
			entryBytes = utf8Length(JSON.stringify(candidate)) + 2;
		}
		if (usedBytes + entryBytes > budgetBytes) {
			anyTruncated = true;
			break;
		}
		out.push(candidate);
		usedBytes += entryBytes;
	}
	return {
		count: tools.length,
		tokens,
		tools: out,
		...(anyTruncated ? { truncated: true } : {}),
	};
}

function packMessageItems(
	category: MessageContextCategory,
	entries: readonly AgentContextMessageItem[],
	tokens: number,
	budgetBytes: number,
): NonNullable<AgentContextDetailsResult["items"]> {
	const out: AgentContextMessageItem[] = [];
	let usedBytes = 256;
	let anyTruncated = false;
	// Fair per-item ceiling so one massive tool result doesn't starve the remaining items.
	const fairItemTextBytes = entries.length <= 2
		? Math.max(16 * 1024, Math.floor(budgetBytes * 0.85))
		: Math.max(4 * 1024, Math.min(32 * 1024, Math.floor((budgetBytes - 2_048) / Math.min(entries.length, 24))));
	for (const item of entries) {
		const hasPaired = item.pairedText !== undefined;
		const shellBytes = utf8Length(
			JSON.stringify({
				index: item.index,
				role: item.role,
				...(item.label ? { label: item.label } : {}),
				...(item.toolName ? { toolName: item.toolName } : {}),
				...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
				...(item.isError ? { isError: item.isError } : {}),
				text: "",
				chars: item.chars,
				tokens: item.tokens,
				truncated: true,
				...(hasPaired
					? {
							pairedText: "",
							pairedChars: item.pairedChars ?? 0,
							pairedTokens: item.pairedTokens ?? 0,
							pairedTruncated: true,
							...(item.pairedIsError ? { pairedIsError: true } : {}),
						}
					: {}),
			}),
		) + 8;
		if (usedBytes + shellBytes + 64 > budgetBytes) {
			anyTruncated = true;
			break;
		}
		const itemBudget = Math.min(fairItemTextBytes, budgetBytes - usedBytes - shellBytes);
		let cut: { text: string; truncated: boolean };
		let pairedCut: { text: string; truncated: boolean } | undefined;
		if (hasPaired && item.pairedText !== undefined) {
			if (category === "toolResults") {
				// Prioritize preserving concise call arguments (up to 30%, min 512 B, max 6 KiB), give the rest to result output.
				const argsCap = Math.min(6 * 1024, Math.max(512, Math.floor(itemBudget * 0.3)));
				pairedCut = truncateTextToJsonBytes(item.pairedText, argsCap);
				const usedPaired = utf8Length(JSON.stringify(pairedCut.text));
				const remForResult = Math.max(256, itemBudget - usedPaired);
				cut = truncateTextToJsonBytes(item.text, remForResult);
			} else {
				// On `toolCalls`, preserve call arguments (up to 45%, min 512 B), give remaining item budget to paired response.
				const argsCap = Math.max(512, Math.floor(itemBudget * 0.45));
				cut = truncateTextToJsonBytes(item.text, argsCap);
				const usedArgs = utf8Length(JSON.stringify(cut.text));
				const remForResp = Math.max(256, itemBudget - usedArgs);
				pairedCut = truncateTextToJsonBytes(item.pairedText, remForResp);
			}
		} else {
			cut = truncateTextToJsonBytes(item.text, itemBudget);
		}
		const packed: AgentContextMessageItem = {
			...item,
			text: cut.text,
			...(cut.truncated ? { truncated: true } : {}),
			...(pairedCut
				? {
						pairedText: pairedCut.text,
						...(pairedCut.truncated ? { pairedTruncated: true } : {}),
					}
				: {}),
		};
		const entryBytes = utf8Length(JSON.stringify(packed)) + 2;
		if (usedBytes + entryBytes > budgetBytes) {
			anyTruncated = true;
			break;
		}
		out.push(packed);
		usedBytes += entryBytes;
	}
	return {
		category,
		totalCount: entries.length,
		tokens,
		entries: out,
		...(anyTruncated || out.length < entries.length ? { truncated: true } : {}),
	};
}

function findLatestContextSnapshotFromBranch(branchEntries: readonly unknown[]): { systemPrompt?: ExtractedSystemPrompt; tools?: NormalizedToolLike[] } {
	let compactionIdx = -1;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const e = branchEntries[i];
		if (isPlainRecord(e) && e.type === "compaction") {
			compactionIdx = i;
			break;
		}
	}
	const searchLatest = (slice: readonly unknown[]) => {
		for (let i = slice.length - 1; i >= 0; i--) {
			const e = slice[i];
			if (!isPlainRecord(e)) continue;
			if (e.type === "custom" && e.customType === "pi-extensions.context-snapshot" && isPlainRecord(e.data)) {
				const sections = isPlainRecord(e.data.sections) ? e.data.sections : undefined;
				const content = typeof e.data.content === "string" && e.data.content.length > 0 ? e.data.content : undefined;
				const rawTools = Array.isArray(e.data.tools) ? e.data.tools : Array.isArray(e.data.toolsAdded) ? e.data.toolsAdded : [];
				return {
					systemPrompt: sections ? sectionsRecordToPrompt(sections, content) : content ? { text: content } : undefined,
					tools: normalizeToolList(rawTools),
				};
			}
			if (e.type === "message" && isPlainRecord(e.message) && e.message.role === "system") {
				const msg = e.message;
				const sections = isPlainRecord(msg.sections) ? msg.sections : undefined;
				const content = contentToText(msg.content);
				const rawTools = Array.isArray(msg.tools) ? msg.tools : Array.isArray(msg.toolsAdded) ? msg.toolsAdded : [];
				return {
					systemPrompt: sections ? sectionsRecordToPrompt(sections, content || undefined) : content ? { text: content } : undefined,
					tools: normalizeToolList(rawTools),
				};
			}
		}
		return undefined;
	};
	if (compactionIdx >= 0) {
		const after = searchLatest(branchEntries.slice(compactionIdx + 1));
		if (after) return after;
		const comp = branchEntries[compactionIdx];
		if (isPlainRecord(comp) && isPlainRecord(comp.systemMessage)) {
			const sm = comp.systemMessage;
			const sections = isPlainRecord(sm.sections) ? sm.sections : undefined;
			const content = contentToText(sm.content);
			const rawTools = Array.isArray(sm.tools) ? sm.tools : Array.isArray(sm.toolsAdded) ? sm.toolsAdded : [];
			return {
				systemPrompt: sections ? sectionsRecordToPrompt(sections, content || undefined) : content ? { text: content } : undefined,
				tools: normalizeToolList(rawTools),
			};
		}
	}
	return searchLatest(branchEntries) ?? {};
}

function finalizeContextDetailsResult(params: {
	agentId: string;
	sessionId: string;
	source: "live" | "snapshot";
	category?: AgentContextCategory;
	provider?: string;
	model?: string;
	window: number;
	breakdown: AgentContextBreakdown;
	systemPrompt: ExtractedSystemPrompt;
	tools: readonly NormalizedToolLike[];
	messages: readonly unknown[];
	maxBytes?: number;
}): AgentContextDetailsResult {
	const maxBytes = Math.max(CONTEXT_DETAILS_MIN_BYTES, Math.floor(params.maxBytes ?? DEFAULT_CONTEXT_DETAILS_MAX_BYTES));
	const base: AgentContextDetailsResult = {
		agentId: params.agentId,
		sessionId: params.sessionId,
		source: params.source,
		...(params.category ? { category: params.category } : {}),
		...(params.provider ? { provider: params.provider } : {}),
		...(params.model ? { model: params.model } : {}),
		window: params.window,
		breakdown: params.breakdown,
	};
	const baseBytes = utf8Length(JSON.stringify(base));
	const payloadBudget = Math.max(4_096, maxBytes - baseBytes - 256);

	if (params.category === "systemPrompt") {
		return { ...base, systemPrompt: packSystemPrompt(params.systemPrompt, params.breakdown.systemPrompt, payloadBudget) };
	}
	if (params.category === "toolDefinitions") {
		return { ...base, toolDefinitions: packToolDefinitions(params.tools, params.breakdown.toolDefinitions, payloadBudget) };
	}
	if (params.category) {
		const entries = extractMessageItemsForCategory(params.messages, params.category);
		return {
			...base,
			items: packMessageItems(params.category, entries, params.breakdown[params.category], payloadBudget),
		};
	}
	const sysBudget = Math.floor(payloadBudget * 0.5);
	const packedSys = packSystemPrompt(params.systemPrompt, params.breakdown.systemPrompt, sysBudget);
	const remaining = Math.max(2_048, payloadBudget - utf8Length(JSON.stringify(packedSys)) - 64);
	const packedTools = packToolDefinitions(params.tools, params.breakdown.toolDefinitions, remaining);
	return { ...base, systemPrompt: packedSys, toolDefinitions: packedTools };
}

export interface ExtractContextDetailsOptions {
	agentId: string;
	sessionId: string;
	category?: AgentContextCategory;
	provider?: string;
	model?: string;
	contextWindow?: number;
	contextUsageTokens?: number;
	breakdownOverride?: AgentContextBreakdown;
	maxBytes?: number;
}

/** Extracts live semantic context details directly from an active Pi `AgentSession`. */
export function extractSessionContextDetails(session: unknown, opts: ExtractContextDetailsOptions): AgentContextDetailsResult {
	const s = (session && typeof session === "object" ? session : {}) as {
		systemPrompt?: unknown;
		messages?: readonly unknown[];
		model?: { provider?: unknown; id?: unknown; contextWindow?: unknown };
		getActiveToolNames?: () => string[];
		getAllTools?: () => readonly unknown[];
		sessionManager?: { getBranch?: () => readonly unknown[] };
		agent?: { state?: { systemPrompt?: unknown; tools?: readonly unknown[]; messages?: readonly unknown[] } };
	};
	const messages = Array.isArray(s.agent?.state?.messages)
		? s.agent.state.messages
		: Array.isArray(s.messages)
			? s.messages
			: [];

	// System prompt: prefer live `session.systemPrompt` / `agent.state.systemPrompt`, fall back to system message or branch snapshot.
	let systemPrompt: ExtractedSystemPrompt = { text: "" };
	const rawSys =
		typeof s.systemPrompt === "string" && s.systemPrompt.length > 0
			? s.systemPrompt
			: typeof s.agent?.state?.systemPrompt === "string" && s.agent.state.systemPrompt.length > 0
				? s.agent.state.systemPrompt
				: undefined;
	if (rawSys) {
		systemPrompt = { text: rawSys };
	} else {
		for (const msg of messages) {
			if (isPlainRecord(msg) && msg.role === "system") {
				const content = contentToText(msg.content);
				if (isPlainRecord(msg.sections)) {
					systemPrompt = sectionsRecordToPrompt(msg.sections, content || undefined);
				} else if (content) {
					systemPrompt = { text: content };
				}
				break;
			}
		}
	}

	// Active tool definitions: exact same lookup order as `estimateSessionContextComposition`.
	let tools: NormalizedToolLike[] = [];
	if (Array.isArray(s.agent?.state?.tools)) {
		tools = normalizeToolList(s.agent.state.tools);
	} else if (typeof s.getAllTools === "function") {
		try {
			const allTools = s.getAllTools();
			if (Array.isArray(allTools) && allTools.length > 0) {
				const active = typeof s.getActiveToolNames === "function" ? new Set(s.getActiveToolNames()) : undefined;
				const filtered = active
					? allTools.filter((t) => isPlainRecord(t) && typeof t.name === "string" && active.has(t.name))
					: allTools;
				tools = normalizeToolList(filtered);
			}
		} catch {
			/* teardown safe */
		}
	}

	// If live system prompt or tools are missing (e.g. cold wrapper), fall back to latest `context-snapshot` on branch.
	if ((!systemPrompt.text || tools.length === 0) && typeof s.sessionManager?.getBranch === "function") {
		try {
			const snap = findLatestContextSnapshotFromBranch(s.sessionManager.getBranch());
			if (!systemPrompt.text && snap.systemPrompt?.text) systemPrompt = snap.systemPrompt;
			if (tools.length === 0 && snap.tools && snap.tools.length > 0) tools = snap.tools;
		} catch {
			/* ignore */
		}
	}

	const rawWindow = nonNegInt(opts.contextWindow) || nonNegInt(s.model?.contextWindow) || nonNegInt(opts.breakdownOverride?.window);
	let breakdown: AgentContextBreakdown;
	if (opts.breakdownOverride && opts.breakdownOverride.window > 0) {
		breakdown = { ...opts.breakdownOverride, window: rawWindow || opts.breakdownOverride.window };
	} else {
		const rawComp = estimateSessionContextComposition(session) ?? emptyComp();
		if (rawComp.systemPrompt === 0 && systemPrompt.text) rawComp.systemPrompt = estTokens(systemPrompt.text);
		if (rawComp.toolDefinitions === 0 && tools.length > 0) rawComp.toolDefinitions = tools.reduce((sum, t) => sum + t.tokens, 0);
		const comp = opts.contextUsageTokens && opts.contextUsageTokens > 0 ? normalizeComposition(rawComp, opts.contextUsageTokens) : rawComp;
		breakdown = { window: rawWindow, ...comp };
	}

	const provider = opts.provider ?? (typeof s.model?.provider === "string" ? s.model.provider : undefined);
	const model = opts.model ?? (typeof s.model?.id === "string" ? s.model.id : undefined);

	return finalizeContextDetailsResult({
		agentId: opts.agentId,
		sessionId: opts.sessionId,
		source: "live",
		...(opts.category ? { category: opts.category } : {}),
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
		window: breakdown.window,
		breakdown,
		systemPrompt,
		tools,
		messages,
		...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
	});
}

/** Reconstructs semantic context details from persisted session JSONL branch entries without waking a hibernated worker. */
export function extractBranchContextDetails(
	branchEntries: readonly unknown[],
	opts: ExtractContextDetailsOptions,
): AgentContextDetailsResult {
	let compactionIdx = -1;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i];
		if (isPlainRecord(entry) && entry.type === "compaction") {
			compactionIdx = i;
			break;
		}
	}
	let activeEntries: readonly unknown[] = branchEntries;
	if (compactionIdx >= 0) {
		const comp = branchEntries[compactionIdx] as Record<string, unknown>;
		const firstKeptId = typeof comp.firstKeptEntryId === "string" && comp.firstKeptEntryId ? comp.firstKeptEntryId : undefined;
		let kept: readonly unknown[] = [];
		if (firstKeptId && firstKeptId !== comp.id) {
			const keptIdx = branchEntries.slice(0, compactionIdx).findIndex((item) => isPlainRecord(item) && item.id === firstKeptId);
			if (keptIdx >= 0) kept = branchEntries.slice(keptIdx, compactionIdx);
		}
		activeEntries = [comp, ...kept, ...branchEntries.slice(compactionIdx + 1)];
	}

	const edits = new Map<string, { content: unknown } | null>();
	for (const entry of activeEntries) {
		if (!isPlainRecord(entry) || entry.type !== "context_edit") continue;
		const targetId = typeof entry.targetId === "string" ? entry.targetId : undefined;
		if (!targetId) continue;
		if (entry.replacement === null) edits.set(targetId, null);
		else if (isPlainRecord(entry.replacement) && "content" in entry.replacement) {
			edits.set(targetId, { content: entry.replacement.content });
		}
	}

	const snap = findLatestContextSnapshotFromBranch(activeEntries.length > 0 ? activeEntries : branchEntries);
	const systemPrompt: ExtractedSystemPrompt = snap.systemPrompt ?? { text: "" };
	const tools: NormalizedToolLike[] = snap.tools ?? [];

	const messages: unknown[] = [];
	for (const entry of activeEntries) {
		if (!isPlainRecord(entry)) continue;
		const entryId = typeof entry.id === "string" ? entry.id : undefined;
		if (entry.type === "compaction") {
			messages.push({ role: "compactionSummary", summary: typeof entry.summary === "string" ? entry.summary : "" });
			continue;
		}
		if (entry.type === "branch_summary") {
			messages.push({ role: "branchSummary", summary: typeof entry.summary === "string" ? entry.summary : "" });
			continue;
		}
		if (entry.type === "message" && isPlainRecord(entry.message)) {
			const msg = entry.message;
			const role = typeof msg.role === "string" ? msg.role : undefined;
			if (role === "system") continue;
			if (role === "bashExecution" && msg.excludeFromContext === true) continue;
			if (entryId && edits.has(entryId)) {
				const edit = edits.get(entryId);
				if (edit === null) continue;
				if (edit !== undefined) {
					const content =
						typeof edit.content === "string" && (role === "assistant" || role === "toolResult")
							? [{ type: "text", text: edit.content }]
							: edit.content;
					messages.push({ ...msg, content });
					continue;
				}
			}
			messages.push(msg);
			continue;
		}
		if (entry.type === "custom_message") {
			if (entryId && edits.has(entryId)) {
				const edit = edits.get(entryId);
				if (edit === null) continue;
				if (edit !== undefined) {
					messages.push({ role: "custom", customType: entry.customType, content: edit.content });
					continue;
				}
			}
			messages.push({ role: "custom", customType: entry.customType, content: entry.content });
		}
	}

	const rawComp = emptyComp();
	if (systemPrompt.text) rawComp.systemPrompt = estTokens(systemPrompt.text);
	if (tools.length > 0) rawComp.toolDefinitions = tools.reduce((sum, t) => sum + t.tokens, 0);
	for (const msg of messages) {
		const est = estimateMsgComp(msg);
		rawComp.userMessages += est.userMessages;
		rawComp.assistantText += est.assistantText;
		rawComp.toolCalls += est.toolCalls;
		rawComp.toolResults += est.toolResults;
		rawComp.thinking += est.thinking;
	}
	const window = nonNegInt(opts.contextWindow) || nonNegInt(opts.breakdownOverride?.window);
	const breakdown: AgentContextBreakdown =
		opts.breakdownOverride && opts.breakdownOverride.window > 0
			? { ...opts.breakdownOverride, window: window || opts.breakdownOverride.window }
			: {
					window,
					...(opts.contextUsageTokens && opts.contextUsageTokens > 0 ? normalizeComposition(rawComp, opts.contextUsageTokens) : rawComp),
				};

	return finalizeContextDetailsResult({
		agentId: opts.agentId,
		sessionId: opts.sessionId,
		source: "snapshot",
		...(opts.category ? { category: opts.category } : {}),
		...(opts.provider ? { provider: opts.provider } : {}),
		...(opts.model ? { model: opts.model } : {}),
		window: breakdown.window,
		breakdown,
		systemPrompt,
		tools,
		messages,
		...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
	});
}
