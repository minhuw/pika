import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";

const toPosInt = (v) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const toNonNegInt = (v) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

export const idleResultFromCount = (activeRuns) => ({
	running: true,
	confirmedIdle: activeRuns === 0,
	activeRuns,
	reason: activeRuns === 0 ? "confirmed-idle" : "active-runs",
});

export function probeDaemonSocketIdle(socketPath, { timeoutMs = 1_500, clientVersion = "desktop" } = {}) {
	return new Promise((resolvePromise) => {
		if (!existsSync(socketPath)) return resolvePromise({ reachable: false });
		let settled = false;
		let buffer = "";
		const socket = connect(socketPath);
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolvePromise(result);
		};
		const timer = setTimeout(() => finish({ reachable: false }), timeoutMs);
		timer.unref();
		socket.setEncoding("utf8");
		socket.once("error", () => finish({ reachable: false }));
		socket.once("close", () => finish({ reachable: false }));
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: clientVersion, protocolVersion: 1 })}\n`);
		});
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (msg?.type === "welcome") {
					const activeRuns = toNonNegInt(msg.activeRuns);
					return finish(activeRuns !== undefined ? { reachable: true, activeRuns } : { reachable: true });
				}
			}
		});
	});
}

/** Shared daemon idle check over live `daemon.sock` (`welcome.activeRuns`) and `run/state.json`. */
export async function probeDaemonIdleState({
	socketPath,
	statePath,
	running,
	livePid,
	isPidAlive,
	exists = existsSync,
	readFile = readFileSync,
	probeSocket = probeDaemonSocketIdle,
}) {
	const sock = await probeSocket(socketPath);
	if (sock?.reachable) {
		const activeRuns = toNonNegInt(sock.activeRuns);
		if (activeRuns === undefined) {
			return { running: true, confirmedIdle: false, reason: "unconfirmed-idle" };
		}
		return idleResultFromCount(activeRuns);
	}
	if (!running) {
		return { running: false, confirmedIdle: true, activeRuns: 0, reason: "not-running" };
	}

	let state;
	if (exists(statePath)) {
		try {
			const parsed = JSON.parse(String(readFile(statePath, "utf8")));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed;
		} catch {
			state = undefined;
		}
	}
	const statePid = toPosInt(state?.pid);
	const stateActiveRuns = toNonNegInt(state?.activeRuns);
	if (statePid !== undefined && isPidAlive(statePid) && (livePid === undefined || statePid === livePid) && stateActiveRuns !== undefined) {
		return idleResultFromCount(stateActiveRuns);
	}
	return { running: true, confirmedIdle: false, reason: "unconfirmed-idle" };
}
