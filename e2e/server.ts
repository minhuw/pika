import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { sleep, waitFor } from "./util.ts";

export interface ServerOptions {
	bin: string;
	dataDir: string;
	port: number;
	basePath: string;
	/** Holds the running server's pid, so the script's trap can stop it on any exit. */
	pidFile: string;
	logFile: string;
	auth?: "password" | "proxy" | "none";
	password?: string;
	relay?: boolean;
	nodes?: boolean;
	nodesInsecure?: boolean;
	prices?: string;
	maxBody?: string;
	relayTtlSecs?: number;
	relayHeartbeatSecs?: number;
	extraArgs?: string[];
	env?: Record<string, string>;
}

/** The `pika serve` the script started, which the driver stops and starts again on the same port and data dir. */
export class PikaServer {
	readonly options: ServerOptions;

	constructor(options: ServerOptions) {
		this.options = options;
	}

	get url(): string {
		const base = this.options.basePath === "/" ? "" : this.options.basePath.replace(/\/+$/, "");
		return `http://127.0.0.1:${this.options.port}${base}`;
	}

	private pid(): number | undefined {
		try {
			const text = readFileSync(this.options.pidFile, "utf8").trim();
			return text ? Number(text) : undefined;
		} catch {
			return undefined;
		}
	}

	async healthy(): Promise<boolean> {
		try {
			const response = await fetch(`${this.url}/api/health`);
			return response.status === 200;
		} catch {
			return false;
		}
	}

	async stop(): Promise<void> {
		const pid = this.pid();
		if (pid === undefined) return;
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			/* already gone */
		}
		await waitFor(() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		}, 15_000, `pika ${pid} to exit`, 50);
		writeFileSync(this.options.pidFile, "");
		await waitFor(async () => !(await this.healthy()), 5_000, "the port to close");
	}

	async start(): Promise<void> {
		const {
			bin,
			dataDir,
			port,
			basePath,
			logFile,
			auth,
			password,
			relay,
			nodes,
			nodesInsecure,
			prices,
			maxBody,
			relayTtlSecs,
			relayHeartbeatSecs,
			extraArgs = [],
			env: extraEnv,
		} = this.options;
		mkdirSync(dataDir, { recursive: true });
		const out = openSync(logFile, "a");
		const args = ["serve", "--data-dir", dataDir, "--bind", `127.0.0.1:${port}`, "--base-path", basePath];
		if (auth !== undefined) args.push("--auth", auth);
		if (password !== undefined) args.push("--password", password);
		if (relay) args.push("--relay");
		if (nodes) args.push("--nodes");
		if (nodesInsecure) args.push("--nodes-insecure");
		if (prices !== undefined) args.push("--prices", prices);
		if (maxBody !== undefined) args.push("--max-body", maxBody);
		if (relayTtlSecs !== undefined) args.push("--relay-ttl-secs", String(relayTtlSecs));
		if (relayHeartbeatSecs !== undefined) args.push("--relay-heartbeat-secs", String(relayHeartbeatSecs));
		args.push(...extraArgs);

		const childEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
		if (password !== undefined) childEnv.PIKA_PASSWORD = password;
		if (relay !== undefined) childEnv.PIKA_RELAY = relay ? "on" : "off";
		if (nodes !== undefined) childEnv.PIKA_NODES = nodes ? "on" : "off";
		if (nodesInsecure !== undefined) childEnv.PIKA_NODES_INSECURE = nodesInsecure ? "on" : "off";
		const child = spawn(bin, args, {
			stdio: ["ignore", out, out],
			detached: false,
			env: childEnv,
		});
		writeFileSync(this.options.pidFile, String(child.pid));
		child.unref();
		for (let attempt = 0; attempt < 200; attempt++) {
			if (await this.healthy()) return;
			if (child.exitCode !== null) break;
			await sleep(50);
		}
		throw new Error(`pika did not come back on port ${port}; see ${logFile}`);
	}
}
