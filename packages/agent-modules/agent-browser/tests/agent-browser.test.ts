import * as fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
	AGENT_BROWSER_STATUS_KEY,
	createModule as createAgentBrowserModule,
	deriveBrowserSessionId,
	formatBrowserStatus,
	INSTALL_HINT,
	MAX_RESULT_LINES,
	MAX_SCREENSHOT_BYTES,
	parseAgentBrowserArgv,
	runAgentBrowser,
	type AgentBrowserToolDetails,
	type ParsedAgentBrowserArgv,
} from "../index.ts";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const skillsRoot = path.join(repoRoot, "packages/agent-modules/agent-browser/skills");
const skillDir = path.join(skillsRoot, "agent-browser");

const ONE_BY_ONE_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const EMPTY_PARSED: ParsedAgentBrowserArgv = {
	explicitSession: undefined,
	subcommand: undefined,
	screenshotPath: undefined,
	screenshotBase64: false,
};

interface RecordedInvocation {
	argv: string[];
	cwd: string;
	session: string | undefined;
}

let sandboxRoot: string;
let projectCwd: string;
let agentDir: string;
let sessionDir: string;
let fakeBinPath: string;
let logFilePath: string;
let savedEnv: Record<string, string | undefined>;

async function createFakeAgentBrowserBinary(binPath: string, logPath: string): Promise<void> {
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, cwd: process.cwd(), session: process.env.AGENT_BROWSER_SESSION }) + "\\n", "utf8");

const valueFlags = new Set([
	"--session", "-s", "--session-name", "--cdp", "--provider", "-p", "--engine", "--config",
	"--namespace", "--profile", "--allowed-domains", "--idle-timeout", "--user-agent", "--proxy",
	"--proxy-bypass", "--headers", "--executable-path", "--extensions", "--args", "--state", "--download-path",
]);
const shotValueFlags = new Set(["--selector", "-S", "--format", "--quality", "-q", "--clip"]);
let subcommand, subIdx = -1, endOfFlags = false, isHelp = false;

for (let i = 0; i < argv.length; i++) {
	const tok = argv[i];
	if (!endOfFlags) {
		if (tok === "--") { endOfFlags = true; continue; }
		if (valueFlags.has(tok) || (subcommand === "screenshot" && shotValueFlags.has(tok))) { i++; continue; }
		if (tok === "--help" || tok === "-h") { isHelp = true; continue; }
		if (tok.startsWith("-")) continue;
	}
	if (subcommand === undefined) { subcommand = tok; subIdx = i; }
}

if (isHelp) process.stdout.write("Usage: agent-browser " + (subcommand || "<command>") + " [options]\\n");
else if (subcommand === "hang") setTimeout(() => process.exit(0), 60000);
else if (subcommand === "flood") process.stdout.write(Array.from({ length: 2500 }, (_, i) => "line-" + i + "-payload").join("\\n") + "\\n");
else if (subcommand === "fail") { process.stderr.write("simulated browser error\\n"); process.exitCode = 2; }
else if (subcommand === "doctor") process.stdout.write("agent-browser doctor: OK (chromium ready)\\n");
else if (subcommand === "skills") process.stdout.write("# agent-browser core skill\\nopen -> snapshot -i -> click @e1 -> screenshot -> close\\n");
else if (subcommand === "screenshot") {
	let targetPath, shotEnd = false;
	for (let i = subIdx + 1; i < argv.length; i++) {
		const tok = argv[i];
		if (!shotEnd) {
			if (tok === "--") { shotEnd = true; continue; }
			if (valueFlags.has(tok) || shotValueFlags.has(tok)) { i++; continue; }
			if (tok.startsWith("-")) continue;
		}
		targetPath = tok;
		break;
	}
	if (targetPath) {
		const resolved = path.resolve(process.cwd(), targetPath);
		fs.mkdirSync(path.dirname(resolved), { recursive: true });
		fs.writeFileSync(resolved, Buffer.from(${JSON.stringify(ONE_BY_ONE_PNG_BASE64)}, "base64"));
		process.stdout.write("Saved screenshot to " + resolved + "\\n");
	} else {
		process.stdout.write("Screenshot captured\\n");
	}
} else if (subcommand === "snapshot") {
	process.stdout.write('- document:\\n  - button "Submit" [@e1]\\n  - textbox "Search" [@e2]\\n');
} else {
	process.stdout.write(JSON.stringify({ ok: true, subcommand, argv, session: process.env.AGENT_BROWSER_SESSION }) + "\\n");
}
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
	sandboxRoot = await mkdtemp(path.join(os.tmpdir(), "pi-agent-browser-test-"));
	projectCwd = path.join(sandboxRoot, "project");
	agentDir = path.join(sandboxRoot, "agent");
	sessionDir = path.join(sandboxRoot, "sessions");
	fakeBinPath = path.join(sandboxRoot, "fake-agent-browser");
	logFilePath = path.join(sandboxRoot, "invocations.jsonl");

	await Promise.all([mkdir(projectCwd, { recursive: true }), mkdir(agentDir, { recursive: true }), mkdir(sessionDir, { recursive: true })]);
	await createFakeAgentBrowserBinary(fakeBinPath, logFilePath);

	savedEnv = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, AGENT_BROWSER_BIN: process.env.AGENT_BROWSER_BIN };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.AGENT_BROWSER_BIN = fakeBinPath;
});

afterEach(async () => {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	await rm(sandboxRoot, { recursive: true, force: true });
});

describe("AC-1 — Skill discovery and frontmatter contracts", () => {
	it("discovers the agent-browser skill via Pi's DefaultResourceLoader with valid frontmatter and workflow guidance", async () => {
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
		const matches = skills.filter((s) => s.name === "agent-browser");
		expect(matches).toHaveLength(1);
		const [skill] = matches;
		expect(skill!.filePath).toBe(path.join(skillDir, "SKILL.md"));
		expect(skill!.baseDir).toBe(skillDir);
		expect(skill!.disableModelInvocation).toBe(false);
		expect(skill!.description).toContain("Browser automation");
		expect(skill!.description).toContain("agent-browser");

		const skillContent = await readFile(skill!.filePath, "utf8");
		for (const expected of ["skills get core", '["skills", "get", "core"]', "agent_browser", "snapshot -i", "@e1", "screenshot", "close"]) {
			expect(skillContent).toContain(expected);
		}
		expect(skillContent).not.toContain(repoRoot);
	});
});

describe("AC-2 & AC-3 — Direct argv execution, session isolation, and inline screenshots", () => {
	it("derives deterministic Pi-scoped browser session IDs and parses argv flags and screenshot paths", () => {
		expect(deriveBrowserSessionId()).toBe("pi-default");
		expect(deriveBrowserSessionId({ sessionId: "abc-123" })).toBe("pi-abc-123");
		expect(deriveBrowserSessionId({ sessionManager: { getSessionId: () => "session/with spaces & symbols!" } })).toBe(
			"pi-session-with-spaces-symbols",
		);
		expect(deriveBrowserSessionId({ sessionManager: { getSessionFile: () => "/tmp/sessions/2026-session-xyz.jsonl" } })).toBe(
			"pi-2026-session-xyz",
		);

		const cases: ReadonlyArray<[string[], Partial<ParsedAgentBrowserArgv>]> = [
			[["open", "https://example.com"], { subcommand: "open" }],
			[["--session", "custom-1", "snapshot", "-i"], { explicitSession: "custom-1", subcommand: "snapshot" }],
			[["--session=custom-2", "--headed", "click", "@e1"], { explicitSession: "custom-2", subcommand: "click" }],
			[["screenshot", "--full", "--selector", "#app", "out/shot.png"], { subcommand: "screenshot", screenshotPath: "out/shot.png" }],
			[["screenshot", "--base64"], { subcommand: "screenshot", screenshotBase64: true }],
		];
		for (const [argv, expected] of cases) {
			expect(parseAgentBrowserArgv(argv)).toEqual({ ...EMPTY_PARSED, ...expected });
		}
	});

	it("consumes values for all 7 additional global value flags before and after subcommands", async () => {
		const flagCases: ReadonlyArray<readonly [string, string]> = [
			["--session-name", "persisted-auth"],
			["--executable-path", "/usr/bin/chromium"],
			["--extensions", "/ext/one,/ext/two"],
			["--args", "--disable-gpu,--no-sandbox"],
			["--proxy-bypass", "localhost,127.0.0.1"],
			["--state", "auth/state.json"],
			["--download-path", "/tmp/downloads"],
		];

		for (const [flag, value] of flagCases) {
			const subCases: ReadonlyArray<[string[], Partial<ParsedAgentBrowserArgv>]> = [
				[[flag, value, "open", "https://example.com"], { subcommand: "open" }],
				[[`${flag}=${value}`, "open", "https://example.com"], { subcommand: "open" }],
				[[flag, value, "screenshot"], { subcommand: "screenshot" }],
				[[`${flag}=${value}`, "screenshot", "out/shot.png"], { subcommand: "screenshot", screenshotPath: "out/shot.png" }],
				[["screenshot", flag, value, "out/shot.png"], { subcommand: "screenshot", screenshotPath: "out/shot.png" }],
				[[flag, value, "close"], { subcommand: "close" }],
				[[`${flag}=${value}`, "close"], { subcommand: "close" }],
			];
			for (const [argv, expected] of subCases) {
				expect(parseAgentBrowserArgv(argv)).toEqual({ ...EMPTY_PARSED, ...expected });
			}
		}

		expect(
			parseAgentBrowserArgv([
				"--session-name", "work", "--executable-path", "/opt/chrome", "--extensions", "/ext/a",
				"--args", "--headless=new", "--proxy-bypass", "*.internal", "--state", "state.json",
				"--download-path", "/tmp/dl", "--session", "explicit-1", "screenshot", "out/combined.png",
			]),
		).toEqual({ ...EMPTY_PARSED, explicitSession: "explicit-1", subcommand: "screenshot", screenshotPath: "out/combined.png" });

		const shotRes = await runAgentBrowser({ argv: ["--download-path", "/tmp/downloads", "screenshot"], session: "pi-flag-test", cwd: projectCwd });
		expect(shotRes).toMatchObject({ ok: true, subcommand: "screenshot" });
		expect(shotRes.image?.data).toBe(ONE_BY_ONE_PNG_BASE64);

		const closeRes = await runAgentBrowser({ argv: ["--session-name", "persisted-auth", "close"], session: "pi-flag-test", cwd: projectCwd });
		expect(closeRes).toMatchObject({ ok: true, subcommand: "close" });
		expect((await readInvocations()).at(-1)?.argv).toEqual(["--session", "pi-flag-test", "--session-name", "persisted-auth", "close"]);
	});

	it("executes agent-browser without shell expansion, isolates AGENT_BROWSER_SESSION, and enforces timeout, truncation, and ENOENT install hints", async () => {
		const literalArg = "https://example.com/?q=$(echo injected);rm -rf /";
		expect(await runAgentBrowser({ argv: ["open", literalArg], session: "pi-session-1", cwd: projectCwd })).toMatchObject({
			ok: true,
			status: "success",
			session: "pi-session-1",
		});
		const invocations = await readInvocations();
		expect(invocations).toHaveLength(1);
		expect(invocations[0]).toMatchObject({ argv: ["open", literalArg], session: "pi-session-1" });

		expect(await runAgentBrowser({ argv: ["--session", "override-sess", "snapshot", "-i"], session: "pi-session-1", cwd: projectCwd })).toMatchObject({
			ok: true,
			session: "override-sess",
		});

		const floodRes = await runAgentBrowser({ argv: ["flood"], session: "pi-session-1", cwd: projectCwd });
		expect(floodRes).toMatchObject({ ok: true, status: "truncated", stdoutTruncated: true });
		expect(floodRes.stdout.split("\n").length).toBeLessThanOrEqual(MAX_RESULT_LINES);

		expect(await runAgentBrowser({ argv: ["hang"], session: "pi-session-1", cwd: projectCwd, timeoutMs: 150 })).toMatchObject({
			ok: false,
			status: "timeout",
		});

		const missingRes = await runAgentBrowser({
			argv: ["open", "https://example.com"],
			binary: path.join(sandboxRoot, "does-not-exist-agent-browser"),
			cwd: projectCwd,
		});
		expect(missingRes).toMatchObject({ ok: false, status: "unavailable", message: INSTALL_HINT });
		expect(missingRes.stderr).toContain("npm install -g agent-browser && agent-browser install");
	});

	it("AC-3 captures screenshots via temporary file (cleaned up afterward) or caller-supplied path and returns inline image data", async () => {
		const defaultShot = await runAgentBrowser({ argv: ["screenshot"], session: "pi-shot-test", cwd: projectCwd });
		expect(defaultShot.ok).toBe(true);
		expect(defaultShot.image).toMatchObject({ mimeType: "image/png", data: ONE_BY_ONE_PNG_BASE64 });
		expect(fs.existsSync(defaultShot.image!.path)).toBe(false);
		expect(fs.existsSync(path.dirname(defaultShot.image!.path))).toBe(false);

		const customRelPath = "artifacts/custom-shot.png";
		const customFullPath = path.join(projectCwd, customRelPath);
		const customShot = await runAgentBrowser({ argv: ["screenshot", customRelPath], session: "pi-shot-test", cwd: projectCwd });
		expect(customShot.ok).toBe(true);
		expect(customShot.image).toEqual({ mimeType: "image/png", data: ONE_BY_ONE_PNG_BASE64, path: customFullPath });
		expect(fs.existsSync(customFullPath)).toBe(true);

		expect(MAX_SCREENSHOT_BYTES).toBeGreaterThan(0);
		const oversizedShot = await runAgentBrowser({
			argv: ["screenshot", "artifacts/too-big.png"],
			session: "pi-shot-test",
			cwd: projectCwd,
			maxScreenshotBytes: 16,
		});
		expect(oversizedShot.ok).toBe(true);
		expect(oversizedShot.image).toBeUndefined();
		expect(oversizedShot.message).toContain("Inline screenshot omitted");
		expect(oversizedShot.message).toContain("16-byte limit");
	});

	it("AC-16 respects -- end-of-flags and --help/-h without misclassifying subcommands or targets", async () => {
		const parseCases: ReadonlyArray<[string[], Partial<ParsedAgentBrowserArgv>]> = [
			[["screenshot", "--", "--hyphen.png"], { subcommand: "screenshot", screenshotPath: "--hyphen.png" }],
			[["screenshot", "--", "--base64"], { subcommand: "screenshot", screenshotPath: "--base64" }],
			[["screenshot", "--", "--session", "fake-sess"], { subcommand: "screenshot", screenshotPath: "--session" }],
			[["--session", "real-sess", "fill", "@e1", "--", "--session", "fake-sess", "-s", "fake-short", "--help", "-h"], { explicitSession: "real-sess", subcommand: "fill" }],
			[["--", "open", "https://example.com"], { subcommand: "open" }],
			[["screenshot", "--", "--help"], { subcommand: "screenshot", screenshotPath: "--help" }],
			[["screenshot", "--help"], { subcommand: "--help" }],
			[["screenshot", "existing.png", "-h"], { subcommand: "-h" }],
			[["screenshot", "--base64", "--help"], { subcommand: "--help" }],
			[["close", "--help"], { subcommand: "--help" }],
			[["close", "-h"], { subcommand: "-h" }],
			[["--help", "screenshot", "out.png"], { subcommand: "--help" }],
		];
		for (const [argv, expected] of parseCases) {
			expect(parseAgentBrowserArgv(argv)).toEqual({ ...EMPTY_PARSED, ...expected });
		}

		await writeFile(path.join(projectCwd, "preexisting.png"), Buffer.from(ONE_BY_ONE_PNG_BASE64, "base64"));

		for (const argv of [
			["screenshot", "--help"],
			["screenshot", "preexisting.png", "-h"],
			["close", "--help"],
		]) {
			const res = await runAgentBrowser({ argv, session: "pi-help-test", cwd: projectCwd });
			expect(res.ok).toBe(true);
			expect(res.image).toBeUndefined();
			expect((await readInvocations()).at(-1)?.argv).toEqual(argv);
		}

		const hyphenShot = await runAgentBrowser({ argv: ["screenshot", "--", "--hyphen.png"], session: "pi-help-test", cwd: projectCwd });
		expect(hyphenShot.ok).toBe(true);
		expect(hyphenShot.image?.path).toBe(path.join(projectCwd, "--hyphen.png"));
		expect((await readInvocations()).at(-1)?.argv).toEqual(["screenshot", "--", "--hyphen.png"]);
	});

	it("AC-16 normalizes blank session/cwd and distinguishes missing cwd from missing CLI on ENOENT", async () => {
		expect(await runAgentBrowser({ argv: ["doctor"], session: "   ", cwd: "   " })).toMatchObject({
			ok: true,
			session: "pi-default",
			cwd: process.cwd(),
		});

		const missingCwd = path.join(sandboxRoot, "does-not-exist-dir");
		const notADirPath = path.join(sandboxRoot, "not-a-dir.txt");
		await writeFile(notADirPath, "hello", "utf8");

		for (const [badCwd, expectedMsg] of [
			[missingCwd, "Working directory does not exist"],
			[notADirPath, "Working directory is not a directory"],
		] as const) {
			const res = await runAgentBrowser({ argv: ["doctor"], cwd: badCwd });
			expect(res).toMatchObject({ ok: false, status: "error" });
			expect(res.message).toContain(expectedMsg);
			expect(res.message).toContain(badCwd);
			expect(res.stderr).not.toContain("npm install -g agent-browser");
		}

		const missingBinRes = await runAgentBrowser({
			argv: ["doctor"],
			binary: path.join(sandboxRoot, "missing-agent-browser-bin"),
			cwd: projectCwd,
		});
		expect(missingBinRes).toMatchObject({ ok: false, status: "unavailable", message: INSTALL_HINT });
	});
});

describe("AC-2, AC-3, AC-4 — Real Pi session integration, UI status, daemon cleanup, and /agent-browser", () => {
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
		const faux = fauxProvider({ api: "agent-browser-test-api", provider: "agent-browser-test", models: [{ id: "test" }] });
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: false },
			compaction: { enabled: false, keepRecentTokens: 1 },
		});
		const ui = createRecordingUi();
		const host = createAgentHostContext();
		let capturedApi: any;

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
						createAgentBrowserModule(host),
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
				...turns.map((calls) => fauxAssistantMessage(calls.map((args) => fauxToolCall("agent_browser", args)))),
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
										details?: AgentBrowserToolDetails;
									},
								]
							: [],
					),
			dispose: () => runtime.dispose(),
		};
	}

	it("registers agent_browser, publishes UI status, returns inline screenshots, and closes daemons on close/switch/shutdown", async () => {
		const h = await startPiSession();
		try {
			expect(h.getPiApi().getAllTools()).toContainEqual(expect.objectContaining({ name: "agent_browser" }));
			expect(h.host.childSessionHooks.list().some((item) => item.name === "agent-browser")).toBe(true);

			const expectedSession = deriveBrowserSessionId({ sessionManager: h.session.sessionManager });

			// 1. skills get core (meta) -> open, snapshot, screenshot
			await h.runToolTurns(
				"open example.com and take screenshot",
				[
					[{ argv: ["skills", "get", "core"] }],
					[{ argv: ["open", "https://example.com"] }, { argv: ["snapshot", "-i"] }, { argv: ["screenshot"] }],
				],
				"browser sequence complete",
			);
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);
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

			// 2. /agent-browser status & doctor
			await h.session.prompt("/agent-browser status");
			expect(h.ui.notes.at(-1)?.message).toContain(`Agent Browser: active (${expectedSession}`);
			await h.session.prompt("/agent-browser doctor");
			expect(h.ui.notes.at(-1)?.message).toContain("agent-browser doctor: OK");

			// 3. Close via agent_browser tool
			await h.runToolTurns("close the browser", [[{ argv: ["close"] }]], "closed browser");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();
			let invocations = await readInvocations();
			expect(
				invocations.some((inv) => inv.argv.includes("close") && inv.argv.includes("--session") && inv.session === expectedSession),
			).toBe(true);

			// 4. Open again and verify session switch closes daemon
			await h.runToolTurns("open page 2", [[{ argv: ["open", "https://example.com/page2"] }]], "opened page 2");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);

			const invCountBeforeSwitch = (await readInvocations()).length;
			await h.runtime.newSession();
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();
			invocations = await readInvocations();
			expect(invocations.length).toBeGreaterThan(invCountBeforeSwitch);
			expect(invocations.at(-1)?.argv).toEqual(["--session", expectedSession, "close"]);

			// 5. In new session, test /agent-browser close
			const secondSession = deriveBrowserSessionId({ sessionManager: h.session.sessionManager });
			await h.runToolTurns("open page 3", [[{ argv: ["open", "https://example.com/page3"] }]], "opened page 3");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${secondSession}`);
			await h.session.prompt("/agent-browser close");
			expect(h.ui.notes.at(-1)?.message).toContain(`Closed agent-browser session(s): ${secondSession}`);
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("AC-16 treats blank session/cwd as omitted and keeps session tracking intact on --help in tool execute()", async () => {
		const h = await startPiSession();
		try {
			const expectedSession = deriveBrowserSessionId({ sessionManager: h.session.sessionManager });

			await h.runToolTurns("show screenshot help", [[{ argv: ["screenshot", "--help"] }]], "shown help");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBeUndefined();
			expect(h.toolResultMessages().some((m) => (m.content ?? []).some((b) => b.type === "image"))).toBe(false);

			await h.runToolTurns(
				"open with blank session and cwd",
				[[
					{ argv: ["open", "https://example.com"], session: "   ", cwd: "   " },
					{ argv: ["snapshot", "-i"], session: "", cwd: "" },
				]],
				"opened with default session and cwd",
			);
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);
			const lastTwo = (await readInvocations()).slice(-2);
			expect(lastTwo).toHaveLength(2);
			for (const inv of lastTwo) {
				expect(inv.session).toBe(expectedSession);
				expect(fs.realpathSync(inv.cwd)).toBe(fs.realpathSync(projectCwd));
			}

			await h.runToolTurns("show close help", [[{ argv: ["close", "--help"] }]], "shown close help");
			expect(h.ui.currentStatuses.get(AGENT_BROWSER_STATUS_KEY)).toBe(`browser: ${expectedSession}`);
		} finally {
			await h.dispose();
		}
	});

	it("deduplicates binding to the same pi instance via WeakSet and formats multi-session status", () => {
		expect(formatBrowserStatus(new Set())).toBeUndefined();
		expect(formatBrowserStatus(new Set(["pi-a"]))).toBe("browser: pi-a");
		expect(formatBrowserStatus(new Set(["pi-a", "pi-b", "pi-c"]))).toBe("browser: pi-a (+2)");

		let toolCount = 0;
		let commandCount = 0;
		const fakePi = {
			on: () => () => {},
			registerTool: () => { toolCount++; },
			registerCommand: () => { commandCount++; },
		} as any;
		const ext = createAgentBrowserModule(createAgentHostContext());
		ext(fakePi);
		ext(fakePi);
		expect(toolCount).toBe(1);
		expect(commandCount).toBe(1);
	});
});

describe("AC-5 — Repository manifest and documentation contracts", () => {
	it("registers agent-browser skill and extension in manifest before workspace, wires test:agent-browser, and documents it", async () => {
		const [{ AGENT_RUNTIME_MODULES, AGENT_SKILLS }, pkgRaw, extReadme] = await Promise.all([
			import("../../manifest.ts"),
			readFile(path.join(repoRoot, "packages/agent-modules/package.json"), "utf8"),
			readFile(path.join(repoRoot, "packages/agent-modules/agent-browser/README.md"), "utf8"),
		]);
		const pkg = JSON.parse(pkgRaw) as { scripts: Record<string, string> };

		expect(pkg.scripts["test:agent-browser"]).toBe("vitest run agent-browser");
		expect(AGENT_SKILLS).toContain("./agent-browser/skills");

		const agentBrowserIdx = AGENT_RUNTIME_MODULES.indexOf("./agent-browser/index.ts");
		expect(agentBrowserIdx).toBeGreaterThanOrEqual(0);
		expect(agentBrowserIdx).toBeLessThan(AGENT_RUNTIME_MODULES.indexOf("./scratch/index.ts"));

		for (const expected of [
			"npm install -g agent-browser && agent-browser install",
			"skills get core",
			"agent_browser",
			"AGENT_BROWSER_SESSION",
			"/agent-browser status",
			"/agent-browser close",
			"/agent-browser doctor",
			"npm run test:agent-browser",
		]) {
			expect(extReadme).toContain(expected);
		}
	});
});
