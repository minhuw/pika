import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const AGENT_BROWSER_STATUS_KEY = "agent-browser";
export const AGENT_BROWSER_SHARED_KEY = Symbol.for("pi-extensions.agent-browser");
export const CHILD_SESSION_HOOKS = Symbol.for("pi-extensions.child-session-hooks");
export const BROWSER_HUMAN_LEASE_KEY = Symbol.for("pi-pika.browser-human-lease");
export const HOST_CONFIG_KEY = Symbol.for("pi-pika.host-config");
export const HUMAN_TAKEOVER_PAUSED_MESSAGE =
	"Paused: owner holds live takeover in Workspace; ask them to click Hand Back to Agent when finished";

const DEFAULT_TIMEOUT_MS = 120_000;
const EXIT_STDIO_GRACE_MS = 100;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 50 * 1024;
export const MAX_RESULT_LINES = 2000;

export const INSTALL_HINT =
	"agent-browser CLI is not installed or not in PATH. Install it with: npm install -g agent-browser && agent-browser install";

export interface ChildSessionHook {
	name: string;
	extensionFactory: (pi: ExtensionAPI) => void;
}

interface AgentBrowserSharedState {
	openInstances: Set<object>;
	hook?: ChildSessionHook;
}

export type AgentBrowserRunStatus =
	| "success"
	| "truncated"
	| "timeout"
	| "cancelled"
	| "unavailable"
	| "paused"
	| "error";

export interface AgentBrowserImage {
	data: string;
	mimeType: string;
	path: string;
}

export interface AgentBrowserRunResult {
	ok: boolean;
	status: AgentBrowserRunStatus;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
	binary: string;
	cwd: string;
	argv: readonly string[];
	session: string;
	subcommand?: string;
	message?: string;
	image?: AgentBrowserImage;
}

export interface RunAgentBrowserOptions {
	argv: readonly string[];
	cwd?: string;
	session?: string;
	timeoutMs?: number;
	binary?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}

export interface ParsedAgentBrowserArgv {
	explicitSession?: string;
	subcommand?: string;
	screenshotPath?: string;
	screenshotBase64: boolean;
}

const GLOBAL_VALUE_FLAGS = new Set([
	"--session",
	"-s",
	"--session-name",
	"--cdp",
	"--provider",
	"-p",
	"--engine",
	"--config",
	"--namespace",
	"--profile",
	"--allowed-domains",
	"--idle-timeout",
	"--user-agent",
	"--proxy",
	"--proxy-bypass",
	"--headers",
	"--executable-path",
	"--extensions",
	"--args",
	"--state",
	"--download-path",
]);

const SCREENSHOT_VALUE_FLAGS = new Set([
	"--selector",
	"-S",
	"--format",
	"--quality",
	"-q",
	"--clip",
]);

const META_SUBCOMMANDS = new Set([
	"close",
	"skills",
	"doctor",
	"install",
	"upgrade",
	"help",
	"--help",
	"-h",
	"--version",
	"-V",
	"version",
]);

const boundApis = new WeakSet<ExtensionAPI>();

function getSharedState(): AgentBrowserSharedState {
	const g = globalThis as Record<symbol, unknown>;
	let state = g[AGENT_BROWSER_SHARED_KEY] as AgentBrowserSharedState | undefined;
	if (!state) {
		state = {
			openInstances: new Set<object>(),
		};
		g[AGENT_BROWSER_SHARED_KEY] = state;
	}
	return state;
}

function getChildHooksSet(): Set<ChildSessionHook> {
	const g = globalThis as Record<symbol, unknown>;
	let hooks = g[CHILD_SESSION_HOOKS] as Set<ChildSessionHook> | undefined;
	if (!(hooks instanceof Set)) {
		hooks = new Set<ChildSessionHook>();
		g[CHILD_SESSION_HOOKS] = hooks;
	}
	return hooks;
}

function ensureChildSessionHook(active: boolean): void {
	const state = getSharedState();
	state.hook ??= { name: "agent-browser", extensionFactory: agentBrowserExtension };
	const hooks = getChildHooksSet();
	if (active) {
		for (const item of [...hooks]) {
			if (item.name === "agent-browser" && item !== state.hook) {
				hooks.delete(item);
			}
		}
		hooks.add(state.hook);
	} else {
		for (const item of [...hooks]) {
			if (item.name === "agent-browser") {
				hooks.delete(item);
			}
		}
	}
}

export function deriveBrowserSessionId(ctx?: {
	sessionId?: string;
	sessionManager?: {
		getSessionId?: () => string | undefined;
		getSessionFile?: () => string | undefined;
	};
}): string {
	const fromManager = ctx?.sessionManager?.getSessionId?.();
	const fromCtx = ctx?.sessionId;
	const sessionFile = ctx?.sessionManager?.getSessionFile?.();
	const fromFile = sessionFile ? path.basename(sessionFile, path.extname(sessionFile)) : undefined;

	const raw = (fromManager || fromCtx || fromFile || "").trim();
	if (!raw) return "pi-default";

	const sanitized = raw
		.replace(/[^a-zA-Z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/g, "");

	if (!sanitized) return "pi-default";
	return `pi-${sanitized}`;
}

export function parseAgentBrowserArgv(argv: readonly string[]): ParsedAgentBrowserArgv {
	let explicitSession: string | undefined;
	let subcommand: string | undefined;
	let screenshotPath: string | undefined;
	let screenshotBase64 = false;
	let endOfFlags = false;
	let isHelp = false;

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;

		if (!endOfFlags) {
			if (token === "--") {
				endOfFlags = true;
				continue;
			}
			if (token === "--session" || token === "-s") {
				const next = argv[i + 1]?.trim();
				if (next) {
					explicitSession = next;
				}
				i++;
				continue;
			}
			if (token.startsWith("--session=")) {
				const val = token.slice("--session=".length).trim();
				if (val.length > 0) explicitSession = val;
				continue;
			}
			if (token.startsWith("-s=")) {
				const val = token.slice("-s=".length).trim();
				if (val.length > 0) explicitSession = val;
				continue;
			}
			if (GLOBAL_VALUE_FLAGS.has(token)) {
				i++;
				continue;
			}
			if (subcommand === "screenshot" && SCREENSHOT_VALUE_FLAGS.has(token)) {
				i++;
				continue;
			}
			if (token === "--help" || token === "-h") {
				isHelp = true;
				subcommand = token;
				screenshotPath = undefined;
				screenshotBase64 = false;
				continue;
			}
			if (subcommand === undefined && (token === "--version" || token === "-V")) {
				subcommand = token;
				continue;
			}
			if (subcommand === "screenshot" && (token === "--base64" || token === "--base64=true")) {
				screenshotBase64 = true;
				continue;
			}
			if (token.startsWith("-")) {
				continue;
			}
		}

		if (isHelp) {
			continue;
		}

		if (subcommand === undefined) {
			subcommand = token;
			continue;
		}

		if (subcommand === "screenshot" && screenshotPath === undefined) {
			screenshotPath = token;
		}
	}

	return {
		explicitSession,
		subcommand,
		screenshotPath,
		screenshotBase64,
	};
}

class BoundedOutput {
	private chunks: Buffer[] = [];
	private storedBytes = 0;
	public totalBytes = 0;
	private readonly maxBytes: number;

	constructor(maxBytes: number) {
		this.maxBytes = maxBytes;
	}

	push(chunk: Buffer): void {
		this.totalBytes += chunk.length;
		const remaining = this.maxBytes - this.storedBytes;
		if (remaining <= 0) return;
		if (chunk.length <= remaining) {
			this.chunks.push(chunk);
			this.storedBytes += chunk.length;
		} else {
			this.chunks.push(chunk.subarray(0, remaining));
			this.storedBytes += remaining;
		}
	}

	get truncated(): boolean {
		return this.totalBytes > this.maxBytes;
	}

	text(): string {
		return Buffer.concat(this.chunks).toString("utf8");
	}
}

function truncateText(
	input: string,
	maxBytes = MAX_RESULT_BYTES,
	maxLines = MAX_RESULT_LINES,
): { text: string; truncated: boolean } {
	let text = input;
	let truncated = false;
	const lines = text.split("\n");
	if (lines.length > maxLines) {
		text = lines.slice(0, maxLines).join("\n");
		truncated = true;
	}
	const buf = Buffer.from(text, "utf8");
	if (buf.length > maxBytes) {
		text = buf.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/, "");
		truncated = true;
	}
	return { text, truncated };
}

function detectImageMimeType(filePath: string): string {
	const ext = path.extname(filePath).toLowerCase();
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return "image/png";
}

export function formatBrowserStatus(activeSessions: ReadonlySet<string>): string | undefined {
	if (activeSessions.size === 0) return undefined;
	const list = [...activeSessions];
	if (list.length === 1) return `browser: ${list[0]}`;
	return `browser: ${list[0]} (+${list.length - 1})`;
}

async function checkWorkingDirectoryError(cwd: string): Promise<string | undefined> {
	try {
		const st = await stat(cwd);
		if (!st.isDirectory()) {
			return `Working directory is not a directory: ${cwd}`;
		}
		return undefined;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return `Working directory does not exist: ${cwd}`;
		}
		if (code === "ENOTDIR") {
			return `Working directory is not a directory: ${cwd}`;
		}
		const detail = err instanceof Error ? err.message : String(err);
		return `Working directory is not accessible (${cwd}): ${detail}`;
	}
}

export interface BrowserLeaseEntry {
	active?: boolean;
	sessionId?: string;
	browserSession?: string;
	expiresAt?: number | string;
}

export interface BrowserCdpRecord {
	sessionId: string;
	browserSession: string;
	host: "127.0.0.1";
	port: number;
	pid?: number;
	updatedAt: string;
}

interface HostConfigLike {
	nodeHome?: string;
	pikaNodeHome?: string;
}

function getHostConfig(): HostConfigLike | undefined {
	const raw = (globalThis as Record<symbol, unknown>)[HOST_CONFIG_KEY];
	return raw && typeof raw === "object" ? (raw as HostConfigLike) : undefined;
}

export function resolvePikaNodeHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const hostCfg = getHostConfig();
	const fromHost =
		(typeof hostCfg?.nodeHome === "string" && hostCfg.nodeHome.trim()) ||
		(typeof hostCfg?.pikaNodeHome === "string" && hostCfg.pikaNodeHome.trim()) ||
		undefined;
	if (fromHost) return fromHost;
	const fromEnv = env.PIKA_NODE_HOME?.trim();
	return fromEnv || undefined;
}

export function isHostedBrowserEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
	return resolvePikaNodeHome(env) !== undefined || getHostConfig() !== undefined;
}

function sanitizeLeaseSegment(raw: string): string {
	return raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

function parseLeaseExpiryMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const num = Number(value);
		if (Number.isFinite(num)) return num;
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function isLeaseValueActive(value: unknown, nowMs: number, candidateIds: readonly string[]): boolean {
	if (value === true) return true;
	if (!value || typeof value !== "object") return false;
	const record = value as BrowserLeaseEntry;
	if (record.active === false) return false;
	if (record.sessionId && !candidateIds.includes(record.sessionId) && record.sessionId !== "*") {
		if (!record.browserSession || !candidateIds.includes(record.browserSession)) {
			return false;
		}
	}
	if (record.browserSession && !candidateIds.includes(record.browserSession) && record.browserSession !== "*") {
		if (!record.sessionId || !candidateIds.includes(record.sessionId)) {
			return false;
		}
	}
	const expiresAt = parseLeaseExpiryMs(record.expiresAt);
	if (expiresAt !== undefined && expiresAt <= nowMs) return false;
	return record.active === true || expiresAt !== undefined || record.sessionId !== undefined || record.browserSession !== undefined;
}

export async function isHumanBrowserLeaseActive(
	sessionIds: readonly string[],
	options: { nodeHome?: string; nowMs?: number } = {},
): Promise<boolean> {
	const nowMs = options.nowMs ?? Date.now();
	const candidates = [...new Set(sessionIds.map((s) => s.trim()).filter(Boolean))];
	const globalLease = (globalThis as Record<symbol, unknown>)[BROWSER_HUMAN_LEASE_KEY];

	if (typeof globalLease === "function") {
		for (const id of candidates) {
			try {
				const res = (globalLease as (sessionId: string) => unknown)(id);
				if (isLeaseValueActive(res, nowMs, candidates)) return true;
			} catch {
				// Ignore malformed hook errors.
			}
		}
	} else if (globalLease instanceof Map) {
		for (const key of [...candidates, "*"]) {
			if (globalLease.has(key) && isLeaseValueActive(globalLease.get(key), nowMs, candidates)) {
				return true;
			}
		}
	} else if (typeof globalLease === "boolean") {
		if (globalLease) return true;
	} else if (globalLease && typeof globalLease === "object") {
		if (isLeaseValueActive(globalLease, nowMs, candidates)) return true;
		const mapObj = globalLease as Record<string, unknown>;
		for (const key of [...candidates, "*"]) {
			if (key in mapObj && isLeaseValueActive(mapObj[key], nowMs, candidates)) {
				return true;
			}
		}
	}

	const nodeHome = options.nodeHome ?? resolvePikaNodeHome();
	if (!nodeHome) return false;

	const leaseDir = path.join(nodeHome, "run", "leases");
	const fileNames = new Set<string>();
	for (const id of candidates) {
		const clean = sanitizeLeaseSegment(id);
		fileNames.add(`browser-${clean}.json`);
		if (clean.startsWith("pi-")) {
			fileNames.add(`browser-${clean.slice(3)}.json`);
		} else {
			fileNames.add(`browser-pi-${clean}.json`);
		}
	}

	for (const fileName of fileNames) {
		try {
			const raw = await readFile(path.join(leaseDir, fileName), "utf8");
			const parsed = JSON.parse(raw) as unknown;
			if (isLeaseValueActive(parsed, nowMs, candidates)) return true;
		} catch {
			// ENOENT or unreadable lease file -> not active.
		}
	}

	return false;
}

async function allocateLoopbackCdpPort(seed: string): Promise<number> {
	try {
		return await new Promise<number>((resolve, reject) => {
			const server = net.createServer();
			server.unref();
			server.on("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const addr = server.address();
				const port = addr && typeof addr === "object" ? addr.port : 0;
				server.close(() => {
					if (port > 0) resolve(port);
					else reject(new Error("Failed to bind loopback port"));
				});
			});
		});
	} catch {
		const hash = createHash("sha256").update(seed).digest();
		return 20_000 + (hash.readUInt16BE(0) % 25_000);
	}
}

async function writeBrowserCdpRecord(nodeHome: string, record: BrowserCdpRecord): Promise<string> {
	const dir = path.join(nodeHome, "run", "browsers");
	await mkdir(dir, { recursive: true });
	const filePath = path.join(dir, `${sanitizeLeaseSegment(record.sessionId)}.json`);
	const tmpPath = `${filePath}.${randomUUID()}.tmp`;
	await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
	await rename(tmpPath, filePath);
	return filePath;
}

async function removeBrowserCdpRecord(nodeHome: string, sessionId: string): Promise<void> {
	const filePath = path.join(nodeHome, "run", "browsers", `${sanitizeLeaseSegment(sessionId)}.json`);
	await rm(filePath, { force: true }).catch(() => {});
}

export async function runAgentBrowser(options: RunAgentBrowserOptions): Promise<AgentBrowserRunResult> {
	const binary =
		options.binary?.trim() ||
		process.env.AGENT_BROWSER_BIN?.trim() ||
		"agent-browser";
	const normalizedCwd = options.cwd?.trim() || undefined;
	const cwd = path.resolve(normalizedCwd ?? ".");

	const parsed =
		Array.isArray(options.argv) &&
		options.argv.length > 0 &&
		options.argv.every((arg) => typeof arg === "string" && arg.length > 0)
			? parseAgentBrowserArgv(options.argv)
			: undefined;
	const session = parsed
		? (parsed.explicitSession ??
			(options.session?.trim() || undefined) ??
			(options.env?.AGENT_BROWSER_SESSION?.trim() || undefined) ??
			"pi-default")
		: options.session?.trim() || "pi-default";

	const makeResult = (
		overrides: Partial<AgentBrowserRunResult> & { status: AgentBrowserRunStatus },
	): AgentBrowserRunResult => ({
		ok: false,
		exitCode: null,
		signal: null,
		stdout: "",
		stderr: "",
		stdoutTruncated: false,
		stderrTruncated: false,
		binary,
		cwd,
		argv: options.argv ?? [],
		session,
		...(parsed ? { subcommand: parsed.subcommand } : {}),
		...overrides,
	});

	if (!parsed) {
		const message = "argv must be a non-empty array of non-empty strings.";
		return makeResult({ status: "error", stderr: message, message });
	}

	let tempDir: string | undefined;
	let tempScreenshotPath: string | undefined;

	try {
		let finalArgv = [...options.argv];
		if (parsed.subcommand === "screenshot" && !parsed.screenshotPath && !parsed.screenshotBase64) {
			tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-agent-browser-shot-"));
			tempScreenshotPath = path.join(tempDir, "screenshot.png");
			finalArgv = [...options.argv, tempScreenshotPath];
		} else if (parsed.subcommand === "close" && !parsed.explicitSession) {
			finalArgv = ["--session", session, ...options.argv];
		}

		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		let reason: "timeout" | "cancelled" | undefined;
		if (options.signal?.aborted) {
			return makeResult({
				status: "cancelled",
				message: "agent-browser invocation was cancelled before spawn.",
			});
		}

		const stdoutCapture = new BoundedOutput(MAX_CAPTURE_BYTES);
		const stderrCapture = new BoundedOutput(MAX_CAPTURE_BYTES);

		const handleSpawnError = async (err: NodeJS.ErrnoException): Promise<AgentBrowserRunResult> => {
			if (err.code === "ENOENT" || err.code === "ENOTDIR") {
				const cwdError = await checkWorkingDirectoryError(cwd);
				if (cwdError) {
					return makeResult({
						status: "error",
						stderr: cwdError,
						message: cwdError,
					});
				}
				if (err.code === "ENOENT") {
					return makeResult({
						status: "unavailable",
						stderr: INSTALL_HINT,
						message: INSTALL_HINT,
					});
				}
			}
			const errMsg = `Failed to execute ${binary}: ${err.message}`;
			return makeResult({
				status: "error",
				stderr: errMsg,
				message: errMsg,
			});
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(binary, finalArgv, {
				cwd,
				shell: false,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					...options.env,
					AGENT_BROWSER_SESSION: session,
				},
			});
		} catch (err) {
			return await handleSpawnError(err as NodeJS.ErrnoException);
		}

		child.stdout?.on("data", (chunk: Buffer) => stdoutCapture.push(chunk));
		child.stderr?.on("data", (chunk: Buffer) => stderrCapture.push(chunk));

		let spawnError: NodeJS.ErrnoException | undefined;
		let childExited = false;
		let graceTimer: NodeJS.Timeout | undefined;
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			child.on("error", (err: NodeJS.ErrnoException) => {
				spawnError = err;
				resolve({ code: null, signal: null });
			});
			child.on("close", (code, sig) => {
				resolve({ code, signal: sig });
			});
			// `close` waits for stdout and stderr, which a descendant that inherited them
			// (such as the browser daemon) can hold open long after the child has exited.
			child.on("exit", (code, sig) => {
				childExited = true;
				graceTimer = setTimeout(() => resolve({ code, signal: sig }), EXIT_STDIO_GRACE_MS);
			});
		});

		const terminateChild = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Ignore if already exited.
			}
			const killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Ignore if already exited.
				}
			}, 500);
			killTimer.unref?.();
		};

		const onAbort = () => {
			if (reason === undefined && !childExited) {
				reason = "cancelled";
				terminateChild();
			}
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			if (reason === undefined && !childExited) {
				reason = "timeout";
				terminateChild();
			}
		}, timeoutMs);
		timer.unref?.();

		const exit = await exited;
		clearTimeout(timer);
		clearTimeout(graceTimer);
		options.signal?.removeEventListener("abort", onAbort);
		// Stop reading, so pipes a descendant still holds do not keep this process alive.
		child.stdout?.destroy();
		child.stderr?.destroy();

		if (spawnError) {
			return await handleSpawnError(spawnError);
		}

		const stdout = truncateText(stdoutCapture.text(), MAX_RESULT_BYTES, MAX_RESULT_LINES);
		const stderr = truncateText(stderrCapture.text(), MAX_RESULT_BYTES, MAX_RESULT_LINES);
		const stdoutTruncated = stdoutCapture.truncated || stdout.truncated;
		const stderrTruncated = stderrCapture.truncated || stderr.truncated;

		if (reason === "timeout") {
			const message = `agent-browser timed out after ${timeoutMs} ms.`;
			return makeResult({
				status: "timeout",
				exitCode: exit.code,
				signal: exit.signal,
				stdout: stdout.text,
				stderr: stderr.text || message,
				stdoutTruncated,
				stderrTruncated,
				message,
			});
		}

		if (reason === "cancelled") {
			const message = "agent-browser invocation was cancelled.";
			return makeResult({
				status: "cancelled",
				exitCode: exit.code,
				signal: exit.signal,
				stdout: stdout.text,
				stderr: stderr.text,
				stdoutTruncated,
				stderrTruncated,
				message,
			});
		}

		let image: AgentBrowserImage | undefined;
		if (parsed.subcommand === "screenshot" && exit.code === 0 && !parsed.screenshotBase64) {
			const targetShotPath =
				tempScreenshotPath ??
				(parsed.screenshotPath ? path.resolve(cwd, parsed.screenshotPath) : undefined);
			if (targetShotPath) {
				try {
					const st = await stat(targetShotPath);
					if (st.isFile()) {
						const bytes = await readFile(targetShotPath);
						image = {
							data: bytes.toString("base64"),
							mimeType: detectImageMimeType(targetShotPath),
							path: targetShotPath,
						};
					}
				} catch {
					// If the command did not write a file, proceed with text output only.
				}
			}
		}

		const ok = exit.code === 0;
		let status: AgentBrowserRunStatus;
		let message: string | undefined;
		if (ok) {
			status = stdoutTruncated || stderrTruncated ? "truncated" : "success";
			if (status === "truncated") {
				message = `Output exceeded ${MAX_RESULT_LINES} lines or ${Math.round(MAX_RESULT_BYTES / 1024)} KiB and was truncated.`;
			}
		} else {
			status = "error";
			message = exit.signal
				? `agent-browser terminated by signal ${exit.signal}.`
				: `agent-browser exited with code ${exit.code ?? "null"}.`;
		}

		return makeResult({
			ok,
			status,
			exitCode: exit.code,
			signal: exit.signal,
			stdout: stdout.text,
			stderr: stderr.text,
			stdoutTruncated,
			stderrTruncated,
			message,
			...(image ? { image } : {}),
		});
	} finally {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

function renderAgentBrowserResult(result: AgentBrowserRunResult): string {
	if (result.status === "unavailable") {
		return result.message ?? INSTALL_HINT;
	}

	const parts: string[] = [];
	if (result.stdout.trim()) {
		parts.push(result.stdout.trimEnd());
	}
	if (result.stderr.trim()) {
		parts.push(result.stderr.trimEnd());
	}
	if (result.stdoutTruncated || result.stderrTruncated) {
		parts.push(
			`[Output truncated to ${MAX_RESULT_LINES} lines / ${Math.round(MAX_RESULT_BYTES / 1024)} KiB]`,
		);
	}
	if (!result.ok && result.message && !parts.some((p) => p.includes(result.message!))) {
		parts.push(result.message);
	}
	if (parts.length === 0) {
		if (result.image) {
			parts.push(`Captured screenshot (${result.image.mimeType}) in session ${result.session}.`);
		} else {
			parts.push(
				`agent-browser ${result.argv.join(" ")} completed (session: ${result.session}, exit: ${result.exitCode ?? 0}).`,
			);
		}
	}

	return truncateText(parts.join("\n\n"), MAX_RESULT_BYTES, MAX_RESULT_LINES).text;
}

const AgentBrowserToolParameters = Type.Object({
	argv: Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: 64,
		description:
			"Direct agent-browser CLI arguments, e.g. ['open', 'https://example.com'], ['snapshot', '-i'], ['click', '@e1'], ['screenshot'], or ['close'].",
	}),
	session: Type.Optional(
		Type.String({
			maxLength: 64,
			description: "Optional browser session name override; defaults to an isolated session per Pi session.",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Optional working directory (defaults to session cwd).",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({
			minimum: 1_000,
			maximum: 600_000,
			description: `Wall-clock timeout in ms (default ${DEFAULT_TIMEOUT_MS}).`,
		}),
	),
});

export default function agentBrowserExtension(pi: ExtensionAPI): void {
	if (boundApis.has(pi)) return;
	boundApis.add(pi);

	// Deduplicate if loaded both by path and via CHILD_SESSION_HOOKS in the same ResourceLoader pass.
	let inLoadPass = true;
	if (pi.events && typeof pi.events.emit === "function" && typeof pi.events.on === "function") {
		const probe = { alreadyLoaded: false };
		pi.events.emit("pi-extensions.agent-browser.load-probe", probe);
		if (probe.alreadyLoaded) return;
		pi.events.on("pi-extensions.agent-browser.load-probe", (data) => {
			if (inLoadPass && data && typeof data === "object") {
				(data as { alreadyLoaded: boolean }).alreadyLoaded = true;
			}
		});
	}

	const instanceToken = {};
	const state = getSharedState();
	state.openInstances.add(instanceToken);
	ensureChildSessionHook(true);

	const activeByPiKey = new Map<string, Set<string>>();
	const cdpPortsBySession = new Map<string, number>();
	let lastCtx: ExtensionContext | undefined;
	let lastPiKey: string | undefined;
	let lastRawSessionId: string | undefined;

	function rawSessionIdOf(ctx?: ExtensionContext): string {
		const raw = ctx?.sessionManager?.getSessionId?.()?.trim();
		if (raw) return raw;
		const piKey = ctx ? deriveBrowserSessionId(ctx) : (lastPiKey ?? "pi-default");
		return piKey.startsWith("pi-") ? piKey.slice(3) : piKey;
	}

	function getActiveSet(piKey: string): Set<string> {
		let set = activeByPiKey.get(piKey);
		if (!set) {
			set = new Set<string>();
			activeByPiKey.set(piKey, set);
		}
		return set;
	}

	function setUiStatus(ctx: ExtensionContext | undefined, piKey: string): void {
		const activeSet = activeByPiKey.get(piKey);
		const text = activeSet ? formatBrowserStatus(activeSet) : undefined;
		try {
			(ctx ?? lastCtx)?.ui?.setStatus?.(AGENT_BROWSER_STATUS_KEY, text);
		} catch {
			// Ignore UI errors in non-UI contexts.
		}
	}

	async function closeTrackedBrowserSessions(
		ctx?: ExtensionContext,
		explicitTargets?: readonly string[],
	): Promise<string[]> {
		const targetCtx = ctx ?? lastCtx;
		const piKey = targetCtx ? deriveBrowserSessionId(targetCtx) : (lastPiKey ?? "pi-default");
		const rawSessionId = targetCtx ? rawSessionIdOf(targetCtx) : (lastRawSessionId ?? piKey);
		const sessionsToClose = new Set<string>(explicitTargets ?? []);

		const currentSet = activeByPiKey.get(piKey);
		if (currentSet) {
			for (const s of currentSet) sessionsToClose.add(s);
			currentSet.clear();
			activeByPiKey.delete(piKey);
		}

		if (lastPiKey && lastPiKey !== piKey) {
			const prevSet = activeByPiKey.get(lastPiKey);
			if (prevSet) {
				for (const s of prevSet) sessionsToClose.add(s);
				prevSet.clear();
				activeByPiKey.delete(lastPiKey);
			}
		}

		try {
			targetCtx?.ui?.setStatus?.(AGENT_BROWSER_STATUS_KEY, undefined);
		} catch {
			// Ignore UI errors in non-UI contexts.
		}

		const nodeHome = resolvePikaNodeHome();
		const closed = [...sessionsToClose];
		if (closed.length > 0) {
			const runCwd = targetCtx?.cwd ?? lastCtx?.cwd ?? os.tmpdir();
			await Promise.all(
				closed.map((s) =>
					runAgentBrowser({
						argv: ["--session", s, "close"],
						session: s,
						cwd: runCwd,
						timeoutMs: 15_000,
					}).catch(() => undefined),
				),
			);
			for (const s of closed) cdpPortsBySession.delete(s);
		}
		if (nodeHome) {
			await removeBrowserCdpRecord(nodeHome, rawSessionId);
			if (lastRawSessionId && lastRawSessionId !== rawSessionId) {
				await removeBrowserCdpRecord(nodeHome, lastRawSessionId);
			}
		}
		return closed;
	}

	pi.on("session_start", async (_event, ctx) => {
		inLoadPass = false;
		state.openInstances.add(instanceToken);
		ensureChildSessionHook(true);
		const nextPiKey = deriveBrowserSessionId(ctx);
		if (lastPiKey && lastPiKey !== nextPiKey && (activeByPiKey.get(lastPiKey)?.size ?? 0) > 0) {
			await closeTrackedBrowserSessions(ctx);
		}
		lastCtx = ctx;
		lastPiKey = nextPiKey;
		lastRawSessionId = rawSessionIdOf(ctx);
		setUiStatus(ctx, nextPiKey);
	});

	pi.on("session_before_switch", async (_event, ctx) => {
		await closeTrackedBrowserSessions(ctx);
		return undefined;
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		await closeTrackedBrowserSessions(ctx);
		state.openInstances.delete(instanceToken);
		if (state.openInstances.size === 0) {
			ensureChildSessionHook(false);
		}
	});

	pi.registerTool({
		name: "agent_browser",
		label: "Agent Browser",
		description:
			"Run the agent-browser CLI directly (no shell) to drive an isolated headless or headed Chrome/Chromium browser over CDP: open pages, inspect compact accessibility-tree snapshots with @eN element refs, click/fill/interact with elements, capture inline screenshot images, and close the browser session.",
		promptSnippet:
			"Drive an isolated browser session with agent-browser CLI (open, snapshot, click/fill @ref, inline screenshot, close).",
		parameters: AgentBrowserToolParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			lastCtx = ctx;
			const piKey = deriveBrowserSessionId(ctx);
			const rawSessionId = rawSessionIdOf(ctx);
			lastPiKey = piKey;
			lastRawSessionId = rawSessionId;

			const parsed = parseAgentBrowserArgv(params.argv);
			const requestedSession =
				parsed.explicitSession ?? (params.session?.trim() || undefined);
			const hosted = isHostedBrowserEnvironment();
			if (hosted && requestedSession && requestedSession !== piKey) {
				const deniedMsg = `Cross-session browser access denied: hosted session "${piKey}" cannot target "${requestedSession}".`;
				return {
					content: [{ type: "text", text: deniedMsg }],
					details: {
						ok: false,
						status: "error" as const,
						exitCode: null,
						signal: null,
						stdout: "",
						stderr: deniedMsg,
						stdoutTruncated: false,
						stderrTruncated: false,
						binary: "agent-browser",
						cwd: ctx.cwd,
						argv: params.argv,
						session: piKey,
						subcommand: parsed.subcommand,
						message: deniedMsg,
					},
				};
			}

			const targetSession = requestedSession ?? piKey;

			// RFC-005 full-surface Human Browser Lease check (observation AND mutation).
			if (await isHumanBrowserLeaseActive([rawSessionId, piKey, targetSession])) {
				return {
					content: [{ type: "text", text: HUMAN_TAKEOVER_PAUSED_MESSAGE }],
					details: {
						ok: false,
						status: "paused" as const,
						exitCode: null,
						signal: null,
						stdout: "",
						stderr: "",
						stdoutTruncated: false,
						stderrTruncated: false,
						binary: "agent-browser",
						cwd: ctx.cwd,
						argv: params.argv,
						session: targetSession,
						subcommand: parsed.subcommand,
						message: HUMAN_TAKEOVER_PAUSED_MESSAGE,
					},
				};
			}

			const normalizedCwd = params.cwd?.trim() || undefined;
			const targetCwd = normalizedCwd ? path.resolve(ctx.cwd, normalizedCwd) : ctx.cwd;

			const nodeHome = resolvePikaNodeHome();
			let cdpEnv: NodeJS.ProcessEnv | undefined;
			let cdpPort: number | undefined;
			if (nodeHome && parsed.subcommand !== "close") {
				cdpPort = cdpPortsBySession.get(targetSession);
				if (cdpPort === undefined) {
					cdpPort = await allocateLoopbackCdpPort(targetSession);
					cdpPortsBySession.set(targetSession, cdpPort);
				}
				cdpEnv = {
					AGENT_BROWSER_CDP_HOST: "127.0.0.1",
					AGENT_BROWSER_CDP_PORT: String(cdpPort),
				};
				await writeBrowserCdpRecord(nodeHome, {
					sessionId: rawSessionId,
					browserSession: targetSession,
					host: "127.0.0.1",
					port: cdpPort,
					pid: process.pid,
					updatedAt: new Date().toISOString(),
				});
			}

			const result = await runAgentBrowser({
				argv: params.argv,
				session: targetSession,
				cwd: targetCwd,
				timeoutMs: params.timeoutMs,
				...(cdpEnv ? { env: cdpEnv } : {}),
				signal,
			});

			const activeSet = getActiveSet(piKey);
			if (parsed.subcommand === "close") {
				activeSet.delete(result.session);
				cdpPortsBySession.delete(result.session);
				if (activeSet.size === 0) activeByPiKey.delete(piKey);
				if (nodeHome) await removeBrowserCdpRecord(nodeHome, rawSessionId);
				setUiStatus(ctx, piKey);
			} else if (result.ok && parsed.subcommand && !META_SUBCOMMANDS.has(parsed.subcommand)) {
				activeSet.add(result.session);
				setUiStatus(ctx, piKey);
			}

			const text = renderAgentBrowserResult(result);
			const content: Array<
				| { type: "text"; text: string }
				| { type: "image"; data: string; mimeType: string }
			> = [{ type: "text", text }];

			if (result.image) {
				content.push({
					type: "image",
					data: result.image.data,
					mimeType: result.image.mimeType,
				});
			}

			return {
				content,
				details: result,
			};
		},
	});

	pi.registerCommand("agent-browser", {
		description:
			"Inspect or control the session's agent-browser daemon: /agent-browser [status | close | doctor]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "agent-browser", kind: "extension", extension: "agent-browser" });
			lastCtx = ctx;
			const piKey = deriveBrowserSessionId(ctx);
			lastPiKey = piKey;

			const trimmed = args.trim();
			const tokens = trimmed ? trimmed.split(/\s+/) : [];
			const subcommand = (tokens[0] ?? "status").toLowerCase();

			if (!trimmed || subcommand === "status") {
				const active = [...(activeByPiKey.get(piKey) ?? [])];
				const statusMsg =
					active.length === 0
						? `Agent Browser: idle (default session: ${piKey}, active sessions: none)`
						: `Agent Browser: active (${active.join(", ")}; default session: ${piKey})`;
				ctx.ui.notify(statusMsg, "info");
				return;
			}

			if (subcommand === "close") {
				const active = [...(activeByPiKey.get(piKey) ?? [])];
				const targets = active.length > 0 ? active : [piKey];
				await closeTrackedBrowserSessions(ctx, targets);
				ctx.ui.notify(`Closed agent-browser session(s): ${targets.join(", ")}`, "info");
				return;
			}

			if (subcommand === "doctor") {
				const result = await runAgentBrowser({
					argv: ["doctor"],
					session: piKey,
					cwd: ctx.cwd,
					timeoutMs: 30_000,
				});
				if (result.status === "unavailable") {
					ctx.ui.notify(result.message ?? INSTALL_HINT, "warning");
					return;
				}
				const output =
					[result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") ||
					`agent-browser doctor exited with code ${result.exitCode ?? 0}`;
				ctx.ui.notify(output, result.ok ? "info" : "warning");
				return;
			}

			ctx.ui.notify("Usage: /agent-browser [status | close | doctor]", "warning");
		},
	});
}
