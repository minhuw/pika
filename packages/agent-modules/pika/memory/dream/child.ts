import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, type InlineExtension, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { getChildSessionHooks, RUNTIME_REGISTRY_KEYS } from "../../../runtime-registry.ts";
import { ensureIgnoredDir } from "../../project.ts";
import { omitUndefined, raceTimeout, SESSION_LINK_TYPE } from "../../util.ts";
import { DREAM_PROMPT } from "./prompt.ts";
import { type DreamChild, dreamLimits, type SpawnOptions } from "./run.ts";

export { SESSION_LINK_TYPE };
export const CHILD_SESSION_HOOKS = RUNTIME_REGISTRY_KEYS.childSessionHooks;
export const READ_TOOLS = ["read", "grep", "find", "ls"];

const DREAM_AGENT_TYPE = "memory-dream";
// Omit packages, extensions, and resource paths so the loader never installs or runs them.
const KEPT_SETTINGS: (keyof ReturnType<SettingsManager["getGlobalSettings"]>)[] = ["transport", "retry", "compaction", "shellPath", "shellCommandPrefix", "images", "thinkingBudgets"];

const projectPikaDir = (cwd: string) => join(cwd, ".pi", "pika");
export const dreamSessionDir = (cwd: string) => join(projectPikaDir(cwd), "dreams");

const within = (dir: string, path: string) => {
	const rest = relative(dir, path);
	return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};
const real = (path: string): string => {
	try { return realpathSync.native(path); } catch {
		const parent = dirname(path);
		return parent === path ? path : join(real(parent), basename(path));
	}
};
const withinReal = (dir: string, target: string) => within(dir, target) || within(real(dir), real(target));

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const curly = (path: string) => path.replace(/'/g, "\u2019");

/** Resolves `path` as Pi's read tools do (including `read` fallback spellings); undefined for non-local `file://` URLs. */
function toolPath(cwd: string, path: string, tool?: string): string | undefined {
	let bare = path.replace(UNICODE_SPACES, " ").replace(/^@/, "");
	const windows = process.platform === "win32";
	const drive = windows && !bare.startsWith("//") && !bare.includes("\\") ? /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(bare) : null;
	if (drive) bare = `${drive[1]!.toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
	if (bare === "~") bare = homedir();
	else if (bare.startsWith("~/") || (windows && bare.startsWith("~\\"))) bare = join(homedir(), bare.slice(2));
	else if (/^file:\/\//.test(bare)) { try { bare = fileURLToPath(bare); } catch { return undefined; } }
	const target = resolve(cwd, bare);
	if (tool !== "read") return target;
	const nfd = target.normalize("NFD");
	return [target, target.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, curly(target), curly(nfd)].find((s) => existsSync(s)) ?? target;
}

export const inProjectPikaDir = (cwd: string, path: string, tool?: string): boolean => {
	const target = toolPath(cwd, path, tool);
	return target !== undefined && withinReal(projectPikaDir(cwd), target);
};
export const outsideProject = (cwd: string, path: string, tool?: string): boolean => {
	const target = toolPath(cwd, path, tool);
	return target === undefined || !within(real(cwd), real(target));
};

const MAX_BRACE_BRANCHES = 256;
const CATCH_ALL_PROBES = ["", ".a", "b", "foo.bar", "0_9"];
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function skipCharClass(s: string, start: number, escapes: boolean): number {
	let i = start + 1;
	if (s[i] === "!" || s[i] === "^") i++;
	if (s[i] === "]") i++;
	for (; i < s.length; i++) {
		if (escapes && s[i] === "\\") i++;
		else if (s[i] === "]") return i;
	}
	return start;
}

function findBalancedBrace(s: string, start: number, escapes: boolean): { end: number; alts: string[]; hasSlash: boolean } | undefined {
	const alts: string[] = [];
	let depth = 1, part = start + 1, hasSlash = false;
	for (let j = start + 1; j < s.length; j++) {
		const c = s[j]!;
		if (escapes && c === "\\") j++;
		else if (c === "[") j = skipCharClass(s, j, escapes);
		else if (c === "{") depth++;
		else if (c === "}") { if (--depth === 0) return { end: j, alts: [...alts, s.slice(part, j)], hasSlash }; }
		else if (c === "/") hasSlash = true;
		else if (c === "," && depth === 1) { alts.push(s.slice(part, j)); part = j + 1; }
	}
	return undefined;
}

function expandSlashBraces(pattern: string, escapes: boolean): string[] | undefined {
	const out: string[] = [];
	const walk = (s: string): boolean => {
		for (let i = 0; i < s.length; i++) {
			const ch = s[i]!;
			if (escapes && ch === "\\") i++;
			else if (ch === "[") i = skipCharClass(s, i, escapes);
			else if (ch === "{") {
				const g = findBalancedBrace(s, i, escapes);
				if (g?.hasSlash) {
					for (const alt of g.alts) if (!walk(`${s.slice(0, i)}${alt}${s.slice(g.end + 1)}`)) return false;
					return true;
				}
			}
		}
		return out.push(s) <= MAX_BRACE_BRANCHES;
	};
	return walk(pattern) ? out : undefined;
}

function compileCharClass(inner: string, escapes: boolean): string {
	let i = inner[0] === "!" || inner[0] === "^" ? 1 : 0;
	let out = i ? "[^" : "[";
	for (; i < inner.length; i++) {
		const ch = inner[i]!;
		if (escapes && ch === "\\" && i + 1 < inner.length) {
			const next = inner[++i]!;
			out += "\\][^-".includes(next) ? `\\${next}` : next;
		} else out += "[\\]".includes(ch) ? `\\${ch}` : ch;
	}
	return `${out}]`;
}

function compileSegmentBody(s: string, escapes: boolean): string {
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (escapes && ch === "\\" && i + 1 < s.length) out += escapeRegex(s[++i]!);
		else if (ch === "*") { while (s[i + 1] === "*") i++; out += "[^/]*"; }
		else if (ch === "?") out += "[^/]";
		else if (ch === "[") {
			const end = skipCharClass(s, i, escapes);
			out += end > i ? compileCharClass(s.slice(i + 1, end), escapes) : "\\[";
			i = end;
		} else if (ch === "{") {
			const g = findBalancedBrace(s, i, escapes);
			if (g) { out += `(?:${g.alts.map((alt) => compileSegmentBody(alt, escapes)).join("|")})`; i = g.end; }
			else out += "\\{";
		} else out += escapeRegex(ch);
	}
	return out;
}

interface CompiledSegment { isDoubleStar: boolean; isCatchAll: boolean; matches(name: string): boolean }

function compileSegment(raw: string, escapes: boolean): CompiledSegment {
	if (raw === "**") return { isDoubleStar: true, isCatchAll: true, matches: () => true };
	try {
		const re = new RegExp(`^${compileSegmentBody(raw, escapes)}$`, process.platform === "win32" ? "i" : "");
		const matches = (name: string) => re.test(name);
		return { isDoubleStar: false, isCatchAll: CATCH_ALL_PROBES.every(matches), matches };
	} catch {
		return { isDoubleStar: false, isCatchAll: false, matches: () => false };
	}
}

function segmentsTargetPika(segments: CompiledSegment[], hasSlash: boolean, trailingSlash: boolean, target: string[]): boolean {
	const k = segments.length, m = target.length;
	if (!k) return false;
	if (!m) return true;
	if (!hasSlash) return segments[0]!.isCatchAll || (m === 1 && segments[0]!.matches(target[0]!));
	const allCatchAll = segments.every((s) => s.isCatchAll);
	const memo = new Map<number, boolean>();
	const canMatch = (si: number, ti: number, entered: boolean, specific: boolean): boolean => {
		if (si === k) return ti === m ? specific || (entered && allCatchAll) : ti > 0 && trailingSlash && specific;
		const key = ((si * (m + 1) + ti) << 2) | (entered ? 2 : 0) | (specific ? 1 : 0);
		const cached = memo.get(key);
		if (cached !== undefined) return cached;
		const seg = segments[si]!;
		const result = seg.isDoubleStar
			? canMatch(si + 1, ti, entered, specific) || (ti < m ? canMatch(si, ti + 1, entered, specific) : canMatch(si + 1, m, true, specific))
			: ti < m
				? seg.matches(target[ti]!) && canMatch(si + 1, ti + 1, entered, specific || !seg.isCatchAll)
				: canMatch(si + 1, m, true, specific);
		memo.set(key, result);
		return result;
	};
	return canMatch(0, 0, false, false);
}

export function grepGlobTargetsPikaDir(cwd: string, searchPath: string | undefined, glob: string): boolean {
	const body = glob.replace(/^!+/, "");
	const root = body ? (searchPath ? toolPath(cwd, searchPath, "grep") : resolve(cwd)) : undefined;
	if (root === undefined) return false;
	const dir = projectPikaDir(cwd);
	const rel = withinReal(dir, root) ? "" : within(root, dir) ? relative(root, dir) : within(real(root), real(dir)) ? relative(real(root), real(dir)) : undefined;
	if (rel === undefined) return false;
	const target = rel ? rel.split(sep) : [];
	const candidates = body.includes("\\") ? [{ pattern: body, escapes: true }, { pattern: body.replaceAll("\\", "/"), escapes: false }] : [{ pattern: body, escapes: true }];
	for (const { pattern, escapes } of candidates) {
		const branches = expandSlashBraces(pattern, escapes);
		if (!branches) return true;
		for (const branch of branches) {
			// Match Pi's grep tool, which strips leading `./` before passing `--glob` to ripgrep.
			const trimmed = branch.replace(/^!+/, "").replace(/^(?:\.\/+)+/, "");
			const rawSegments: string[] = [];
			for (const seg of trimmed.split("/")) {
				if (!seg || seg === ".") continue;
				if (seg === ".." && rawSegments.length && rawSegments.at(-1) !== "**" && rawSegments.at(-1) !== "..") rawSegments.pop();
				else if (!(seg === "**" && rawSegments.at(-1) === "**")) rawSegments.push(seg);
			}
			if (segmentsTargetPika(rawSegments.map((s) => compileSegment(s, escapes)), trimmed.includes("/"), trimmed.endsWith("/"), target)) return true;
		}
	}
	return false;
}

const pikaDirGuard = (cwd: string): InlineExtension => ({
	name: "pika-dream-guard",
	factory: (pi) => {
		pi.on("tool_call", (event) => {
			if (!READ_TOOLS.includes(event.toolName)) return undefined;
			const { path, glob } = event.input as { path?: unknown; glob?: unknown };
			const p = typeof path === "string" ? path : undefined;
			const reason = p !== undefined && outsideProject(cwd, p, event.toolName)
				? "A dream reads only inside the project: this path leads outside its working directory."
				: (p !== undefined && inProjectPikaDir(cwd, p, event.toolName)) || (event.toolName === "grep" && typeof glob === "string" && grepGlobTargetsPikaDir(cwd, p, glob))
					? ".pi/pika/ holds earlier dreams' own sessions, not the user's: a dream does not read it."
					: undefined;
			return reason ? { block: true, reason } : undefined;
		});
	},
});

export async function spawnDreamChild(options: SpawnOptions): Promise<DreamChild> {
	const { cwd, agentDir } = options;
	const global = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings();
	const settingsManager = SettingsManager.inMemory(Object.fromEntries(KEPT_SETTINGS.flatMap((k) => (global[k] !== undefined ? [[k, global[k]]] : []))), { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [...getChildSessionHooks().map((h) => ({ name: h.name, factory: h.extensionFactory })), pikaDirGuard(cwd)],
		systemPromptOverride: () => DREAM_PROMPT, appendSystemPromptOverride: () => [],
	});
	await resourceLoader.reload();
	if (options.persist) await ensureIgnoredDir(projectPikaDir(cwd));
	const parent = options.parentSessionFile ? { parentSession: options.parentSessionFile } : undefined;
	const sessionManager = options.persist ? SessionManager.create(cwd, dreamSessionDir(cwd), parent) : SessionManager.inMemory(cwd, parent);
	const { session } = await createAgentSession(omitUndefined({
		cwd, agentDir, sessionManager, settingsManager, resourceLoader, model: options.model,
		thinkingLevel: options.thinkingLevel || undefined, modelRuntime: options.modelRuntime,
		// Allowlist keeps any hook-provided tools off.
		tools: [...READ_TOOLS, ...options.customTools.map((t) => t.name)], customTools: options.customTools,
	}));
	session.sessionManager.appendCustomEntry(SESSION_LINK_TYPE, omitUndefined({
		kind: "subagent", agentType: DREAM_AGENT_TYPE, parentSessionId: options.parentSessionId,
		parentSessionFile: options.parentSessionFile || undefined, description: "memory dream",
	}));
	await session.bindExtensions({});
	let closed: Promise<void> | undefined;
	return {
		sessionId: session.sessionId, sessionFile: session.sessionFile, model: `${options.model.provider}/${options.model.id}`,
		subscribe: (listener) => session.subscribe((event) => {
			if (event.type === "turn_start") listener({ type: "turn_start" });
			else if (event.type === "turn_end") {
				const a = event.message.role === "assistant" ? event.message : undefined;
				listener({ type: "turn_end", toolCalls: Boolean(a?.content.some((p) => p.type === "toolCall")), failed: a?.stopReason === "error" || a?.stopReason === "aborted" });
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const u = event.message.usage;
				listener({ type: "usage", usage: { input: u?.input ?? 0, output: u?.output ?? 0, cacheRead: u?.cacheRead ?? 0, cacheWrite: u?.cacheWrite ?? 0 } });
			}
		}),
		prompt: (text) => session.prompt(text, { expandPromptTemplates: false }),
		steer: async (text) => { await session.steer(text); },
		abort: () => session.abort(),
		lastStop: () => {
			const last = session.messages.findLast((m) => m.role === "assistant");
			return last?.role === "assistant" ? omitUndefined({ stopReason: last.stopReason, errorMessage: last.errorMessage || undefined }) : {};
		},
		// Emit `session_shutdown` before dispose so pika's capture closes its stream.
		shutdown: () => (closed ??= (async () => {
			try {
				if (session.extensionRunner.hasHandlers("session_shutdown")) {
					await raceTimeout(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {}), dreamLimits.shutdownMs);
				}
			} catch { /* disposed anyway */ }
			session.dispose();
		})()),
	};
}
