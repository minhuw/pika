import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempDir, freePort, removeDir, sleep, waitFor } from "./util.ts";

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

export interface CliResult {
	status: number;
	stdout: string;
	stderr: string;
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

	urlForUser(user = "default"): string {
		if (user === "default") return this.url;
		return `${this.url}/u/${encodeURIComponent(user)}`;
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

	static async spawnIsolated(options: Omit<ServerOptions, "port" | "pidFile" | "logFile" | "dataDir" | "basePath"> & {
		basePath?: string;
		dataDir?: string;
	}): Promise<{ server: PikaServer; workDir: string; dataDir: string; cleanup: () => Promise<void> }> {
		const workDir = createTempDir("pika-iso-");
		const dataDir = options.dataDir ?? join(workDir, "data");
		const port = await freePort();
		const server = new PikaServer({
			...options,
			dataDir,
			port,
			basePath: options.basePath ?? "/",
			pidFile: join(workDir, "server.pid"),
			logFile: join(workDir, "server.log"),
		});
		await server.start();
		return {
			server,
			workDir,
			dataDir,
			cleanup: async () => {
				await server.stop().catch(() => {});
				removeDir(workDir);
			},
		};
	}
}

export function runPikaCli(
	bin: string,
	dataDir: string,
	args: readonly string[],
	opts: { stdin?: string; env?: NodeJS.ProcessEnv } = {},
): CliResult {
	const result = spawnSync(bin, ["--data-dir", dataDir, ...args], {
		input: opts.stdin,
		encoding: "utf8",
		env: { ...process.env, ...opts.env },
	});
	return {
		status: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

export function runPikaCliAsync(
	bin: string,
	dataDir: string,
	args: readonly string[],
	opts: { stdin?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CliResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, ["--data-dir", dataDir, ...args], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, ...opts.env },
		});
		const outChunks: Buffer[] = [];
		const errChunks: Buffer[] = [];
		child.stdout.on("data", (d: Buffer) => outChunks.push(d));
		child.stderr.on("data", (d: Buffer) => errChunks.push(d));
		child.on("error", reject);
		child.on("close", (code) => {
			resolve({
				status: code ?? 1,
				stdout: Buffer.concat(outChunks).toString("utf8"),
				stderr: Buffer.concat(errChunks).toString("utf8"),
			});
		});
		if (opts.stdin !== undefined) {
			child.stdin.end(opts.stdin);
		} else {
			child.stdin.end();
		}
	});
}

export function pikaExport(bin: string, dataDir: string, sessionId: string): string {
	const res = runPikaCli(bin, dataDir, ["export", sessionId]);
	if (res.status !== 0) {
		throw new Error(`pika export ${sessionId} exited ${res.status}: ${res.stderr}`);
	}
	return res.stdout;
}

export function pikaReindex(
	bin: string,
	dataDir: string,
	extraArgs: readonly string[] = [],
	opts: { env?: NodeJS.ProcessEnv } = {},
): CliResult {
	return runPikaCli(bin, dataDir, ["reindex", ...extraArgs], { env: opts.env });
}

export function pikaDelete(
	bin: string,
	dataDir: string,
	target: "session" | "project",
	idOrName: string,
	opts: { yes?: boolean; extraArgs?: readonly string[] } = {},
): CliResult {
	const args = ["delete", target, idOrName];
	if (opts.yes) args.push("--yes");
	if (opts.extraArgs) args.push(...opts.extraArgs);
	return runPikaCli(bin, dataDir, args);
}

export function pikaTokenCreate(
	bin: string,
	dataDir: string,
	name: string,
	opts: { noReadAccess?: boolean; user?: string } = {},
): { id?: string; token: string; stderr: string } {
	const args = ["token", "create", name];
	if (opts.user) args.unshift("--user", opts.user);
	if (opts.noReadAccess) args.push("--no-read-access");
	const res = runPikaCli(bin, dataDir, args);
	if (res.status !== 0) {
		throw new Error(`pika token create ${name} exited ${res.status}: ${res.stderr}`);
	}
	const token = res.stdout.trim();
	const idMatch = /^created device ([0-9a-f-]{36}) /.exec(res.stderr.trim());
	return { id: idMatch?.[1], token, stderr: res.stderr };
}
