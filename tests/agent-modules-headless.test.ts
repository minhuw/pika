import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
	type BotHostBridge,
	type ChildSessionHook,
	createAgentHostContext,
	type OrchestrationHostBridge,
	type OrchestrationStateSnapshot,
	resolveHostAgentDir,
	resolveHostNodeHome,
} from "../packages/agent-modules/host-context.ts";
import {
	AGENT_BOT_MODULES,
	AGENT_BOT_READ_ONLY_MODULES,
	AGENT_CONVERSATION_MODULES,
	AGENT_RUNTIME_MODULES,
	resolveBotManifest,
	resolveConversationManifest,
} from "../packages/agent-modules/manifest.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const modulesRoot = path.join(repoRoot, "packages", "agent-modules");
const pikaNodeSrcRoot = path.join(repoRoot, "packages", "pika-node", "src");
const hostContextFile = path.join(modulesRoot, "host-context.ts");
const agentHostFile = path.join(pikaNodeSrcRoot, "agent-host.ts");
const pikaModuleRoot = path.join(modulesRoot, "pika");

const EXCLUDED_DIRS = new Set([
	"tests",
	"test",
	"fixtures",
	"vendor",
	"examples",
	"scripts",
	"node_modules",
	"dist",
	"build",
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

/**
 * Stage-1 ratchet baselines for RFC-004 headless refactoring — burned down to 0/0/0.
 */
const STAGE1_RATCHET = {
	piTuiImportingFiles: 0,
	processCwdCalls: 0,
	uiCustomCalls: 0,
} as const;

function collectProductionFiles(rootDir: string): string[] {
	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (EXCLUDED_DIRS.has(entry.name)) continue;
				walk(fullPath);
			} else if (entry.isFile()) {
				const ext = path.extname(entry.name).toLowerCase();
				if (!SOURCE_EXTENSIONS.has(ext)) continue;
				if (
					entry.name.endsWith(".d.ts") ||
					/\.(test|spec)\.[^.]+$/.test(entry.name) ||
					/^vitest(?:\.[^.]+)?\.config\.[^.]+$/.test(entry.name)
				) {
					continue;
				}
				files.push(fullPath);
			}
		}
	};
	walk(rootDir);
	return files.sort();
}

function isProcessEnvAccess(node: ts.Node): boolean {
	if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
		const target = node.expression;
		return (
			ts.isPropertyAccessExpression(target) &&
			ts.isIdentifier(target.expression) &&
			target.expression.text === "process" &&
			target.name.text === "env"
		);
	}
	return false;
}

function isProcessEnvIdent(node: ts.Node): boolean {
	return (
		ts.isPropertyAccessExpression(node) &&
		ts.isIdentifier(node.expression) &&
		node.expression.text === "process" &&
		node.name.text === "env"
	);
}

function scanProductionSources() {
	const piTuiFiles: string[] = [];
	const processCwdLocations: string[] = [];
	const uiCustomLocations: string[] = [];
	const processEnvWrites: string[] = [];
	const processChdirCalls: string[] = [];

	for (const filePath of collectProductionFiles(modulesRoot)) {
		const rel = path.relative(modulesRoot, filePath).replaceAll("\\", "/");
		const text = readFileSync(filePath, "utf8");
		const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
		let importsPiTui = false;

		const loc = (node: ts.Node): string => {
			const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
			return `${rel}:${line}`;
		};

		const visit = (node: ts.Node): void => {
			if (
				(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
				node.moduleSpecifier &&
				ts.isStringLiteral(node.moduleSpecifier) &&
				node.moduleSpecifier.text === "@earendil-works/pi-tui"
			) {
				importsPiTui = true;
			}

			if (ts.isCallExpression(node)) {
				const expr = node.expression;
				if (
					ts.isPropertyAccessExpression(expr) &&
					ts.isIdentifier(expr.expression) &&
					expr.expression.text === "process"
				) {
					if (expr.name.text === "cwd") {
						processCwdLocations.push(loc(node));
					} else if (expr.name.text === "chdir") {
						processChdirCalls.push(loc(node));
					}
				}

				if (
					ts.isPropertyAccessExpression(expr) &&
					expr.name.text === "custom" &&
					ts.isPropertyAccessExpression(expr.expression) &&
					expr.expression.name.text === "ui"
				) {
					uiCustomLocations.push(loc(node));
				}

				if (
					ts.isPropertyAccessExpression(expr) &&
					ts.isIdentifier(expr.expression) &&
					expr.expression.text === "Object" &&
					expr.name.text === "assign" &&
					node.arguments.length > 0 &&
					isProcessEnvIdent(node.arguments[0]!)
				) {
					processEnvWrites.push(loc(node));
				}
			}

			if (
				ts.isBinaryExpression(node) &&
				node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
				node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
				isProcessEnvAccess(node.left)
			) {
				processEnvWrites.push(loc(node));
			}

			if (ts.isDeleteExpression(node) && isProcessEnvAccess(node.expression)) {
				processEnvWrites.push(loc(node));
			}

			ts.forEachChild(node, visit);
		};

		visit(sf);
		if (importsPiTui) piTuiFiles.push(rel);
	}

	return {
		piTuiFiles,
		processCwdLocations,
		uiCustomLocations,
		processEnvWrites,
		processChdirCalls,
	};
}

describe("agent-modules headless Stage-1 & Wave 2 direct-factory boundary gates", () => {
	it("hard-fails if root or agent-modules package.json has a pi block or pi-package keywords", () => {
		const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as Record<string, unknown>;
		expect(rootPkg.name).toBe("pika");
		expect(rootPkg.private).toBe(true);
		const modulesPkg = JSON.parse(readFileSync(path.join(modulesRoot, "package.json"), "utf8")) as Record<string, unknown>;
		expect(modulesPkg.name).toBe("@pika/agent-modules");
		expect(modulesPkg.private).toBe(true);
		for (const [label, pkg] of [
			["Root package.json", rootPkg],
			["packages/agent-modules/package.json", modulesPkg],
		] as const) {
			expect("pi" in pkg, `${label} must not declare a "pi" block`).toBe(false);
			const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
			expect(keywords).not.toContain("pi-package");
			expect(keywords).not.toContain("pi-extension");
		}
	});

	it("hard-fails if cut legacy extensions, Symbol.for registry, or worker-side uploader/dream files reappear", () => {
		for (const deleted of [
			"packages/agent-modules/orca-bridge",
			"packages/agent-modules/pika-node-bridge",
			"packages/agent-modules/statusline-footer",
			"packages/agent-modules/soul",
			"packages/agent-modules/benchmark",
			"packages/agent-modules/autoresearch",
			"packages/agent-modules/ui-sdk",
			"packages/agent-modules/subagents",
			"packages/agent-modules/delegation",
			"packages/agent-modules/herder",
			"packages/agent-modules/council",
			"packages/agent-modules/selfdrive",
			"packages/agent-modules/runtime-registry.ts",
			"packages/agent-modules/pika/uploader.ts",
			"packages/agent-modules/pika/store.ts",
			"packages/agent-modules/pika/board.ts",
			"packages/agent-modules/pika/agent-client.ts",
			"packages/agent-modules/pika/credentials.ts",
			"packages/pika-node/src/dream.ts",
			"e2e/host-config-preload.mjs",
			"plugins/pika-relay",
		]) {
			expect(existsSync(path.join(repoRoot, deleted)), `Cut legacy path must not exist: ${deleted}`).toBe(false);
		}
	});

	it("enforces isolation between top-level agent modules while allowing host-context.ts and shared/ helpers", () => {
		const violations: string[] = [];
		const allowedRootFiles = new Set(["manifest.ts", "host-context.ts", "orchestration-contract.ts"]);
		for (const filePath of collectProductionFiles(modulesRoot)) {
			const rel = path.relative(modulesRoot, filePath).replaceAll("\\", "/");
			const segments = rel.split("/");
			if (segments.length < 2) continue; // root contract file
			const ownModule = segments[0]!;
			const text = readFileSync(filePath, "utf8");
			const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
			const checkSpecifier = (spec: string, pos: number) => {
				if (!spec.startsWith(".")) return;
				const resolved = path.resolve(path.dirname(filePath), spec);
				const targetRel = path.relative(modulesRoot, resolved).replaceAll("\\", "/");
				if (targetRel.startsWith("..")) return;
				const targetSegs = targetRel.split("/");
				if (targetSegs.length === 1 && allowedRootFiles.has(targetSegs[0]!)) return;
				const targetModule = targetSegs[0]!;
				if (ownModule !== "shared" && targetModule === "shared") return;
				if (targetModule !== ownModule) {
					const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
					violations.push(`${rel}:${line} imports cross-module ${targetRel}`);
				}
			};
			const visit = (node: ts.Node) => {
				if (
					(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
					node.moduleSpecifier &&
					ts.isStringLiteral(node.moduleSpecifier)
				) {
					checkSpecifier(node.moduleSpecifier.text, node.getStart(sf));
				}
				ts.forEachChild(node, visit);
			};
			visit(sf);
		}
		expect(
			violations,
			`Top-level agent modules must not import each other directly:\n${violations.join("\n")}`,
		).toEqual([]);
	});

	it("enforces zero Symbol.for('pi-extensions.*'|'pi-pika.*') global registries and pure @pika/protocol-only imports in host-context.ts", () => {
		// 1. host-context.ts must only import types or pure zero-dep constants from @pika/protocol
		const ctxText = readFileSync(hostContextFile, "utf8");
		const ctxSf = ts.createSourceFile(hostContextFile, ctxText, ts.ScriptTarget.Latest, true);
		const forbiddenRuntimeImports: string[] = [];
		for (const stmt of ctxSf.statements) {
			if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) {
				const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
				if (spec !== "@pika/protocol" && spec !== "@pika/protocol/protocol") {
					forbiddenRuntimeImports.push(stmt.getText(ctxSf));
				}
			}
		}
		expect(
			forbiddenRuntimeImports,
			`host-context.ts must not have external runtime imports:\n${forbiddenRuntimeImports.join("\n")}`,
		).toEqual([]);

		// 2. Zero Symbol.for("pi-extensions.*" | "pi-pika.*") calls in production agent-modules or pika-node/src
		const violations: string[] = [];
		const candidateFiles = [...collectProductionFiles(modulesRoot), ...collectProductionFiles(pikaNodeSrcRoot)];
		for (const filePath of candidateFiles) {
			const rel = path.relative(repoRoot, filePath).replaceAll("\\", "/");
			const text = readFileSync(filePath, "utf8");
			const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
			const visit = (node: ts.Node): void => {
				if (ts.isCallExpression(node)) {
					const expr = node.expression;
					if (
						ts.isPropertyAccessExpression(expr) &&
						ts.isIdentifier(expr.expression) &&
						expr.expression.text === "Symbol" &&
						expr.name.text === "for" &&
						node.arguments.length >= 1 &&
						ts.isStringLiteral(node.arguments[0]!) &&
						/^(?:pi-extensions\.|pi-pika\.)/.test(node.arguments[0]!.text)
					) {
						const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
						violations.push(`${rel}:${line} -> Symbol.for(${JSON.stringify(node.arguments[0]!.text)})`);
					}
				}
				ts.forEachChild(node, visit);
			};
			visit(sf);
		}
		expect(
			violations,
			`Production code must use direct AgentHostContext instead of Symbol.for global slots:\n${violations.join("\n")}`,
		).toEqual([]);
	});

	it("enforces zero direct server HTTP/WS or pkn_ credentials in agent-host.ts and packages/agent-modules/pika/", () => {
		const violations: string[] = [];
		const forbiddenModules = new Set(["node:http", "node:https", "http", "https", "ws"]);
		const workerFiles = [agentHostFile, ...collectProductionFiles(pikaModuleRoot)];

		for (const filePath of workerFiles) {
			const rel = path.relative(repoRoot, filePath).replaceAll("\\", "/");
			const text = readFileSync(filePath, "utf8");
			const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
			const visit = (node: ts.Node): void => {
				if (
					(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
					node.moduleSpecifier &&
					ts.isStringLiteral(node.moduleSpecifier) &&
					forbiddenModules.has(node.moduleSpecifier.text)
				) {
					const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
					violations.push(`${rel}:${line} imports ${node.moduleSpecifier.text}`);
				}
				if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fetch") {
					const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
					violations.push(`${rel}:${line} calls fetch() directly inside worker`);
				}
				if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "WebSocket") {
					const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
					violations.push(`${rel}:${line} opens WebSocket directly inside worker`);
				}
				if (
					ts.isStringLiteral(node) &&
					(node.text.startsWith("pkn_") || node.text === "PIKA_TOKEN" || node.text.startsWith("Bearer pkn_"))
				) {
					const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
					violations.push(`${rel}:${line} references credential token literal ${JSON.stringify(node.text)}`);
				}
				ts.forEachChild(node, visit);
			};
			visit(sf);
		}
		expect(
			violations,
			`Workers and packages/agent-modules/pika/ must communicate strictly via daemon IPC (zero direct server HTTP/WS or pkn_ tokens):\n${violations.join("\n")}`,
		).toEqual([]);
	});

	it("hard-fails if pika/index.ts is not strictly last in AGENT_RUNTIME_MODULES, AGENT_CONVERSATION_MODULES, or AGENT_BOT_MODULES", () => {
		expect(AGENT_RUNTIME_MODULES.filter((entry) => entry === "./pika/index.ts")).toHaveLength(1);
		expect(AGENT_RUNTIME_MODULES.at(-1)).toBe("./pika/index.ts");
		expect(AGENT_CONVERSATION_MODULES.filter((entry) => entry === "./pika/index.ts")).toHaveLength(1);
		expect(AGENT_CONVERSATION_MODULES.at(-1)).toBe("./pika/index.ts");
		expect(resolveConversationManifest().runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(resolveConversationManifest({ browser: true }).runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(AGENT_BOT_MODULES.filter((entry) => entry === "./pika/index.ts")).toHaveLength(1);
		expect(AGENT_BOT_MODULES.at(-1)).toBe("./pika/index.ts");
		expect(AGENT_BOT_READ_ONLY_MODULES.filter((entry) => entry === "./pika/index.ts")).toHaveLength(1);
		expect(AGENT_BOT_READ_ONLY_MODULES.at(-1)).toBe("./pika/index.ts");
		expect(resolveBotManifest({ permissionMode: "read-only" }).runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(
			resolveBotManifest({ permissionMode: "propose-only", tools: { browser: true, desktop: true } }).runtimeModules.at(-1),
		).toBe("./pika/index.ts");
		expect(resolveBotManifest({ permissionMode: "full-access" }).runtimeModules.at(-1)).toBe("./pika/index.ts");
	});

	it("hard-fails on any process.env write or process.chdir() call in production sources", () => {
		const scan = scanProductionSources();
		expect(
			scan.processEnvWrites,
			`Production agent modules must not mutate process.env:\n${scan.processEnvWrites.join("\n")}`,
		).toEqual([]);
		expect(
			scan.processChdirCalls,
			`Production agent modules must not call process.chdir():\n${scan.processChdirCalls.join("\n")}`,
		).toEqual([]);
	});

	it("ratchets @earendil-works/pi-tui imports, process.cwd(), and ui.custom() for RFC-004 burn-down", () => {
		const scan = scanProductionSources();
		expect(
			scan.piTuiFiles.length,
			`pi-tui importing files exceeded Stage-1 ratchet (${STAGE1_RATCHET.piTuiImportingFiles}):\n${scan.piTuiFiles.join("\n")}`,
		).toBeLessThanOrEqual(STAGE1_RATCHET.piTuiImportingFiles);

		expect(
			scan.processCwdLocations.length,
			`process.cwd() calls exceeded Stage-1 ratchet (${STAGE1_RATCHET.processCwdCalls}):\n${scan.processCwdLocations.join("\n")}`,
		).toBeLessThanOrEqual(STAGE1_RATCHET.processCwdCalls);

		expect(
			scan.uiCustomLocations.length,
			`ui.custom() calls exceeded Stage-1 ratchet (${STAGE1_RATCHET.uiCustomCalls}):\n${scan.uiCustomLocations.join("\n")}`,
		).toBeLessThanOrEqual(STAGE1_RATCHET.uiCustomCalls);
	});
});

describe("AgentHostContext direct-factory contract", () => {
	it("isolates distinct AgentHostContext instances with zero process-global leakage", () => {
		const hostA = createAgentHostContext({ config: { nodeHome: "/tmp/node-a", agentDir: "/tmp/node-a/agent" } });
		const hostB = createAgentHostContext({ config: { nodeHome: "/tmp/node-b", agentDir: "/tmp/node-b/agent" } });

		hostA.sessionModes.set("s1", "swarm", true);
		expect(hostA.sessionModes.read("s1")).toEqual(["swarm"]);
		expect(hostB.sessionModes.read("s1")).toEqual([]);
		expect(resolveHostNodeHome(hostA)).toBe("/tmp/node-a");
		expect(resolveHostNodeHome(hostB)).toBe("/tmp/node-b");
	});

	it("reads and resolves host config, nodeHome, and agentDir cleanly (never carrying credentials)", () => {
		const host = createAgentHostContext({
			config: {
				nodeHome: "  /tmp/pika-node  ",
				agentDir: "/tmp/pika-node/agent",
				serverUrl: "https://pika.example",
				optionalModules: ["council"],
				sessionKind: "conversation",
				conversationTools: { browser: true, mcp: false, memory: true, web: false },
				memory: { autoDream: false, dreamIdleMinutes: 10, dreamModel: "anthropic/claude-haiku-4-5" },
				relay: { sideAnswers: false, sideAnswerSeconds: 45 },
			},
		});
		expect(host.config.optionalModules).toEqual(["council"]);
		expect(host.config.sessionKind).toBe("conversation");
		expect(host.config.serverUrl).toBe("https://pika.example");
		expect(host.config.conversationTools).toEqual({
			browser: true,
			mcp: false,
			memory: true,
			web: false,
		});
		expect(host.config.memory).toEqual({
			autoDream: false,
			dreamIdleMinutes: 10,
			dreamModel: "anthropic/claude-haiku-4-5",
		});
		expect(host.config.relay).toEqual({
			sideAnswers: false,
			sideAnswerSeconds: 45,
		});
		expect(resolveHostNodeHome(host)).toBe("/tmp/pika-node");
		expect(resolveHostAgentDir(host)).toBe("/tmp/pika-node/agent");
	});

	it("supports structured UI bridges cleanly", async () => {
		const host = createAgentHostContext();
		expect(host.structuredUi).toBeUndefined();

		const objBridge = {
			prefix: "obj",
			async request(kind: string, payload: unknown) {
				return { prefix: this.prefix, kind, payload };
			},
		};
		host.structuredUi = objBridge;
		expect(await host.structuredUi.request("diff_review", { file: "a.ts" })).toEqual({
			prefix: "obj",
			kind: "diff_review",
			payload: { file: "a.ts" },
		});

		host.structuredUi = undefined;
		expect(host.structuredUi).toBeUndefined();
	});

	it("manages session modes, sanitizes reads, notifies listeners on changes, and swallows listener errors", () => {
		const host = createAgentHostContext();
		const notified: string[] = [];
		const unsub1 = host.sessionModes.subscribe((sid) => {
			notified.push(sid);
		});
		const unsub2 = host.sessionModes.subscribe(() => {
			throw new Error("boom");
		});
		const unsub3 = host.sessionModes.subscribe(() => Promise.reject(new Error("async boom")));

		expect(host.sessionModes.set("s1", "swarm", true)).toBe(true);
		expect(host.sessionModes.set("s1", "swarm", true)).toBe(false);
		expect(host.sessionModes.set("s1", "propose-only", true)).toBe(true);
		expect(notified).toEqual(["s1", "s1"]);
		expect(host.sessionModes.read("s1")).toEqual(["propose-only", "swarm"]);
		expect(host.sessionModes.has("s1", "swarm")).toBe(true);
		expect(host.sessionModes.hasAny("propose-only")).toBe(true);

		expect(host.sessionModes.set("s1", "swarm", false)).toBe(true);
		expect(host.sessionModes.read("s1")).toEqual(["propose-only"]);
		expect(host.sessionModes.set("s1", "propose-only", false)).toBe(true);
		expect(host.sessionModes.read("s1")).toEqual([]);
		expect(host.sessionModes.hasAny("propose-only")).toBe(false);
		unsub1();
		unsub2();
		unsub3();
	});

	it("replaces stale named child-session hooks cleanly", () => {
		const host = createAgentHostContext();
		const hookA: ChildSessionHook = { name: "fff", extensionFactory: () => {} };
		const hookB: ChildSessionHook = { name: "fff", extensionFactory: () => {} };
		const hookC: ChildSessionHook = { name: "scratch", extensionFactory: () => {} };

		host.childSessionHooks.sync("fff", hookA, true);
		host.childSessionHooks.sync("scratch", hookC, true);
		expect(host.childSessionHooks.list()).toEqual([hookA, hookC]);

		host.childSessionHooks.sync("fff", hookB, true);
		expect(host.childSessionHooks.list()).toEqual([hookC, hookB]);

		host.childSessionHooks.sync("fff", hookB, false);
		expect(host.childSessionHooks.list()).toEqual([hookC]);
	});

	it("evaluates propose-only policy command guards and fails closed on throws", () => {
		const host = createAgentHostContext();
		expect(host.proposeOnly.hasActive()).toBe(false);
		expect(host.proposeOnly.checkCommand("git status", "/repo")).toBeUndefined();

		host.proposeOnly.set({
			id: "s1",
			commonDir: "/repo/.git",
			toplevel: "/repo",
			text: "propose-only",
			since: "2026-01-01T00:00:00Z",
			checkCommand: (cmd) => (cmd.includes("git push") ? "No pushing in propose-only" : undefined),
		});
		expect(host.proposeOnly.hasActive()).toBe(true);
		expect(host.proposeOnly.checkCommand("git status", "/repo")).toBeUndefined();
		expect(host.proposeOnly.checkCommand("git push origin main", "/repo")).toBe("No pushing in propose-only");

		host.proposeOnly.set({
			id: "s2",
			commonDir: "/repo/.git",
			toplevel: "/repo",
			text: "throwing",
			since: "2026-01-01T00:00:00Z",
			checkCommand: () => {
				throw new Error("guard exploded");
			},
		});
		expect(host.proposeOnly.checkCommand("git status", "/repo")).toContain("guard exploded");

		expect(host.proposeOnly.clear("s1")).toBe(true);
		expect(host.proposeOnly.clear("s2")).toBe(true);
		expect(host.proposeOnly.clear("missing")).toBe(false);
		expect(host.proposeOnly.hasActive()).toBe(false);
	});

	it("binds BotHostBridge and OrchestrationHostBridge directly on AgentHostContext", async () => {
		const host = createAgentHostContext();
		expect(host.botBridge).toBeUndefined();
		expect(host.orchestrationBridge).toBeUndefined();

		const botBridge: BotHostBridge = {
			metadata: {
				botId: "bot-1",
				name: "Release Watcher",
				slug: "release-watcher",
				hostNodeId: "node-a",
				hostNodeName: "Mac Studio",
				permissionMode: "propose-only",
				soulMd: "Watch release health.",
				memoryMd: "Keep notes concise.",
				triggerKind: "cron",
			},
			reportNeed: async () => ({ ok: true, needId: "need-1" }),
			updateMemory: async () => ({ ok: true, hasUndo: true }),
		};
		host.botBridge = botBridge;
		expect(await host.botBridge.reportNeed({ kind: "proposal", title: "Fix CI", body: "Ready" })).toEqual({
			ok: true,
			needId: "need-1",
		});
		expect(await host.botBridge.updateMemory({ memoryMd: "# Notes" })).toEqual({
			ok: true,
			hasUndo: true,
		});

		const listeners = new Set<(snapshot: OrchestrationStateSnapshot) => void>();
		const snapshot: OrchestrationStateSnapshot = {
			version: 1,
			sessionId: "sess-1",
			updatedAt: 1000,
			swarmActive: true,
			board: { version: 1, sessionId: "sess-1", updatedAt: 1000, cards: [] },
			workers: [],
			herderRuns: [],
			councils: [],
		};
		const orchBridge: OrchestrationHostBridge = {
			getSnapshot: (sid) => (sid === "sess-1" ? snapshot : undefined),
			subscribe: (listener) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			dispatchCommand: async () => ({ ok: true, snapshot }),
			stopTarget: async (_sid, target) => ({
				ok: true,
				stopped: true,
				abortedIds: [target.workerId ?? target.runId ?? target.councilId ?? "id"],
			}),
			countActive: () => 2,
		};
		host.orchestrationBridge = orchBridge;
		expect(host.orchestrationBridge.getSnapshot("sess-1")).toEqual(snapshot);
		expect(host.orchestrationBridge.countActive()).toBe(2);
		const seen: OrchestrationStateSnapshot[] = [];
		const unsub = host.orchestrationBridge.subscribe((s) => seen.push(s));
		for (const fn of listeners) fn(snapshot);
		expect(seen).toEqual([snapshot]);
		unsub();
		expect(listeners.size).toBe(0);
	});

	it("aggregates activeDescendants across sources and reuses per-host state", () => {
		const host = createAgentHostContext();
		let calls = 0;
		const a = host.getOrCreateState("test.state", () => ({ id: ++calls }));
		const b = host.getOrCreateState("test.state", () => ({ id: ++calls }));
		expect(a).toBe(b);
		expect(calls).toBe(1);

		expect(host.activeDescendants.readTotal()).toBe(0);
		expect(host.activeDescendants.readBySource()).toEqual({});

		const totals: number[] = [];
		const unsub = host.activeDescendants.subscribe((total) => {
			totals.push(total);
		});
		host.activeDescendants.subscribe(() => {
			throw new Error("sync boom");
		});
		host.activeDescendants.subscribe(() => Promise.reject(new Error("async boom")));

		let subCount = 2;
		const disposeSub = host.activeDescendants.register("subagents", () => subCount);
		const disposeHerderRoot = host.activeDescendants.register("herder", () => 1.9);
		const disposeHerderChild = host.activeDescendants.register("herder", () => 0);
		const disposeBad = host.activeDescendants.register("broken", () => {
			throw new Error("broken contributor");
		});
		const disposeNeg = host.activeDescendants.register("negative", () => -5);

		expect(host.activeDescendants.readBySource()).toEqual({
			subagents: 2,
			herder: 1,
			broken: 0,
			negative: 0,
		});
		expect(host.activeDescendants.readTotal()).toBe(3);

		disposeHerderChild();
		disposeHerderChild();
		expect(host.activeDescendants.readBySource().herder).toBe(1);
		expect(host.activeDescendants.readTotal()).toBe(3);

		subCount = 0;
		expect(host.activeDescendants.notify()).toBe(1);
		expect(totals).toEqual([2, 3, 3, 3, 3, 3, 1]);

		disposeSub();
		disposeHerderRoot();
		disposeBad();
		disposeNeg();
		unsub();
		expect(host.activeDescendants.readTotal()).toBe(0);
		expect(host.activeDescendants.readBySource()).toEqual({});
	});
});
