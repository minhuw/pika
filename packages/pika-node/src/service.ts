/**
 * User-level OS service installers for `pika-node` (RFC-004 §3.1.3):
 * macOS `launchd` LaunchAgent, Linux `systemd --user` (with `loginctl` linger check),
 * Windows Task Scheduler (`schtasks`), and container foreground fallback.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { Paths } from "./paths.ts";

export const LAUNCHD_LABEL = "com.pika.node";
export const SYSTEMD_UNIT_NAME = "pika-node.service";
export const WINDOWS_TASK_NAME = "PikaNode";

export const POSIX_STANDARD_BINS = [
	"/opt/homebrew/bin",
	"/opt/homebrew/sbin",
	"/usr/local/bin",
	"/opt/local/bin",
	"/usr/bin",
	"/bin",
	"/usr/sbin",
	"/sbin",
] as const;

export type ServicePlatform = "darwin" | "linux" | "win32" | "container";
export type LingerStatus = "enabled" | "disabled" | "unknown" | "not_applicable";
export type ServiceExecFn = (cmd: string, args: string[]) => string | undefined;

export interface ServiceSpec {
	platform: ServicePlatform;
	targetPath?: string;
	content: string;
	commands: string[];
	lingerStatus: LingerStatus;
	lingerGuidance?: string;
}

const defaultExec: ServiceExecFn = (cmd, args) => {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
	} catch {
		return undefined;
	}
};

export function escapeXml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function quoteSystemdArg(arg: string): string {
	if (/^[A-Za-z0-9_./:@+-]+$/.test(arg)) return arg;
	return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function dedupeStrings(items: Array<string | undefined>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const trimmed = item?.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

/**
 * Builds a deterministic `PATH` string for OS service definitions so `launchd` / `systemd`
 * can locate Node.js and standard user/Homebrew binaries without inheriting a login shell.
 */
export function buildServicePathEnv(options: {
	homeDir: string;
	nodePath?: string;
	envPath?: string;
	platform?: NodeJS.Platform;
}): string {
	const platform = options.platform ?? process.platform;
	const sep = platform === "win32" ? ";" : ":";
	return dedupeStrings([
		options.nodePath ? dirname(options.nodePath) : undefined,
		...(platform !== "win32" ? [join(options.homeDir, ".local", "bin"), ...POSIX_STANDARD_BINS] : []),
		...(options.envPath ? options.envPath.split(sep) : []),
	]).join(sep);
}

/**
 * Extracts a live PID from either `launchctl print gui/<uid>/com.pika.node` (`pid = 1234`)
 * or `launchctl list com.pika.node` (`"PID" = 1234;`). Returns `undefined` when crashed/stopped.
 */
export function parseLaunchctlServicePid(output: string | undefined): number | undefined {
	if (typeof output !== "string" || !output.trim()) return undefined;
	const match = /\bpid\s*=\s*([1-9]\d*)/i.exec(output) ?? /"PID"\s*=\s*([1-9]\d*)\s*;/.exec(output);
	if (!match?.[1]) return undefined;
	const pid = Number.parseInt(match[1], 10);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * Detects the service platform, falling back to `"container"` when running inside Docker/container environments.
 */
export function detectServicePlatform(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): ServicePlatform {
	const resolvedPlatform = platform ?? process.platform;
	const resolvedEnv = env ?? process.env;

	if (
		(typeof resolvedEnv.container === "string" && resolvedEnv.container.trim().length > 0) ||
		resolvedEnv.PIKA_CONTAINER === "1" ||
		(typeof resolvedEnv.KUBERNETES_SERVICE_HOST === "string" && resolvedEnv.KUBERNETES_SERVICE_HOST.length > 0)
	) {
		return "container";
	}

	if (resolvedPlatform === "linux" && existsSync("/.dockerenv")) {
		return "container";
	}

	if (resolvedPlatform === "darwin") return "darwin";
	if (resolvedPlatform === "linux") return "linux";
	if (resolvedPlatform === "win32") return "win32";
	return "container";
}

/**
 * Checks whether `systemd` user lingering is enabled via `loginctl show-user <user> -p Linger`.
 */
export function checkLinuxLinger(user?: string, execFn?: ServiceExecFn): { status: LingerStatus; guidance?: string } {
	let targetUser = user;
	if (!targetUser) {
		try {
			targetUser = process.env.USER || userInfo().username;
		} catch {
			targetUser = process.env.USER || "";
		}
	}
	if (!targetUser) {
		return { status: "unknown" };
	}

	const run = execFn ?? defaultExec;
	const output = run("loginctl", ["show-user", targetUser, "-p", "Linger"]);
	if (output === undefined) {
		return { status: "unknown" };
	}

	const match = /^\s*Linger\s*=\s*(yes|no)\s*$/im.exec(output);
	if (!match?.[1]) {
		return { status: "unknown" };
	}
	if (match[1].toLowerCase() === "yes") {
		return { status: "enabled" };
	}
	return {
		status: "disabled",
		guidance: `Run: loginctl enable-linger ${targetUser}`,
	};
}

/**
 * Renders the macOS LaunchAgent plist (`com.pika.node`) including `PIKA_NODE_HOME`, `HOME`, and `PATH`.
 */
export function renderLaunchdPlist(options: {
	paths: Pick<Paths, "home" | "daemonLog">;
	binPath: string;
	nodePath?: string;
	homeDir?: string;
	pathEnv?: string;
}): string {
	const args = options.nodePath ? [options.nodePath, options.binPath, "run"] : [options.binPath, "run"];
	const envEntries: Array<[string, string]> = [["PIKA_NODE_HOME", options.paths.home]];
	if (options.homeDir) envEntries.push(["HOME", options.homeDir]);
	const resolvedPath =
		options.pathEnv ?? buildServicePathEnv({ homeDir: options.homeDir ?? homedir(), nodePath: options.nodePath, platform: "darwin" });
	if (resolvedPath) envEntries.push(["PATH", resolvedPath]);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCHD_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${args.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`).join("\n")}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${envEntries.map(([k, v]) => `\t\t<key>${escapeXml(k)}</key>\n\t\t<string>${escapeXml(v)}</string>`).join("\n")}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
\t<key>StandardOutPath</key>
\t<string>${escapeXml(options.paths.daemonLog)}</string>
\t<key>StandardErrorPath</key>
\t<string>${escapeXml(options.paths.daemonLog)}</string>
</dict>
</plist>
`;
}

/**
 * Renders the Linux `systemd --user` unit file (`pika-node.service`).
 */
export function renderSystemdUnit(options: { paths: Pick<Paths, "home">; binPath: string; nodePath?: string }): string {
	const execParts = options.nodePath
		? [quoteSystemdArg(options.nodePath), quoteSystemdArg(options.binPath), "run"]
		: [quoteSystemdArg(options.binPath), "run"];
	const envLine = options.paths.home.includes(" ")
		? `Environment="PIKA_NODE_HOME=${options.paths.home.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
		: `Environment=PIKA_NODE_HOME=${options.paths.home}`;
	return `[Unit]
Description=Pika Node Daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${execParts.join(" ")}
Restart=always
RestartSec=2
${envLine}

[Install]
WantedBy=default.target
`;
}

/**
 * Builds argument list for Windows `schtasks /CREATE /F /SC ONLOGON /TN PikaNode /TR ...`.
 */
export function renderWindowsSchtasksArgs(options: { paths: Pick<Paths, "home">; binPath: string; nodePath?: string }): string[] {
	const taskRun = options.nodePath ? `"${options.nodePath}" "${options.binPath}" run` : `"${options.binPath}" run`;
	return ["/CREATE", "/F", "/SC", "ONLOGON", "/TN", WINDOWS_TASK_NAME, "/TR", taskRun];
}

export function buildServiceSpec(options: {
	paths: Pick<Paths, "home" | "daemonLog">;
	binPath: string;
	nodePath?: string;
	homeDir?: string;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	user?: string;
	execFn?: ServiceExecFn;
}): ServiceSpec {
	const servicePlatform = detectServicePlatform(options.platform, options.env);
	const resolvedHome = options.homeDir ?? homedir();

	if (servicePlatform === "darwin") {
		const targetPath = join(resolvedHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
		return {
			platform: "darwin",
			targetPath,
			content: renderLaunchdPlist({
				paths: options.paths,
				binPath: options.binPath,
				nodePath: options.nodePath,
				homeDir: resolvedHome,
				pathEnv: buildServicePathEnv({
					homeDir: resolvedHome,
					nodePath: options.nodePath,
					envPath: options.env?.PATH,
					platform: "darwin",
				}),
			}),
			commands: [`launchctl unload ${targetPath}`, `launchctl load -w ${targetPath}`],
			lingerStatus: "not_applicable",
		};
	}

	if (servicePlatform === "linux") {
		const targetPath = join(resolvedHome, ".config", "systemd", "user", SYSTEMD_UNIT_NAME);
		const linger = checkLinuxLinger(options.user, options.execFn);
		return {
			platform: "linux",
			targetPath,
			content: renderSystemdUnit(options),
			commands: ["systemctl --user daemon-reload", `systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`],
			lingerStatus: linger.status,
			...(linger.guidance ? { lingerGuidance: linger.guidance } : {}),
		};
	}

	if (servicePlatform === "win32") {
		const args = renderWindowsSchtasksArgs(options);
		const command = `schtasks ${args.join(" ")}`;
		return {
			platform: "win32",
			content: `${command}\n`,
			commands: [command],
			lingerStatus: "not_applicable",
		};
	}

	const runCmd = options.nodePath
		? `PIKA_NODE_HOME=${options.paths.home} ${options.nodePath} ${options.binPath} run`
		: `PIKA_NODE_HOME=${options.paths.home} ${options.binPath} run`;
	return {
		platform: "container",
		content: `# Container environment detected; run pika-node in the foreground under your container supervisor:\n${runCmd}\n`,
		commands: [runCmd],
		lingerStatus: "not_applicable",
	};
}

/**
 * Installs (or previews with `dryRun: true`) the OS-level background service for `pika-node`.
 */
export async function installService(options: {
	paths: Pick<Paths, "home" | "daemonLog">;
	binPath: string;
	nodePath?: string;
	homeDir?: string;
	dryRun?: boolean;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	user?: string;
	execFn?: ServiceExecFn;
}): Promise<ServiceSpec> {
	const spec = buildServiceSpec(options);
	if (options.dryRun) {
		return spec;
	}

	const run = options.execFn ?? defaultExec;

	if (spec.platform === "darwin" && spec.targetPath) {
		mkdirSync(dirname(spec.targetPath), { recursive: true });
		writeFileSync(spec.targetPath, spec.content, { mode: 0o644 });
		run("launchctl", ["unload", spec.targetPath]);
		run("launchctl", ["load", "-w", spec.targetPath]);
	} else if (spec.platform === "linux" && spec.targetPath) {
		mkdirSync(dirname(spec.targetPath), { recursive: true });
		writeFileSync(spec.targetPath, spec.content, { mode: 0o644 });
		run("systemctl", ["--user", "daemon-reload"]);
		run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]);
	} else if (spec.platform === "win32") {
		run("schtasks", renderWindowsSchtasksArgs(options));
	}

	return spec;
}
