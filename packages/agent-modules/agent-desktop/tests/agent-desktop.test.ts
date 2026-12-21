import * as fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type CreateAgentSessionRuntimeFactory,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { createAgentHostContext } from "../../host-context.ts";
import {
	AGENT_DESKTOP_STATUS_KEY,
	createModule as createAgentDesktopModule,
	deriveDesktopSessionId,
	formatDesktopStatus,
	INSTALL_HINT,
	MAX_RESULT_LINES,
	MAX_SCREENSHOT_BYTES,
	META_SUBCOMMANDS,
	parseAgentDesktopArgv,
	PHYSICAL_SUBCOMMANDS,
	resolveBundledAgentDesktop,
	runAgentDesktop,
	type AgentDesktopToolDetails,
	type ParsedAgentDesktopArgv,
} from "../index.ts";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const skillsRoot = path.join(repoRoot, "packages/agent-modules/agent-desktop/skills");
const skillDir = path.join(skillsRoot, "agent-desktop");

const ONE_BY_ONE_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const EMPTY_PARSED: ParsedAgentDesktopArgv = {
	explicitSession: undefined,
	hasHeadedFlag: false,
	hasStdinFlag: false,
	subcommand: undefined,
	sessionAction: undefined,
	sessionTargetId: undefined,
	screenshotPath: undefined,
};

interface RecordedInvocation {
	argv: string[];
	cwd: string;
	session: string | undefined;
	stdin: string;
}

let sandboxRoot: string;
let projectCwd: string;
let agentDir: string;
let sessionDir: string;
let fakeBinPath: string;
let logFilePath: string;
let savedEnv: Record<string, string | undefined>;

async function createFakeAgentDesktopBinary(binPath: string, logPath: string): Promise<void> {
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const argv = process.argv.slice(2);
const logFile = ${JSON.stringify(logPath)};
const pngB64 = ${JSON.stringify(ONE_BY_ONE_PNG_BASE64)};
const log = (stdin) => fs.appendFileSync(logFile, JSON.stringify({ argv, cwd: process.cwd(), session: process.env.AGENT_DESKTOP_SESSION, stdin }) + "\\n", "utf8");
const reply = (command, data, ok = true, error) => process.stdout.write(JSON.stringify({ version: "2.6", ok, command, ...(ok ? { data } : { error }) }) + "\\n");

if (argv.includes("hang")) {
	log("");
	setTimeout(() => process.exit(0), 60000);
	return;
}

(async () => {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	const stdin = Buffer.concat(chunks).toString("utf8");
	log(stdin);

	const globalVal = new Set(["--session", "-s", "--agent-id", "--wait-for", "-w", "--wait-timeout", "--screenshot"]);
	const shotVal = new Set(["--app", "--window-id", "--screen", "--format", "--quality", "-q", "--region", "--output", "-o"]);
	const sessVal = new Set(["--app", "--window-id", "--name"]);
	let explicitSession, subcommand, subIdx = -1, endOfFlags = false, isHelp = false;

	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i];
		if (!endOfFlags) {
			if (tok === "--") { endOfFlags = true; continue; }
			if (tok === "--session" || tok === "-s") { explicitSession = argv[++i]; continue; }
			if (tok.startsWith("--session=") || tok.startsWith("-s=")) { explicitSession = tok.slice(tok.indexOf("=") + 1); continue; }
			if (globalVal.has(tok) || (subcommand === "screenshot" && shotVal.has(tok))) { i++; continue; }
			if (tok === "--help" || tok === "-h") { isHelp = true; continue; }
			if (subcommand === undefined && (tok === "--version" || tok === "-V")) { subcommand = tok; subIdx = i; continue; }
			if (tok.startsWith("-")) continue;
		}
		if (subcommand === undefined) { subcommand = tok; subIdx = i; }
	}

	if (isHelp) {
		process.stdout.write("Usage: agent-desktop " + (subcommand || "<command>") + " [options]\\n");
	} else if (subcommand === "flood") {
		process.stdout.write(Array.from({ length: 2500 }, (_, i) => "line-" + i + "-payload").join("\\n") + "\\n");
	} else if (subcommand === "hold-stdio") {
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 5000)"], { detached: true, stdio: ["ignore", 1, 2] });
		sleeper.unref();
		reply("hold-stdio", { pid: sleeper.pid });
	} else if (subcommand === "fail") {
		reply("fail", undefined, false, { code: "ACTION_FAILED", message: "simulated desktop error" });
		process.exitCode = 1;
	} else if (subcommand === "status" || subcommand === "doctor") {
		reply(subcommand, { adapter: "macos-ax", healthy: true, permissions: { accessibility: true, screen_recording: true }, session: process.env.AGENT_DESKTOP_SESSION || null });
	} else if (subcommand === "permissions") {
		reply("permissions", { accessibility: true, screen_recording: true, guide: argv.includes("--guide") ? "System Settings > Privacy & Security > Accessibility" : undefined });
	} else if (subcommand === "skills") {
		reply("skills", { skill: argv[subIdx + 2] || "desktop", content: "# agent-desktop core guide\\nsnapshot --app Notes -i -> click @s1:e1 -> screenshot" });
	} else if (subcommand === "session") {
		let action, posId;
		for (let i = subIdx + 1; i < argv.length; i++) {
			const tok = argv[i];
			if (globalVal.has(tok) || sessVal.has(tok)) { i++; continue; }
			if (tok.startsWith("-")) continue;
			if (!action) action = tok; else if (!posId) posId = tok;
		}
		if (action === "start") reply("session start", { session_id: process.env.FAKE_SESSION_START_ID || explicitSession || "sess-started-1" });
		else if (action === "end") reply("session end", { ended: true, session_id: posId || explicitSession || process.env.AGENT_DESKTOP_SESSION || null });
		else reply("session", { sessions: [] });
	} else if (subcommand === "screenshot") {
		if (argv.includes("ScreenDeniedExit0") || argv.includes("ScreenDeniedExit1")) {
			reply("screenshot", undefined, false, { code: "PERM_DENIED", message: "Screen Recording denied" });
			process.exitCode = argv.includes("ScreenDeniedExit0") ? 0 : 1;
			return;
		}
		let targetPath, shotEnd = false;
		for (let i = subIdx + 1; i < argv.length; i++) {
			const tok = argv[i];
			if (!shotEnd) {
				if (tok === "--") { shotEnd = true; continue; }
				if (tok === "--output" || tok === "-o") { targetPath = argv[++i]; continue; }
				if (tok.startsWith("--output=")) { targetPath = tok.slice("--output=".length); continue; }
				if (globalVal.has(tok) || shotVal.has(tok)) { i++; continue; }
				if (tok.startsWith("-")) continue;
			}
			if (targetPath === undefined) targetPath = tok;
		}
		if (targetPath) {
			const resolved = path.resolve(process.cwd(), targetPath);
			fs.mkdirSync(path.dirname(resolved), { recursive: true });
			fs.writeFileSync(resolved, Buffer.from(pngB64, "base64"));
			reply("screenshot", { path: resolved, format: "png", width: 1, height: 1 });
		} else {
			reply("screenshot", { base64: pngB64, format: "png", width: 1, height: 1 });
		}
	} else if (subcommand === "snapshot") {
		reply("snapshot", { snapshot_id: "s1", app: "Notes", tree: '- window "Notes" [@s1:e1]\\n  - textArea "Body" [@s1:e2]\\n  - button "Save" [@s1:e3]' });
	} else {
		reply(subcommand || "unknown", { argv, session: process.env.AGENT_DESKTOP_SESSION || null, stdinReceived: stdin.length > 0 });
	}
})();
`;
	await writeFile(binPath, script, "utf8");
	await chmod(binPath, 0o755);
}

async function readInvocations(): Promise<RecordedInvocation[]> {
	if (!fs.existsSync(logFilePath)) return [];
	return (await readFile(logFilePath, "utf8"))
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as RecordedInvocation);
}

beforeEach(async () => {
	sandboxRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-agent-desktop-test-")));
	projectCwd = path.join(sandboxRoot, "project");
	agentDir = path.join(sandboxRoot, "agent");
	sessionDir = path.join(sandboxRoot, "sessions");
	fakeBinPath = path.join(sandboxRoot, "fake-agent-desktop");
	logFilePath = path.join(sandboxRoot, "invocations.jsonl");

	await Promise.all([mkdir(projectCwd, { recursive: true }), mkdir(agentDir, { recursive: true }), mkdir(sessionDir, { recursive: true })]);
	await createFakeAgentDesktopBinary(fakeBinPath, logFilePath);

	savedEnv = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		AGENT_DESKTOP_BIN: process.env.AGENT_DESKTOP_BIN,
		AGENT_DESKTOP_SESSION: process.env.AGENT_DESKTOP_SESSION,
	};
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.AGENT_DESKTOP_BIN = fakeBinPath;
	delete process.env.AGENT_DESKTOP_SESSION;
});

afterEach(async () => {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	await rm(sandboxRoot, { recursive: true, force: true });
});

describe("1 — Skill discovery and frontmatter contracts", () => {
	it("discovers the agent-desktop skill via Pi's DefaultResourceLoader with valid frontmatter and workflow guidance", async () => {
		const loader = new DefaultResourceLoader({
			cwd: projectCwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			noPromptTemplates: true,
			additionalSkillPaths: [skillsRoot],
		});
		await loader.reload();

		const { skills, diagnostics } = loader.getSkills();
		expect(diagnostics).toEqual([]);
		const matches = skills.filter((s) => s.name === "agent-desktop");
		expect(matches).toHaveLength(1);
		const [skill] = matches;
		expect(skill!.filePath).toBe(path.join(skillDir, "SKILL.md"));
		expect(skill!.baseDir).toBe(skillDir);
		expect(skill!.disableModelInvocation).toBe(false);
		expect(skill!.description).toContain("agent-desktop");

		const skillContent = await readFile(skill!.filePath, "utf8");
		for (const expected of ["agent_desktop", "skills get desktop", "skills get platform", "headed", "--stdin"]) {
			expect(skillContent).toContain(expected);
		}
		expect(skillContent).toMatch(/@[A-Za-z0-9_<>-]+:e[A-Za-z0-9_<>-]+/);
		expect(skillContent).not.toContain(repoRoot);
	});
});

describe("2 — Argv parsing, session ID derivation, and status formatting", () => {
	it("derives sanitized Pi-scoped desktop session IDs within 1..64 [A-Za-z0-9_-] characters and falls back to pi-default", () => {
		expect(deriveDesktopSessionId()).toBe("pi-default");
		expect(deriveDesktopSessionId({ sessionId: "   " })).toBe("pi-default");
		expect(deriveDesktopSessionId({ sessionId: "!!!@@@" })).toBe("pi-default");
		expect(deriveDesktopSessionId({ sessionId: "abc-123_XYZ" })).toBe("pi-abc-123_XYZ");
		expect(deriveDesktopSessionId({ sessionManager: { getSessionId: () => "session/with spaces & symbols!" } })).toBe(
			"pi-session-with-spaces-symbols",
		);
		expect(deriveDesktopSessionId({ sessionManager: { getSessionFile: () => "/tmp/sessions/2026-session-xyz.jsonl" } })).toBe(
			"pi-2026-session-xyz",
		);

		const longDerived = deriveDesktopSessionId({ sessionId: "x".repeat(120) });
		expect(longDerived.startsWith("pi-")).toBe(true);
		expect(longDerived.length).toBeGreaterThanOrEqual(1);
		expect(longDerived.length).toBeLessThanOrEqual(64);
		expect(longDerived).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
	});

	it("parses global value flags, headed/stdin flags, session start/end, and screenshot flags vs positional path", () => {
		const cases: ReadonlyArray<[string[], Partial<ParsedAgentDesktopArgv>]> = [
			[
				["--session", "custom-1", "--agent-id", "bot-1", "--wait-for", "button:Save", "-w", "window:Main", "--wait-timeout", "5000", "--screenshot", "after.png", "click", "@s1:e1"],
				{ explicitSession: "custom-1", subcommand: "click" },
			],
			[["--session=custom-2", "--headed", "click", "@s1:e1"], { explicitSession: "custom-2", subcommand: "click", hasHeadedFlag: true }],
			[["--headed=true", "type", "@s1:e2", "--stdin"], { subcommand: "type", hasHeadedFlag: true, hasStdinFlag: true }],
			[["session", "start", "--app", "Notes"], { subcommand: "session", sessionAction: "start" }],
			[["session", "end"], { subcommand: "session", sessionAction: "end" }],
			[["session", "end", "sess-42"], { subcommand: "session", sessionAction: "end", sessionTargetId: "sess-42" }],
			[["screenshot", "--app", "Finder", "--window-id", "42", "--screen", "0"], { subcommand: "screenshot" }],
			[["screenshot", "--app", "Finder", "shots/finder.png"], { subcommand: "screenshot", screenshotPath: "shots/finder.png" }],
			[["screenshot", "shots/finder.png", "--window-id", "42"], { subcommand: "screenshot", screenshotPath: "shots/finder.png" }],
		];
		for (const [argv, expected] of cases) {
			expect(parseAgentDesktopArgv(argv)).toEqual({ ...EMPTY_PARSED, ...expected });
		}
	});

	it("formats desktop status and exports META_SUBCOMMANDS and PHYSICAL_SUBCOMMANDS", () => {
		expect(formatDesktopStatus(new Set())).toBeUndefined();
		expect(formatDesktopStatus(new Set(["pi-a"]))).toBe("desktop: pi-a");
		expect(formatDesktopStatus(new Set(["pi-a", "pi-b"]))).toBe("desktop: pi-a (+1)");
		expect(formatDesktopStatus(new Set(["pi-a", "pi-b", "pi-c"]))).toBe("desktop: pi-a (+2)");
		for (const cmd of ["status", "permissions", "skills"]) expect(META_SUBCOMMANDS.has(cmd)).toBe(true);
		for (const cmd of ["mouse-click", "double-click", "drag", "hover"]) expect(PHYSICAL_SUBCOMMANDS.has(cmd)).toBe(true);
	});
});

describe("3 — Direct execution (runAgentDesktop)", () => {
	it("executes with shell: false, isolates AGENT_DESKTOP_SESSION, and respects explicit --session or options.session", async () => {
		const markerPath = path.join(sandboxRoot, "pwned-marker");
		const literalArg = `@s1:e1 $(touch ${markerPath}); echo pwned`;
		const res = await runAgentDesktop({ argv: ["click", literalArg], session: "pi-session-1", cwd: projectCwd });
		expect(res).toMatchObject({ ok: true, status: "success", session: "pi-session-1" });
		expect(fs.existsSync(markerPath)).toBe(false);

		const invocations = await readInvocations();
		expect(invocations).toHaveLength(1);
		expect(invocations[0]).toMatchObject({ argv: ["click", literalArg], session: "pi-session-1" });

		const overrideRes = await runAgentDesktop({
			argv: ["--session", "override-sess", "snapshot", "--app", "Finder"],
			session: "pi-session-1",
			cwd: projectCwd,
		});
		expect(overrideRes).toMatchObject({ ok: true, session: "override-sess" });
		expect((await readInvocations()).at(-1)?.session).toBe("override-sess");
	});

	it("normalizes placeholder arguments (blank argv items, blank/'none' session & cwd, timeoutMs: 0, and @-prefixed cwd)", async () => {
		const res = await runAgentDesktop({ argv: ["status", "", "   "], session: "   ", cwd: "", stdin: "", timeoutMs: 0 });
		expect(res).toMatchObject({ ok: true, status: "success", session: "pi-default" });

		const noneRes = await runAgentDesktop({ argv: ["status"], session: "none", cwd: "none", timeoutMs: 0 });
		expect(noneRes).toMatchObject({ ok: true, session: "pi-default", cwd: process.cwd() });

		const atCwdRes = await runAgentDesktop({ argv: ["status"], cwd: `@${projectCwd}` });
		expect(atCwdRes).toMatchObject({ ok: true, cwd: projectCwd });

		const invocations = await readInvocations();
		expect(invocations[0]).toMatchObject({ argv: ["status"], session: "pi-default" });
		expect(invocations[2]!.cwd).toBe(projectCwd);
	});

	it("enforces the headed gate against smuggled --headed flags and physical subcommands unless headed: true is set", async () => {
		const rejectedArgvs = [
			["--headed", "click", "@s1:e1"],
			["click", "@s1:e1", "--headed"],
			["--headed=true", "click", "@s1:e1"],
			...["mouse-click", "double-click", "drag", "hover"].map((cmd) => [cmd, "@s1:e1"]),
		];
		for (const argv of rejectedArgvs) {
			expect(await runAgentDesktop({ argv, cwd: projectCwd })).toMatchObject({ ok: false, status: "error" });
		}
		expect(await readInvocations()).toEqual([]);

		const allowed = await runAgentDesktop({ argv: ["mouse-click", "@s1:e1"], headed: true, cwd: projectCwd });
		expect(allowed).toMatchObject({ ok: true, status: "success" });
		const invocations = await readInvocations();
		expect(invocations).toHaveLength(1);
		expect(invocations[0]!.argv).toEqual(["--headed", "mouse-click", "@s1:e1"]);
	});

	it("pipes exact UTF-8 stdin without exposing secrets in argv and closes stdin immediately when omitted or empty", async () => {
		const secret = "secret line 1\nline 2 — café 🔐";
		const piped = await runAgentDesktop({ argv: ["type", "@s1:e2", "--stdin"], stdin: secret, cwd: projectCwd });
		expect(piped.ok).toBe(true);
		expect(piped.argv.join(" ")).not.toContain("secret line 1");
		expect((await runAgentDesktop({ argv: ["type", "@s1:e2", "--stdin"], cwd: projectCwd, timeoutMs: 3000 })).ok).toBe(true);
		expect((await runAgentDesktop({ argv: ["type", "@s1:e2", "--stdin"], stdin: "", cwd: projectCwd, timeoutMs: 3000 })).ok).toBe(true);

		const invocations = await readInvocations();
		expect(invocations).toHaveLength(3);
		expect(invocations[0]).toMatchObject({ argv: ["type", "@s1:e2", "--stdin"], stdin: secret });
		expect(invocations[1]!.stdin).toBe("");
		expect(invocations[2]!.stdin).toBe("");
	});

	it("captures inline screenshots via temp file or explicit path, cleans up temp dir, and rejects JSON ok: false", async () => {
		const defaultShot = await runAgentDesktop({ argv: ["screenshot", "--app", "Finder"], session: "pi-shot-test", cwd: projectCwd });
		expect(defaultShot.ok).toBe(true);
		expect(defaultShot.image).toMatchObject({ mimeType: "image/png", data: ONE_BY_ONE_PNG_BASE64 });
		expect(defaultShot.image!.path).toMatch(/\.png$/);
		expect(fs.existsSync(defaultShot.image!.path)).toBe(false);
		expect(fs.existsSync(path.dirname(defaultShot.image!.path))).toBe(false);

		const customRelPath = "shots/finder.png";
		const customFullPath = path.join(projectCwd, customRelPath);
		const customShot = await runAgentDesktop({
			argv: ["screenshot", customRelPath, "--app", "Finder"],
			session: "pi-shot-test",
			cwd: projectCwd,
		});
		expect(customShot.ok).toBe(true);
		expect(customShot.image).toEqual({ data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png", path: customFullPath });
		expect(fs.existsSync(customFullPath)).toBe(true);

		expect(MAX_SCREENSHOT_BYTES).toBeGreaterThan(0);
		const oversizedShot = await runAgentDesktop({
			argv: ["screenshot", "shots/too-big.png", "--app", "Finder"],
			session: "pi-shot-test",
			cwd: projectCwd,
			maxScreenshotBytes: 16,
		});
		expect(oversizedShot.ok).toBe(true);
		expect(oversizedShot.image).toBeUndefined();
		expect(oversizedShot.message).toContain("Inline screenshot omitted");
		expect(oversizedShot.message).toContain("16-byte limit");

		for (const marker of ["ScreenDeniedExit0", "ScreenDeniedExit1"]) {
			const denied = await runAgentDesktop({
				argv: ["screenshot", customRelPath, "--app", marker],
				session: "pi-shot-test",
				cwd: projectCwd,
			});
			expect(denied).toMatchObject({ ok: false, status: "error" });
			expect(denied.image).toBeUndefined();
		}
	});

	it("settles promptly when a descendant holds stdout/stderr open, and handles timeout, truncation, and ENOENT", async () => {
		const start = performance.now();
		const holdRes = await runAgentDesktop({ argv: ["hold-stdio"], cwd: projectCwd, timeoutMs: 10_000 });
		const elapsedMs = performance.now() - start;
		try {
			const pid = (JSON.parse(holdRes.stdout.trim()) as { data?: { pid?: number } }).data?.pid;
			if (pid) process.kill(pid, "SIGKILL");
		} catch {}
		expect(holdRes.ok).toBe(true);
		expect(elapsedMs).toBeLessThan(1500);

		const floodRes = await runAgentDesktop({ argv: ["flood"], cwd: projectCwd });
		expect(floodRes).toMatchObject({ ok: true, status: "truncated", stdoutTruncated: true });
		expect(floodRes.stdout.split("\n").length).toBeLessThanOrEqual(MAX_RESULT_LINES);

		expect(await runAgentDesktop({ argv: ["hang"], cwd: projectCwd, timeoutMs: 150 })).toMatchObject({ ok: false, status: "timeout" });

		const missingRes = await runAgentDesktop({
			argv: ["status"],
			binary: path.join(sandboxRoot, "does-not-exist-agent-desktop"),
			cwd: projectCwd,
		});
		expect(missingRes).toMatchObject({ ok: false, status: "unavailable", message: INSTALL_HINT });
		expect(missingRes.stderr).toContain(INSTALL_HINT);
	});

	it("AC-16 respects -- end-of-flags and --help/-h without misclassifying subcommands, targets, or headed gating", async () => {
		const parseCases: ReadonlyArray<[string[], Partial<ParsedAgentDesktopArgv>]> = [
			[["type", "@s1:e1", "--", "--headed", "--stdin", "--session", "fake-sess", "--help", "-h"], { subcommand: "type" }],
			[["screenshot", "--app", "Finder", "--", "--shot.png"], { subcommand: "screenshot", screenshotPath: "--shot.png" }],
			[["session", "end", "--", "--weird-id"], { subcommand: "session", sessionAction: "end", sessionTargetId: "--weird-id" }],
			[["mouse-click", "--", "--help"], { subcommand: "mouse-click" }],
			[["screenshot", "--", "--help"], { subcommand: "screenshot", screenshotPath: "--help" }],
			[["--", "click", "@s1:e1"], { subcommand: "click" }],
			[["mouse-click", "--help"], { subcommand: "--help" }],
			[["double-click", "@s1:e1", "-h"], { subcommand: "-h" }],
			[["screenshot", "existing.png", "--help"], { subcommand: "--help" }],
			[["session", "end", "sess-1", "-h"], { subcommand: "-h" }],
			[["--help", "screenshot", "out.png"], { subcommand: "--help" }],
		];
		for (const [argv, expected] of parseCases) {
			expect(parseAgentDesktopArgv(argv)).toEqual({ ...EMPTY_PARSED, ...expected });
		}

		await writeFile(path.join(projectCwd, "preexisting.png"), Buffer.from(ONE_BY_ONE_PNG_BASE64, "base64"));

		const okRuns: ReadonlyArray<{ argv: string[]; headed?: boolean; noImage?: boolean }> = [
			{ argv: ["mouse-click", "--help"] },
			{ argv: ["double-click", "-h"], headed: true },
			{ argv: ["type", "@s1:e1", "--", "--headed"] },
			{ argv: ["screenshot", "--help"], noImage: true },
			{ argv: ["screenshot", "preexisting.png", "-h"], noImage: true },
		];
		for (const { argv, headed, noImage } of okRuns) {
			const res = await runAgentDesktop({ argv, headed, cwd: projectCwd });
			expect(res.ok).toBe(true);
			if (noImage) expect(res.image).toBeUndefined();
			expect((await readInvocations()).at(-1)?.argv).toEqual(argv);
		}

		expect(await runAgentDesktop({ argv: ["mouse-click", "--", "--help"], cwd: projectCwd })).toMatchObject({
			ok: false,
			status: "error",
		});

		const hyphenShot = await runAgentDesktop({ argv: ["screenshot", "--", "--shot.png"], cwd: projectCwd });
		expect(hyphenShot.ok).toBe(true);
		expect(hyphenShot.image?.path).toBe(path.join(projectCwd, "--shot.png"));
		expect((await readInvocations()).at(-1)?.argv).toEqual(["screenshot", "--", "--shot.png"]);
	});

	it("AC-16 distinguishes missing or non-directory cwd from missing CLI binary on ENOENT", async () => {
		const missingCwd = path.join(sandboxRoot, "does-not-exist-dir");
		const notADirPath = path.join(sandboxRoot, "not-a-dir.txt");
		await writeFile(notADirPath, "hello", "utf8");

		for (const [badCwd, expectedMsg] of [
			[missingCwd, "Working directory does not exist"],
			[notADirPath, "Working directory is not a directory"],
		] as const) {
			const res = await runAgentDesktop({ argv: ["status"], cwd: badCwd });
			expect(res).toMatchObject({ ok: false, status: "error" });
			expect(res.message).toContain(expectedMsg);
			expect(res.message).toContain(badCwd);
			expect(res.stderr).not.toContain(INSTALL_HINT);
		}

		const missingBinRes = await runAgentDesktop({
			argv: ["status"],
			binary: path.join(sandboxRoot, "missing-agent-desktop-bin"),
			cwd: projectCwd,
		});
		expect(missingBinRes).toMatchObject({ ok: false, status: "unavailable", message: INSTALL_HINT });
	});

	it("resolves and executes the bundled agent-desktop binary from node_modules when AGENT_DESKTOP_BIN is unset", async () => {
		const savedBin = process.env.AGENT_DESKTOP_BIN;
		delete process.env.AGENT_DESKTOP_BIN;
		try {
			const expectedBinDir = path.join("node_modules", "agent-desktop", "bin");
			const bundled = resolveBundledAgentDesktop();
			expect(bundled?.binary).toContain(expectedBinDir);
			expect(fs.existsSync(bundled!.binary)).toBe(true);
			if (os.platform() !== "win32") expect(() => fs.accessSync(bundled!.binary, fs.constants.X_OK)).not.toThrow();

			if (os.platform() === "darwin") {
				expect(bundled!.macosHelperPath).toContain(expectedBinDir);
				expect(fs.existsSync(bundled!.macosHelperPath!)).toBe(true);
				expect(() => fs.accessSync(bundled!.macosHelperPath!, fs.constants.X_OK)).not.toThrow();
			} else {
				expect(bundled!.macosHelperPath).toBeUndefined();
			}
			expect(resolveBundledAgentDesktop("freebsd", "x64")).toBeUndefined();

			const res = await runAgentDesktop({ argv: ["version"], cwd: projectCwd });
			expect(res).toMatchObject({ ok: true, status: "success", binary: bundled!.binary });
			const parsed = JSON.parse(res.stdout) as { command: string; data: { version: string } };
			expect(parsed).toMatchObject({ command: "version", data: { version: "1.3.1" } });
			expect(await readInvocations()).toEqual([]);
		} finally {
			if (savedBin === undefined) delete process.env.AGENT_DESKTOP_BIN;
			else process.env.AGENT_DESKTOP_BIN = savedBin;
		}
	});
});

describe("4 — Real Pi session integration, UI status, session lifecycle, and /agent-desktop", () => {
	function createRecordingUi() {
		const notes: { message: string; type?: string }[] = [];
		const statusHistory: { key: string; value: string | undefined }[] = [];
		const currentStatuses = new Map<string, string | undefined>();
		const noop = () => {};
		const context = {
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			editor: async () => undefined,
			custom: async () => undefined,
			onTerminalInput: () => noop,
			setWorkingMessage: noop,
			setWorkingVisible: noop,
			setWorkingIndicator: noop,
			setHiddenThinkingLabel: noop,
			setWidget: noop,
			setFooter: noop,
			setHeader: noop,
			setTitle: noop,
			pasteToEditor: noop,
			setEditorText: noop,
			getEditorText: () => "",
			addAutocompleteProvider: noop,
			setEditorComponent: noop,
			getEditorComponent: () => undefined,
			getAllThemes: () => [],
			getTheme: () => undefined,
			setTheme: () => ({ success: false, error: "UI not available" }),
			getToolsExpanded: () => false,
			setToolsExpanded: noop,
			notify: (message: string, type?: string) => notes.push({ message, type }),
			setStatus: (key: string, value: string | undefined) => {
				statusHistory.push({ key, value });
				if (value === undefined) currentStatuses.delete(key);
				else currentStatuses.set(key, value);
			},
		} as unknown as ExtensionUIContext;
		return { notes, statusHistory, currentStatuses, context };
	}

	async function startPiSession() {
		const modelRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const faux = fauxProvider({ api: "agent-desktop-test-api", provider: "agent-desktop-test", models: [{ id: "test" }] });
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: false },
			compaction: { enabled: false, keepRecentTokens: 1 },
		});
		const ui = createRecordingUi();
		let capturedApi: any;

		const host = createAgentHostContext();
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd: runtimeCwd,
				agentDir: runtimeAgentDir,
				settingsManager,
				modelRuntime,
				resourceLoaderOptions: {
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					extensionFactories: [
						(pi) => { capturedApi = pi; pi.registerProvider(faux.provider); },
						createAgentDesktopModule(host),
					],
				},
			});
			expect(services.resourceLoader.getExtensions().errors).toEqual([]);
			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model: faux.getModel("test"),
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};

		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: projectCwd,
			agentDir,
			sessionManager: SessionManager.create(projectCwd, sessionDir),
		});

		const bind = () =>
			runtime.session.bindExtensions({
				mode: "rpc",
				uiContext: ui.context,
				commandContextActions: {
					waitForIdle: () => runtime.session.waitForIdle(),
					newSession: (o) => runtime.newSession(o),
					fork: (id, o) => runtime.fork(id, o),
					navigateTree: (id, o) => runtime.session.navigateTree(id, o),
					switchSession: (p, o) => runtime.switchSession(p, o),
					reload: () => runtime.session.reload(),
				},
			});
		runtime.setRebindSession(bind);
		await bind();

		const runToolTurns = async (prompt: string, turns: Array<Array<Parameters<typeof fauxToolCall>[1]>>, doneText: string) => {
			faux.setResponses([
				...turns.map((calls) => fauxAssistantMessage(calls.map((args) => fauxToolCall("agent_desktop", args)))),
				fauxAssistantMessage(doneText),
			]);
			await runtime.session.prompt(prompt);
		};

		return {
			runtime,
			host,
			get session() { return runtime.session; },
			faux,
			ui,
			runToolTurns,
			getPiApi: () => capturedApi,
			toolResultMessages: () =>
				runtime.session.sessionManager
					.getBranch()
					.flatMap((entry) =>
						entry.type === "message" && entry.message.role === "toolResult"
							? [
									entry.message as {
										isError?: boolean;
										content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
										details?: AgentDesktopToolDetails;
									},
								]
							: [],
					),
			commandEntries: () =>
				runtime.session.sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === "pi-extensions.command")
					.map((entry) => (entry as { data?: unknown }).data),
			dispose: () => runtime.dispose(),
		};
	}

	const hasSessionEnd = (invocations: RecordedInvocation[], since: number, sid: string) =>
		invocations
			.slice(since)
			.some((inv) => inv.argv[0] === "--session" && inv.argv[1] === sid && inv.argv[2] === "session" && inv.argv[3] === "end");

	it("registers agent_desktop and child-session hook, runs observe/act/screenshot, tracks sessions, handles /agent-desktop commands, and cleans up on switch/shutdown", async () => {
		const h = await startPiSession();
		let disposed = false;
		try {
			expect(h.getPiApi().getAllTools().some((t: { name: string }) => t.name === "agent_desktop")).toBe(true);
			expect(h.host.childSessionHooks.list().some((item) => item.name === "agent-desktop")).toBe(true);

			const expectedSession = deriveDesktopSessionId({ sessionManager: h.session.sessionManager });

			// 1. Meta subcommands must NOT mark desktop session active
			await h.runToolTurns(
				"check desktop adapter and skills",
				[[{ argv: ["status"] }, { argv: ["permissions"] }, { argv: ["skills", "get", "desktop"] }]],
				"checked desktop status and skills",
			);
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBeUndefined();

			// 2. Observe (with placeholder args) -> act (stdin + --stdin) -> screenshot loop
			await h.runToolTurns(
				"inspect Notes, type text, and capture screenshot",
				[
					[{ argv: ["snapshot", "--app", "Notes", "-i", ""], session: "", cwd: "", timeoutMs: 0, stdin: "" }],
					[{ argv: ["type", "@s1:e2", "--stdin"], stdin: "Confidential note\nLine two" }, { argv: ["screenshot", "--app", "Notes"] }],
				],
				"desktop sequence complete",
			);
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBe(`desktop: ${expectedSession}`);

			const screenshotMsg = h.toolResultMessages().find((m) => (m.content ?? []).some((b) => b.type === "image"));
			expect(screenshotMsg?.content?.find((b) => b.type === "image")).toEqual({
				type: "image",
				data: ONE_BY_ONE_PNG_BASE64,
				mimeType: "image/png",
			});
			expect(screenshotMsg?.details?.image).toEqual({
				mimeType: "image/png",
				path: expect.stringMatching(/\.png$/),
				bytes: Buffer.byteLength(ONE_BY_ONE_PNG_BASE64, "base64"),
				width: 1,
				height: 1,
			});
			expect("data" in (screenshotMsg?.details?.image ?? {})).toBe(false);

			let invocations = await readInvocations();
			expect(
				invocations.some(
					(inv) =>
						JSON.stringify(inv.argv) === JSON.stringify(["snapshot", "--app", "Notes", "-i"]) &&
						inv.session === expectedSession &&
						inv.cwd === projectCwd,
				),
			).toBe(true);
			expect(
				invocations.some(
					(inv) =>
						JSON.stringify(inv.argv) === JSON.stringify(["type", "@s1:e2", "--stdin"]) &&
						inv.stdin === "Confidential note\nLine two",
				),
			).toBe(true);

			// 3. Test /agent-desktop status, doctor, permissions --guide, and close
			for (const [cmd, expectedNote] of [
				["/agent-desktop status", expectedSession],
				["/agent-desktop doctor", "macos-ax"],
				["/agent-desktop permissions --guide", "Accessibility"],
			] as const) {
				await h.session.prompt(cmd);
				expect(h.ui.notes.at(-1)?.message).toContain(expectedNote);
			}
			invocations = await readInvocations();
			expect(invocations.at(-1)?.argv).toEqual(["permissions", "--guide"]);

			const invBeforeCloseCmd = invocations.length;
			await h.session.prompt("/agent-desktop close");
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBeUndefined();
			expect(h.ui.notes.at(-1)?.message).toContain(expectedSession);
			expect(hasSessionEnd(await readInvocations(), invBeforeCloseCmd, expectedSession)).toBe(true);
			expect(h.commandEntries()).toEqual(
				Array.from({ length: 4 }, () => ({ command: "agent-desktop", kind: "extension", extension: "agent-desktop" })),
			);

			// 4. `session start` -> `session end [id]` -> restart -> `newSession` cleanup
			await h.runToolTurns("start explicit desktop session", [[{ argv: ["session", "start", "--app", "Finder"] }]], "started finder session");
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBe("desktop: sess-started-1");

			await h.runToolTurns("end explicit desktop session", [[{ argv: ["session", "end", "sess-started-1"] }]], "ended finder session");
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBeUndefined();

			await h.runToolTurns("restart explicit desktop session", [[{ argv: ["session", "start", "--app", "Finder"] }]], "restarted finder session");
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBe("desktop: sess-started-1");

			const invBeforeSwitch = (await readInvocations()).length;
			await h.runtime.newSession();
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBeUndefined();
			expect(hasSessionEnd(await readInvocations(), invBeforeSwitch, "sess-started-1")).toBe(true);

			// 5. Second session shutdown (dispose) ends session and removes child-session hook
			const secondSession = deriveDesktopSessionId({ sessionManager: h.session.sessionManager });
			await h.runToolTurns("inspect finder in second session", [[{ argv: ["snapshot", "--app", "Finder", "-i"] }]], "inspected finder");
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBe(`desktop: ${secondSession}`);

			const invBeforeDispose = (await readInvocations()).length;
			await h.dispose();
			disposed = true;
			expect(hasSessionEnd(await readInvocations(), invBeforeDispose, secondSession)).toBe(true);

			expect(h.host.childSessionHooks.list().some((item) => item.name === "agent-desktop")).toBe(false);
		} finally {
			if (!disposed) await h.dispose();
		}
	});

	it("AC-16 treats blank session/cwd as omitted and preserves session tracking on --help in tool execute()", async () => {
		const h = await startPiSession();
		try {
			const expectedSession = deriveDesktopSessionId({ sessionManager: h.session.sessionManager });

			await h.runToolTurns(
				"show desktop help",
				[[{ argv: ["mouse-click", "--help"] }, { argv: ["screenshot", "--help"] }]],
				"shown desktop help",
			);
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBeUndefined();
			expect(h.toolResultMessages().some((m) => (m.content ?? []).some((b) => b.type === "image"))).toBe(false);

			await h.runToolTurns(
				"run with blank session and cwd",
				[[
					{ argv: ["snapshot", "--app", "Finder", "-i"], session: "   ", cwd: "   " },
					{ argv: ["status"], session: "", cwd: "" },
				]],
				"ran with blank session and cwd",
			);
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBe(`desktop: ${expectedSession}`);
			const lastTwo = (await readInvocations()).slice(-2);
			expect(lastTwo).toHaveLength(2);
			for (const inv of lastTwo) {
				expect(inv.session).toBe(expectedSession);
				expect(fs.realpathSync(inv.cwd)).toBe(fs.realpathSync(projectCwd));
			}

			await h.runToolTurns("show session end help", [[{ argv: ["session", "end", "--help"] }]], "shown session end help");
			expect(h.ui.currentStatuses.get(AGENT_DESKTOP_STATUS_KEY)).toBe(`desktop: ${expectedSession}`);
		} finally {
			await h.dispose();
		}
	});

	it("deduplicates binding to the same pi instance via WeakSet", () => {
		let toolCount = 0;
		let commandCount = 0;
		const fakePi = {
			on: () => () => {},
			registerTool: () => { toolCount++; },
			registerCommand: () => { commandCount++; },
		} as any;
		const ext = createAgentDesktopModule(createAgentHostContext());
		ext(fakePi);
		ext(fakePi);
		expect(toolCount).toBe(1);
		expect(commandCount).toBe(1);
	});
});

describe("5 — Package manifest and documentation contracts", () => {
	it("registers agent-desktop skill and extension in manifest before workspace, wires test:agent-desktop, and documents it", async () => {
		const [{ AGENT_RUNTIME_MODULES, AGENT_SKILLS }, pkgRaw, extReadme] = await Promise.all([
			import("../../manifest.ts"),
			readFile(path.join(repoRoot, "packages/agent-modules/package.json"), "utf8"),
			readFile(path.join(repoRoot, "packages/agent-modules/agent-desktop/README.md"), "utf8"),
		]);
		const pkg = JSON.parse(pkgRaw) as { dependencies: Record<string, string>; scripts: Record<string, string> };

		expect(pkg.dependencies["agent-desktop"]).toBe("1.3.1");
		expect(pkg.scripts["test:agent-desktop"]).toBe("vitest run agent-desktop");
		expect(AGENT_SKILLS).toContain("./agent-desktop/skills");

		const agentDesktopIdx = AGENT_RUNTIME_MODULES.indexOf("./agent-desktop/index.ts");
		expect(agentDesktopIdx).toBeGreaterThanOrEqual(0);
		expect(agentDesktopIdx).toBeLessThan(AGENT_RUNTIME_MODULES.indexOf("./scratch/index.ts"));

		for (const expected of [
			"AGENT_DESKTOP_BIN",
			"skills get desktop",
			"skills get platform",
			"agent_desktop",
			"AGENT_DESKTOP_SESSION",
			"/agent-desktop status",
			"/agent-desktop close",
			"/agent-desktop permissions",
			"/agent-desktop doctor",
			"npm run test:agent-desktop",
		]) {
			expect(extReadme).toContain(expected);
		}
	});
});
