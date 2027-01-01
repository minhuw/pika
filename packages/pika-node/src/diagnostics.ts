/**
 * `node.diagnostics` (RFC-006 §3.3):
 * Reports host/daemon/worker health and `statfs` disk usage, with optional
 * secret-redacted, `<= 64 KiB` (`<= 100` lines) log tails strictly over E2E `NodeSocket`.
 */
import { execFile } from "node:child_process";
import { open, readFile, statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import { resolve } from "node:path";
import {
	type ClientRole,
	LIMITS,
	type NodeDiagnosticsResult,
	type NodeDiskUsage,
	type NodeWorkerDiagnostic,
	redactPairLinks,
} from "@pika/protocol/protocol";
import { type Paths, VERSION } from "./paths.ts";
import type { LingerStatus } from "./service.ts";

export const MAX_DIAGNOSTICS_LOG_BYTES = LIMITS.maxDiagnosticsLogBytes;
export const MAX_DIAGNOSTICS_LOG_LINES = 100;

const REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bpkt_[A-Za-z0-9_-]+(?:\.[0-9a-fA-F]{64})?/g, "[REDACTED]"],
	[/\bpkn_[A-Za-z0-9_-]+/g, "[REDACTED]"],
	[/\bpko_[A-Za-z0-9_-]+/g, "[REDACTED]"],
	[/\bpkp_[A-Za-z0-9_-]+/g, "[REDACTED]"],
	[/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
	[/\bsk-ant-[A-Za-z0-9_-]{12,}/g, "[REDACTED]"],
	[/\bsk-[A-Za-z0-9_-]{12,}/g, "[REDACTED]"],
	[/\bAIza[A-Za-z0-9_-]{20,}/g, "[REDACTED]"],
	[/\bghp_[A-Za-z0-9]{20,}/g, "[REDACTED]"],
	[/\bxox[baprs]-[A-Za-z0-9-]+/g, "[REDACTED]"],
	[/(\b(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',}]{8,}/gi, "$1[REDACTED]"],
];

/**
 * Scrubs node/owner/join credentials, Bearer tokens, and common API keys/secrets with `[REDACTED]`.
 */
export function redactSecrets(text: string): string {
	let out = redactPairLinks(text);
	for (const [pattern, replacement] of REDACT_RULES) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

/**
 * Keeps at most the last `maxLines` lines and caps the UTF-8 byte length to `<= maxBytes`
 * without splitting multi-byte UTF-8 sequences.
 */
export function tailAndCapLog(
	text: string,
	maxLines = MAX_DIAGNOSTICS_LOG_LINES,
	maxBytes = MAX_DIAGNOSTICS_LOG_BYTES,
): { text: string; truncated: boolean; byteLength: number } {
	if (text.length === 0) {
		return { text: "", truncated: false, byteLength: 0 };
	}
	if (maxLines <= 0 || maxBytes <= 0) {
		return { text: "", truncated: true, byteLength: 0 };
	}

	const hadTrailingNewline = text.endsWith("\n");
	const body = hadTrailingNewline ? text.slice(0, -1) : text;
	const allLines = body.length === 0 ? [] : body.split("\n");

	let truncated = false;
	let selectedLines = allLines;
	if (allLines.length > maxLines) {
		selectedLines = allLines.slice(-maxLines);
		truncated = true;
	}

	let out = selectedLines.join("\n");
	if (hadTrailingNewline && out.length > 0) {
		out += "\n";
	}

	let buf = Buffer.from(out, "utf8");
	if (buf.length > maxBytes) {
		truncated = true;
		let start = buf.length - maxBytes;
		while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
			start++;
		}
		buf = buf.subarray(start);
		out = buf.toString("utf8");
	}

	return {
		text: out,
		truncated,
		byteLength: Buffer.byteLength(out, "utf8"),
	};
}

export interface DiagnosticsContext {
	sandbox?: () => Promise<import("@pika/protocol/protocol").NodeSandboxDiagnostic>;
	paths: Paths;
	startedAt: number;
	checkoutPaths: () => string[];
	workers: () => NodeWorkerDiagnostic[] | Promise<NodeWorkerDiagnostic[]>;
	activeProcessesCount: () => number;
	rttMs?: () => number | undefined;
	rtcStats?: () => { candidateType?: string; p2pBytes: number; turnBytes: number };
	coalescingStats?: () => { rawSdkDeltas: number; coalescedWsFrames: number };
	workerStderrTails?: () => Record<string, string>;
	lingerStatus?: () => LingerStatus;
}

const DEFAULT_RSS_SAMPLE_TIMEOUT_MS = 400;
const MAX_PS_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Samples live resident set size (RSS) in bytes for each requested PID.
 * Uses `/proc/<pid>/status` on Linux (falling back to `ps`) and `/bin/ps -eo pid=,rss=`
 * on macOS. Missing/exited PIDs are omitted safely; never throws.
 */
export async function sampleProcessRssBytes(
	pids: ReadonlySet<number>,
	timeoutMs = DEFAULT_RSS_SAMPLE_TIMEOUT_MS,
): Promise<Map<number, number>> {
	const result = new Map<number, number>();
	if (pids.size === 0) return result;
	const targets = new Set<number>();
	for (const pid of pids) {
		if (Number.isSafeInteger(pid) && pid > 0) targets.add(pid);
	}
	if (targets.size === 0) return result;

	if (process.platform === "linux") {
		const remaining = new Set<number>(targets);
		await Promise.all(
			[...targets].map(async (pid) => {
				try {
					const text = await readFile(`/proc/${pid}/status`, "utf8");
					const match = /^VmRSS:\s*(\d+)\s*kB/m.exec(text);
					if (match) {
						const kb = Number.parseInt(match[1]!, 10);
						if (Number.isFinite(kb) && kb > 0) {
							result.set(pid, kb * 1024);
							remaining.delete(pid);
						}
					}
				} catch {
					// Exited or inaccessible PID; fallback below handles any non-/proc environments.
				}
			}),
		);
		if (remaining.size === 0) return result;
		targets.clear();
		for (const pid of remaining) targets.add(pid);
	}

	if (process.platform !== "darwin" && process.platform !== "linux") return result;

	return await new Promise<Map<number, number>>((resolvePromise) => {
		const child = execFile(
			"/bin/ps",
			["-eo", "pid=,rss="],
			{ encoding: "utf8", timeout: Math.max(50, timeoutMs), maxBuffer: MAX_PS_OUTPUT_BYTES },
			(err, stdout) => {
				if (err || typeof stdout !== "string") {
					resolvePromise(result);
					return;
				}
				for (const line of stdout.split("\n")) {
					const m = /^\s*(\d+)\s+(\d+)/.exec(line);
					if (!m) continue;
					const pid = Number.parseInt(m[1]!, 10);
					if (!targets.has(pid)) continue;
					const kb = Number.parseInt(m[2]!, 10);
					if (Number.isFinite(kb) && kb > 0) {
						result.set(pid, kb * 1024);
					}
				}
				resolvePromise(result);
			},
		);
		child.unref?.();
	});
}

async function readDiskUsage(pathsToInspect: string[]): Promise<NodeDiskUsage[]> {
	const seen = new Set<string>();
	const disks: NodeDiskUsage[] = [];

	for (const rawPath of pathsToInspect) {
		if (!rawPath) continue;
		const normalized = resolve(rawPath);
		if (seen.has(normalized)) continue;
		seen.add(normalized);

		try {
			const stats = await statfs(normalized);
			const blockSize = Number(stats.bsize);
			const totalBytes = Number(stats.blocks) * blockSize;
			const freeBytes = Number(stats.bavail) * blockSize;
			const freePercent = totalBytes > 0 ? Math.round((freeBytes / totalBytes) * 10_000) / 100 : 0;
			disks.push({
				path: rawPath,
				freeBytes,
				totalBytes,
				freePercent,
				lowSpace: freePercent < 10,
			});
		} catch {
			// Skip missing or inaccessible paths so healthy diagnostics still succeed.
		}
	}

	return disks;
}

const MAX_DAEMON_LOG_READ_BYTES = Math.max(MAX_DIAGNOSTICS_LOG_BYTES * 4, 256 * 1024);

/**
 * Parses macOS `vm_stat` output into real available memory in bytes.
 *
 * macOS keeps file cache in inactive/purgeable pages, so `os.freemem()`
 * (pages free only) reports healthy Macs as nearly full. Real availability is
 * `(free + inactive + speculative + purgeable) * pageSize`, clamped to
 * `[0, totalBytes]`. Returns `undefined` on malformed output (missing header
 * or a required page counter) so callers fall back to `os.freemem()`.
 */
export function parseDarwinVmStat(stdout: string, totalBytes: number): number | undefined {
	if (!Number.isFinite(totalBytes) || totalBytes <= 0) return undefined;
	const pageSizeMatch = /\(page size of\s+(\d+)\s+bytes\)/.exec(stdout);
	if (!pageSizeMatch) return undefined;
	const pageSize = Number.parseInt(pageSizeMatch[1]!, 10);
	if (!Number.isFinite(pageSize) || pageSize <= 0) return undefined;
	const pages = (label: string): number | undefined => {
		const match = new RegExp(`^Pages ${label}:\\s+(\\d+)\\.?\\s*$`, "m").exec(stdout);
		if (!match) return undefined;
		const value = Number.parseInt(match[1]!, 10);
		return Number.isFinite(value) && value >= 0 ? value : undefined;
	};
	const free = pages("free");
	const inactive = pages("inactive");
	const speculative = pages("speculative");
	if (free === undefined || inactive === undefined || speculative === undefined) return undefined;
	const purgeable = pages("purgeable") ?? 0;
	const available = (free + inactive + speculative + purgeable) * pageSize;
	return Math.max(0, Math.min(totalBytes, available));
}

/**
 * Available host memory on darwin from `vm_stat`, falling back to `os.freemem()`
 * when `vm_stat` output is missing or malformed. Non-darwin always uses the fallback.
 */
export function resolveHostFreeMemBytes(args: {
	platform: string;
	vmStatStdout: string | null;
	totalBytes: number;
	fallbackFreeBytes: number;
}): number {
	const fallback = Number.isFinite(args.fallbackFreeBytes) && args.fallbackFreeBytes >= 0 ? args.fallbackFreeBytes : 0;
	if (args.platform !== "darwin" || !args.vmStatStdout) return fallback;
	return parseDarwinVmStat(args.vmStatStdout, args.totalBytes) ?? fallback;
}

const DARWIN_VM_STAT_TIMEOUT_MS = 400;
const MAX_VM_STAT_OUTPUT_BYTES = 64 * 1024;

async function readVmStatStdout(): Promise<string | null> {
	if (process.platform !== "darwin") return null;
	return await new Promise<string | null>((resolvePromise) => {
		const child = execFile(
			"/usr/bin/vm_stat",
			[],
			{ encoding: "utf8", timeout: DARWIN_VM_STAT_TIMEOUT_MS, maxBuffer: MAX_VM_STAT_OUTPUT_BYTES },
			(err, stdout) => resolvePromise(err || typeof stdout !== "string" ? null : stdout),
		);
		child.unref?.();
	});
}

async function readHostFreeMemBytes(totalBytes: number): Promise<number> {
	const fallback = freemem();
	if (process.platform !== "darwin") return fallback;
	const stdout = await readVmStatStdout();
	return resolveHostFreeMemBytes({ platform: process.platform, vmStatStdout: stdout, totalBytes, fallbackFreeBytes: fallback });
}

async function readLogTail(logPath: string, maxBytes: number): Promise<{ text: string; preTruncated: boolean }> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(logPath, "r");
		const info = await handle.stat();
		if (info.size <= 0) return { text: "", preTruncated: false };
		const readStart = Math.max(0, info.size - maxBytes);
		const toRead = info.size - readStart;
		const buf = Buffer.allocUnsafe(toRead);
		let offset = 0;
		while (offset < toRead) {
			const { bytesRead } = await handle.read(buf, offset, toRead - offset, readStart + offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		let slice = buf.subarray(0, offset);
		if (readStart > 0) {
			const nl = slice.indexOf(0x0a);
			if (nl >= 0) slice = slice.subarray(nl + 1);
		}
		return { text: slice.toString("utf8"), preTruncated: readStart > 0 };
	} catch {
		return { text: "", preTruncated: false };
	} finally {
		await handle?.close().catch(() => {});
	}
}

async function collectRedactedLogs(ctx: DiagnosticsContext): Promise<NonNullable<NodeDiagnosticsResult["logs"]>> {
	const tail = await readLogTail(ctx.paths.daemonLog, MAX_DAEMON_LOG_READ_BYTES);
	const rawDaemonLog = tail.text;

	const redactedDaemon = redactSecrets(rawDaemonLog);
	const rawWorkers = ctx.workerStderrTails?.() ?? {};
	const workerEntries: Array<[string, string]> = Object.entries(rawWorkers).map(([id, text]) => [id, redactSecrets(text)]);

	// First apply the per-stream 100-line cap and full 64 KiB cap individually.
	const initialDaemon = tailAndCapLog(redactedDaemon, MAX_DIAGNOSTICS_LOG_LINES, MAX_DIAGNOSTICS_LOG_BYTES);
	const initialWorkers = workerEntries.map(([id, text]) => ({
		id,
		result: tailAndCapLog(text, MAX_DIAGNOSTICS_LOG_LINES, MAX_DIAGNOSTICS_LOG_BYTES),
	}));

	let totalBytes = initialDaemon.byteLength + initialWorkers.reduce((sum, entry) => sum + entry.result.byteLength, 0);
	let truncated = tail.preTruncated || initialDaemon.truncated || initialWorkers.some((entry) => entry.result.truncated);

	let daemonText = initialDaemon.text;
	const workerStderr: Record<string, string> = {};

	if (totalBytes <= MAX_DIAGNOSTICS_LOG_BYTES) {
		for (const entry of initialWorkers) {
			workerStderr[entry.id] = entry.result.text;
		}
		return {
			daemonLog: daemonText,
			...(initialWorkers.length > 0 ? { workerStderr } : {}),
			truncated,
			byteLength: totalBytes,
		};
	}

	// Combined logs exceed 64 KiB: allocate fair byte budgets across daemonLog + worker stderr tails.
	truncated = true;
	const streamCount = 1 + initialWorkers.length;
	const baseShare = Math.floor(MAX_DIAGNOSTICS_LOG_BYTES / streamCount);

	// Give daemonLog up to half of the budget (or its actual size if smaller), freeing surplus for workers.
	const daemonTarget =
		initialWorkers.length === 0
			? MAX_DIAGNOSTICS_LOG_BYTES
			: Math.min(initialDaemon.byteLength, Math.max(baseShare, Math.floor(MAX_DIAGNOSTICS_LOG_BYTES / 2)));
	const cappedDaemon = tailAndCapLog(initialDaemon.text, MAX_DIAGNOSTICS_LOG_LINES, daemonTarget);
	daemonText = cappedDaemon.text;

	let remainingBudget = Math.max(0, MAX_DIAGNOSTICS_LOG_BYTES - cappedDaemon.byteLength);
	let remainingWorkers = initialWorkers.length;

	for (const entry of initialWorkers) {
		const share = remainingWorkers > 0 ? Math.floor(remainingBudget / remainingWorkers) : 0;
		const capped = tailAndCapLog(entry.result.text, MAX_DIAGNOSTICS_LOG_LINES, share);
		workerStderr[entry.id] = capped.text;
		remainingBudget = Math.max(0, remainingBudget - capped.byteLength);
		remainingWorkers--;
	}

	totalBytes =
		Buffer.byteLength(daemonText, "utf8") + Object.values(workerStderr).reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);

	return {
		daemonLog: daemonText,
		...(initialWorkers.length > 0 ? { workerStderr } : {}),
		truncated,
		byteLength: totalBytes,
	};
}

/**
 * Collects node diagnostics (`statfs` disk usage, runtime stats, workers, optional redacted logs).
 */
export async function collectDiagnostics(
	ctx: DiagnosticsContext,
	options: { includeLogs?: boolean; role?: ClientRole } = {},
): Promise<NodeDiagnosticsResult & { lingerStatus?: LingerStatus }> {

	const [disks, workers] = await Promise.all([
		readDiskUsage([ctx.paths.home, ...ctx.checkoutPaths()]),
		Promise.resolve().then(() => ctx.workers()),
	]);
	const rttMs = ctx.rttMs?.();
	const rtc = ctx.rtcStats?.();
	const coalescing = ctx.coalescingStats?.();
	const lingerStatus = ctx.lingerStatus?.();
	const cpuList = cpus();
	const cpuCount = cpuList.length > 0 ? cpuList.length : undefined;
	const cpuModel = cpuList[0]?.model?.trim() || undefined;
	const rawLoad = process.platform !== "win32" ? loadavg() : undefined;
	const loadAvg: [number, number, number] | undefined =
		rawLoad && rawLoad.length >= 3 && rawLoad.every((n) => Number.isFinite(n))
			? [Math.round(rawLoad[0]! * 100) / 100, Math.round(rawLoad[1]! * 100) / 100, Math.round(rawLoad[2]! * 100) / 100]
			: undefined;
	const hostTotalMemBytes = totalmem();
	const hostFreeMemBytes = await readHostFreeMemBytes(hostTotalMemBytes);
	const hostUptimeSec = Math.max(0, Math.floor(uptime()));

	const result: NodeDiagnosticsResult & { lingerStatus?: LingerStatus } = {
		os: process.platform,
		arch: process.arch,
		nodeVersion: process.version,
		daemonVersion: VERSION,
		uptimeMs: Math.max(0, Date.now() - ctx.startedAt),
		daemonRssBytes: process.memoryUsage().rss,
		disks,
		workers,
		activeProcessesCount: ctx.activeProcessesCount(),
		...(Number.isFinite(hostTotalMemBytes) && hostTotalMemBytes > 0 ? { hostTotalMemBytes } : {}),
		...(Number.isFinite(hostFreeMemBytes) && hostFreeMemBytes >= 0 ? { hostFreeMemBytes } : {}),
		...(cpuCount !== undefined ? { cpuCount } : {}),
		...(cpuModel !== undefined ? { cpuModel } : {}),
		...(loadAvg !== undefined ? { loadAvg } : {}),
		...(Number.isFinite(hostUptimeSec) ? { hostUptimeSec } : {}),
		...(rttMs !== undefined ? { rttMs } : {}),
		...(rtc?.candidateType !== undefined ? { iceCandidateType: rtc.candidateType } : {}),
		...(rtc !== undefined ? { rtcP2pBytes: rtc.p2pBytes, rtcTurnBytes: rtc.turnBytes } : {}),
		...(coalescing !== undefined ? { rawSdkDeltas: coalescing.rawSdkDeltas, coalescedWsFrames: coalescing.coalescedWsFrames } : {}),
		...(lingerStatus !== undefined ? { lingerStatus } : {}),
	};

	if (ctx.sandbox) {
		try { result.sandbox = await ctx.sandbox(); } catch { /* diagnostics never fail on probe */ }
	}
	if (options.includeLogs) {
		result.logs = await collectRedactedLogs(ctx);
	}

	return result;
}
