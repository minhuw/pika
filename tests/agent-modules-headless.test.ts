import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
	AGENT_CONVERSATION_MODULES,
	AGENT_RUNTIME_MODULES,
	resolveConversationManifest,
} from "../packages/agent-modules/manifest.ts";
import {
	type ChildSessionHook,
	checkStandingApprovalCommands,
	type GlobalSlotStore,
	getChildSessionHooks,
	getCouncilHostStop,
	getHerderHostStop,
	getHostConfig,
	getOrCreateExternalAgentsRegistry,
	getOrCreateProcessSingleton,
	getOrCreateSessionModesRegistry,
	getOrCreateStandingApprovalRegistry,
	getOrCreateSwarmBoardsRegistry,
	getStructuredUiRequest,
	getSubagentsHostStop,
	hasActiveStandingGrants,
	hasAnySessionMode,
	hasSessionMode,
	notifyActiveDescendantsChanged,
	RUNTIME_REGISTRY_KEYS,
	readActiveDescendants,
	readActiveDescendantsBySource,
	readSessionModes,
	registerActiveDescendantsContributor,
	registerCouncilHostStop,
	registerHerderHostStop,
	registerSubagentsHostStop,
	resolveHostAgentDir,
	resolveHostNodeHome,
	setCouncilHostStop,
	setHerderHostStop,
	setHostConfig,
	setSessionMode,
	setStructuredUiBridge,
	setSubagentsHostStop,
	subscribeActiveDescendants,
	syncNamedChildSessionHook,
} from "../packages/agent-modules/runtime-registry.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const modulesRoot = path.join(repoRoot, "packages", "agent-modules");
const pikaNodeSrcRoot = path.join(repoRoot, "packages", "pika-node", "src");
const runtimeRegistryFile = path.join(modulesRoot, "runtime-registry.ts");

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

describe("agent-modules headless Stage-1 boundary & ratchet gates", () => {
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

	it("hard-fails if cut legacy extensions or plugins/pika-relay reappear", () => {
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
			"plugins/pika-relay",
		]) {
			expect(existsSync(path.join(repoRoot, deleted)), `Cut legacy path must not exist: ${deleted}`).toBe(false);
		}
	});

	it("enforces isolation between top-level agent modules while allowing internal module imports", () => {
		const violations: string[] = [];
		const allowedRootFiles = new Set(["manifest.ts", "runtime-registry.ts", "orchestration-contract.ts"]);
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

	it("centralizes shared Symbol.for() registry keys in packages/agent-modules/runtime-registry.ts with zero runtime imports", () => {
		const canonicalKeyStrings = new Set(
			Object.values(RUNTIME_REGISTRY_KEYS)
				.map((sym) => Symbol.keyFor(sym))
				.filter((key): key is string => typeof key === "string"),
		);
		expect(canonicalKeyStrings.size).toBe(Object.keys(RUNTIME_REGISTRY_KEYS).length);

		// 1. runtime-registry.ts must stay zero-dependency (only type-only imports allowed)
		const regText = readFileSync(runtimeRegistryFile, "utf8");
		const regSf = ts.createSourceFile(runtimeRegistryFile, regText, ts.ScriptTarget.Latest, true);
		const runtimeImports: string[] = [];
		for (const stmt of regSf.statements) {
			if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) {
				runtimeImports.push(stmt.getText(regSf));
			}
		}
		expect(runtimeImports, `runtime-registry.ts must not have runtime imports:\n${runtimeImports.join("\n")}`).toEqual([]);

		// 2. No other production file in agent-modules or pika-node/src may pass a shared key string to Symbol.for(...)
		const violations: string[] = [];
		const candidateFiles = [
			...collectProductionFiles(modulesRoot).filter((f) => path.resolve(f) !== path.resolve(runtimeRegistryFile)),
			...collectProductionFiles(pikaNodeSrcRoot),
		];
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
						canonicalKeyStrings.has(node.arguments[0]!.text)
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
			`Shared runtime registry keys must be accessed via packages/agent-modules/runtime-registry.ts:\n${violations.join("\n")}`,
		).toEqual([]);
	});

	it("hard-fails if pika/index.ts is not strictly last in AGENT_RUNTIME_MODULES or AGENT_CONVERSATION_MODULES", () => {
		expect(AGENT_RUNTIME_MODULES.filter((entry) => entry === "./pika/index.ts")).toHaveLength(1);
		expect(AGENT_RUNTIME_MODULES.at(-1)).toBe("./pika/index.ts");
		expect(AGENT_CONVERSATION_MODULES.filter((entry) => entry === "./pika/index.ts")).toHaveLength(1);
		expect(AGENT_CONVERSATION_MODULES.at(-1)).toBe("./pika/index.ts");
		expect(resolveConversationManifest().runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(resolveConversationManifest({ browser: true }).runtimeModules.at(-1)).toBe("./pika/index.ts");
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

describe("runtime-registry contract", () => {
	it("reads and resolves hostConfig, nodeHome, and agentDir cleanly", () => {
		const store: GlobalSlotStore = {};
		expect(getHostConfig(store)).toBeUndefined();
		expect(resolveHostNodeHome(store)).toBeUndefined();
		expect(resolveHostAgentDir(store)).toBeUndefined();

		setHostConfig(
			{
				nodeHome: "  /tmp/pika-node  ",
				agentDir: "/tmp/pika-node/agent",
				optionalModules: ["council"],
				sessionKind: "conversation",
				conversationTools: { browser: true, mcp: false, memory: true, web: false },
			},
			store,
		);
		expect(getHostConfig(store)?.optionalModules).toEqual(["council"]);
		expect(getHostConfig(store)?.sessionKind).toBe("conversation");
		expect(getHostConfig(store)?.conversationTools).toEqual({
			browser: true,
			mcp: false,
			memory: true,
			web: false,
		});
		expect(resolveHostNodeHome(store)).toBe("/tmp/pika-node");
		expect(resolveHostAgentDir(store)).toBe("/tmp/pika-node/agent");

		setHostConfig({ pikaNodeHome: "/tmp/fallback-home" }, store);
		expect(resolveHostNodeHome(store)).toBe("/tmp/fallback-home");
		expect(resolveHostAgentDir(store)).toBeUndefined();

		setHostConfig(undefined, store);
		expect(getHostConfig(store)).toBeUndefined();
	});

	it("supports function and object structured UI bridges", async () => {
		const store: GlobalSlotStore = {};
		expect(getStructuredUiRequest(store)).toBeUndefined();

		setStructuredUiBridge(async (kind, payload) => ({ kind, payload }), store);
		expect(await getStructuredUiRequest(store)?.("confirm", { ok: true })).toEqual({
			kind: "confirm",
			payload: { ok: true },
		});

		const objBridge = {
			prefix: "obj",
			async request(kind: string, payload: unknown) {
				return { prefix: this.prefix, kind, payload };
			},
		};
		setStructuredUiBridge(objBridge, store);
		expect(await getStructuredUiRequest(store)?.("diff_review", { file: "a.ts" })).toEqual({
			prefix: "obj",
			kind: "diff_review",
			payload: { file: "a.ts" },
		});

		setStructuredUiBridge(undefined, store);
		expect(getStructuredUiRequest(store)).toBeUndefined();
	});

	it("manages session modes, sanitizes reads, notifies listeners on changes, and swallows listener errors", () => {
		const store: GlobalSlotStore = {};
		const notified: string[] = [];
		const reg = getOrCreateSessionModesRegistry(store);
		reg.listeners.add((sid) => {
			notified.push(sid);
		});
		reg.listeners.add(() => {
			throw new Error("boom");
		});
		reg.listeners.add(() => Promise.reject(new Error("async boom")));

		expect(setSessionMode("s1", "swarm", true, store)).toBe(true);
		expect(setSessionMode("s1", "swarm", true, store)).toBe(false);
		expect(setSessionMode("s1", "selfdrive", true, store)).toBe(true);
		expect(notified).toEqual(["s1", "s1"]);
		expect(readSessionModes("s1", store)).toEqual(["selfdrive", "swarm"]);
		expect(hasSessionMode("s1", "swarm", store)).toBe(true);
		expect(hasAnySessionMode("selfdrive", store)).toBe(true);

		expect(setSessionMode("s1", "swarm", false, store)).toBe(true);
		expect(readSessionModes("s1", store)).toEqual(["selfdrive"]);
		expect(setSessionMode("s1", "selfdrive", false, store)).toBe(true);
		expect(readSessionModes("s1", store)).toEqual([]);
		expect(hasAnySessionMode("selfdrive", store)).toBe(false);
		expect(reg.modes.has("s1")).toBe(false);
	});

	it("replaces stale named child-session hooks and filters malformed entries", () => {
		const store: GlobalSlotStore = {};
		const hookA: ChildSessionHook = { name: "fff", extensionFactory: () => {} };
		const hookB: ChildSessionHook = { name: "fff", extensionFactory: () => {} };
		const hookC: ChildSessionHook = { name: "scratch", extensionFactory: () => {} };

		syncNamedChildSessionHook("fff", hookA, true, store);
		syncNamedChildSessionHook("scratch", hookC, true, store);
		expect(getChildSessionHooks(store)).toEqual([hookA, hookC]);

		// Replacing stale hook with same name leaves unrelated hooks intact
		syncNamedChildSessionHook("fff", hookB, true, store);
		expect(getChildSessionHooks(store)).toEqual([hookC, hookB]);

		// Malformed members inserted directly into the Set are skipped cleanly
		(store[RUNTIME_REGISTRY_KEYS.childSessionHooks] as Set<unknown>).add({ name: "broken" });
		expect(getChildSessionHooks(store)).toEqual([hookC, hookB]);

		syncNamedChildSessionHook("fff", hookB, false, store);
		expect(getChildSessionHooks(store)).toEqual([hookC]);
	});

	it("evaluates standing approval command guards and fails closed if a guard throws", () => {
		const store: GlobalSlotStore = {};
		expect(hasActiveStandingGrants(store)).toBe(false);
		expect(checkStandingApprovalCommands("git status", "/repo", store)).toBeUndefined();

		const reg = getOrCreateStandingApprovalRegistry(store);
		reg.grants.set("s1", {
			id: "s1",
			commonDir: "/repo/.git",
			toplevel: "/repo",
			text: "approved",
			since: "2026-01-01T00:00:00Z",
			checkCommand: (cmd) => (cmd.includes("git push") ? "No pushing in selfdrive" : undefined),
		});
		expect(hasActiveStandingGrants(store)).toBe(true);
		expect(checkStandingApprovalCommands("git status", "/repo", store)).toBeUndefined();
		expect(checkStandingApprovalCommands("git push origin main", "/repo", store)).toBe("No pushing in selfdrive");

		reg.grants.set("s2", {
			id: "s2",
			commonDir: "/repo/.git",
			toplevel: "/repo",
			text: "throwing",
			since: "2026-01-01T00:00:00Z",
			checkCommand: () => {
				throw new Error("guard exploded");
			},
		});
		expect(checkStandingApprovalCommands("git status", "/repo", store)).toContain("guard exploded");
	});

	it("creates and reuses swarm boards, external agents, and generic process singletons", () => {
		const store: GlobalSlotStore = {};
		const boards1 = getOrCreateSwarmBoardsRegistry(store);
		const boards2 = getOrCreateSwarmBoardsRegistry(store);
		expect(boards1).toBe(boards2);
		expect(boards1.version).toBe(1);

		const ext1 = getOrCreateExternalAgentsRegistry(store);
		const ext2 = getOrCreateExternalAgentsRegistry(store);
		expect(ext1).toBe(ext2);

		const key = Symbol("test-singleton");
		let calls = 0;
		const a = getOrCreateProcessSingleton(key, () => ({ id: ++calls }), store);
		const b = getOrCreateProcessSingleton(key, () => ({ id: ++calls }), store);
		expect(a).toBe(b);
		expect(calls).toBe(1);
	});

	it("registers trusted host stop hooks with concurrent chaining and non-clobbering disposers", async () => {
		const store: GlobalSlotStore = {};
		expect(getSubagentsHostStop(store)).toBeUndefined();
		expect(getHerderHostStop(store)).toBeUndefined();
		expect(getCouncilHostStop(store)).toBeUndefined();

		const subA = (id: string) => (id === "s1" ? [id, `${id}-child`] : []);
		const subChild = (id: string) => (id === "s2" ? [id] : []);
		const subB = (id: string) => [id];
		const disposeSubA = registerSubagentsHostStop(subA, store);
		const disposeSubChild = registerSubagentsHostStop(subChild, store);
		expect(getSubagentsHostStop(store)?.("s1")).toEqual(["s1", "s1-child"]);
		expect(getSubagentsHostStop(store)?.("s2")).toEqual(["s2"]);
		disposeSubChild();
		disposeSubChild(); // idempotent
		expect(getSubagentsHostStop(store)?.("s1")).toEqual(["s1", "s1-child"]);
		setSubagentsHostStop(subB, store);
		disposeSubA(); // stale disposer must not clear newer direct set
		expect(getSubagentsHostStop(store)).toBe(subB);
		setSubagentsHostStop(undefined, store);
		expect(getSubagentsHostStop(store)).toBeUndefined();

		const disposeHerderRoot = registerHerderHostStop(async (target) => target.runId === "run-1", store);
		const disposeHerderChild = registerHerderHostStop(async (target) => target.runId === "run-child", store);
		expect(await getHerderHostStop(store)?.({ kind: "herder_run", runId: "run-1" })).toBe(true);
		expect(await getHerderHostStop(store)?.({ kind: "herder_run", runId: "run-child" })).toBe(true);
		expect(await getHerderHostStop(store)?.({ kind: "herder_launch", runId: "run-2" })).toBe(false);
		disposeHerderChild();
		expect(await getHerderHostStop(store)?.({ kind: "herder_run", runId: "run-1" })).toBe(true);
		expect(await getHerderHostStop(store)?.({ kind: "herder_run", runId: "run-child" })).toBe(false);
		disposeHerderRoot();
		expect(getHerderHostStop(store)).toBeUndefined();
		setHerderHostStop(() => true, store);
		setHerderHostStop(undefined, store);
		expect(getHerderHostStop(store)).toBeUndefined();

		const disposeCouncilRoot = registerCouncilHostStop((id) => id === "c1", store);
		const disposeCouncilChild = registerCouncilHostStop((id) => id === "c2", store);
		expect(getCouncilHostStop(store)?.("c1")).toBe(true);
		expect(getCouncilHostStop(store)?.("c2")).toBe(true);
		expect(getCouncilHostStop(store)?.("c3")).toBe(false);
		disposeCouncilChild();
		expect(getCouncilHostStop(store)?.("c1")).toBe(true);
		expect(getCouncilHostStop(store)?.("c2")).toBe(false);
		disposeCouncilRoot();
		expect(getCouncilHostStop(store)).toBeUndefined();
		setCouncilHostStop(() => false, store);
		setCouncilHostStop(undefined, store);
		expect(getCouncilHostStop(store)).toBeUndefined();
	});

	it("aggregates activeDescendants across sources and concurrent activations, clamping invalid/throwing contributors", () => {
		const store: GlobalSlotStore = {};
		expect(readActiveDescendants(store)).toBe(0);
		expect(readActiveDescendantsBySource(store)).toEqual({});

		const totals: number[] = [];
		const unsub = subscribeActiveDescendants((total) => {
			totals.push(total);
		}, store);
		subscribeActiveDescendants(() => {
			throw new Error("sync boom");
		}, store);
		subscribeActiveDescendants(() => Promise.reject(new Error("async boom")), store);

		let subCount = 2;
		const disposeSub = registerActiveDescendantsContributor("subagents", () => subCount, store);
		const disposeHerderRoot = registerActiveDescendantsContributor("herder", () => 1.9, store);
		const disposeHerderChild = registerActiveDescendantsContributor("herder", () => 0, store);
		const disposeBad = registerActiveDescendantsContributor(
			"broken",
			() => {
				throw new Error("broken contributor");
			},
			store,
		);
		const disposeNeg = registerActiveDescendantsContributor("negative", () => -5, store);

		expect(readActiveDescendantsBySource(store)).toEqual({
			subagents: 2,
			herder: 1,
			broken: 0,
			negative: 0,
		});
		expect(readActiveDescendants(store)).toBe(3);

		// Child activation disposing its empty contributor must not drop or remove root's "herder" count.
		disposeHerderChild();
		disposeHerderChild(); // idempotent
		expect(readActiveDescendantsBySource(store).herder).toBe(1);
		expect(readActiveDescendants(store)).toBe(3);

		subCount = 0;
		expect(notifyActiveDescendantsChanged(store)).toBe(1);
		expect(totals).toEqual([2, 3, 3, 3, 3, 3, 1]);

		disposeSub();
		disposeHerderRoot();
		disposeBad();
		disposeNeg();
		unsub();
		expect(readActiveDescendants(store)).toBe(0);
		expect(readActiveDescendantsBySource(store)).toEqual({});
	});
});
