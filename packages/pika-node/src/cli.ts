/**
 * `pika-node <command>`: start, stop, status, run, attach, clients, identity, server, join, service, upgrade, config.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { displayFingerprint, encodeLine, PROTOCOL_VERSION, type DesktopCapability } from "@pika/protocol/protocol";
import { confirmDaemonIdle } from "./drain-probe.ts";
import { NodeError } from "./errors.ts";
import { joinNode } from "./join.ts";
import { BUILD_NUMBER, ensureDirs, paths as defaultPaths, rotateLogIfOversizedSync, VERSION, type Paths } from "./paths.ts";
import { runDaemon } from "./run.ts";
import { installService, type ServiceSpec } from "./service.ts";
import { alive } from "./socket.ts";
import { allowPending, CREDENTIAL, loadConfig, loadIdentity, readClients, readPending, removeClient, saveConfig } from "./store.ts";
import { performUpgrade } from "./upgrade.ts";
import { runSupervisedActivation } from "./upgrade-supervisor.mjs";

const USAGE = `pika-node ${VERSION}

  pika-node start                          start the daemon in the background
  pika-node stop                           stop the daemon and hang up every terminal
  pika-node status                         daemon, server link, and terminals
  pika-node run                            run the daemon in the foreground
  pika-node attach                         speak the inner protocol on stdio (ssh fallback); starts the daemon if needed
  pika-node join <url> [--no-service]      enroll with a hub (ticket on stdin), install background service, and start daemon
  pika-node service install [--dry-run]    install user-level OS background service (launchd/systemd/schtasks)
  pika-node upgrade [--force]              download and verify a signed release from independent release origin
  pika-node config set desktop <off|view|control>
                                           configure opt-in remote desktop capability (default: off)
  pika-node config set auto-upgrade <on|off>
                                           enable or disable idle auto-upgrade for managed installs
  pika-node config set auto-upgrade-interval <minutes>
                                           set auto-upgrade check interval in minutes (15-10080)
  pika-node clients [list]                 allowed and pending client keys
  pika-node clients add <prefix>           allow the pending client whose fingerprint starts with <prefix> (≥ 20 hex)
  pika-node clients remove <prefix>
  pika-node identity                       print the node fingerprint (alias: fingerprint)
  pika-node server <url>                   set the pika server; reads the pkn_ node credential from stdin
  pika-node server clear                   disconnect from the server

State lives in $PIKA_NODE_HOME (default ~/.pika-node).`;

const fail = (message: string): never => {
	process.stderr.write(`pika-node: ${message}\n`);
	process.exit(1);
};

function readPid(p: Paths): number | undefined {
	try {
		const pid = Number(readFileSync(p.pid, "utf8").trim());
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface StdinIo {
	input?: NodeJS.ReadableStream & {
		isTTY?: boolean;
		readableEnded?: boolean;
		pause?: () => unknown;
		resume?: () => unknown;
		unref?: () => unknown;
	};
	output?: NodeJS.WritableStream;
}

/**
 * Reads a single non-empty line from stdin (or returns `""` on empty TTY Enter / EOF).
 * Resolves on the first newline instead of waiting for Ctrl+D (EOF), and pauses/unrefs
 * stdin so the CLI exits cleanly after the command completes.
 */
export async function readStdin(promptText: string, io: StdinIo = {}): Promise<string> {
	const input = io.input ?? process.stdin;
	const output = io.output ?? process.stderr;
	const isTTY = Boolean(input.isTTY);
	if (isTTY) output.write(promptText);
	if (input.readableEnded) return "";

	return await new Promise<string>((resolve, reject) => {
		const decoder = new StringDecoder("utf8");
		let buffer = "";
		let settled = false;

		const cleanup = () => {
			input.off("data", onData);
			input.off("end", onEnd);
			input.off("close", onEnd);
			input.off("error", onError);
			input.pause?.();
			input.unref?.();
		};

		const finish = (value: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(value);
		};

		const onData = (chunk: string | Buffer) => {
			buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
			const lines = buffer.split(/\r?\n/);
			if (lines.length <= 1) return;
			const completeLines = lines.slice(0, -1);
			const firstNonEmpty = completeLines.find((line) => line.trim().length > 0);
			if (firstNonEmpty !== undefined) {
				finish(firstNonEmpty.trim());
				return;
			}
			if (isTTY) {
				finish("");
				return;
			}
			buffer = lines[lines.length - 1] ?? "";
		};

		const onEnd = () => {
			buffer += decoder.end();
			const firstNonEmpty = buffer
				.split(/\r?\n/)
				.map((line) => line.trim())
				.find((line) => line.length > 0);
			finish(firstNonEmpty ?? "");
		};

		const onError = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};

		input.on("data", onData);
		input.once("end", onEnd);
		input.once("close", onEnd);
		input.once("error", onError);
		input.resume?.();
	});
}

/** Starts the daemon detached unless one answers already; resolves with its pid. */
async function start(p: Paths, quiet = false): Promise<number> {
	if (await alive(p.socket)) {
		const pid = readPid(p) ?? 0;
		if (!quiet) process.stdout.write(`pika-node daemon already running (pid ${pid})\n`);
		return pid;
	}
	ensureDirs(p);
	rotateLogIfOversizedSync(p.daemonLog);
	const logFd = openSync(p.daemonLog, "a", 0o600);
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "run"], {
			detached: true,
			stdio: ["ignore", logFd, logFd],
			env: process.env,
			cwd: "/",
		});
	} finally {
		closeSync(logFd);
	}
	child.unref();
	let exited: number | null | undefined;
	child.once("exit", (code) => {
		exited = code;
	});
	for (let waited = 0; waited < 15_000; waited += 100) {
		if (await alive(p.socket)) {
			const pid = readPid(p) ?? child.pid!;
			if (!quiet) process.stdout.write(`pika-node daemon started (pid ${pid}); log ${p.daemonLog}\n`);
			return pid;
		}
		if (exited !== undefined) break;
		await sleep(100);
	}
	const tail = existsSync(p.daemonLog) ? readFileSync(p.daemonLog, "utf8").split("\n").slice(-15).join("\n") : "";
	return fail(`the daemon did not start${exited !== undefined ? ` (exit ${exited})` : ""}; ${p.daemonLog}:\n${tail}`);
}

async function stop(p: Paths, quiet = false): Promise<void> {
	const pid = readPid(p);
	if (!pid || !processAlive(pid)) {
		if (!quiet) process.stdout.write("pika-node daemon is not running\n");
		return;
	}
	process.kill(pid, "SIGTERM");
	for (let waited = 0; waited < 10_000; waited += 100) {
		if (!processAlive(pid)) {
			if (!quiet) process.stdout.write(`pika-node daemon ${pid} stopped\n`);
			return;
		}
		await sleep(100);
	}
	fail(`daemon ${pid} did not exit within 10 s`);
}

async function status(p: Paths): Promise<void> {
	if (!(await alive(p.socket))) {
		process.stdout.write("pika-node daemon: not running\n");
		process.exitCode = 3;
		return;
	}
	const state = JSON.parse(readFileSync(p.state, "utf8")) as {
		pid: number;
		version: string;
		startedAt: number;
		terminals: number;
		liveTerminals: number;
		fingerprint: string;
		link: { state: string; url?: string; node?: string; nodeName?: string; error?: string; channels: number };
	};
	const link = state.link;
	process.stdout.write(
		[
			`pika-node daemon: running (pid ${state.pid}, version ${state.version}, since ${new Date(state.startedAt).toISOString()})`,
			`socket: ${p.socket}`,
			`node fingerprint: ${displayFingerprint(state.fingerprint)}`,
			`terminals: ${state.liveTerminals} live, ${state.terminals - state.liveTerminals} exited`,
			`server: ${link.state}${link.url ? ` ${link.url}` : ""}${link.node ? ` as ${link.nodeName} (${link.node})` : ""}${link.error ? ` — ${link.error}` : ""}; ${link.channels} channels`,
		].join("\n") + "\n",
	);
}

async function attach(p: Paths): Promise<void> {
	await start(p, true);
	const socket = connect(p.socket);
	socket.once("error", (error) => fail(`cannot reach the daemon: ${error.message}`));
	socket.once("connect", () => {
		socket.write(encodeLine({ type: "hello", role: "client", version: VERSION, protocolVersion: PROTOCOL_VERSION }));
		process.stdin.pipe(socket);
		socket.pipe(process.stdout);
	});
	socket.once("close", () => process.exit(0));
}

async function clients(p: Paths, args: string[]): Promise<void> {
	const [action = "list", prefix] = args;
	if (action === "list") {
		const allowed = readClients(p).clients;
		const pending = readPending(p);
		const out = [`allowed (${allowed.length}):`];
		for (const row of allowed)
			out.push(`  ${displayFingerprint(row.fingerprint)}  ${row.label || "(no label)"}  added ${new Date(row.addedAt).toISOString()}`);
		out.push(`pending (${pending.length}):`);
		for (const row of pending)
			out.push(`  ${displayFingerprint(row.fingerprint)}  ${row.label || "(no label)"}  at ${new Date(row.at).toISOString()}`);
		process.stdout.write(`${out.join("\n")}\n`);
		return;
	}
	if (!prefix) fail(`usage: pika-node clients ${action} <fingerprint prefix>`);
	try {
		if (action === "add") {
			// Accept legacy `--admin` flag silently; every allowlisted client receives unified owner access (`role: "admin"` on the wire).
			const key = allowPending(p, prefix!, Date.now(), { role: "admin" });
			const node = await loadIdentity(p);
			process.stdout.write(
				[
					`allowed client: ${key.label || "(no label)"}`,
					`client fingerprint: ${key.fingerprint}`,
					`node fingerprint:   ${node.fingerprint}`,
					`                    ${displayFingerprint(node.fingerprint)}`,
					"Confirm in the client that the node fingerprint matches before you continue.",
				].join("\n") + "\n",
			);
		} else if (action === "remove") {
			const key = removeClient(p, prefix!);
			process.stdout.write(`removed client ${key.label || "(no label)"} ${key.fingerprint}\n`);
		} else fail(`unknown clients action ${action}`);
	} catch (error) {
		fail((error as Error).message);
	}
}

async function server(p: Paths, args: string[]): Promise<void> {
	const [url] = args;
	if (!url) fail("usage: pika-node server <url> (credential on stdin) | pika-node server clear");
	ensureDirs(p);
	const config = loadConfig(p);
	if (url === "clear") {
		delete config.server;
		saveConfig(p, config);
		process.stdout.write("server cleared; restart the daemon to disconnect now\n");
		return;
	}
	if (!/^https?:\/\/[^/]+/.test(url!)) fail("the server URL must start with http:// or https://");
	let credential = process.env.PIKA_NODE_CREDENTIAL ?? "";
	if (!credential) {
		credential = await readStdin("node credential (from `pika node create`): ");
	}
	credential = credential.trim();
	if (!CREDENTIAL.test(credential)) fail("that is not a pkn_ node credential");
	config.server = { url: url!.replace(/\/+$/, ""), credential };
	saveConfig(p, config);
	process.stdout.write(`server set to ${config.server.url}; a running daemon connects within 5 s or at its next retry\n`);
}

function resolveServiceBinPath(p: Paths): string {
	// Prefer the stable `$PIKA_NODE_HOME/runtime/current/...` symlink when present so OS service restarts
	// follow future self-upgrades instead of remaining pinned to an old `runtime/releases/b<N>-<ver>/` path.
	const stableCli = join(p.runtimeLink, "packages", "pika-node", "src", "cli.ts");
	return existsSync(stableCli) ? stableCli : fileURLToPath(import.meta.url);
}

async function waitForDaemonSocket(p: Paths, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await alive(p.socket)) return true;
		await sleep(100);
	}
	return alive(p.socket);
}

export interface JoinLinkSnapshot {
	state: string;
	url?: string;
	node?: string;
	nodeName?: string;
	error?: string;
}

async function waitForLinkStatus(p: Paths, expectedUrl: string, timeoutMs: number): Promise<JoinLinkSnapshot | undefined> {
	const normalizedExpected = expectedUrl.replace(/\/+$/, "");
	const deadline = Date.now() + timeoutMs;
	let latest: JoinLinkSnapshot | undefined;
	while (Date.now() < deadline) {
		try {
			const parsed = JSON.parse(readFileSync(p.state, "utf8")) as { link?: JoinLinkSnapshot };
			if (parsed.link) {
				latest = parsed.link;
				const matchesUrl = !parsed.link.url || parsed.link.url.replace(/\/+$/, "") === normalizedExpected;
				if (matchesUrl && (parsed.link.state === "online" || (parsed.link.state === "offline" && parsed.link.error))) {
					return parsed.link;
				}
			}
		} catch {
			/* state.json not written yet */
		}
		await sleep(150);
	}
	return latest;
}

export interface JoinActivationResult {
	serviceSpec: ServiceSpec;
	startedDirectly: boolean;
	daemonRunning: boolean;
	linkState?: JoinLinkSnapshot;
}

/**
 * Installs the user-level OS background service and ensures the daemon is running and connecting
 * right after `pika-node join` succeeds. Falls back cleanly to `pika-node start` when the OS service
 * manager is unavailable (e.g. containers or headless SSH sessions without systemd user bus).
 */
export async function activateJoinedNode(
	p: Paths,
	serverUrl: string,
	deps: {
		installServiceFn?: typeof installService;
		startFn?: (paths: Paths, quiet?: boolean) => Promise<number>;
		stopFn?: (paths: Paths, quiet?: boolean) => Promise<void>;
		aliveFn?: (socketPath: string) => Promise<boolean>;
		waitForSocketFn?: (paths: Paths, timeoutMs: number) => Promise<boolean>;
		waitForLinkFn?: (paths: Paths, expectedUrl: string, timeoutMs: number) => Promise<JoinLinkSnapshot | undefined>;
		binPath?: string;
		nodePath?: string;
		stdout?: Pick<NodeJS.WritableStream, "write">;
		stderr?: Pick<NodeJS.WritableStream, "write">;
	} = {},
): Promise<JoinActivationResult> {
	const aliveFn = deps.aliveFn ?? alive;
	const stopFn = deps.stopFn ?? ((paths, quiet) => stop(paths, quiet));
	const startFn = deps.startFn ?? ((paths, quiet) => start(paths, quiet));
	const installServiceFn = deps.installServiceFn ?? installService;
	const waitForSocketFn = deps.waitForSocketFn ?? waitForDaemonSocket;
	const waitForLinkFn = deps.waitForLinkFn ?? waitForLinkStatus;
	const stdout = deps.stdout ?? process.stdout;
	const stderr = deps.stderr ?? process.stderr;

	// If an older daemon is already holding the socket, stop it so the OS service (or fresh daemon)
	// cleanly takes ownership and connects immediately with the newly enrolled credential.
	if (await aliveFn(p.socket)) {
		try {
			await stopFn(p, true);
		} catch {
			/* continue and let service restart / start recover */
		}
	}

	const spec = await installServiceFn({
		paths: p,
		binPath: deps.binPath ?? resolveServiceBinPath(p),
		nodePath: deps.nodePath ?? process.execPath,
	});

	let startedDirectly = false;
	let daemonRunning = false;

	if (spec.platform !== "container" && spec.activated !== false) {
		stdout.write(`service (${spec.platform}): ${spec.targetPath ?? spec.platform}\n`);
		if (spec.lingerGuidance) {
			stdout.write(`note: systemd user lingering is disabled — ${spec.lingerGuidance} (keeps pika-node online after logout)\n`);
		}
		if (spec.activationError) {
			stderr.write(`pika-node: warning: ${spec.activationError}\n`);
		}
		daemonRunning = await waitForSocketFn(p, 5_000);
		if (!daemonRunning) {
			stderr.write(`pika-node: background service did not answer on ${p.socket}; starting daemon directly...\n`);
			await startFn(p, true);
			startedDirectly = true;
			daemonRunning = await aliveFn(p.socket);
		}
	} else {
		if (spec.activationError) {
			stderr.write(`pika-node: could not activate ${spec.platform} background service (${spec.activationError}); starting daemon directly...\n`);
		}
		await startFn(p, true);
		startedDirectly = true;
		daemonRunning = await aliveFn(p.socket);
	}

	const linkState = daemonRunning ? await waitForLinkFn(p, serverUrl, 5_000) : undefined;
	if (linkState?.state === "online") {
		stdout.write(`daemon: online (${serverUrl})\n`);
	} else if (linkState?.error) {
		stderr.write(`pika-node: daemon started, but server link is ${linkState.state} (${linkState.error}); run 'pika-node status' to inspect\n`);
	} else if (daemonRunning) {
		stdout.write(`daemon: running (connecting to ${serverUrl}; run 'pika-node status' to verify)\n`);
	}

	return {
		serviceSpec: spec,
		startedDirectly,
		daemonRunning,
		linkState,
	};
}

async function joinCmd(p: Paths, args: string[]): Promise<void> {
	// Reject tickets accidentally passed anywhere in argv!
	if (args.some((arg) => arg.includes("pkt_"))) {
		return fail("join ticket must be provided via prompt/stdin, never in argv");
	}
	let skipService = false;
	const positional: string[] = [];
	for (const arg of args) {
		if (arg === "--no-service" || arg === "--skip-service") {
			skipService = true;
		} else if (arg.startsWith("-")) {
			return fail(`unknown option for join: ${arg}`);
		} else {
			positional.push(arg);
		}
	}
	const [url] = positional;
	if (!url || positional.length > 1) {
		return fail("usage: pika-node join <PIKA_URL> [--no-service] (join ticket is read strictly from prompt/stdin, never argv)");
	}
	const ticket = await readStdin("join ticket (pkt_<secret>.<adminSpkiSha256>): ");
	if (!ticket) {
		return fail("empty join ticket; paste pkt_<secret>.<adminSpkiSha256> and press Enter");
	}
	try {
		const result = await joinNode({
			paths: p,
			serverUrl: url,
			ticket,
			onRetry: ({ attempt, maxAttempts, error, delayMs }) => {
				process.stderr.write(`pika-node: join attempt ${attempt}/${maxAttempts} failed (${error}); retrying in ${delayMs}ms...\n`);
			},
		});
		process.stdout.write(`joined ${url} as ${result.nodeName} (${result.nodeId})\n`);
	} catch (error) {
		if (error instanceof NodeError) return fail(error.message);
		throw error;
	}
	if (!skipService) {
		await activateJoinedNode(p, url);
	}
}

async function serviceCmd(p: Paths, args: string[]): Promise<void> {
	const [action = "install", ...rest] = args;
	if (action !== "install") fail("usage: pika-node service install [--dry-run]");
	const dryRun = rest.includes("--dry-run");
	const binPath = resolveServiceBinPath(p);
	const spec = await installService({ paths: p, binPath, nodePath: process.execPath, dryRun });
	process.stdout.write(`service (${spec.platform}): ${spec.targetPath ?? "container"}\n`);
	if (spec.lingerGuidance) {
		process.stdout.write(`${spec.lingerGuidance}\n`);
	}
	if (!dryRun && spec.activated === false && spec.activationError) {
		fail(`failed to activate ${spec.platform} service: ${spec.activationError}`);
	}
}

async function upgradeCmd(p: Paths, args: string[]): Promise<void> {
	const force = args.includes("--force");
	const stageOnly = args.includes("--stage-only");
	const config = loadConfig(p);
	const currentBuildNumber = Math.max(BUILD_NUMBER, config.buildNumber ?? 0);

	// Query live daemon drain status via socket (fail closed if alive and idle cannot be confirmed).
	let latestIdle = await confirmDaemonIdle(p);
	const activeRunsCount = (): number => {
		if (!latestIdle.running || latestIdle.confirmedIdle) return 0;
		return latestIdle.activeRuns && latestIdle.activeRuns > 0 ? latestIdle.activeRuns : 1;
	};
	const waitForDrain = async (timeoutMs: number): Promise<boolean> => {
		const deadline = Date.now() + Math.max(0, timeoutMs);
		while (activeRunsCount() > 0) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			await sleep(Math.min(250, remaining));
			latestIdle = await confirmDaemonIdle(p);
		}
		return true;
	};

	const result = await performUpgrade({
		paths: p,
		config,
		saveConfig: (next) => saveConfig(p, next),
		currentVersion: VERSION,
		currentBuildNumber,
		force,
		activeRunsCount,
		waitForDrain,
		deferRuntimeSwitch: !stageOnly,
		...(!stageOnly
			? {
					activateTarget: async (ctx) => {
						const activated = await runSupervisedActivation({
							home: p.home,
							targetDir: ctx.releaseDir,
							targetVersion: ctx.targetVersion,
							targetBuildNumber: ctx.targetBuildNumber,
							...(ctx.previousDir ? { previousDir: ctx.previousDir } : {}),
							previousEntry: fileURLToPath(import.meta.url),
							previousVersion: VERSION,
							previousBuildNumber: currentBuildNumber,
							stopIfPreviouslyStopped: true,
						});
						return { version: activated.version, buildNumber: activated.buildNumber };
					},
				}
			: {}),
	});
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

function configCmd(p: Paths, args: string[]): void {
	const [action, key, value] = args;
	if (action !== "set") {
		fail("usage: pika-node config set <desktop|auto-upgrade|auto-upgrade-interval> <value>");
	}
	ensureDirs(p);
	const config = loadConfig(p);
	if (key === "desktop") {
		if (value !== "off" && value !== "view" && value !== "control") {
			fail("usage: pika-node config set desktop <off|view|control>");
		}
		config.desktop = value as DesktopCapability;
		saveConfig(p, config);
		process.stdout.write(`desktop capability set to ${config.desktop}\n`);
		return;
	}
	if (key === "auto-upgrade") {
		if (value !== "on" && value !== "off") {
			fail("usage: pika-node config set auto-upgrade <on|off>");
		}
		const prevAuto =
			config.autoUpgrade && typeof config.autoUpgrade === "object" && !Array.isArray(config.autoUpgrade)
				? { ...config.autoUpgrade }
				: {};
		prevAuto.enabled = value === "on";
		config.autoUpgrade = prevAuto;
		saveConfig(p, config);
		process.stdout.write(`idle auto-upgrade set to ${value}\n`);
		return;
	}
	if (key === "auto-upgrade-interval") {
		const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
		if (!Number.isSafeInteger(parsed) || parsed < 15 || parsed > 10_080) {
			fail("usage: pika-node config set auto-upgrade-interval <15..10080>");
		}
		const prevAuto =
			config.autoUpgrade && typeof config.autoUpgrade === "object" && !Array.isArray(config.autoUpgrade)
				? { ...config.autoUpgrade }
				: {};
		prevAuto.checkIntervalMinutes = parsed;
		config.autoUpgrade = prevAuto;
		saveConfig(p, config);
		process.stdout.write(`auto-upgrade check interval set to ${parsed} minutes\n`);
		return;
	}
	fail("usage: pika-node config set <desktop|auto-upgrade|auto-upgrade-interval> <value>");
}

async function main(argv: string[]): Promise<void> {
	const p = defaultPaths();
	const [command, ...rest] = argv;
	switch (command) {
		case "--build-info":
			process.stdout.write(`${JSON.stringify({ version: VERSION, buildNumber: BUILD_NUMBER })}\n`);
			return;
		case "start":
			await start(p);
			return;
		case "stop":
			return stop(p);
		case "status":
			return status(p);
		case "run": {
			const running = await runDaemon(p, { exitOnStop: true });
			if (!running) process.exit(0);
			return;
		}
		case "attach":
			return attach(p);
		case "clients":
			return clients(p, rest);
		case "identity":
		case "fingerprint": {
			ensureDirs(p);
			const identity = await loadIdentity(p);
			process.stdout.write(`${displayFingerprint(identity.fingerprint)}\n${identity.fingerprint}\n`);
			return;
		}
		case "server":
			return server(p, rest);
		case "join":
			return joinCmd(p, rest);
		case "service":
			return serviceCmd(p, rest);
		case "upgrade":
			return upgradeCmd(p, rest);
		case "config":
			configCmd(p, rest);
			return;
		case "--version":
		case "version":
			process.stdout.write(`${VERSION}\n`);
			return;
		case undefined:
		case "help":
		case "--help":
		case "-h":
			process.stdout.write(`${USAGE}\n`);
			return;
		default:
			fail(`unknown command ${command}\n\n${USAGE}`);
	}
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
	main(process.argv.slice(2)).catch((error) => fail((error as Error).stack ?? String(error)));
}
