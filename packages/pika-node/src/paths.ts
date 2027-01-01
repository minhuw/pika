/**
 * Where a node keeps its state: `~/.pika-node/`, or `$PIKA_NODE_HOME` (tests, side installs).
 */
import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { chmod, copyFile, open, rename, stat, truncate } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VERSION = "0.12.0";
export const BUILD_NUMBER = 14;

/** Compile-time release-freeze gate for RFC-011 LSP support. */
export const LSP_ENABLED: boolean = true;
/** Phase 1 LSP watchdogs and process-group teardown are POSIX-only (macOS & Linux). */
export const LSP_PLATFORM_SUPPORTED = process.platform === "darwin" || process.platform === "linux";

/** RFC-013 Step 5: default-on release flip; capability advertised only on supported platforms. */
export const SANDBOX_ENABLED: boolean = true;
export const SANDBOX_PLATFORM_SUPPORTED = process.platform === "darwin" || process.platform === "linux";

/** The machines the pinned LaTeX engine exists for. Whether it can be confined there, `latex.status` tells. */
export const LATEX_SUPPORTED = ["darwin-arm64", "linux-x64", "linux-arm64"].includes(`${process.platform}-${process.arch}`);

/**
 * Projects a capability list with or without `"lsp"` / `"sandbox"` over widened `readonly string[]`
 * so strict TypeScript never triggers TS2367 before or after the opt-in gate flips. Accepts a
 * backward-compatible boolean (`enableLsp`) or `{ enableLsp, enableSandbox }`.
 */
export function projectCapabilities(
	base: readonly string[],
	enableLspOrOptions: boolean | { enableLsp?: boolean; enableSandbox?: boolean },
): string[] {
	const enableLsp = typeof enableLspOrOptions === "boolean" ? enableLspOrOptions : enableLspOrOptions.enableLsp === true;
	const enableSandbox =
		typeof enableLspOrOptions === "boolean"
			? SANDBOX_ENABLED && SANDBOX_PLATFORM_SUPPORTED
			: (enableLspOrOptions.enableSandbox ?? (SANDBOX_ENABLED && SANDBOX_PLATFORM_SUPPORTED));
	const out: string[] = [];
	const seen = new Set<string>();
	for (const cap of base) {
		if (!enableLsp && cap === "lsp") continue;
		if (!enableSandbox && cap === "sandbox") continue;
		if (seen.has(cap)) continue;
		seen.add(cap);
		out.push(cap);
	}
	if (enableLsp && !seen.has("lsp")) out.push("lsp");
	if (enableSandbox && !seen.has("sandbox")) out.push("sandbox");
	return out;
}

export interface Paths {
	home: string;
	run: string;
	socket: string;
	pid: string;
	state: string;
	daemonLog: string;
	logs: string;
	config: string;
	identity: string;
	db: string;
	conversationsDir: string;
	agentDir: string;
	agentAuth: string;
	agentSessions: string;
	spoolDir: string;
	uploads: string;
	/** Ephemeral post-HEAD draft snapshots for local file history (`$PIKA_NODE_HOME/draft-history`). */
	draftHistoryDir: string;
	leasesDir: string;
	pendingUpgrade: string;
	upgradeResult: string;
	supervisorScript: string;
	runtimeLink: string;
	previousRuntimeLink: string;
	/** Managed LSP tool root (`$PIKA_NODE_HOME/tools/lsp`); created lazily only when LSP is enabled. */
	toolsLspDir: string;
	toolsTectonicDir: string;
	/** Working directories of LaTeX documents. */
	latexDir: string;
}

export function paths(home = process.env.PIKA_NODE_HOME?.trim() || join(homedir(), ".pika-node")): Paths {
	const run = join(home, "run");
	const agentDir = join(home, "agent");
	return {
		home,
		run,
		socket: join(run, "daemon.sock"),
		pid: join(run, "daemon.pid"),
		state: join(run, "state.json"),
		daemonLog: join(home, "daemon.log"),
		logs: join(home, "logs"),
		config: join(home, "config.json"),
		identity: join(home, "identity.json"),
		db: join(home, "node.sqlite"),
		conversationsDir: join(home, "conversations"),
		agentDir,
		agentAuth: join(agentDir, "auth.json"),
		agentSessions: join(agentDir, "sessions"),
		spoolDir: join(home, "pika"),
		uploads: join(home, "uploads"),
		draftHistoryDir: join(home, "draft-history"),
		leasesDir: join(run, "leases"),
		pendingUpgrade: join(run, "pending-upgrade.json"),
		upgradeResult: join(run, "upgrade-result.json"),
		supervisorScript: join(home, "runtime", "supervisor.mjs"),
		runtimeLink: join(home, "runtime", "current"),
		previousRuntimeLink: join(home, "runtime", "previous"),
		toolsLspDir: join(home, "tools", "lsp"),
		toolsTectonicDir: join(home, "tools", "tectonic"),
		latexDir: join(home, "latex"),
	};
}

/** Creates the state directories with mode 0700 (and tightens them when they already exist). */
export function ensureDirs(p: Paths): void {
	for (const dir of [p.home, p.run, p.logs, p.leasesDir, p.agentDir, p.agentSessions, p.spoolDir]) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			chmodSync(dir, 0o700);
		} catch {
			// Ignore chmod failures on non-POSIX filesystems.
		}
	}
}

/** Writes a file atomically (temporary file in the same directory, then rename) with the given mode. */
export function writeAtomic(path: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(temporary, content, { mode });
	try {
		chmodSync(temporary, mode);
	} catch {
		// Ignore chmod failures on non-POSIX filesystems.
	}
	renameSync(temporary, path);
}

export const DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DAEMON_LOG_BACKUP_KEEP_BYTES = 2 * 1024 * 1024;

/** Rotates `logPath` -> `${logPath}.1` before spawning a new writer if its size is at or above `maxBytes`. */
export function rotateLogIfOversizedSync(logPath: string, maxBytes = DAEMON_LOG_MAX_BYTES): boolean {
	try {
		const info = statSync(logPath);
		if (info.size < maxBytes) return false;
		renameSync(logPath, `${logPath}.1`);
		return true;
	} catch {
		return false;
	}
}

/**
 * Copy-truncates an active `O_APPEND` log file (e.g. `daemon.log` held open by launchd or `cli.ts:start`)
 * once it reaches `maxBytes`, keeping up to the last `DAEMON_LOG_BACKUP_KEEP_BYTES` in `${logPath}.1`.
 */
export async function rotateLogCopyTruncateAsync(logPath: string, maxBytes = DAEMON_LOG_MAX_BYTES): Promise<boolean> {
	try {
		const info = await stat(logPath);
		if (info.size < maxBytes) return false;
		const backup = `${logPath}.1`;
		const tmpBackup = `${backup}.${process.pid}.${Date.now()}.tmp`;
		if (info.size <= DAEMON_LOG_BACKUP_KEEP_BYTES) {
			await copyFile(logPath, tmpBackup);
		} else {
			const handle = await open(logPath, "r");
			try {
				const start = Math.max(0, info.size - DAEMON_LOG_BACKUP_KEEP_BYTES);
				const len = info.size - start;
				const buf = Buffer.allocUnsafe(len);
				const { bytesRead } = await handle.read(buf, 0, len, start);
				const out = await open(tmpBackup, "w", 0o600);
				try {
					await out.write(buf.subarray(0, bytesRead));
				} finally {
					await out.close();
				}
			} finally {
				await handle.close();
			}
		}
		await chmod(tmpBackup, 0o600).catch(() => {});
		await rename(tmpBackup, backup);
		await truncate(logPath, 0);
		return true;
	} catch {
		return false;
	}
}
