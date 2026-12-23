import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { type FffBackend, type FffIpcTransport, getSharedFffBackend, setSharedFffBackend } from "../client.ts";
import {
	type ChildSessionHook,
	createFffExtension,
	createModule as createFffModule,
	FIND_LIMIT_MAX,
	FIND_MAX_OUTPUT_BYTES,
} from "../index.ts";
import {
	createBackendTracker,
	createEnvSnapshot,
	createSessionHarness,
	createStubBackend,
	createTempDirTracker,
	git,
	initGitRepo,
	writeFiles,
} from "./support/test-helpers.ts";

const SESSION_LINK_TYPE = "pi-extensions.session-link";
const ENV_KEYS = [
	"PI_FFF_MODE",
	"FFF_FRECENCY_DB",
	"FFF_HISTORY_DB",
	"FFF_ENABLE_ROOT_SCAN",
	"FFF_ENABLE_HOME_SCAN",
	"FFF_WARN_HOME_SCAN",
	"FFF_FOLLOW_SYMLINKS",
	"PI_FFF_MULTIGREP",
	"PI_CODING_AGENT_DIR",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
] as const;

function createEventBus() {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const fn of listeners.get(channel) ?? []) fn(data);
		},
		on(channel: string, handler: (data: unknown) => void) {
			let set = listeners.get(channel);
			if (!set) listeners.set(channel, (set = new Set()));
			set.add(handler);
			return () => {
				set?.delete(handler);
			};
		},
	};
}

describe("pi-fff extension integration", () => {
	let sandboxDir: string;
	let agentDir: string;
	const env = createEnvSnapshot(ENV_KEYS);
	const tempDirs = createTempDirTracker("pi-fff-ext-test-");
	const backends = createBackendTracker();

	beforeEach(() => {
		env.capture(true);
		sandboxDir = tempDirs.make("pi-fff-ext-test-", { realpath: true });
		agentDir = path.join(sandboxDir, "agent");
		const xdgCache = path.join(sandboxDir, "xdg-cache");
		const xdgData = path.join(sandboxDir, "xdg-data");
		for (const dir of [agentDir, xdgCache, xdgData]) mkdirSync(dir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.XDG_CACHE_HOME = xdgCache;
		process.env.XDG_DATA_HOME = xdgData;
	});

	afterEach(async () => {
		await backends.cleanup();
		env.restore();
		tempDirs.cleanup();
	});

	describe("1. Top-level + 25 in-process child sessions sharing one SidecarFffBackend", () => {
		it("shares one sidecar across 1 top-level TUI session and 25 child sessions and survives all child shutdowns without respawning", async () => {
			const repoDir = path.join(sandboxDir, "shared-repo");
			initGitRepo(repoDir, {
				"src/engine.ts": 'export function runSharedSearchEngine(): string {\n  return "SHARED_SIDECAR_TOKEN_777";\n}\n',
				"src/worker-pool.ts": "export const WORKER_POOL_SIZE = 25;\n",
				"docs/architecture.md": "# Shared Sidecar Architecture\nAll subagents reuse one FFF daemon.\n",
			});

			const backend = backends.make();
			const extensionSetup = createFffExtension({ backend, agentDir });
			const topLevel = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui", extensionSetup });
			await topLevel.emit("session_start");

			expect(topLevel.getAutocompleteRegistrations()).toBe(0);
			expect(topLevel.notifications).toEqual([]);
			const initialPid = backends.trackPid(backend.getPid());

			const childSessions = Array.from({ length: 25 }, (_, i) => {
				const linkedTui = i % 2 === 1;
				return createSessionHarness({
					backend,
					agentDir,
					cwd: repoDir,
					mode: linkedTui ? "tui" : "print",
					entries: linkedTui
						? [{ type: "custom", customType: SESSION_LINK_TYPE, data: { kind: "subagent", parentSessionId: "top-level-session" } }]
						: [],
					extensionSetup,
				});
			});

			await Promise.all(childSessions.map((c) => c.emit("session_start")));
			for (const c of childSessions) {
				expect(c.getAutocompleteRegistrations()).toBe(0);
				expect(c.notifications).toEqual([]);
			}

			const childResults = await Promise.all(
				childSessions.map(async (c, idx) => ({
					findText: (await c.callTool("fffind", { pattern: idx % 2 === 0 ? "engine.ts" : "worker-pool.ts" })).text,
					grepText: (await c.callTool("ffgrep", { pattern: idx % 2 === 0 ? "SHARED_SIDECAR_TOKEN_777" : "WORKER_POOL_SIZE" })).text,
				})),
			);
			childResults.forEach((res, idx) => {
				expect(res.findText).toContain(idx % 2 === 0 ? "src/engine.ts" : "src/worker-pool.ts");
				expect(res.grepText).toContain(idx % 2 === 0 ? "SHARED_SIDECAR_TOKEN_777" : "WORKER_POOL_SIZE");
			});
			for (const c of childSessions) expect(c.notifications).toEqual([]);

			await Promise.all(childSessions.map((c) => c.emit("session_shutdown")));
			expect(backend.getPid()).toBe(initialPid);

			expect((await topLevel.callTool("fffind", { pattern: "architecture.md" })).text).toContain("docs/architecture.md");
			const topGrep = await topLevel.callTool("ffgrep", { pattern: "SHARED_SIDECAR_TOKEN_777" });
			expect(topGrep.text).toContain("src/engine.ts");
			expect(topGrep.text).toContain("SHARED_SIDECAR_TOKEN_777");

			await topLevel.runCommand("fff-health");
			expect(topLevel.notifications).toHaveLength(1);
			expect(topLevel.notifications[0]?.type).toBe("info");
			expect(topLevel.notifications[0]?.message).toContain(`Sidecar PID: ${initialPid}`);
			expect(topLevel.notifications[0]?.message).toContain("Git: yes");
			expect(backend.getPid()).toBe(initialPid);
			await topLevel.emit("session_shutdown");
		}, 30_000);
	});

	describe("2. Modes, flags, /fff-mode persistence, and #857 opt-out fallback", () => {
		it("supports tools-and-ui, tools-only, and override modes with active tool pruning", async () => {
			const repoDir = path.join(sandboxDir, "modes-repo");
			initGitRepo(repoDir, { "src/search-target.ts": "export const MODE_SEARCH_VALUE = 123;\n" });
			const backend = backends.make();

			// 1) tools-and-ui (default)
			const uiSession = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui" });
			await uiSession.emit("session_start");
			expect(uiSession.getActiveTools()).toEqual(expect.arrayContaining(["grep", "find", "ffgrep", "fffind"]));
			expect((await uiSession.callTool("grep", {})).text).toBe("builtin:grep");
			expect((await uiSession.callTool("ffgrep", { pattern: "MODE_SEARCH_VALUE" })).text).toContain("src/search-target.ts");
			expect(uiSession.getAutocompleteRegistrations()).toBe(0);
			await uiSession.emit("session_shutdown");

			// 2) tools-only
			const toolsOnly = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui", flags: { "fff-mode": "tools-only" } });
			await toolsOnly.emit("session_start");
			expect(toolsOnly.getActiveTools()).toEqual(expect.arrayContaining(["ffgrep", "fffind"]));
			expect((await toolsOnly.callTool("fffind", { pattern: "search-target" })).text).toContain("src/search-target.ts");
			expect(toolsOnly.getAutocompleteRegistrations()).toBe(0);
			await toolsOnly.emit("session_shutdown");

			// 3) override: prunes stale fffind/ffgrep/fff-multi-grep
			const override = createSessionHarness({
				backend,
				agentDir,
				cwd: repoDir,
				mode: "tui",
				flags: { "fff-mode": "override" },
				initialActiveTools: ["read", "bash", "grep", "find", "ffgrep", "fffind", "fff-multi-grep"],
			});
			await override.emit("session_start");
			expect(override.getActiveTools()).toEqual(expect.arrayContaining(["grep", "find"]));
			for (const stale of ["ffgrep", "fffind", "fff-multi-grep"]) expect(override.getActiveTools()).not.toContain(stale);
			expect((await override.callTool("grep", { pattern: "MODE_SEARCH_VALUE" })).text).toContain("src/search-target.ts");
			expect((await override.callTool("find", { pattern: "search-target" })).text).toContain("src/search-target.ts");
			await override.emit("session_shutdown");
		});

		it("persists /fff-mode entries, prompts /reload when switching to/from override, and restores on reload", async () => {
			const repoDir = path.join(sandboxDir, "persist-repo");
			initGitRepo(repoDir, { "src/persisted.ts": "export const PERSISTED_MARKER = true;\n" });
			const backend = backends.make();

			let session = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui" });
			await session.emit("session_start");

			await session.runCommand("fff-mode");
			expect(session.notifications.at(-1)?.message).toBe("Current mode: 'tools-and-ui' (flag: unset)");

			await session.runCommand("fff-mode", "tools-only");
			expect(session.notifications.at(-1)?.message).toBe("Mode changed: 'tools-and-ui' → 'tools-only'");
			expect(session.entries.at(-1)).toEqual({ type: "custom", customType: "fff-mode", data: { mode: "tools-only" } });

			await session.runCommand("fff-mode", "override");
			expect(session.notifications.at(-1)?.message).toBe("Mode 'override' saved. Run /reload to apply the tool name change.");
			expect(session.entries.at(-1)).toEqual({ type: "custom", customType: "fff-mode", data: { mode: "override" } });

			const reload = async () => {
				await session.emit("session_shutdown");
				session = createSessionHarness({
					backend,
					agentDir,
					cwd: repoDir,
					mode: "tui",
					entries: session.entries,
					initialActiveTools: session.getActiveTools(),
				});
				await session.emit("session_start");
			};

			await reload();
			await session.runCommand("fff-mode");
			expect(session.notifications.at(-1)?.message).toBe("Current mode: 'override' (flag: unset)");
			expect(session.getActiveTools()).toEqual(expect.arrayContaining(["grep", "find"]));
			expect(session.getActiveTools()).not.toContain("ffgrep");
			expect(session.getActiveTools()).not.toContain("fffind");
			expect((await session.callTool("grep", { pattern: "PERSISTED_MARKER" })).text).toContain("src/persisted.ts");

			await session.runCommand("fff-mode", "tools-and-ui");
			expect(session.notifications.at(-1)?.message).toBe("Mode 'tools-and-ui' saved. Run /reload to apply the tool name change.");

			await reload();
			await session.runCommand("fff-mode");
			expect(session.notifications.at(-1)?.message).toBe("Current mode: 'tools-and-ui' (flag: unset)");
			expect(session.getActiveTools()).toEqual(expect.arrayContaining(["ffgrep", "fffind"]));
			expect((await session.callTool("ffgrep", { pattern: "PERSISTED_MARKER" })).text).toContain("src/persisted.ts");
			await session.emit("session_shutdown");
		});

		it("keeps built-in grep/find untouched in override mode and warns once when cwd is $HOME with home scanning disabled (#857)", async () => {
			const homeDir = os.homedir();
			const backend = backends.make();
			const configAgentDir = path.join(sandboxDir, "agent-config-optout");
			writeFiles(configAgentDir, { "pi-fff.json": JSON.stringify({ mode: "override", enableHomeDirScanning: false }) });

			const cases = [
				{ agentDir, flags: { "fff-mode": "override", "fff-enable-home-scan": false } as Record<string, boolean | string> },
				{ agentDir: configAgentDir, flags: undefined },
			];

			for (const c of cases) {
				const session = createSessionHarness({ backend, agentDir: c.agentDir, cwd: homeDir, mode: "tui", flags: c.flags });
				await session.emit("session_start");
				expect(backend.getPid()).toBeUndefined();
				expect(session.getActiveTools()).toEqual(expect.arrayContaining(["grep", "find", "ffgrep", "fffind"]));
				expect((await session.callTool("grep", {})).text).toBe("builtin:grep");
				expect((await session.callTool("find", {})).text).toBe("builtin:find");
				expect(session.notifications).toHaveLength(1);
				expect(session.notifications[0]?.type).toBe("warning");
				expect(session.notifications[0]?.message).toContain('cwd is $HOME and "enableHomeDirScanning" is false');
				await session.emit("session_shutdown");
			}
		});
	});

	describe("3. Tool behavior (ffgrep, fffind, fff-multi-grep, @ mentions, renderers)", () => {
		it("handles ffgrep wildcard rejection, literal/regex with context clamping, fuzzy fallback, cursor pagination, and ../ aux routing", async () => {
			const repoDir = path.join(sandboxDir, "tools-repo");
			const siblingDir = path.join(sandboxDir, "other-dir");
			const numberedLines = Array.from({ length: 60 }, (_, idx) =>
				idx + 1 === 30 ? "line-30: CONTEXT_ANCHOR_TOKEN" : `line-${idx + 1}: padding`,
			).join("\n");

			const repoFiles: Record<string, string> = {
				"src/context.txt": `${numberedLines}\n`,
				"src/compute.rs": [
					"pub fn compute_checksum(input: &[u8]) -> u32 { input.len() as u32 }",
					"pub fn compute_digest(input: &[u8]) -> u64 { input.len() as u64 }",
				].join("\n"),
				"src/frecency.ts": "export function calculateFrecencyWeight(score: number) { return score * 2; }\n",
			};
			for (let i = 1; i <= 5; i++) repoFiles[`src/paged/file-${i}.ts`] = `export const item${i} = "PAGINATED_GREP_ITEM";\n`;
			initGitRepo(repoDir, repoFiles);
			writeFiles(siblingDir, { "nested/external.ts": 'export const auxLookup = "outside_aux_lookup_value";\n' });

			const backend = backends.make();
			const session = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui" });
			await session.emit("session_start");

			for (const wildcard of [".*", ".+"]) {
				const rejected = await session.callTool("ffgrep", { pattern: wildcard });
				expect(rejected.text).toContain(`Pattern '${wildcard}' matches everything`);
				expect(rejected.text).toContain("grep needs a concrete substring or identifier");
			}

			const negativeCtx = await session.callTool("ffgrep", { pattern: "CONTEXT_ANCHOR_TOKEN", context: -10 });
			expect(negativeCtx.text).toContain("30: line-30: CONTEXT_ANCHOR_TOKEN");
			expect(negativeCtx.text).not.toContain("29- ");
			expect(negativeCtx.text).not.toContain("31- ");

			const clampedCtx = await session.callTool("ffgrep", { pattern: "CONTEXT_ANCHOR_TOKEN", context: 999 });
			expect(clampedCtx.text).toContain("30: line-30: CONTEXT_ANCHOR_TOKEN");
			expect(clampedCtx.text).toContain("10- line-10: padding");
			expect(clampedCtx.text).toContain("50- line-50: padding");
			expect(clampedCtx.text).not.toContain(" 9- line-9: padding");
			expect(clampedCtx.text).not.toContain("51- line-51: padding");

			const regexMatch = await session.callTool("ffgrep", { pattern: "fn\\s+compute_[a-z]+" });
			expect(regexMatch.text).toContain("src/compute.rs");
			expect(regexMatch.text).toContain("compute_checksum");
			expect(regexMatch.text).toContain("compute_digest");

			const nearMiss = await session.callTool("ffgrep", { pattern: "calculatFrecencyWeight" });
			expect(nearMiss.text).toContain("[0 exact matches. Maybe you meant this?]");
			expect(nearMiss.text).toContain("src/frecency.ts");
			expect(nearMiss.text).toContain("calculateFrecencyWeight");

			const grepPage1 = await session.callTool("ffgrep", { pattern: "PAGINATED_GREP_ITEM", limit: 2 });
			const cursorMatch = grepPage1.text.match(/cursor="(fff_c\d+)"/);
			expect(cursorMatch).not.toBeNull();
			const grepPage2 = await session.callTool("ffgrep", { pattern: "PAGINATED_GREP_ITEM", limit: 2, cursor: cursorMatch![1] });
			expect(grepPage2.text).toContain("PAGINATED_GREP_ITEM");
			const page1Files = grepPage1.text.split("\n").filter((l) => l.startsWith("src/paged/"));
			const page2Files = grepPage2.text.split("\n").filter((l) => l.startsWith("src/paged/"));
			expect(page1Files).toHaveLength(2);
			expect(page2Files).toHaveLength(2);
			expect(page2Files.some((f) => page1Files.includes(f))).toBe(false);

			const auxMatch = await session.callTool("ffgrep", { pattern: "outside_aux_lookup_value", path: "../other-dir" });
			expect(auxMatch.text).toContain("nested/external.ts");
			expect(auxMatch.text).toContain("outside_aux_lookup_value");
			await session.emit("session_shutdown");
		});

		it("searches exactly the extensionless file named by path and excludes exactly the one named by exclude", async () => {
			const repoDir = path.join(sandboxDir, "extensionless-repo");
			const siblingDir = path.join(sandboxDir, "extensionless-sibling");
			const content = "FROM one\nFROM two\nFROM three\n";
			const oddFiles = ["app/[id]/Dockerfile", "st*r", "q?m", "a{b}c", "back\\slash", "with space", "文档", "!bang"];
			// Files the odd names would also match if their characters stayed glob syntax.
			const decoys = ["app/i/Dockerfile", "stXr", "qXm", "abc", "a b c", "withXspace"];
			const files = [
				"Dockerfile",
				"docker/Dockerfile",
				"docker/nested/Dockerfile",
				"other/docker/Dockerfile",
				...oddFiles,
				...decoys,
			];
			initGitRepo(repoDir, Object.fromEntries(files.map((file) => [file, content])));
			for (const file of ["Dockerfile", "nested/Dockerfile"]) {
				mkdirSync(path.dirname(path.join(siblingDir, file)), { recursive: true });
				writeFileSync(path.join(siblingDir, file), content, "utf8");
			}

			const backend = backends.make();
			const session = createSessionHarness({
				backend,
				agentDir,
				cwd: repoDir,
				mode: "tui",
			});
			await session.emit("session_start");

			const grepFiles = async (params: Record<string, unknown>) => {
				const { text, result } = await session.callTool("ffgrep", { pattern: "FROM", limit: 100, ...params });
				const headers = text.split("\n").filter((line) => line && !/^ \d+: /.test(line));
				return { headers, totalMatched: (result.details as { totalMatched: number }).totalMatched };
			};

			for (const file of ["Dockerfile", "docker/Dockerfile", ...oddFiles]) {
				expect(await grepFiles({ path: file })).toEqual({ headers: [file], totalMatched: 3 });
				const found = await session.callTool("fffind", { pattern: "", path: file });
				expect(found.text).toBe(file);
			}

			// Directories without an extension still select everything below them.
			expect((await grepFiles({ path: "docker/nested" })).headers).toEqual(["docker/nested/Dockerfile"]);

			for (const file of ["Dockerfile", "docker/Dockerfile", "st*r"]) {
				const { headers } = await grepFiles({ exclude: file });
				expect(headers.sort()).toEqual(files.filter((other) => other !== file).sort());
			}

			// Same rule on an auxiliary root, created for the file's directory...
			expect((await grepFiles({ path: "../extensionless-sibling/Dockerfile" })).headers).toEqual(["Dockerfile"]);
			expect((await grepFiles({ path: "../extensionless-sibling", exclude: "Dockerfile" })).headers).toEqual([
				"nested/Dockerfile",
			]);
			// ...or reused from a covering directory.
			expect((await grepFiles({ path: "../extensionless-sibling/nested/Dockerfile" })).headers).toEqual([
				"nested/Dockerfile",
			]);

			await session.emit("session_shutdown");
		});

		it("treats limit 0 as omitted in ffgrep, fffind, and fff-multi-grep", async () => {
			process.env.PI_FFF_MULTIGREP = "1";

			const repoDir = path.join(sandboxDir, "zero-limit-repo");
			initGitRepo(
				repoDir,
				Object.fromEntries(
					Array.from({ length: 40 }, (_, i) => [`src/zero-limit-${i}.ts`, `export const ZERO_LIMIT_TOKEN = ${i};\n`]),
				),
			);

			const backend = backends.make();
			const session = createSessionHarness({
				backend,
				agentDir,
				cwd: repoDir,
				mode: "tui",
			});
			await session.emit("session_start");

			for (const [name, params, defaultLimit] of [
				["ffgrep", { pattern: "ZERO_LIMIT_TOKEN" }, 20],
				["fffind", { pattern: "zero-limit" }, 30],
				["fff-multi-grep", { patterns: ["ZERO_LIMIT_TOKEN"] }, 20],
			] as const) {
				const count = async (limit?: number) => {
					const { text } = await session.callTool(name, { ...params, ...(limit === undefined ? {} : { limit }) });
					return text.split("\n").filter((line) => line.startsWith("src/zero-limit-")).length;
				};
				expect(await count(), name).toBe(defaultLimit);
				expect(await count(0), name).toBe(defaultLimit);
				expect(await count(-1), name).toBe(1);
			}

			await session.emit("session_shutdown");
		});

		it("caps weak scattered fuzzy matches and paginates strong matches in fffind", async () => {
			const repoDir = path.join(sandboxDir, "find-repo");
			const files: Record<string, string> = {};
			for (let i = 1; i <= 8; i++) files[`scattered${i}/alpha_0000000000000000_beta_0000000000000000_gamma_${i}.txt`] = `weak ${i}\n`;
			for (let i = 1; i <= 5; i++) files[`strong/feature-widget-${i}.ts`] = `export const widget = ${i};\n`;
			initGitRepo(repoDir, files);

			const backend = backends.make();
			const session = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui" });
			await session.emit("session_start");

			const weakFind = await session.callTool("fffind", { pattern: "abgxyz", limit: 20 });
			expect(weakFind.text).toContain('Query "abgxyz" produced only weak scattered fuzzy matches. Output capped at 5/8.');
			expect(weakFind.text.split("\n").filter((l) => l.startsWith("scattered"))).toHaveLength(5);

			const page1 = await session.callTool("fffind", { pattern: "feature-widget", limit: 2 });
			expect(page1.text).not.toContain("weak scattered");
			expect(page1.result.details).toMatchObject({ totalMatched: 5, pageIndex: 0, hasMore: true });
			const cursor1 = page1.text.match(/3 more matches available\. cursor="([^"]+)" to continue/)?.[1];
			expect(cursor1).toBeDefined();

			const page2 = await session.callTool("fffind", { pattern: "feature-widget", limit: 2, cursor: cursor1 });
			expect(page2.result.details).toMatchObject({ totalMatched: 5, pageIndex: 1, hasMore: true });
			const cursor2 = page2.text.match(/1 more match available\. cursor="([^"]+)" to continue/)?.[1];
			expect(cursor2).toBeDefined();

			const page3 = await session.callTool("fffind", { pattern: "feature-widget", limit: 2, cursor: cursor2 });
			expect(page3.result.details).toMatchObject({ totalMatched: 5, pageIndex: 2, hasMore: false });
			expect(page3.text).not.toContain("cursor=");

			const p1Items = page1.text.split("\n").filter((l) => l.startsWith("strong/"));
			const p2Items = page2.text.split("\n").filter((l) => l.startsWith("strong/"));
			expect(p1Items).toHaveLength(2);
			expect(p2Items).toHaveLength(2);
			expect(p2Items).not.toEqual(p1Items);
			await session.emit("session_shutdown");
		});

		it("registers fff-multi-grep when PI_FFF_MULTIGREP=1 and searches multiple literal patterns", async () => {
			process.env.PI_FFF_MULTIGREP = "1";
			const repoDir = path.join(sandboxDir, "multigrep-repo");
			initGitRepo(repoDir, {
				"src/snake.py": "def fetch_user_profile():\n    return 1\n",
				"src/camel.ts": "export function fetchUserProfile() { return 2; }\n",
				"src/pascal.tsx": "export function FetchUserProfile() { return null; }\n",
				"test/ignored.test.ts": "fetchUserProfile();\n",
			});

			const backend = backends.make();
			const session = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui" });
			await session.emit("session_start");
			expect(session.getActiveTools()).toContain("fff-multi-grep");

			const multiOut = await session.callTool("fff-multi-grep", {
				patterns: ["fetch_user_profile", "fetchUserProfile", "FetchUserProfile"],
				constraints: "!test/",
			});
			for (const file of ["src/snake.py", "src/camel.ts", "src/pascal.tsx"]) expect(multiOut.text).toContain(file);
			expect(multiOut.text).not.toContain("test/ignored.test.ts");
			await expect(session.callTool("fff-multi-grep", { patterns: [] })).rejects.toThrow(/at least 1 element/);
			await session.emit("session_shutdown");
		});

		it("supports injecting a daemon-shared IPC FFF backend via AgentHostContext", async () => {
			const repoDir = path.join(sandboxDir, "ipc-injected-repo");
			initGitRepo(repoDir, { "src/daemon.ts": "export const DAEMON_SHARED_FFF = true;\n" });

			const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
			const transport: FffIpcTransport = {
				call: vi.fn(async (method: string, params: Record<string, unknown>) => {
					calls.push({ method, params });
					if (method === "ensure") return { root: repoDir, created: true };
					if (method === "scanProgress") return { ok: true, value: { scannedFilesCount: 1, isScanning: false } };
					if (method === "grep") {
						return {
							ok: true,
							value: {
								items: [
									{
										relativePath: "src/daemon.ts",
										lineNumber: 1,
										lineContent: "export const DAEMON_SHARED_FFF = true;",
										gitStatus: "clean",
									},
								],
								totalMatched: 1,
								totalFiles: 1,
								nextCursor: null,
							},
						};
					}
					return { ok: true, value: true };
				}) as FffIpcTransport["call"],
				getPid: () => 4242,
			};

			const host = createAgentHostContext({ config: { agentDir } });
			setSharedFffBackend(transport, host);
			const shared = getSharedFffBackend(host);
			expect(shared.getPid()).toBe(4242);
			expect(await shared.getScanProgress(repoDir)).toEqual({ ok: true, value: { scannedFilesCount: 1, isScanning: false } });
			expect(calls.some((c) => c.method === "scanProgress")).toBe(true);

			const session = createSessionHarness({
				backend: shared,
				agentDir,
				cwd: repoDir,
				host,
				mode: "rpc",
				extensionSetup: createFffModule(host),
			});
			await session.emit("session_start");
			expect((await session.callTool("ffgrep", { pattern: "DAEMON_SHARED_FFF" })).text).toContain("src/daemon.ts");
			expect(calls.some((c) => c.method === "ensure")).toBe(true);
			expect(calls.some((c) => c.method === "grep")).toBe(true);
			await session.emit("session_shutdown");
		});
	});

	describe("4. Audit finding regressions", () => {
		it("does not let a child session swallow dbFallbackError before a top-level TUI session, and TUI notifies only once", async () => {
			const repoDir = path.join(sandboxDir, "db-fallback-child-first");
			initGitRepo(repoDir, { "src/item.ts": "export const DB_FALLBACK_ITEM = 1;\n" });
			const brokenFrecencyDb = path.join(sandboxDir, "corrupt-frecency-file.lmdb");
			writeFileSync(brokenFrecencyDb, "not a directory", "utf8");

			const backend = backends.make();
			const flags = { "fff-frecency-db": brokenFrecencyDb, "fff-history-db": path.join(sandboxDir, "history-db") };

			const child = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "print", flags });
			await child.emit("session_start");
			expect(child.notifications).toEqual([]);

			const topLevel = createSessionHarness({ backend, agentDir, cwd: repoDir, mode: "tui", flags });
			await topLevel.emit("session_start");
			const errors = topLevel.notifications.filter((n) => n.type === "error");
			expect(errors).toHaveLength(1);
			expect(errors[0]?.message).toContain("Failed to open frecency/history database");

			expect((await topLevel.callTool("ffgrep", { pattern: "DB_FALLBACK_ITEM" })).text).toContain("src/item.ts");
			expect(topLevel.notifications.filter((n) => n.type === "error")).toHaveLength(1);
			await child.emit("session_shutdown");
			await topLevel.emit("session_shutdown");
		});

		it("warns only once when creating a home-covering ~/ aux root, not on subsequent warm ~/ queries", async () => {
			const repoDir = path.join(sandboxDir, "warm-home-aux-repo");
			initGitRepo(repoDir, { "src/local.ts": "export const LOCAL = true;\n" });
			const canonicalHome = realpathSync(os.homedir());
			const ensured = new Set<string>();

			const stubBackend = createStubBackend({
				ensureRoot: async (opts) => {
					const canon = realpathSync(opts.basePath);
					const created = !ensured.has(canon);
					ensured.add(canon);
					return { root: canon, created };
				},
			});

			const session = createSessionHarness({ backend: stubBackend, agentDir, cwd: repoDir, mode: "tui" });
			await session.emit("session_start");
			expect(session.notifications).toEqual([]);

			const probePath = "~/__pi_fff_nonexistent_subdir_probe__";
			await session.callTool("fffind", { pattern: "probe", path: probePath });
			expect(ensured.has(canonicalHome)).toBe(true);
			expect(session.notifications).toHaveLength(1);
			expect(session.notifications[0]?.type).toBe("warning");
			expect(session.notifications[0]?.message).toContain("is too large");

			await session.callTool("fffind", { pattern: "probe", path: probePath });
			await session.callTool("ffgrep", { pattern: "probe", path: probePath });
			expect(session.notifications).toHaveLength(1);
			await session.emit("session_shutdown");
		});

		it("preserves grep and find pagination cursors across /reload (separate createFffExtension instances)", async () => {
			const repoDir = path.join(sandboxDir, "reload-cursor-repo");
			const files: Record<string, string> = {};
			for (let i = 1; i <= 5; i++) files[`src/reload-target-${i}.ts`] = `export const RELOAD_CURSOR_TOKEN = ${i};\n`;
			initGitRepo(repoDir, files);
			const backend = backends.make();
			const host = createAgentHostContext({ config: { agentDir } });

			const beforeReload = createSessionHarness({ backend, agentDir, cwd: repoDir, host, mode: "tui" });
			await beforeReload.emit("session_start");
			const grepPage1 = await beforeReload.callTool("ffgrep", { pattern: "RELOAD_CURSOR_TOKEN", limit: 2 });
			const grepCursor = grepPage1.text.match(/cursor="(fff_c\d+)"/)?.[1];
			expect(grepCursor).toBeDefined();
			const findPage1 = await beforeReload.callTool("fffind", { pattern: "reload-target", limit: 2 });
			const findCursor = findPage1.text.match(/cursor="([^"]+)" to continue/)?.[1];
			expect(findCursor).toBeDefined();
			await beforeReload.emit("session_shutdown");

			const afterReload = createSessionHarness({ backend, agentDir, cwd: repoDir, host, mode: "tui" });
			await afterReload.emit("session_start");
			const grepPage2 = await afterReload.callTool("ffgrep", { pattern: "RELOAD_CURSOR_TOKEN", limit: 2, cursor: grepCursor });
			const p1Files = grepPage1.text.split("\n").filter((l) => l.startsWith("src/reload-target-"));
			const p2Files = grepPage2.text.split("\n").filter((l) => l.startsWith("src/reload-target-"));
			expect(p2Files).toHaveLength(2);
			expect(p2Files.some((f) => p1Files.includes(f))).toBe(false);

			const findPage2 = await afterReload.callTool("fffind", { pattern: "reload-target", limit: 2, cursor: findCursor });
			expect(findPage2.result.details).toMatchObject({ totalMatched: 5, pageIndex: 1, hasMore: true });
			await afterReload.emit("session_shutdown");
		});

		it("honors ctx.cwd in tool execute, deduplicates autocomplete registration, and resets currentWorkspaceRoot on session_start", async () => {
			process.env.PI_FFF_MULTIGREP = "1";
			const repoA = path.join(sandboxDir, "cwd-repo-a");
			const repoB = path.join(sandboxDir, "cwd-repo-b");
			initGitRepo(repoA, { "src/only-in-a.ts": "export const TOKEN_ONLY_A = 1;\n" });
			initGitRepo(repoB, { "pkg/only-in-b.ts": "export const TOKEN_ONLY_B = 2;\n" });

			const backend = backends.make();
			const session = createSessionHarness({
				backend,
				agentDir,
				cwd: repoA,
				mode: "tui",
				flags: { "fff-enable-home-scan": false },
			});
			await session.emit("session_start");
			await session.emit("session_start");
			expect(session.getAutocompleteRegistrations()).toBe(0);

			const crossCtx = { ...session.ctx, cwd: repoB };
			expect((await session.callTool("fffind", { pattern: "only-in-b" }, undefined, crossCtx)).text).toContain("pkg/only-in-b.ts");
			expect((await session.callTool("ffgrep", { pattern: "TOKEN_ONLY_B", path: "pkg" }, undefined, crossCtx)).text).toContain(
				"pkg/only-in-b.ts",
			);
			expect((await session.callTool("fff-multi-grep", { patterns: ["TOKEN_ONLY_B"] }, undefined, crossCtx)).text).toContain(
				"pkg/only-in-b.ts",
			);

			(session.ctx as { cwd: string }).cwd = os.homedir();
			await session.emit("session_start");
			await session.runCommand("fff-health");
			expect(session.notifications.at(-1)?.type).toBe("warning");
			expect(session.notifications.at(-1)?.message).toContain("FFF not initialized:");
			await session.emit("session_shutdown");
		});
	});

	describe("5. child-session-hooks registration and deduplication", () => {
		it("exposes the 'fff' child-session hook, activates fffind/ffgrep on a noExtensions child session, and never double-registers", async () => {
			const parentRepo = path.join(sandboxDir, "hook-parent-repo");
			const stepWorktree = path.join(sandboxDir, "hook-herder-step");
			initGitRepo(parentRepo, { "src/parent-main.ts": "export const PARENT_HOOK_TOKEN = 'PARENT_HOOK_789';\n" });
			git(parentRepo, "worktree", "add", "-q", "--detach", stepWorktree, "HEAD");
			writeFiles(stepWorktree, { "src/step-local.ts": "export const STEP_HOOK_TOKEN = 'HERDER_STEP_SHARED_FFF';\n" });

			const backend = backends.make();
			const host = createAgentHostContext({ config: { agentDir } });
			setSharedFffBackend(backend, host);
			const fffExtension = () => createFffModule(host);
			const getFffHooks = (): ChildSessionHook[] => host.childSessionHooks.list().filter((h) => h.name === "fff");

			// 1) Activate + /reload -> single idempotent "fff" hook.
			const parent1 = createSessionHarness({ backend, agentDir, cwd: parentRepo, host, mode: "tui", extensionSetup: fffExtension() });
			await parent1.emit("session_start");
			expect(getFffHooks()).toHaveLength(1);

			const parent2 = createSessionHarness({ backend, agentDir, cwd: parentRepo, host, mode: "tui", extensionSetup: fffExtension() });
			await parent2.emit("session_start");
			await parent1.emit("session_shutdown");

			const fffHooks = getFffHooks();
			expect(fffHooks).toHaveLength(1);
			const fffHook = fffHooks[0]!;
			expect(typeof fffHook.extensionFactory).toBe("function");
			const parentPid = backends.trackPid(backend.getPid());

			// 2) `noExtensions: true` child (Herder step): ONLY child-session-hooks run.
			const herderChild = createSessionHarness({
				backend,
				agentDir,
				cwd: stepWorktree,
				host,
				mode: "print",
				entries: [{ type: "custom", customType: SESSION_LINK_TYPE, data: { kind: "herder-step", parentSessionId: "parent-2" } }],
				extensionSetup: false,
			});
			expect(herderChild.tools.has("fffind")).toBe(false);
			expect(herderChild.tools.has("ffgrep")).toBe(false);

			fffHook.extensionFactory(herderChild.pi);
			await herderChild.emit("session_start");
			expect(herderChild.tools.has("fffind")).toBe(true);
			expect(herderChild.tools.has("ffgrep")).toBe(true);
			expect(herderChild.notifications).toEqual([]);
			expect(herderChild.getAutocompleteRegistrations()).toBe(0);
			expect((await herderChild.callTool("fffind", { pattern: "step-local.ts" })).text).toContain("src/step-local.ts");
			expect((await herderChild.callTool("ffgrep", { pattern: "HERDER_STEP_SHARED_FFF" })).text).toContain("src/step-local.ts");
			expect(backend.getPid()).toBe(parentPid);
			await herderChild.emit("session_shutdown");
			expect(getFffHooks()).toHaveLength(1);

			// 3a) Same ExtensionAPI deduplication.
			const sameApiChild = createSessionHarness({ backend, agentDir, cwd: parentRepo, host, mode: "print", extensionSetup: fffExtension() });
			const callsAfterNormalLoad = sameApiChild.getRegisterToolCalls();
			expect(callsAfterNormalLoad).toBeGreaterThanOrEqual(2);
			expect(sameApiChild.getHandlerCount("session_start")).toBe(1);
			fffHook.extensionFactory(sameApiChild.pi);
			expect(sameApiChild.getRegisterToolCalls()).toBe(callsAfterNormalLoad);
			expect(sameApiChild.getHandlerCount("session_start")).toBe(1);
			await sameApiChild.emit("session_shutdown");

			// 3b) Two ExtensionAPI wrappers sharing one eventBus.
			const sharedEvents = createEventBus();
			const discoveredExtApi = createSessionHarness({
				backend,
				agentDir,
				cwd: parentRepo,
				host,
				mode: "print",
				events: sharedEvents,
				extensionSetup: fffExtension(),
			});
			const inlineHookExtApi = createSessionHarness({
				backend,
				agentDir,
				cwd: parentRepo,
				host,
				mode: "print",
				events: sharedEvents,
				extensionSetup: false,
			});
			fffHook.extensionFactory(inlineHookExtApi.pi);
			expect(discoveredExtApi.getRegisterToolCalls()).toBeGreaterThanOrEqual(2);
			expect(inlineHookExtApi.getRegisterToolCalls()).toBe(0);
			expect(inlineHookExtApi.getHandlerCount("session_start")).toBe(0);

			// 4) Discarded discovered load must not leak openInstances.
			createSessionHarness({ backend, agentDir, cwd: parentRepo, host, mode: "print", extensionSetup: fffExtension() });

			// 5) Child-hook stays on fffind/ffgrep under override config, and skips warming roots when getAllTools() admits none.
			writeFileSync(path.join(agentDir, "pi-fff.json"), JSON.stringify({ mode: "override" }), "utf8");
			const overrideHookChild = createSessionHarness({
				backend,
				agentDir,
				cwd: stepWorktree,
				host,
				mode: "print",
				entries: [
					{ type: "custom", customType: SESSION_LINK_TYPE, data: { kind: "herder-step" } },
					{ type: "custom", customType: "fff-mode", data: { mode: "override" } },
				],
				extensionSetup: false,
			});
			fffHook.extensionFactory(overrideHookChild.pi);
			await overrideHookChild.emit("session_start");
			expect(overrideHookChild.getActiveTools()).toEqual(expect.arrayContaining(["fffind", "ffgrep"]));
			expect((await overrideHookChild.callTool("grep", {})).text).toBe("builtin:grep");
			expect((await overrideHookChild.callTool("find", {})).text).toBe("builtin:find");
			await overrideHookChild.emit("session_shutdown");

			let ensureCalls = 0;
			const countingBackend: FffBackend = {
				...createStubBackend(),
				ensureRoot: async (opts, sig) => {
					ensureCalls++;
					return backend.ensureRoot(opts, sig);
				},
			};
			const gatedAgentDir = path.join(sandboxDir, "gated-agent");
			const gatedHost = createAgentHostContext({ config: { agentDir: gatedAgentDir } });
			const gatedParent = createSessionHarness({
				backend: countingBackend,
				agentDir: gatedAgentDir,
				cwd: os.homedir(),
				host: gatedHost,
				mode: "tui",
				flags: { "fff-enable-home-scan": false, "fff-warn-home-scan": false },
			});
			await gatedParent.emit("session_start");
			const gatedHook = gatedHost.childSessionHooks.list().find((h) => h.name === "fff")!;
			const verifierLikeChild = createSessionHarness({
				backend: countingBackend,
				agentDir: gatedAgentDir,
				cwd: stepWorktree,
				host: gatedHost,
				mode: "print",
				extensionSetup: false,
			});
			(verifierLikeChild.pi as unknown as { getAllTools: () => Array<{ name: string }> }).getAllTools = () => [
				{ name: "read" },
				{ name: "bash" },
			];
			gatedHook.extensionFactory(verifierLikeChild.pi);
			await verifierLikeChild.emit("session_start");
			expect(ensureCalls).toBe(0);
			await verifierLikeChild.emit("session_shutdown");
			await gatedParent.emit("session_shutdown");

			await discoveredExtApi.emit("session_shutdown");
			await parent2.emit("session_shutdown");
			expect(getFffHooks()).toHaveLength(0);
		});
	});

	describe("6. Lazy child/worktree ensure, evictable aux roots, and fffind limit/byte clamping", () => {
		it("defers ensureRoot lazily for child and linked-worktree sessions until first search and passes evictable kind='aux' with exact=true", async () => {
			const mainRepo = path.join(sandboxDir, "lazy-main-repo");
			const wt1 = path.join(sandboxDir, "lazy-wt-1");
			const wt2 = path.join(sandboxDir, "lazy-wt-2");
			initGitRepo(mainRepo, { "src/main.ts": "export const MAIN_LAZY = 1;\n" });
			git(mainRepo, "worktree", "add", "-q", "--detach", wt1, "HEAD");
			git(mainRepo, "worktree", "add", "-q", "--detach", wt2, "HEAD");
			writeFiles(wt1, { "src/wt1-only.ts": "export const WT1_LAZY = 1;\n" });

			const ensuredCalls: Array<{ basePath: string; kind: "workspace" | "aux"; exact?: boolean }> = [];
			const realBackend = backends.make();
			const spyBackend: FffBackend = {
				...realBackend,
				ensureRoot: async (opts, sig) => {
					ensuredCalls.push({ basePath: opts.basePath, kind: opts.kind, exact: opts.exact });
					return realBackend.ensureRoot(opts, sig);
				},
				grep: (r, q, o, s) => realBackend.grep(r, q, o, s),
				multiGrep: (r, o, s) => realBackend.multiGrep(r, o, s),
				fileSearch: (r, q, o, s) => realBackend.fileSearch(r, q, o, s),
				mixedSearch: (r, q, o, s) => realBackend.mixedSearch(r, q, o, s),
				getScanProgress: (r, s) => realBackend.getScanProgress(r, s),
				healthCheck: (r, s) => realBackend.healthCheck(r, s),
				scanFiles: (r, s) => realBackend.scanFiles(r, s),
				getPid: () => realBackend.getPid(),
				dispose: () => realBackend.dispose(),
			};

			// Top-level non-worktree session still ensures eagerly as pinned workspace.
			const top = createSessionHarness({ backend: spyBackend, agentDir, cwd: mainRepo, mode: "tui" });
			await top.emit("session_start");
			expect(ensuredCalls).toHaveLength(1);
			expect(ensuredCalls[0]).toMatchObject({ basePath: mainRepo, kind: "workspace" });

			// Child session in worktree 1: NO ensureRoot on session_start.
			const child = createSessionHarness({
				backend: spyBackend,
				agentDir,
				cwd: wt1,
				mode: "print",
				entries: [{ type: "custom", customType: SESSION_LINK_TYPE, data: { kind: "subagent" } }],
			});
			await child.emit("session_start");
			expect(ensuredCalls).toHaveLength(1);

			// Top-level TUI session in linked worktree 2: ALSO deferred until first search.
			const wtTop = createSessionHarness({ backend: spyBackend, agentDir, cwd: wt2, mode: "tui" });
			await wtTop.emit("session_start");
			expect(ensuredCalls).toHaveLength(1);
			await wtTop.emit("session_shutdown");

			// First fffind call in child triggers lazy ensure with evictable kind="aux", exact=true.
			const found = await child.callTool("fffind", { pattern: "wt1-only.ts" });
			expect(found.text).toContain("src/wt1-only.ts");
			expect(ensuredCalls).toHaveLength(2);
			expect(ensuredCalls[1]).toEqual({ basePath: wt1, kind: "aux", exact: true });

			const health = await realBackend.healthCheck(realpathSync(mainRepo));
			expect(health.ok).toBe(true);
			if (health.ok) {
				expect(health.value).toMatchObject({ sharedRoots: 2, pinnedRoots: 1, auxRoots: 1 });
			}

			await child.emit("session_shutdown");
			await top.emit("session_shutdown");
		});

		it("clamps fffind limit to [1, FIND_LIMIT_MAX] and caps formatted output bytes cleanly", async () => {
			const repoDir = path.join(sandboxDir, "clamp-find-repo");
			initGitRepo(repoDir, { "src/a.ts": "export const a = 1;\n" });

			const requestedPageSizes: number[] = [];
			const longDir = "nested-segment-".repeat(20); // ~300 bytes per path
			const makeItems = (count: number) =>
				Array.from({ length: count }, (_, i) => ({
					relativePath: `${longDir}/item-${String(i).padStart(4, "0")}.ts`,
					fileName: `item-${String(i).padStart(4, "0")}.ts`,
					gitStatus: "clean",
					size: 10,
					modified: 0,
					isBinary: false,
					totalFrecencyScore: 0,
					accessFrecencyScore: 0,
					modificationFrecencyScore: 0,
				}));

			const stub = createStubBackend({
				fileSearch: async (_root, _query, opts) => {
					const pageSize = opts?.pageSize ?? 30;
					requestedPageSizes.push(pageSize);
					const items = makeItems(pageSize);
					return {
						ok: true,
						value: {
							items,
							scores: items.map(() => ({ total: 500, baseScore: 500, filenameBonus: 0, specialFilenameBonus: 0, frecencyBoost: 0, distancePenalty: 0, currentFilePenalty: 0, comboMatchBoost: 0, exactMatch: true, matchType: "exact" })),
							totalMatched: 500,
							totalFiles: 500,
						},
					};
				},
			});

			const session = createSessionHarness({ backend: stub, agentDir, cwd: repoDir, mode: "tui" });
			await session.emit("session_start");

			// Huge limit is clamped to FIND_LIMIT_MAX (200) and formatted output is capped to FIND_MAX_OUTPUT_BYTES.
			const huge = await session.callTool("fffind", { pattern: "item", limit: 100_000 });
			expect(requestedPageSizes[0]).toBe(FIND_LIMIT_MAX);
			const [body] = huge.text.split("\n\n[");
			expect(Buffer.byteLength(body!, "utf8")).toBeLessThanOrEqual(FIND_MAX_OUTPUT_BYTES);
			expect(huge.text).toContain("Output truncated to");
			expect(huge.result.details).toMatchObject({ truncated: true, hasMore: true });

			// Zero falls back to the default limit; negative, Infinity, and NaN clamp deterministically.
			await session.callTool("fffind", { pattern: "item", limit: 0 });
			await session.callTool("fffind", { pattern: "item", limit: -10 });
			await session.callTool("fffind", { pattern: "item", limit: Number.POSITIVE_INFINITY });
			await session.callTool("fffind", { pattern: "item", limit: Number.NaN });
			expect(requestedPageSizes.slice(1)).toEqual([30, 1, FIND_LIMIT_MAX, 30]);

			// Single oversized multi-byte UTF-8 path is truncated safely without exceeding FIND_MAX_OUTPUT_BYTES.
			const singleHugeStub = createStubBackend({
				fileSearch: async () => ({
					ok: true,
					value: {
						items: [
							{
								relativePath: `${"界".repeat(20_000)}.ts`,
								fileName: "huge.ts",
								gitStatus: "clean",
								size: 10,
								modified: 0,
								isBinary: false,
								totalFrecencyScore: 0,
								accessFrecencyScore: 0,
								modificationFrecencyScore: 0,
							},
						],
						scores: [{ total: 500, baseScore: 500, filenameBonus: 0, specialFilenameBonus: 0, frecencyBoost: 0, distancePenalty: 0, currentFilePenalty: 0, comboMatchBoost: 0, exactMatch: true, matchType: "exact" }],
						totalMatched: 1,
						totalFiles: 1,
					},
				}),
			});
			const singleSession = createSessionHarness({ backend: singleHugeStub, agentDir, cwd: repoDir, mode: "tui" });
			await singleSession.emit("session_start");
			const singleRes = await singleSession.callTool("fffind", { pattern: "huge", limit: 10 });
			const [singleBody] = singleRes.text.split("\n\n[");
			expect(Buffer.byteLength(singleBody!, "utf8")).toBeLessThanOrEqual(FIND_MAX_OUTPUT_BYTES);
			expect(singleBody!.endsWith("...")).toBe(true);
			expect(singleRes.result.details).toMatchObject({ truncated: true });

			await singleSession.emit("session_shutdown");
			await session.emit("session_shutdown");
		});
	});
});
