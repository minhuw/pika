import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	createAgentHostContext,
	resolveHostNodeHome,
	type AgentHostContext,
	type ChildSessionHook,
} from "../host-context.ts";

export const AGENT_BROWSER_STATUS_KEY = "agent-browser";
export const HUMAN_TAKEOVER_PAUSED_MESSAGE =
	"Paused: owner holds live takeover in Workspace; ask them to click Hand Back to Agent when finished";

const DEFAULT_TIMEOUT_MS = 120_000;
const EXIT_STDIO_GRACE_MS = 100;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 50 * 1024;
export const MAX_RESULT_LINES = 2000;
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

export const INSTALL_HINT =
	"agent-browser CLI is not installed or not in PATH. Install it with: npm install -g agent-browser && agent-browser install";

export type { ChildSessionHook };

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

export interface AgentBrowserImageDetails {
	mimeType: string;
	path: string;
	bytes: number;
	width?: number;
	height?: number;
}

export type AgentBrowserToolDetails = Omit<AgentBrowserRunResult, "image"> & {
	image?: AgentBrowserImageDetails;
};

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
	maxScreenshotBytes?: number;
}

export interface ParsedAgentBrowserArgv {
	explicitSession?: string;
	subcommand?: string;
	screenshotPath?: string;
	screenshotBase64: boolean;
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

const GLOBAL_VALUE_FLAGS = new Set([
	"--session", "-s", "--session-name", "--cdp", "--provider", "-p", "--engine", "--config",
	"--namespace", "--profile", "--allowed-domains", "--idle-timeout", "--user-agent", "--proxy",
	"--proxy-bypass", "--headers", "--executable-path", "--extensions", "--args", "--state", "--download-path",
]);
const SCREENSHOT_VALUE_FLAGS = new Set(["--selector", "-S", "--format", "--quality", "-q", "--clip"]);
const META_SUBCOMMANDS = new Set([
	"close", "skills", "doctor", "install", "upgrade", "help", "--help", "-h", "--version", "-V", "version",
]);
const IMAGE_MIME_TYPES: Record<string, string> = {
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

export function deriveBrowserSessionId(ctx?: {
	sessionId?: string;
	sessionManager?: {
		getSessionId?: () => string | undefined;
		getSessionFile?: () => string | undefined;
	};
}): string {
	const sessionFile = ctx?.sessionManager?.getSessionFile?.();
	const fromFile = sessionFile ? path.basename(sessionFile, path.extname(sessionFile)) : undefined;
	const raw = (ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || fromFile || "").trim();
	const sanitized = raw
		.replace(/[^a-zA-Z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/g, "");
	return sanitized ? `pi-${sanitized}` : "pi-default";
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
			if (token === "--session" || token === "-s" || token.startsWith("--session=") || token.startsWith("-s=")) {
				const rawVal = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[++i];
				const val = rawVal?.trim();
				if (val) explicitSession = val;
				continue;
			}
			if (GLOBAL_VALUE_FLAGS.has(token) || (subcommand === "screenshot" && SCREENSHOT_VALUE_FLAGS.has(token))) {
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
			if (token.startsWith("-")) continue;
		}
		if (isHelp) continue;
		if (subcommand === undefined) subcommand = token;
		else if (subcommand === "screenshot" && screenshotPath === undefined) screenshotPath = token;
	}

	return { explicitSession, subcommand, screenshotPath, screenshotBase64 };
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
		const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
		this.chunks.push(slice);
		this.storedBytes += slice.length;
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

const detectImageMimeType = (filePath: string): string =>
	IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "image/png";

function extractPngDimensionsFromBase64(base64: string): { width: number; height: number } | undefined {
	if (base64.length < 32) return undefined;
	const head = Buffer.from(base64.slice(0, 32), "base64");
	if (
		head.length < 24 ||
		head[0] !== 0x89 ||
		head[1] !== 0x50 ||
		head[2] !== 0x4e ||
		head[3] !== 0x47 ||
		head[4] !== 0x0d ||
		head[5] !== 0x0a ||
		head[6] !== 0x1a ||
		head[7] !== 0x0a ||
		head[12] !== 0x49 ||
		head[13] !== 0x48 ||
		head[14] !== 0x44 ||
		head[15] !== 0x52
	) {
		return undefined;
	}
	const width = head.readUInt32BE(16);
	const height = head.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function toBrowserImageDetails(image: AgentBrowserImage): AgentBrowserImageDetails {
	const dims = image.mimeType === "image/png" ? extractPngDimensionsFromBase64(image.data) : undefined;
	return {
		mimeType: image.mimeType,
		path: image.path,
		bytes: Buffer.byteLength(image.data, "base64"),
		...(dims ? { width: dims.width, height: dims.height } : {}),
	};
}

export function formatBrowserStatus(activeSessions: ReadonlySet<string>): string | undefined {
	if (activeSessions.size === 0) return undefined;
	const [first, ...rest] = activeSessions;
	return rest.length === 0 ? `browser: ${first}` : `browser: ${first} (+${rest.length})`;
}

async function checkWorkingDirectoryError(cwd: string): Promise<string | undefined> {
	try {
		return (await stat(cwd)).isDirectory() ? undefined : `Working directory is not a directory: ${cwd}`;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return `Working directory does not exist: ${cwd}`;
		if (code === "ENOTDIR") return `Working directory is not a directory: ${cwd}`;
		return `Working directory is not accessible (${cwd}): ${err instanceof Error ? err.message : String(err)}`;
	}
}

export const resolvePikaNodeHome = (env: NodeJS.ProcessEnv = process.env, host?: AgentHostContext): string | undefined =>
	resolveHostNodeHome(host) || env.PIKA_NODE_HOME?.trim() || undefined;

export const isHostedBrowserEnvironment = (env: NodeJS.ProcessEnv = process.env, host?: AgentHostContext): boolean =>
	resolvePikaNodeHome(env, host) !== undefined || Object.keys(host?.config ?? {}).length > 0;

const sanitizeLeaseSegment = (raw: string): string =>
	raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";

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
	const matches = (id?: string) => Boolean(id && (id === "*" || candidateIds.includes(id)));
	if ((record.sessionId || record.browserSession) && !matches(record.sessionId) && !matches(record.browserSession)) {
		return false;
	}
	const expiresAt = parseLeaseExpiryMs(record.expiresAt);
	if (expiresAt !== undefined && expiresAt <= nowMs) return false;
	return record.active === true || expiresAt !== undefined || record.sessionId !== undefined || record.browserSession !== undefined;
}

export async function isHumanBrowserLeaseActive(
	sessionIds: readonly string[],
	options: { host?: AgentHostContext; nodeHome?: string; nowMs?: number } = {},
): Promise<boolean> {
	const nowMs = options.nowMs ?? Date.now();
	const candidates = [...new Set(sessionIds.map((s) => s.trim()).filter(Boolean))];
	const globalLease = options.host?.browserHumanLease;

	if (typeof globalLease === "function") {
		for (const id of candidates) {
			try {
				if (isLeaseValueActive((globalLease as (sessionId: string) => unknown)(id), nowMs, candidates)) return true;
			} catch {
				// Ignore malformed hook errors.
			}
		}
	} else if (typeof globalLease === "boolean") {
		if (globalLease) return true;
	} else if (globalLease && typeof globalLease === "object") {
		const isMap = globalLease instanceof Map;
		if (!isMap && isLeaseValueActive(globalLease, nowMs, candidates)) return true;
		const mapObj = globalLease as Record<string, unknown>;
		for (const key of [...candidates, "*"]) {
			const hit = isMap ? globalLease.has(key) : key in mapObj;
			if (hit && isLeaseValueActive(isMap ? globalLease.get(key) : mapObj[key], nowMs, candidates)) return true;
		}
	}

	const nodeHome = options.nodeHome ?? resolvePikaNodeHome(process.env, options.host);
	if (!nodeHome) return false;

	const leaseDir = path.join(nodeHome, "run", "leases");
	const fileNames = new Set<string>();
	for (const id of candidates) {
		const clean = sanitizeLeaseSegment(id);
		fileNames.add(`browser-${clean}.json`);
		fileNames.add(`browser-${clean.startsWith("pi-") ? clean.slice(3) : `pi-${clean}`}.json`);
	}

	for (const fileName of fileNames) {
		try {
			const raw = await readFile(path.join(leaseDir, fileName), "utf8");
			if (isLeaseValueActive(JSON.parse(raw) as unknown, nowMs, candidates)) return true;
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
				server.close(() => (port > 0 ? resolve(port) : reject(new Error("Failed to bind loopback port"))));
			});
		});
	} catch {
		return 20_000 + (createHash("sha256").update(seed).digest().readUInt16BE(0) % 25_000);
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
	await rm(path.join(nodeHome, "run", "browsers", `${sanitizeLeaseSegment(sessionId)}.json`), { force: true }).catch(() => {});
}

function makeBrowserRunResult(
	base: Pick<AgentBrowserRunResult, "binary" | "cwd" | "argv" | "session" | "subcommand">,
	overrides: Partial<AgentBrowserRunResult> & { status: AgentBrowserRunStatus },
): AgentBrowserRunResult {
	return {
		ok: false,
		exitCode: null,
		signal: null,
		stdout: "",
		stderr: "",
		stdoutTruncated: false,
		stderrTruncated: false,
		binary: base.binary,
		cwd: base.cwd,
		argv: base.argv,
		session: base.session,
		...(base.subcommand !== undefined ? { subcommand: base.subcommand } : {}),
		...overrides,
	};
}

export async function runAgentBrowser(options: RunAgentBrowserOptions): Promise<AgentBrowserRunResult> {
	const binary = options.binary?.trim() || process.env.AGENT_BROWSER_BIN?.trim() || "agent-browser";
	const cwd = path.resolve(options.cwd?.trim() || ".");
	const parsed =
		Array.isArray(options.argv) &&
		options.argv.length > 0 &&
		options.argv.every((arg) => typeof arg === "string" && arg.length > 0)
			? parseAgentBrowserArgv(options.argv)
			: undefined;
	const session =
		parsed?.explicitSession ??
		(options.session?.trim() || undefined) ??
		(parsed ? options.env?.AGENT_BROWSER_SESSION?.trim() || undefined : undefined) ??
		"pi-default";

	const base = { binary, cwd, argv: options.argv ?? [], session, subcommand: parsed?.subcommand };
	const makeResult = (overrides: Partial<AgentBrowserRunResult> & { status: AgentBrowserRunStatus }) =>
		makeBrowserRunResult(base, overrides);
	const failWith = (status: AgentBrowserRunStatus, message: string) =>
		makeResult({ status, stderr: message, message });

	if (!parsed) return failWith("error", "argv must be a non-empty array of non-empty strings.");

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
			return makeResult({ status: "cancelled", message: "agent-browser invocation was cancelled before spawn." });
		}

		const stdoutCapture = new BoundedOutput(MAX_CAPTURE_BYTES);
		const stderrCapture = new BoundedOutput(MAX_CAPTURE_BYTES);

		const handleSpawnError = async (err: NodeJS.ErrnoException): Promise<AgentBrowserRunResult> => {
			if (err.code === "ENOENT" || err.code === "ENOTDIR") {
				const cwdError = await checkWorkingDirectoryError(cwd);
				if (cwdError) return failWith("error", cwdError);
				if (err.code === "ENOENT") return failWith("unavailable", INSTALL_HINT);
			}
			return failWith("error", `Failed to execute ${binary}: ${err.message}`);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(binary, finalArgv, {
				cwd,
				shell: false,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, ...options.env, AGENT_BROWSER_SESSION: session },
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
			child.on("close", (code, sig) => resolve({ code, signal: sig }));
			// `close` waits for stdout/stderr, which a descendant daemon may hold open after exit.
			child.on("exit", (code, sig) => {
				childExited = true;
				graceTimer = setTimeout(() => resolve({ code, signal: sig }), EXIT_STDIO_GRACE_MS);
			});
		});

		const tryKill = (sig: NodeJS.Signals) => {
			try {
				child.kill(sig);
			} catch {
				// Ignore if already exited.
			}
		};
		const triggerTermination = (why: "timeout" | "cancelled") => {
			if (reason !== undefined || childExited) return;
			reason = why;
			tryKill("SIGTERM");
			setTimeout(() => tryKill("SIGKILL"), 500).unref?.();
		};

		const onAbort = () => triggerTermination("cancelled");
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => triggerTermination("timeout"), timeoutMs);
		timer.unref?.();

		const exit = await exited;
		clearTimeout(timer);
		clearTimeout(graceTimer);
		options.signal?.removeEventListener("abort", onAbort);
		child.stdout?.destroy();
		child.stderr?.destroy();

		if (spawnError) return await handleSpawnError(spawnError);

		const stdout = truncateText(stdoutCapture.text(), MAX_RESULT_BYTES, MAX_RESULT_LINES);
		const stderr = truncateText(stderrCapture.text(), MAX_RESULT_BYTES, MAX_RESULT_LINES);
		const stdoutTruncated = stdoutCapture.truncated || stdout.truncated;
		const stderrTruncated = stderrCapture.truncated || stderr.truncated;

		if (reason) {
			const message =
				reason === "timeout"
					? `agent-browser timed out after ${timeoutMs} ms.`
					: "agent-browser invocation was cancelled.";
			return makeResult({
				status: reason,
				exitCode: exit.code,
				signal: exit.signal,
				stdout: stdout.text,
				stderr: reason === "timeout" ? stderr.text || message : stderr.text,
				stdoutTruncated,
				stderrTruncated,
				message,
			});
		}

		const maxScreenshotBytes = options.maxScreenshotBytes ?? MAX_SCREENSHOT_BYTES;
		let image: AgentBrowserImage | undefined;
		let imageOmittedReason: string | undefined;
		if (parsed.subcommand === "screenshot" && exit.code === 0 && !parsed.screenshotBase64) {
			const targetShotPath =
				tempScreenshotPath ?? (parsed.screenshotPath ? path.resolve(cwd, parsed.screenshotPath) : undefined);
			if (targetShotPath) {
				try {
					const st = await stat(targetShotPath);
					if (st.isFile()) {
						if (st.size > maxScreenshotBytes) {
							imageOmittedReason = `Inline screenshot omitted: file size (${st.size} bytes) exceeds ${maxScreenshotBytes}-byte limit.`;
						} else {
							image = {
								data: (await readFile(targetShotPath)).toString("base64"),
								mimeType: detectImageMimeType(targetShotPath),
								path: targetShotPath,
							};
						}
					}
				} catch {
					// If the command did not write a file, proceed with text output only.
				}
			}
		}

		const ok = exit.code === 0;
		const status: AgentBrowserRunStatus = ok
			? stdoutTruncated || stderrTruncated
				? "truncated"
				: "success"
			: "error";
		const baseMessage = ok
			? status === "truncated"
				? `Output exceeded ${MAX_RESULT_LINES} lines or ${Math.round(MAX_RESULT_BYTES / 1024)} KiB and was truncated.`
				: undefined
			: exit.signal
				? `agent-browser terminated by signal ${exit.signal}.`
				: `agent-browser exited with code ${exit.code ?? "null"}.`;
		const message = imageOmittedReason
			? baseMessage
				? `${baseMessage} ${imageOmittedReason}`
				: imageOmittedReason
			: baseMessage;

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
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
}

function renderAgentBrowserResult(result: AgentBrowserRunResult): string {
	if (result.status === "unavailable") return result.message ?? INSTALL_HINT;

	const parts: string[] = [];
	if (result.stdout.trim()) parts.push(result.stdout.trimEnd());
	if (result.stderr.trim()) parts.push(result.stderr.trimEnd());
	if (result.stdoutTruncated || result.stderrTruncated) {
		parts.push(`[Output truncated to ${MAX_RESULT_LINES} lines / ${Math.round(MAX_RESULT_BYTES / 1024)} KiB]`);
	}
	if (result.message && (!result.ok || result.status !== "truncated") && !parts.some((p) => p.includes(result.message!))) {
		parts.push(result.message);
	}
	if (parts.length === 0) {
		parts.push(
			result.image
				? `Captured screenshot (${result.image.mimeType}) in session ${result.session}.`
				: `agent-browser ${result.argv.join(" ")} completed (session: ${result.session}, exit: ${result.exitCode ?? 0}).`,
		);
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

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	const boundApis = host.getOrCreateState("agent-browser.bound", () => new WeakSet<ExtensionAPI>());
	const factory: ExtensionFactory = function agentBrowserExtension(pi: ExtensionAPI): void {
		if (boundApis.has(pi)) return;
		boundApis.add(pi);

		const hook: ChildSessionHook = { name: "agent-browser", extensionFactory: factory };
		host.childSessionHooks.sync("agent-browser", hook, true);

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
		if (!set) activeByPiKey.set(piKey, (set = new Set<string>()));
		return set;
	}

	function setUiStatus(ctx: ExtensionContext | undefined, piKey: string): void {
		const activeSet = activeByPiKey.get(piKey);
		try {
			(ctx ?? lastCtx)?.ui?.setStatus?.(AGENT_BROWSER_STATUS_KEY, activeSet ? formatBrowserStatus(activeSet) : undefined);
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

		for (const key of new Set([piKey, ...(lastPiKey ? [lastPiKey] : [])])) {
			const set = activeByPiKey.get(key);
			if (!set) continue;
			for (const s of set) sessionsToClose.add(s);
			set.clear();
			activeByPiKey.delete(key);
		}

		try {
			targetCtx?.ui?.setStatus?.(AGENT_BROWSER_STATUS_KEY, undefined);
		} catch {
			// Ignore UI errors in non-UI contexts.
		}

		const nodeHome = resolvePikaNodeHome(process.env, host);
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
			for (const sid of new Set([rawSessionId, ...(lastRawSessionId ? [lastRawSessionId] : [])])) {
				await removeBrowserCdpRecord(nodeHome, sid);
			}
		}
		return closed;
	}

	pi.on("session_start", async (_event, ctx) => {
		host.childSessionHooks.sync("agent-browser", hook, true);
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
		host.childSessionHooks.sync("agent-browser", hook, false);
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
			const requestedSession = parsed.explicitSession ?? (params.session?.trim() || undefined);
			if (isHostedBrowserEnvironment(process.env, host) && requestedSession && requestedSession !== piKey) {
				const deniedMsg = `Cross-session browser access denied: hosted session "${piKey}" cannot target "${requestedSession}".`;
				return {
					content: [{ type: "text", text: deniedMsg }],
					details: makeBrowserRunResult(
						{ binary: "agent-browser", cwd: ctx.cwd, argv: params.argv, session: piKey, subcommand: parsed.subcommand },
						{ status: "error", stderr: deniedMsg, message: deniedMsg },
					),
				};
			}

			const targetSession = requestedSession ?? piKey;

			// RFC-005 full-surface Human Browser Lease check (observation AND mutation).
			if (await isHumanBrowserLeaseActive([rawSessionId, piKey, targetSession], { host })) {
				return {
					content: [{ type: "text", text: HUMAN_TAKEOVER_PAUSED_MESSAGE }],
					details: makeBrowserRunResult(
						{ binary: "agent-browser", cwd: ctx.cwd, argv: params.argv, session: targetSession, subcommand: parsed.subcommand },
						{ status: "paused", message: HUMAN_TAKEOVER_PAUSED_MESSAGE },
					),
				};
			}

			const normalizedCwd = params.cwd?.trim() || undefined;
			const nodeHome = resolvePikaNodeHome(process.env, host);
			let cdpEnv: NodeJS.ProcessEnv | undefined;
			if (nodeHome && parsed.subcommand !== "close") {
				let cdpPort = cdpPortsBySession.get(targetSession);
				if (cdpPort === undefined) {
					cdpPort = await allocateLoopbackCdpPort(targetSession);
					cdpPortsBySession.set(targetSession, cdpPort);
				}
				cdpEnv = { AGENT_BROWSER_CDP_HOST: "127.0.0.1", AGENT_BROWSER_CDP_PORT: String(cdpPort) };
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
				cwd: normalizedCwd ? path.resolve(ctx.cwd, normalizedCwd) : ctx.cwd,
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

			const content: Array<
				{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
			> = [{ type: "text", text: renderAgentBrowserResult(result) }];
			if (result.image) {
				content.push({ type: "image", data: result.image.data, mimeType: result.image.mimeType });
			}
			const { image, ...rest } = result;
			const details: AgentBrowserToolDetails = image ? { ...rest, image: toBrowserImageDetails(image) } : rest;
			return { content, details };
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
			const subcommand = ((trimmed ? trimmed.split(/\s+/) : [])[0] ?? "status").toLowerCase();

			if (!trimmed || subcommand === "status") {
				const active = [...(activeByPiKey.get(piKey) ?? [])];
				ctx.ui.notify(
					active.length === 0
						? `Agent Browser: idle (default session: ${piKey}, active sessions: none)`
						: `Agent Browser: active (${active.join(", ")}; default session: ${piKey})`,
					"info",
				);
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
				const result = await runAgentBrowser({ argv: ["doctor"], session: piKey, cwd: ctx.cwd, timeoutMs: 30_000 });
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
	};
	return factory;
}

export default function agentBrowserExtension(pi: ExtensionAPI): void {
	createModule()(pi);
}
