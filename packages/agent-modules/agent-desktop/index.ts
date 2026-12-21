import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants, copyFileSync, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	createAgentHostContext,
	resolveHostNodeHome,
	type AgentHostContext,
	type ChildSessionHook,
} from "../host-context.ts";

export const AGENT_DESKTOP_STATUS_KEY = "agent-desktop";
export const HUMAN_TAKEOVER_PAUSED_MESSAGE =
	"Paused: owner holds live takeover in Workspace; ask them to click Hand Back to Agent when finished";

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const EXIT_STDIO_GRACE_MS = 100;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 50 * 1024;
export const MAX_RESULT_LINES = 2000;
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

export const INSTALL_HINT =
	"agent-desktop binary is unavailable. Run pnpm install in the workspace or set AGENT_DESKTOP_BIN.";

export const PHYSICAL_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"double-click", "triple-click", "hover", "drag",
	"mouse-move", "mouse-click", "mouse-down", "mouse-up", "mouse-wheel",
	"key-down", "key-up",
]);

export const META_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"status", "permissions", "version", "skills", "help", "--help", "-h", "--version", "-V",
]);

export type { ChildSessionHook };

export type AgentDesktopRunStatus =
	| "success"
	| "truncated"
	| "timeout"
	| "cancelled"
	| "unavailable"
	| "paused"
	| "error";

export interface AgentDesktopImage {
	data: string;
	mimeType: string;
	path: string;
}

export interface AgentDesktopImageDetails {
	mimeType: string;
	path: string;
	bytes: number;
	width?: number;
	height?: number;
}

export type AgentDesktopToolDetails = Omit<AgentDesktopRunResult, "image"> & {
	image?: AgentDesktopImageDetails;
};

export interface AgentDesktopRunResult {
	ok: boolean;
	status: AgentDesktopRunStatus;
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
	headed: boolean;
	subcommand?: string;
	message?: string;
	image?: AgentDesktopImage;
}

export interface RunAgentDesktopOptions {
	argv: readonly string[];
	headed?: boolean;
	stdin?: string;
	cwd?: string;
	session?: string;
	timeoutMs?: number;
	binary?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	maxScreenshotBytes?: number;
}

export interface ParsedAgentDesktopArgv {
	explicitSession?: string;
	hasHeadedFlag: boolean;
	hasStdinFlag: boolean;
	subcommand?: string;
	sessionAction?: string;
	sessionTargetId?: string;
	screenshotPath?: string;
}

export interface ResolvedBundledAgentDesktop {
	binary: string;
	macosHelperPath?: string;
}

export interface DesktopLeaseEntry {
	active?: boolean;
	expiresAt?: number | string;
}

interface AgentDesktopPlatformEntry {
	target: string;
	binaryName: string;
	entries: string[];
	released: boolean;
}

interface AgentDesktopPlatformModule {
	MACOS_HELPER_NAME: string;
	resolve(osPlatform: string, osArch: string): AgentDesktopPlatformEntry | undefined;
	helperNames(entry: AgentDesktopPlatformEntry): string[];
}

const GLOBAL_VALUE_FLAGS = new Set([
	"--session", "--agent-id", "--trace", "--wait-for", "-w", "--wait-for-gone", "--wait-timeout", "--screenshot",
]);
const SCREENSHOT_VALUE_FLAGS = new Set(["--app", "--window-id", "--screen", "--format", "--quality"]);
const HELP_OR_VERSION_SUBCOMMANDS = new Set(["--help", "-h", "--version", "-V"]);
const IMAGE_MIME_TYPES: Record<string, string> = {
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};
const USAGE_MESSAGE = "Usage: /agent-desktop [status | close | permissions [--guide|--request] | doctor]";

function normalizeOptionalString(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length === 0 || trimmed.toLowerCase() === "none" ? undefined : trimmed;
}

function normalizeOptionalCwd(value: string | undefined): string | undefined {
	const normalized = normalizeOptionalString(value);
	return normalized ? normalizeOptionalString(normalized.replace(/^@/, "")) : undefined;
}

const normalizeOptionalStdin = (value: string | undefined): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined;

function clampTimeoutMs(value: number): number | undefined {
	if (!Number.isFinite(value) || value <= 0) return undefined;
	return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(value)));
}

const normalizeTimeoutMs = (value: number | undefined): number =>
	typeof value === "number" ? (clampTimeoutMs(value) ?? DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;

const normalizeArgv = (argv: readonly unknown[] | undefined): string[] =>
	Array.isArray(argv) ? argv.filter((a): a is string => typeof a === "string" && a.trim().length > 0) : [];

export function deriveDesktopSessionId(ctx?: {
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

export function parseAgentDesktopArgv(argv: readonly string[]): ParsedAgentDesktopArgv {
	let explicitSession: string | undefined;
	let hasHeadedFlag = false;
	let hasStdinFlag = false;
	let subcommand: string | undefined;
	let sessionAction: string | undefined;
	let sessionTargetId: string | undefined;
	let screenshotPath: string | undefined;
	let endOfFlags = false;
	let isHelp = false;

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (typeof token !== "string" || token.trim().length === 0) continue;

		if (!endOfFlags) {
			if (token === "--") {
				endOfFlags = true;
				continue;
			}
			if (token === "--headed" || token.startsWith("--headed=")) {
				hasHeadedFlag = true;
				continue;
			}
			if (token === "--stdin" || token === "--stdin=true") {
				hasStdinFlag = true;
				continue;
			}
			if (token === "--session" || token.startsWith("--session=")) {
				const rawVal = token === "--session" ? argv[++i] : token.slice("--session=".length);
				explicitSession = normalizeOptionalString(rawVal) ?? explicitSession;
				continue;
			}
			if (GLOBAL_VALUE_FLAGS.has(token) || (subcommand === "screenshot" && SCREENSHOT_VALUE_FLAGS.has(token))) {
				i++;
				continue;
			}
			if (token === "--help" || token === "-h") {
				isHelp = true;
				subcommand = token;
				sessionAction = sessionTargetId = screenshotPath = undefined;
				continue;
			}
			if (subcommand === undefined && (token === "--version" || token === "-V")) {
				subcommand = token;
				continue;
			}
			if (token.startsWith("-")) continue;
		}

		if (isHelp) continue;
		if (subcommand === undefined) {
			subcommand = token;
		} else if (subcommand === "session") {
			if (sessionAction === undefined) sessionAction = token;
			else if (sessionAction === "end" && sessionTargetId === undefined) sessionTargetId = token;
		} else if (subcommand === "screenshot" && screenshotPath === undefined) {
			screenshotPath = token;
		}
	}

	return { explicitSession, hasHeadedFlag, hasStdinFlag, subcommand, sessionAction, sessionTargetId, screenshotPath };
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

function extractStdoutImageDimensions(stdout: string): { width: number; height: number } | undefined {
	const record = parseJsonObject(stdout);
	const data = record?.data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const { width, height } = data as { width?: unknown; height?: unknown };
	return typeof width === "number" && Number.isInteger(width) && width > 0 && typeof height === "number" && Number.isInteger(height) && height > 0
		? { width, height }
		: undefined;
}

function toDesktopImageDetails(image: AgentDesktopImage, stdout: string): AgentDesktopImageDetails {
	const dims =
		(image.mimeType === "image/png" ? extractPngDimensionsFromBase64(image.data) : undefined) ??
		extractStdoutImageDimensions(stdout);
	return {
		mimeType: image.mimeType,
		path: image.path,
		bytes: Buffer.byteLength(image.data, "base64"),
		...(dims ? { width: dims.width, height: dims.height } : {}),
	};
}

export function formatDesktopStatus(activeSessions: ReadonlySet<string>): string | undefined {
	if (activeSessions.size === 0) return undefined;
	const [first, ...rest] = activeSessions;
	return rest.length === 0 ? `desktop: ${first}` : `desktop: ${first} (+${rest.length})`;
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function inspectJsonEnvelopeFailure(rawStdout: string): { failed: boolean; errorMessage?: string } {
	const record = parseJsonObject(rawStdout);
	if (record?.ok !== false) return { failed: false };
	const errField = record.error;
	const candidates = [
		typeof errField === "string" ? errField : undefined,
		errField && typeof errField === "object" ? (errField as Record<string, unknown>).message : undefined,
		record.message,
	];
	const errorMessage = candidates.find((c): c is string => typeof c === "string" && c.trim().length > 0)?.trim();
	return { failed: true, errorMessage };
}

function extractStartedSessionId(stdout: string): string | undefined {
	const record = parseJsonObject(stdout);
	if (!record) return undefined;
	const data = record.data;
	const nestedId =
		data && typeof data === "object" && !Array.isArray(data)
			? (data as Record<string, unknown>).session_id
			: undefined;
	return (
		normalizeOptionalString(typeof nestedId === "string" ? nestedId : undefined) ??
		normalizeOptionalString(typeof record.session_id === "string" ? record.session_id : undefined)
	);
}

function ensurePosixExecutable(targetPath: string): void {
	try {
		accessSync(targetPath, constants.X_OK);
	} catch {
		try {
			chmodSync(targetPath, 0o755);
		} catch {
			// Ignore on read-only filesystems.
		}
	}
}

export function resolveBundledAgentDesktop(
	osPlatform: NodeJS.Platform = os.platform(),
	osArch: string = os.arch(),
): ResolvedBundledAgentDesktop | undefined {
	let pkgPath: string;
	let platformMod: AgentDesktopPlatformModule;
	try {
		const req = createRequire(import.meta.url);
		pkgPath = req.resolve("agent-desktop/package.json");
		platformMod = req("agent-desktop/lib/platform") as AgentDesktopPlatformModule;
	} catch {
		return undefined;
	}

	const entry = platformMod.resolve(osPlatform, osArch);
	if (!entry?.released) return undefined;

	const binDir = path.join(path.dirname(pkgPath), "bin");
	const binaryPath = path.join(binDir, entry.binaryName);
	if (!existsSync(binaryPath)) return undefined;

	const isPosix = osPlatform !== "win32";
	if (isPosix) ensurePosixExecutable(binaryPath);

	let macosHelperPath: string | undefined;
	const [helperName] = platformMod.helperNames(entry);
	if (helperName) {
		const installedHelper = path.join(binDir, helperName);
		const bundledHelper = path.join(binDir, `${helperName}-${osPlatform}-${osArch}`);
		if (isPosix) {
			for (const candidate of [installedHelper, bundledHelper]) {
				if (existsSync(candidate)) ensurePosixExecutable(candidate);
			}
		}
		if (!existsSync(installedHelper) && existsSync(bundledHelper)) {
			try {
				copyFileSync(bundledHelper, installedHelper);
				if (isPosix) chmodSync(installedHelper, 0o755);
			} catch {
				// Ignore on read-only filesystems.
			}
		}
		if (osPlatform === "darwin" && helperName === platformMod.MACOS_HELPER_NAME) {
			macosHelperPath = existsSync(installedHelper)
				? installedHelper
				: existsSync(bundledHelper)
					? bundledHelper
					: undefined;
		}
	}

	return { binary: binaryPath, ...(macosHelperPath ? { macosHelperPath } : {}) };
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

const resolvePikaNodeHome = (env: NodeJS.ProcessEnv = process.env, host?: AgentHostContext): string | undefined =>
	resolveHostNodeHome(host) || env.PIKA_NODE_HOME?.trim() || undefined;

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

function isDesktopLeaseValueActive(value: unknown, nowMs: number): boolean {
	if (value === true) return true;
	if (!value || typeof value !== "object") return false;
	const record = value as DesktopLeaseEntry;
	if (record.active === false) return false;
	const expiresAt = parseLeaseExpiryMs(record.expiresAt);
	if (expiresAt !== undefined && expiresAt <= nowMs) return false;
	return record.active === true || expiresAt !== undefined;
}

export async function isHumanDesktopLeaseActive(
	options: { host?: AgentHostContext; nodeHome?: string; nowMs?: number } = {},
): Promise<boolean> {
	const nowMs = options.nowMs ?? Date.now();
	const globalLease = options.host?.desktopHumanLease;
	if (typeof globalLease === "function") {
		try {
			if (isDesktopLeaseValueActive((globalLease as () => unknown)(), nowMs)) return true;
		} catch {
			// Ignore malformed hook errors.
		}
	} else if (isDesktopLeaseValueActive(globalLease, nowMs)) {
		return true;
	}

	const nodeHome = options.nodeHome ?? resolvePikaNodeHome(process.env, options.host);
	if (!nodeHome) return false;
	try {
		const raw = await readFile(path.join(nodeHome, "run", "leases", "desktop.json"), "utf8");
		return isDesktopLeaseValueActive(JSON.parse(raw) as unknown, nowMs);
	} catch {
		return false;
	}
}

function makeDesktopRunResult(
	base: Pick<AgentDesktopRunResult, "binary" | "cwd" | "argv" | "session" | "headed" | "subcommand">,
	overrides: Partial<AgentDesktopRunResult> & { status: AgentDesktopRunStatus },
): AgentDesktopRunResult {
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
		headed: base.headed,
		...(base.subcommand !== undefined ? { subcommand: base.subcommand } : {}),
		...overrides,
	};
}

export async function runAgentDesktop(options: RunAgentDesktopOptions): Promise<AgentDesktopRunResult> {
	const explicitBinary =
		normalizeOptionalString(options.binary) ?? normalizeOptionalString(process.env.AGENT_DESKTOP_BIN);
	const bundled = explicitBinary === undefined ? resolveBundledAgentDesktop() : undefined;
	const binary = explicitBinary ?? bundled?.binary ?? "agent-desktop";
	const cwd = path.resolve(normalizeOptionalCwd(options.cwd) ?? ".");
	const headed = Boolean(options.headed);
	const cleanedArgv = normalizeArgv(options.argv);
	const parsed = cleanedArgv.length > 0 ? parseAgentDesktopArgv(cleanedArgv) : undefined;
	const session =
		parsed?.explicitSession ??
		normalizeOptionalString(options.session) ??
		normalizeOptionalString(options.env?.AGENT_DESKTOP_SESSION) ??
		"pi-default";

	const base = { binary, cwd, argv: cleanedArgv, session, headed, subcommand: parsed?.subcommand };
	const makeResult = (overrides: Partial<AgentDesktopRunResult> & { status: AgentDesktopRunStatus }) =>
		makeDesktopRunResult(base, overrides);
	const failWith = (status: AgentDesktopRunStatus, message: string) =>
		makeResult({ status, stderr: message, message });

	if (!parsed) return failWith("error", "argv must be a non-empty array of non-empty strings.");
	if (parsed.hasHeadedFlag) {
		return failWith("error", "Pass headed: true instead of --headed in argv so physical cursor/keyboard delivery is explicit.");
	}
	if (parsed.subcommand && PHYSICAL_SUBCOMMANDS.has(parsed.subcommand) && !headed) {
		return failWith("error", `"${parsed.subcommand}" moves the real cursor/keyboard; set headed: true when physical input is required.`);
	}

	let tempDir: string | undefined;
	let tempScreenshotPath: string | undefined;

	try {
		const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
		let reason: "timeout" | "cancelled" | undefined;
		if (options.signal?.aborted) {
			return makeResult({ status: "cancelled", message: "agent-desktop invocation was cancelled before spawn." });
		}

		const isHelpOrVersion =
			parsed.subcommand !== undefined && HELP_OR_VERSION_SUBCOMMANDS.has(parsed.subcommand);

		let finalArgv = headed && !isHelpOrVersion ? ["--headed", ...cleanedArgv] : [...cleanedArgv];
		if (parsed.subcommand === "screenshot" && !parsed.screenshotPath) {
			tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-agent-desktop-shot-"));
			tempScreenshotPath = path.join(tempDir, "screenshot.png");
			finalArgv = [...finalArgv, tempScreenshotPath];
		}

		const stdoutCapture = new BoundedOutput(MAX_CAPTURE_BYTES);
		const stderrCapture = new BoundedOutput(MAX_CAPTURE_BYTES);
		const normalizedStdin = normalizeOptionalStdin(options.stdin);
		const usePipeStdin = normalizedStdin !== undefined || (parsed.hasStdinFlag && !isHelpOrVersion);

		const spawnEnv: NodeJS.ProcessEnv = { ...process.env, ...options.env, AGENT_DESKTOP_SESSION: session };
		if (
			bundled?.macosHelperPath &&
			!options.env?.AGENT_DESKTOP_MACOS_HELPER_PATH?.trim() &&
			!process.env.AGENT_DESKTOP_MACOS_HELPER_PATH?.trim()
		) {
			spawnEnv.AGENT_DESKTOP_MACOS_HELPER_PATH = bundled.macosHelperPath;
		}

		const handleSpawnError = async (err: NodeJS.ErrnoException): Promise<AgentDesktopRunResult> => {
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
				stdio: [usePipeStdin ? "pipe" : "ignore", "pipe", "pipe"],
				env: spawnEnv,
			});
		} catch (err) {
			return await handleSpawnError(err as NodeJS.ErrnoException);
		}

		if (usePipeStdin && child.stdin) {
			child.stdin.on("error", () => {});
			child.stdin.end(normalizedStdin ?? "", "utf8");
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
			// `close` waits for stdout and stderr, which a background helper may hold open after exit.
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
		child.stdin?.destroy();
		child.stdout?.destroy();
		child.stderr?.destroy();

		if (spawnError) return await handleSpawnError(spawnError);

		const rawStdout = stdoutCapture.text();
		const stdout = truncateText(rawStdout, MAX_RESULT_BYTES, MAX_RESULT_LINES);
		const stderr = truncateText(stderrCapture.text(), MAX_RESULT_BYTES, MAX_RESULT_LINES);
		const stdoutTruncated = stdoutCapture.truncated || stdout.truncated;
		const stderrTruncated = stderrCapture.truncated || stderr.truncated;

		if (reason) {
			const message =
				reason === "timeout"
					? `agent-desktop timed out after ${timeoutMs} ms.`
					: "agent-desktop invocation was cancelled.";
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

		const envelope = inspectJsonEnvelopeFailure(rawStdout);
		const ok = exit.code === 0 && !envelope.failed;

		const maxScreenshotBytes = options.maxScreenshotBytes ?? MAX_SCREENSHOT_BYTES;
		let image: AgentDesktopImage | undefined;
		let imageOmittedReason: string | undefined;
		if (parsed.subcommand === "screenshot" && ok) {
			const candidatePaths: string[] = [];
			if (tempScreenshotPath) {
				candidatePaths.push(tempScreenshotPath);
			} else if (parsed.screenshotPath) {
				const stripped = parsed.screenshotPath.replace(/^@/, "");
				candidatePaths.push(path.resolve(cwd, stripped));
				if (stripped !== parsed.screenshotPath) candidatePaths.push(path.resolve(cwd, parsed.screenshotPath));
			}
			for (const targetShotPath of candidatePaths) {
				try {
					const st = await stat(targetShotPath);
					if (st.isFile() && st.size > 0) {
						if (st.size > maxScreenshotBytes) {
							imageOmittedReason = `Inline screenshot omitted: file size (${st.size} bytes) exceeds ${maxScreenshotBytes}-byte limit.`;
						} else {
							image = {
								data: (await readFile(targetShotPath)).toString("base64"),
								mimeType: detectImageMimeType(targetShotPath),
								path: targetShotPath,
							};
						}
						break;
					}
				} catch {
					// If the command did not write this path, check next candidate or proceed with text only.
				}
			}
		}

		const status: AgentDesktopRunStatus = ok
			? stdoutTruncated || stderrTruncated
				? "truncated"
				: "success"
			: "error";
		const baseMessage = ok
			? status === "truncated"
				? `Output exceeded ${MAX_RESULT_LINES} lines or ${Math.round(MAX_RESULT_BYTES / 1024)} KiB and was truncated.`
				: undefined
			: (envelope.errorMessage ??
				(exit.signal
					? `agent-desktop terminated by signal ${exit.signal}.`
					: `agent-desktop exited with code ${exit.code ?? "null"}.`));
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

function renderAgentDesktopResult(result: AgentDesktopRunResult): string {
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
				: `agent-desktop ${result.argv.join(" ")} completed (session: ${result.session}, exit: ${result.exitCode ?? 0}).`,
		);
	}
	return truncateText(parts.join("\n\n"), MAX_RESULT_BYTES, MAX_RESULT_LINES).text;
}

const AgentDesktopToolParameters = Type.Object({
	argv: Type.Array(Type.String(), {
		minItems: 1,
		maxItems: 64,
		description:
			"Direct agent-desktop CLI arguments, e.g. ['snapshot', '-i', '--app', 'Finder'], ['click', '@s8f3k2p9:e8'], ['type', '@s8f3k2p9:e3', 'hello'], ['screenshot'], or ['session', 'end'].",
	}),
	headed: Type.Optional(
		Type.Boolean({
			description:
				"Set true only when physical cursor/keyboard delivery is required (e.g. hover, drag, double-click, mouse-*, key-*). Defaults to false (headless accessibility actions).",
		}),
	),
	stdin: Type.Optional(
		Type.String({
			description:
				"Optional UTF-8 text piped to agent-desktop stdin (for example with ['type', '@ref', '--stdin'] or ['clipboard-set', '--stdin']).",
		}),
	),
	session: Type.Optional(
		Type.String({
			maxLength: 64,
			description: "Optional desktop session ID override; defaults to an isolated session per Pi session.",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Optional working directory (defaults to session cwd).",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: 600_000,
			description: `Wall-clock timeout in ms (default ${DEFAULT_TIMEOUT_MS}).`,
		}),
	),
});

type AgentDesktopToolInput = Static<typeof AgentDesktopToolParameters>;

function prepareAgentDesktopToolArguments(raw: unknown): AgentDesktopToolInput {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw as AgentDesktopToolInput;
	const next: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
	const normalizeField = <T>(key: string, value: T | undefined) => {
		if (value === undefined) delete next[key];
		else next[key] = value;
	};
	if (typeof next.session === "string") normalizeField("session", normalizeOptionalString(next.session));
	if (typeof next.cwd === "string") normalizeField("cwd", normalizeOptionalCwd(next.cwd));
	if (typeof next.stdin === "string") normalizeField("stdin", normalizeOptionalStdin(next.stdin));
	if (typeof next.timeoutMs === "number") normalizeField("timeoutMs", clampTimeoutMs(next.timeoutMs));
	if (Array.isArray(next.argv)) {
		const filtered = normalizeArgv(next.argv);
		if (filtered.length > 0) next.argv = filtered;
	}
	return next as AgentDesktopToolInput;
}

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	const boundApis = host.getOrCreateState("agent-desktop.bound", () => new WeakSet<ExtensionAPI>());
	const factory: ExtensionFactory = function agentDesktopExtension(pi: ExtensionAPI): void {
		if (boundApis.has(pi)) return;
		boundApis.add(pi);

		const hook: ChildSessionHook = { name: "agent-desktop", extensionFactory: factory };
		host.childSessionHooks.sync("agent-desktop", hook, true);

		const activeByPiKey = new Map<string, Set<string>>();
		let lastCtx: ExtensionContext | undefined;
		let lastPiKey: string | undefined;

	function getActiveSet(piKey: string): Set<string> {
		let set = activeByPiKey.get(piKey);
		if (!set) activeByPiKey.set(piKey, (set = new Set<string>()));
		return set;
	}

	function setUiStatus(ctx: ExtensionContext | undefined, piKey: string): void {
		const activeSet = activeByPiKey.get(piKey);
		try {
			(ctx ?? lastCtx)?.ui?.setStatus?.(AGENT_DESKTOP_STATUS_KEY, activeSet ? formatDesktopStatus(activeSet) : undefined);
		} catch {
			// Ignore UI errors in non-UI contexts.
		}
	}

	async function closeTrackedDesktopSessions(
		ctx?: ExtensionContext,
		explicitTargets?: readonly string[],
	): Promise<string[]> {
		const targetCtx = ctx ?? lastCtx;
		const piKey = targetCtx ? deriveDesktopSessionId(targetCtx) : (lastPiKey ?? "pi-default");
		const sessionsToClose = new Set<string>(explicitTargets ?? []);

		for (const key of new Set([piKey, ...(lastPiKey ? [lastPiKey] : [])])) {
			const set = activeByPiKey.get(key);
			if (!set) continue;
			for (const s of set) sessionsToClose.add(s);
			set.clear();
			activeByPiKey.delete(key);
		}

		try {
			targetCtx?.ui?.setStatus?.(AGENT_DESKTOP_STATUS_KEY, undefined);
		} catch {
			// Ignore UI errors in non-UI contexts.
		}

		const closed = [...sessionsToClose];
		if (closed.length > 0) {
			const runCwd = targetCtx?.cwd ?? lastCtx?.cwd ?? os.tmpdir();
			await Promise.all(
				closed.map((s) =>
					runAgentDesktop({
						argv: ["--session", s, "session", "end"],
						session: s,
						cwd: runCwd,
						timeoutMs: 15_000,
					}).catch(() => undefined),
				),
			);
		}
		return closed;
	}

	pi.on("session_start", async (_event, ctx) => {
		host.childSessionHooks.sync("agent-desktop", hook, true);
		const nextPiKey = deriveDesktopSessionId(ctx);
		if (lastPiKey && lastPiKey !== nextPiKey && (activeByPiKey.get(lastPiKey)?.size ?? 0) > 0) {
			await closeTrackedDesktopSessions(ctx);
		}
		lastCtx = ctx;
		lastPiKey = nextPiKey;
		setUiStatus(ctx, nextPiKey);
	});

	pi.on("session_before_switch", async (_event, ctx) => {
		await closeTrackedDesktopSessions(ctx);
		return undefined;
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		await closeTrackedDesktopSessions(ctx);
		host.childSessionHooks.sync("agent-desktop", hook, false);
	});

	pi.registerTool({
		name: "agent_desktop",
		label: "Agent Desktop",
		description:
			"Run the agent-desktop CLI directly (no shell) to drive native desktop applications headlessly via OS accessibility trees: inspect compact accessibility-tree snapshots with @snapshot:eN element refs, click/type/interact with controls without moving the real cursor, capture inline screenshot images, and manage isolated desktop sessions. Physical cursor/keyboard subcommands require headed: true.",
		promptSnippet:
			"Drive native desktop apps headlessly via OS accessibility trees with agent-desktop CLI (snapshot, click/type @ref, inline screenshot).",
		parameters: AgentDesktopToolParameters,
		prepareArguments: prepareAgentDesktopToolArguments,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			lastCtx = ctx;
			const piKey = deriveDesktopSessionId(ctx);
			lastPiKey = piKey;

			const cleanedArgv = normalizeArgv(params.argv);
			const parsed = parseAgentDesktopArgv(cleanedArgv);
			const targetSession = parsed.explicitSession ?? normalizeOptionalString(params.session) ?? piKey;

			// RFC-005 full-surface Human Input Lease check (both headed: true AND headed: false, observation AND mutation).
			if (await isHumanDesktopLeaseActive({ host })) {
				return {
					content: [{ type: "text", text: HUMAN_TAKEOVER_PAUSED_MESSAGE }],
					details: makeDesktopRunResult(
						{
							binary: "agent-desktop",
							cwd: ctx.cwd,
							argv: cleanedArgv,
							session: targetSession,
							headed: Boolean(params.headed),
							subcommand: parsed.subcommand,
						},
						{ status: "paused", message: HUMAN_TAKEOVER_PAUSED_MESSAGE },
					),
				};
			}

			const normalizedCwd = normalizeOptionalCwd(params.cwd);
			const result = await runAgentDesktop({
				argv: cleanedArgv,
				headed: params.headed,
				stdin: normalizeOptionalStdin(params.stdin),
				session: targetSession,
				cwd: normalizedCwd ? path.resolve(ctx.cwd, normalizedCwd) : ctx.cwd,
				timeoutMs: params.timeoutMs,
				signal,
			});

			if (parsed.subcommand === "session") {
				if (parsed.sessionAction === "end") {
					const activeSet = activeByPiKey.get(piKey);
					if (activeSet) {
						activeSet.delete(normalizeOptionalString(parsed.sessionTargetId) ?? result.session);
						if (activeSet.size === 0) activeByPiKey.delete(piKey);
					}
					setUiStatus(ctx, piKey);
				} else if (parsed.sessionAction === "start" && result.ok) {
					getActiveSet(piKey).add(extractStartedSessionId(result.stdout) ?? result.session);
					setUiStatus(ctx, piKey);
				}
			} else if (result.ok && parsed.subcommand && !META_SUBCOMMANDS.has(parsed.subcommand)) {
				getActiveSet(piKey).add(result.session);
				setUiStatus(ctx, piKey);
			}

			const content: Array<
				{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
			> = [{ type: "text", text: renderAgentDesktopResult(result) }];
			if (result.image) {
				content.push({ type: "image", data: result.image.data, mimeType: result.image.mimeType });
			}
			const { image, ...rest } = result;
			const details: AgentDesktopToolDetails = image
				? { ...rest, image: toDesktopImageDetails(image, result.stdout) }
				: rest;
			return { content, details };
		},
	});

	async function runDiagnosticCommand(
		ctx: ExtensionContext,
		piKey: string,
		argv: readonly [string, ...string[]],
	): Promise<void> {
		const result = await runAgentDesktop({ argv, session: piKey, cwd: ctx.cwd, timeoutMs: 30_000 });
		if (result.status === "unavailable") {
			ctx.ui.notify(result.message ?? INSTALL_HINT, "warning");
			return;
		}
		const output =
			[result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") ||
			`agent-desktop ${argv[0]} exited with code ${result.exitCode ?? 0}`;
		ctx.ui.notify(output, result.ok ? "info" : "warning");
	}

	pi.registerCommand("agent-desktop", {
		description:
			"Inspect or control the session's agent-desktop state: /agent-desktop [status | close | permissions [--guide|--request] | doctor]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", {
				command: "agent-desktop",
				kind: "extension",
				extension: "agent-desktop",
			});
			lastCtx = ctx;
			const piKey = deriveDesktopSessionId(ctx);
			lastPiKey = piKey;

			const trimmed = args.trim();
			const tokens = trimmed ? trimmed.split(/\s+/) : [];
			const subcommand = (tokens[0] ?? "status").toLowerCase();

			if (!trimmed || (subcommand === "status" && tokens.length === 1)) {
				const active = [...(activeByPiKey.get(piKey) ?? [])];
				ctx.ui.notify(
					active.length === 0
						? `Agent Desktop: idle (default session: ${piKey}, active sessions: none)`
						: `Agent Desktop: active (${active.join(", ")}; default session: ${piKey})`,
					"info",
				);
				return;
			}
			if (subcommand === "close" && tokens.length === 1) {
				const active = [...(activeByPiKey.get(piKey) ?? [])];
				const targets = active.length > 0 ? active : [piKey];
				await closeTrackedDesktopSessions(ctx, targets);
				ctx.ui.notify(`Closed agent-desktop session(s): ${targets.join(", ")}`, "info");
				return;
			}
			if (subcommand === "doctor" && tokens.length === 1) {
				await runDiagnosticCommand(ctx, piKey, ["status"]);
				return;
			}
			if (subcommand === "permissions") {
				const extra = tokens.slice(1);
				if (extra.length <= 1 && (extra.length === 0 || extra[0] === "--guide" || extra[0] === "--request")) {
					await runDiagnosticCommand(ctx, piKey, ["permissions", ...extra]);
					return;
				}
			}
			ctx.ui.notify(USAGE_MESSAGE, "warning");
		},
	});
	};
	return factory;
}

export default function agentDesktopExtension(pi: ExtensionAPI): void {
	createModule()(pi);
}
