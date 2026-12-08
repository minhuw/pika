/**
 * The daemon's unix socket `~/.pika-node/run/daemon.sock` (NODE.md §6): NDJSON, first a `hello` with
 * `role: "client"` (`pika-node attach` over ssh and local idle probes, speaking inner messages without the E2E layer).
 */
import { closeSync, openSync, rmSync, statSync, unlinkSync } from "node:fs";
import { connect, type Server, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
	encodeLine,
	LineDecoder,
	LineTooLong,
	type NodeMessage,
	PROTOCOL_VERSION,
	parseJson,
	parseSocketHello,
	timing,
} from "@pika/protocol/protocol";
import type { Daemon, Peer } from "./daemon.ts";

class SocketPeer implements Peer {
	readonly name: string;
	readonly channelId: string;
	readonly clientFingerprint = "local-socket-admin";
	readonly clientLabel = "local attach";
	readonly role = "admin" as const;
	#socket: Socket;
	constructor(socket: Socket, name: string) {
		this.#socket = socket;
		this.name = name;
		this.channelId = `local-${name}`;
	}
	get closed(): boolean {
		return this.#socket.destroyed || !this.#socket.writable;
	}
	send(message: NodeMessage): void {
		if (!this.closed) this.#socket.write(encodeLine(message));
	}
	buffered(): number {
		return this.#socket.writableLength;
	}
}

let connections = 0;

/** Serves one local client socket connection until it closes. */
export function accept(daemon: Daemon, socket: Socket, log: (line: string) => void): void {
	const decoder = new LineDecoder();
	const name = `socket#${++connections}`;
	let peer: SocketPeer | undefined;
	const helloTimer = setTimeout(() => socket.destroy(), timing.helloTimeoutMs);

	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		let lines: string[];
		try {
			lines = decoder.push(chunk);
		} catch (error) {
			if (error instanceof LineTooLong) log(`${name}: ${error.message}; closing`);
			socket.destroy();
			return;
		}
		for (const line of lines) {
			const value = parseJson(line);
			if (peer) {
				daemon.handle(peer, value);
				continue;
			}
			const parsed = parseSocketHello(value);
			if (!parsed.ok) {
				log(`${name}: first line is not a valid client hello; closing`);
				socket.destroy();
				return;
			}
			clearTimeout(helloTimer);
			if (parsed.message.protocolVersion !== PROTOCOL_VERSION) {
				if (!socket.destroyed) {
					socket.write(
						encodeLine({
							type: "reply",
							id: "hello",
							error: { code: "unsupported_version", message: `this daemon speaks protocol ${PROTOCOL_VERSION}` },
						}),
					);
				}
				socket.end();
				return;
			}
			peer = new SocketPeer(socket, `${name} (attach)`);
			daemon.addPeer(peer);
		}
	});
	socket.on("error", () => {});
	socket.on("close", () => {
		clearTimeout(helloTimer);
		if (peer) daemon.removePeer(peer);
	});
}

// ---------------------------------------------------------------------------------------------------------------
// Binding (after plugins/pika-relay/src/broker.ts)

function listen(server: Server, path: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const onError = (error: Error) => {
			server.removeListener("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.removeListener("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(path);
	});
}

/** Whether a daemon answers on `path`. */
export function alive(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(path);
		const done = (value: boolean) => {
			socket.destroy();
			resolve(value);
		};
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
		setTimeout(() => done(false), 1_000).unref();
	});
}

/**
 * Binds the daemon socket; false when another daemon answers on it. A socket file nobody answers on is stale:
 * it is replaced under `daemon.sock.lock`, so two daemons starting at once cannot each replace the other's.
 */
export async function bind(server: Server, path: string): Promise<boolean> {
	const lock = `${path}.lock`;
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			await listen(server, path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
		}
		if (await alive(path)) return false;
		let fd: number;
		try {
			fd = openSync(lock, "wx", 0o600);
		} catch {
			try {
				if (Date.now() - statSync(lock).mtimeMs > 5_000) unlinkSync(lock);
			} catch {
				/* gone */
			}
			await sleep(50);
			continue;
		}
		try {
			if (await alive(path)) return false;
			rmSync(path, { force: true });
			try {
				await listen(server, path);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
			}
		} finally {
			closeSync(fd);
			rmSync(lock, { force: true });
		}
	}
	throw new Error(`could not bind ${path}`);
}
