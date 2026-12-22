#!/usr/bin/env node
/**
 * Minimal zero-dependency POSIX liveness watchdog for detached LSP & installer process groups (RFC-011 §4.1.4).
 *
 * Spawned detached with `stdio: ["ignore", "ignore", "ignore", "pipe"]` (`fd 3` liveness pipe).
 * Performs ZERO filesystem writes while `fd 3` stays open. Once `fd 3` hits EOF (parent exit, `SIGKILL`,
 * or daemon-initiated teardown), terminates `-pgid` within a single `<= 800 ms` deadline (`700 ms` probe
 * budget + `100 ms` finalization reserve) and either unlinks `--lease-file` (exit `0`) or atomically marks
 * it `{ ...existing, state: "stuck", watchdogPid: process.pid }` (exit `75`).
 */
import { execFileSync } from "node:child_process";
import { createReadStream, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const TOTAL_DEADLINE_MS = 800;
const PROBE_DEADLINE_MS = 700;
const SIGTERM_WINDOW_MS = 350;
const POLL_INTERVAL_MS = 50;

// Ignore interactive/parent signals; lifecycle is strictly tied to `fd 3` EOF.
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
	try {
		process.on(sig, () => {});
	} catch {
		// Ignore unsupported signals.
	}
}

function parseArgs(argv) {
	let pgid = 0;
	let leaseId = "";
	let leaseFile = "";
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--pgid" && argv[i + 1]) pgid = Number.parseInt(argv[++i], 10);
		else if (a === "--lease-id" && argv[i + 1]) leaseId = argv[++i];
		else if (a === "--lease-file" && argv[i + 1]) leaseFile = argv[++i];
	}
	return { pgid, leaseId, leaseFile };
}

function killGroupAlive(pgid) {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (err) {
		return err && err.code !== "ESRCH";
	}
}

function groupAliveNonZombie(pgid, probeDeadlineAt) {
	if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
	if (!killGroupAlive(pgid)) return false;
	const remainingMs = probeDeadlineAt - Date.now();
	if (remainingMs <= 0) return true;

	if (process.platform === "linux") {
		try {
			const entries = readdirSync("/proc");
			const states = [];
			for (const entry of entries) {
				if (Date.now() >= probeDeadlineAt) return true;
				if (!/^\d+$/.test(entry)) continue;
				let stat;
				try {
					stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				} catch {
					continue;
				}
				const rparen = stat.lastIndexOf(")");
				if (rparen < 0) continue;
				const fields = stat.slice(rparen + 2).split(" ");
				// fields[0] = state, fields[1] = ppid, fields[2] = pgrp
				const state = fields[0];
				const pgrp = Number.parseInt(fields[2] ?? "", 10);
				if (pgrp === pgid && state) states.push(state);
			}
			if (states.length > 0 && states.every((s) => s === "Z" || s === "X")) {
				return false;
			}
			if (states.length === 0) {
				return killGroupAlive(pgid);
			}
			return true;
		} catch {
			return true;
		}
	}

	if (process.platform === "darwin") {
		try {
			const out = execFileSync("/bin/ps", ["-eo", "pgid=,stat="], {
				encoding: "utf8",
				timeout: Math.max(1, Math.min(100, remainingMs)),
				stdio: ["ignore", "pipe", "ignore"],
			});
			const states = [];
			for (const line of out.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				const m = /^(\d+)\s+(\S+)/.exec(trimmed);
				if (!m) continue;
				if (Number.parseInt(m[1], 10) === pgid) states.push(m[2]);
			}
			if (states.length > 0 && states.every((s) => s.startsWith("Z"))) {
				return false;
			}
			if (states.length === 0) {
				return killGroupAlive(pgid);
			}
			return true;
		} catch {
			return true;
		}
	}

	return true;
}

function sendGroupSignal(pgid, sig) {
	try {
		process.kill(-pgid, sig);
	} catch {
		// ESRCH or already gone.
	}
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function finalizeLease(leaseFile, dead) {
	if (!leaseFile) return;
	if (dead) {
		try {
			unlinkSync(leaseFile);
		} catch {
			// Already unlinked or gone.
		}
		return;
	}
	try {
		const raw = readFileSync(leaseFile, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const updated = { ...parsed, state: "stuck", watchdogPid: process.pid };
			const tmp = join(dirname(leaseFile), `.${Date.now()}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
			writeFileSync(tmp, `${JSON.stringify(updated)}\n`, { mode: 0o600 });
			renameSync(tmp, leaseFile);
		}
	} catch {
		// Best-effort: leave existing lease intact on disk to remain conservatively quarantined.
	}
}

async function teardown(pgid, leaseFile) {
	const startedAt = Date.now();
	const probeDeadlineAt = startedAt + PROBE_DEADLINE_MS;
	const termUntil = Math.min(startedAt + SIGTERM_WINDOW_MS, probeDeadlineAt);

	let alive = groupAliveNonZombie(pgid, probeDeadlineAt);
	if (alive) {
		sendGroupSignal(pgid, "SIGTERM");
		while (alive && Date.now() < termUntil) {
			await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, termUntil - Date.now())));
			alive = groupAliveNonZombie(pgid, probeDeadlineAt);
		}
	}

	if (alive && Date.now() < probeDeadlineAt) {
		sendGroupSignal(pgid, "SIGKILL");
		while (alive && Date.now() < probeDeadlineAt) {
			await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, probeDeadlineAt - Date.now())));
			alive = groupAliveNonZombie(pgid, probeDeadlineAt);
		}
	}

	// Finalization window (700..800 ms reserved strictly for atomic lease update/unlink).
	if (alive) {
		alive = groupAliveNonZombie(pgid, startedAt + TOTAL_DEADLINE_MS - 40);
	}
	finalizeLease(leaseFile, !alive);
	process.exit(alive ? 75 : 0);
}

const { pgid, leaseFile } = parseArgs(process.argv.slice(2));
if (!Number.isSafeInteger(pgid) || pgid <= 0) {
	process.exit(2);
}

let triggered = false;
const trigger = () => {
	if (triggered) return;
	triggered = true;
	void teardown(pgid, leaseFile);
};

try {
	const pipe = createReadStream(null, { fd: 3, autoClose: true });
	pipe.on("data", () => {
		// Ignore any bytes on liveness pipe.
	});
	pipe.on("end", trigger);
	pipe.on("close", trigger);
	pipe.on("error", trigger);
	pipe.resume();
} catch {
	trigger();
}
