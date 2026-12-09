import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
	AGENT_BOT_MODULES,
	AGENT_BOT_READ_ONLY_MODULES,
	AGENT_CONVERSATION_MODULES,
	AGENT_MODULE_FACTORIES,
	AGENT_OPTIONAL_MODULES,
	AGENT_PROMPTS,
	AGENT_RUNTIME_MODULES,
	AGENT_SKILL_DIRS,
	AGENT_SKILLS,
	createBotExtensions,
	createConversationExtensions,
	createRuntimeExtensions,
	type OptionalAgentModule,
	resolveBotManifest,
	resolveConversationManifest,
	resolveRuntimeManifest,
} from "../packages/agent-modules/manifest.ts";
import { createAgentHostContext } from "../packages/agent-modules/host-context.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const modulesRoot = path.join(repoRoot, "packages", "agent-modules");
const webDocsSourcesPath = path.join(repoRoot, "apps", "web", "docs", "sources.ts");

interface RootPackage {
	scripts: Record<string, string>;
}

interface WebDocSource {
	source: string;
	slug: string;
	title: string;
	description: string;
	section: string;
}

interface WebDocCommand {
	command: string;
	extension: string;
	description: string;
	slug: string;
}

function readAgentModulesPackage(): RootPackage {
	return JSON.parse(readFileSync(path.join(modulesRoot, "package.json"), "utf8")) as RootPackage;
}

const NON_MODULE_DIRS = new Set(["node_modules", "shared"]);

function listModuleDirs(): string[] {
	return readdirSync(modulesRoot, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !NON_MODULE_DIRS.has(entry.name))
		.map((entry) => entry.name)
		.sort();
}

function normalizeModuleRelative(entry: string): string {
	return path.relative(modulesRoot, path.resolve(modulesRoot, entry)).replaceAll("\\", "/");
}

function moduleNameFromManifestEntry(entry: string): string {
	return normalizeModuleRelative(entry).split("/")[0]!;
}

function collectTestedModules(
	command: string,
	scripts: Record<string, string>,
	missingScripts: string[],
	visited = new Set<string>(),
): Set<string> {
	const covered = new Set<string>();

	for (const rawStep of command.split("&&")) {
		const step = rawStep.trim();
		if (!step) continue;

		const runMatch = step.match(/^(?:npm|pnpm)\s+run\s+([^\s]+)$/);
		if (runMatch) {
			const scriptName = runMatch[1]!;
			const targetScript = scripts[scriptName];
			if (!targetScript) {
				missingScripts.push(scriptName);
				continue;
			}
			if (visited.has(scriptName)) continue;
			visited.add(scriptName);
			for (const mod of collectTestedModules(targetScript, scripts, missingScripts, visited)) {
				covered.add(mod);
			}
			continue;
		}

		for (const token of step.split(/\s+/)) {
			const stripped = token.replace(/^['"]|['"]$/g, "");
			const prefixed = stripped.match(/(?:^|=)(?:\.\/)?packages\/agent-modules\/([^/\s]+)(?:\/|$)/);
			if (prefixed) {
				covered.add(prefixed[1]!);
				continue;
			}
			const local = stripped.match(/^(?:--config=)?(?:\.\/)?([a-z0-9-]+)(?:\/|$)/);
			if (local && existsSync(path.join(modulesRoot, local[1]!, "README.md"))) {
				covered.add(local[1]!);
			}
		}
	}

	return covered;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
	while (
		ts.isAsExpression(expr) ||
		ts.isSatisfiesExpression(expr) ||
		ts.isParenthesizedExpression(expr) ||
		ts.isNonNullExpression(expr) ||
		ts.isTypeAssertionExpression(expr)
	) {
		expr = expr.expression;
	}
	return expr;
}

function getStringLiteralValue(node: ts.Node | undefined): string | null {
	if (!node) return null;
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
		return node.text;
	}
	return null;
}

interface DiscoveredCommand {
	command: string;
	filePath: string;
	extension: string | null;
}

interface CommandParityDiff {
	missingFromDocs: string[];
	staleInDocs: string[];
}

const EXCLUDED_SOURCE_DIRS = new Set([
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

const SOURCE_FILE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

function scriptKindForPath(filePath: string): ts.ScriptKind {
	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case ".tsx":
			return ts.ScriptKind.TSX;
		case ".jsx":
			return ts.ScriptKind.JSX;
		case ".js":
		case ".mjs":
		case ".cjs":
			return ts.ScriptKind.JS;
		default:
			return ts.ScriptKind.TS;
	}
}

function combineStringParts(left: string[], right: string[]): string[] {
	const result: string[] = [];
	for (const a of left) {
		for (const b of right) {
			result.push(`${a}${b}`);
		}
	}
	return result;
}

function evaluateStringValues(expr: ts.Expression, env: Map<string, string[]>): string[] | null {
	const node = unwrapExpression(expr);

	const literal = getStringLiteralValue(node);
	if (literal !== null) {
		return [literal];
	}

	if (ts.isIdentifier(node)) {
		return env.get(node.text) ?? null;
	}

	if (ts.isArrayLiteralExpression(node)) {
		const values: string[] = [];
		for (const elem of node.elements) {
			if (ts.isOmittedExpression(elem)) return null;
			const targetExpr = ts.isSpreadElement(elem) ? elem.expression : elem;
			const val = evaluateStringValues(targetExpr, env);
			if (!val) return null;
			values.push(...val);
		}
		return values;
	}

	if (ts.isTemplateExpression(node)) {
		let current = [node.head.text];
		for (const span of node.templateSpans) {
			const spanValues = evaluateStringValues(span.expression, env);
			if (!spanValues) return null;
			current = combineStringParts(current, spanValues);
			if (span.literal.text.length > 0) {
				current = combineStringParts(current, [span.literal.text]);
			}
		}
		return current;
	}

	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		const left = evaluateStringValues(node.left, env);
		const right = evaluateStringValues(node.right, env);
		if (left && right) {
			return combineStringParts(left, right);
		}
		return null;
	}

	return null;
}

function clearBindingNames(name: ts.BindingName, env: Map<string, string[]>): void {
	if (ts.isIdentifier(name)) {
		env.delete(name.text);
		return;
	}
	for (const elem of name.elements) {
		if (ts.isBindingElement(elem)) {
			clearBindingNames(elem.name, env);
		}
	}
}

function moduleNameFromFilePath(filePath: string): string | null {
	const normalized = filePath.replaceAll("\\", "/");
	const match = normalized.match(/(?:^|\/)packages\/agent-modules\/([^/]+)\//);
	return match ? match[1]! : null;
}

function normalizeSlashCommand(raw: string): string {
	return raw.startsWith("/") ? raw : `/${raw}`;
}

function lineNumberAt(sourceFile: ts.SourceFile, pos: number): number {
	return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function collectProductionModuleSourceFiles(rootDir: string): string[] {
	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (EXCLUDED_SOURCE_DIRS.has(entry.name)) continue;
				walk(fullPath);
			} else if (entry.isFile()) {
				const ext = path.extname(entry.name).toLowerCase();
				if (!SOURCE_FILE_EXTENSIONS.has(ext)) continue;
				if (
					entry.name.endsWith(".d.ts") ||
					/\.test\.[^.]+$/.test(entry.name) ||
					/\.spec\.[^.]+$/.test(entry.name) ||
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

function discoverRegisteredCommandsFromFile(filePath: string, sourceText: string): DiscoveredCommand[] {
	const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKindForPath(filePath));
	const topLevelEnv = new Map<string, string[]>();

	for (const stmt of sourceFile.statements) {
		if (!ts.isVariableStatement(stmt)) continue;
		const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
		for (const decl of stmt.declarationList.declarations) {
			if (isConst && ts.isIdentifier(decl.name) && decl.initializer) {
				const values = evaluateStringValues(decl.initializer, topLevelEnv);
				if (values) topLevelEnv.set(decl.name.text, values);
				else topLevelEnv.delete(decl.name.text);
			} else {
				clearBindingNames(decl.name, topLevelEnv);
			}
		}
	}

	const discovered: DiscoveredCommand[] = [];
	const extension = moduleNameFromFilePath(filePath);

	const visitStatementList = (
		statements: readonly ts.Statement[],
		env: Map<string, string[]>,
		isTopLevel: boolean,
	): void => {
		const blockEnv = new Map(env);
		for (const stmt of statements) {
			if (ts.isVariableStatement(stmt)) {
				const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
				for (const decl of stmt.declarationList.declarations) {
					if (!isTopLevel) {
						if (isConst && ts.isIdentifier(decl.name) && decl.initializer) {
							const values = evaluateStringValues(decl.initializer, blockEnv);
							if (values) blockEnv.set(decl.name.text, values);
							else blockEnv.delete(decl.name.text);
						} else {
							clearBindingNames(decl.name, blockEnv);
						}
					}
					if (decl.initializer) {
						visitNode(decl.initializer, blockEnv);
					}
				}
				continue;
			}
			visitNode(stmt, blockEnv);
		}
	};

	const visitNode = (node: ts.Node, env: Map<string, string[]>): void => {
		if (ts.isBlock(node)) {
			visitStatementList(node.statements, env, false);
			return;
		}

		if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
			visitStatementList(node.statements, env, false);
			return;
		}

		if (ts.isForOfStatement(node)) {
			const loopEnv = new Map(env);
			const iterValues = evaluateStringValues(node.expression, env);
			if (ts.isVariableDeclarationList(node.initializer) && node.initializer.declarations.length > 0) {
				const decl = node.initializer.declarations[0]!;
				if (ts.isIdentifier(decl.name) && iterValues && iterValues.length > 0) {
					loopEnv.set(decl.name.text, iterValues);
				} else {
					clearBindingNames(decl.name, loopEnv);
				}
			}
			visitNode(node.expression, env);
			visitNode(node.statement, loopEnv);
			return;
		}

		if (
			ts.isFunctionDeclaration(node) ||
			ts.isFunctionExpression(node) ||
			ts.isArrowFunction(node) ||
			ts.isMethodDeclaration(node) ||
			ts.isConstructorDeclaration(node) ||
			ts.isGetAccessorDeclaration(node) ||
			ts.isSetAccessorDeclaration(node)
		) {
			const fnEnv = new Map(env);
			for (const param of node.parameters) {
				if (param.initializer) visitNode(param.initializer, fnEnv);
				clearBindingNames(param.name, fnEnv);
			}
			if (node.body) {
				visitNode(node.body, fnEnv);
			}
			return;
		}

		if (ts.isCallExpression(node)) {
			const callee = unwrapExpression(node.expression);
			if (ts.isPropertyAccessExpression(callee) && callee.name.text === "registerCommand") {
				const line = lineNumberAt(sourceFile, node.getStart(sourceFile));
				if (node.arguments.length === 0) {
					throw new Error(`registerCommand() called without a command name at ${filePath}:${line}`);
				}
				const firstArg = node.arguments[0]!;
				const resolved = evaluateStringValues(firstArg, env);
				if (resolved && resolved.length > 0) {
					for (const rawName of resolved) {
						discovered.push({
							command: normalizeSlashCommand(rawName),
							filePath,
							extension,
						});
					}
				} else {
					throw new Error(
						`Could not statically resolve registerCommand(...) at ${filePath}:${line}: ${firstArg.getText(sourceFile)}`,
					);
				}
			}
		}

		ts.forEachChild(node, (child) => visitNode(child, env));
	};

	visitStatementList(sourceFile.statements, topLevelEnv, true);
	return discovered;
}

function discoverRegisteredCommandsFromSources(files: Map<string, string>): DiscoveredCommand[] {
	const discovered: DiscoveredCommand[] = [];
	for (const [filePath, sourceText] of files) {
		discovered.push(...discoverRegisteredCommandsFromFile(filePath, sourceText));
	}
	return discovered;
}

function discoverRegisteredModuleCommands(rootDir = modulesRoot): DiscoveredCommand[] {
	const files = new Map<string, string>();
	for (const filePath of collectProductionModuleSourceFiles(rootDir)) {
		files.set(filePath, readFileSync(filePath, "utf8"));
	}
	return discoverRegisteredCommandsFromSources(files);
}

function extractManifestPromptCommands(): DiscoveredCommand[] {
	const prompts: DiscoveredCommand[] = [];
	const collectMarkdownFiles = (targetPath: string): void => {
		const stat = statSync(targetPath);
		if (stat.isDirectory()) {
			for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
				if (entry.name.startsWith(".")) continue;
				collectMarkdownFiles(path.join(targetPath, entry.name));
			}
			return;
		}
		if (stat.isFile() && targetPath.endsWith(".md")) {
			prompts.push({
				command: `/${path.basename(targetPath, ".md")}`,
				filePath: targetPath,
				extension: moduleNameFromFilePath(targetPath),
			});
		}
	};

	for (const entry of AGENT_PROMPTS) {
		collectMarkdownFiles(path.resolve(modulesRoot, entry));
	}
	return prompts;
}

function diffCommandParity(actualCommands: Iterable<string>, documentedCommands: Iterable<string>): CommandParityDiff {
	const actual = new Set(actualCommands);
	const documented = new Set(documentedCommands);
	const missingFromDocs = [...actual].filter((cmd) => !documented.has(cmd)).sort();
	const staleInDocs = [...documented].filter((cmd) => !actual.has(cmd)).sort();
	return { missingFromDocs, staleInDocs };
}

describe("agent-modules manifest contracts", () => {
	it("points every manifest.ts entry at an existing path and keeps expected counts", () => {
		expect(AGENT_RUNTIME_MODULES).toHaveLength(14);
		expect(AGENT_CONVERSATION_MODULES).toHaveLength(6);
		expect(AGENT_BOT_READ_ONLY_MODULES).toHaveLength(8);
		expect(AGENT_BOT_MODULES).toHaveLength(12);
		expect(Object.keys(AGENT_OPTIONAL_MODULES)).toEqual(["council"]);
		expect(AGENT_SKILL_DIRS).toHaveLength(5);
		expect(AGENT_SKILLS.length).toBeGreaterThan(0);
		expect(AGENT_PROMPTS.length).toBeGreaterThan(0);

		const optionalEntries = (Object.values(AGENT_OPTIONAL_MODULES) as readonly OptionalAgentModule[]).flatMap((spec) => [
			spec.entry,
			...(spec.skills ?? []),
			...(spec.prompts ?? []),
		]);

		const groups = [
			["AGENT_RUNTIME_MODULES", AGENT_RUNTIME_MODULES],
			["AGENT_CONVERSATION_MODULES", AGENT_CONVERSATION_MODULES],
			["AGENT_BOT_READ_ONLY_MODULES", AGENT_BOT_READ_ONLY_MODULES],
			["AGENT_BOT_MODULES", AGENT_BOT_MODULES],
			["AGENT_OPTIONAL_MODULES", optionalEntries],
			["AGENT_SKILL_DIRS", AGENT_SKILL_DIRS],
			["AGENT_SKILLS", AGENT_SKILLS],
			["AGENT_PROMPTS", AGENT_PROMPTS],
		] as const;

		const missing: string[] = [];
		for (const [label, entries] of groups) {
			for (const entry of entries) {
				if (entry.trim().length === 0 || !existsSync(path.resolve(modulesRoot, entry))) {
					missing.push(`${label}: ${entry}`);
				}
			}
		}

		expect(missing, `Missing paths declared in packages/agent-modules/manifest.ts:\n${missing.join("\n")}`).toEqual([]);

		// Every declared runtime/conversation/bot/optional module entry must have a direct typed factory in AGENT_MODULE_FACTORIES.
		const allDeclaredEntries = new Set<string>([
			...AGENT_RUNTIME_MODULES,
			...AGENT_CONVERSATION_MODULES,
			...AGENT_BOT_READ_ONLY_MODULES,
			...AGENT_BOT_MODULES,
			...(Object.values(AGENT_OPTIONAL_MODULES) as readonly OptionalAgentModule[]).map((spec) => spec.entry),
		]);
		for (const entry of allDeclaredEntries) {
			expect(typeof AGENT_MODULE_FACTORIES[entry], `Missing direct module factory for ${entry}`).toBe("function");
		}
		const host = createAgentHostContext();
		expect(createRuntimeExtensions(host).extensions).toHaveLength(AGENT_RUNTIME_MODULES.length);
		expect(createRuntimeExtensions(host, ["council"]).extensions).toHaveLength(AGENT_RUNTIME_MODULES.length + 1);
		expect(createConversationExtensions(host).extensions).toHaveLength(AGENT_CONVERSATION_MODULES.length);
		expect(createConversationExtensions(host, { browser: true }).extensions).toHaveLength(AGENT_CONVERSATION_MODULES.length + 1);
		expect(createBotExtensions(host, { permissionMode: "read-only" }).extensions).toHaveLength(AGENT_BOT_READ_ONLY_MODULES.length);
		expect(createBotExtensions(host, { permissionMode: "propose-only" }).extensions).toHaveLength(AGENT_BOT_MODULES.length);
	});

	it("keeps pika/index.ts strictly last in AGENT_RUNTIME_MODULES and resolveRuntimeManifest()", () => {
		const normalized = AGENT_RUNTIME_MODULES.map(normalizeModuleRelative);
		const pikaOccurrences = normalized.filter((entry) => entry === "pika/index.ts");
		expect(
			pikaOccurrences,
			"pika/index.ts must appear exactly once in AGENT_RUNTIME_MODULES",
		).toHaveLength(1);
		expect(
			normalized.at(-1),
			`Expected pika/index.ts to be the last entry in AGENT_RUNTIME_MODULES, got ${AGENT_RUNTIME_MODULES.at(-1)}`,
		).toBe("pika/index.ts");
		expect(normalized).toContain("scratch/index.ts");
		expect(normalized).not.toContain("workspace/index.ts");
		expect(normalized).not.toContain("selfdrive/index.ts");

		const defaults = resolveRuntimeManifest();
		expect(defaults.enabledOptional).toEqual([]);
		expect(defaults.runtimeModules).toEqual([...AGENT_RUNTIME_MODULES]);
		expect(defaults.runtimeModules).not.toContain("./orchestration/council.ts");
		expect(defaults.runtimeModules.at(-1)).toBe("./pika/index.ts");

		const withCouncil = resolveRuntimeManifest(["council", "council", "unknown-module", "  "]);
		expect(withCouncil.enabledOptional).toEqual(["council"]);
		expect(withCouncil.runtimeModules).toHaveLength(AGENT_RUNTIME_MODULES.length + 1);
		expect(withCouncil.runtimeModules.at(-2)).toBe("./orchestration/council.ts");
		expect(withCouncil.runtimeModules.at(-1)).toBe("./pika/index.ts");
	});

	it("keeps pika/index.ts strictly last in AGENT_CONVERSATION_MODULES and resolveConversationManifest()", () => {
		expect(AGENT_CONVERSATION_MODULES).toEqual([
			"./magpie-provider/index.ts",
			"./molt/index.ts",
			"./language/index.ts",
			"./spokesman/index.ts",
			"./session-name/index.ts",
			"./pika/index.ts",
		]);
		const normalized = AGENT_CONVERSATION_MODULES.map(normalizeModuleRelative);
		expect(normalized.filter((entry) => entry === "pika/index.ts")).toHaveLength(1);
		expect(normalized.at(-1)).toBe("pika/index.ts");

		const defaults = resolveConversationManifest();
		expect(defaults.runtimeModules).toEqual([...AGENT_CONVERSATION_MODULES]);
		expect(defaults.runtimeModules).not.toContain("./agent-browser/index.ts");
		expect(defaults.runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(defaults.skills).toEqual([]);
		expect(defaults.prompts).toEqual([]);

		const browserDisabled = resolveConversationManifest({ browser: false, mcp: true, memory: true, web: true });
		expect(browserDisabled.runtimeModules).toEqual([...AGENT_CONVERSATION_MODULES]);
		expect(browserDisabled.skills).toEqual([]);

		const browserEnabled = resolveConversationManifest({ browser: true, mcp: false, memory: true, web: false });
		expect(browserEnabled.runtimeModules).toHaveLength(AGENT_CONVERSATION_MODULES.length + 1);
		expect(browserEnabled.runtimeModules.at(-2)).toBe("./agent-browser/index.ts");
		expect(browserEnabled.runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(browserEnabled.skills).toEqual(["./agent-browser/skills"]);
		expect(browserEnabled.prompts).toEqual([]);
	});

	it("keeps pika/index.ts strictly last in AGENT_BOT_MODULES and resolveBotManifest()", () => {
		const normalizedBot = AGENT_BOT_MODULES.map(normalizeModuleRelative);
		expect(normalizedBot.filter((entry) => entry === "pika/index.ts")).toHaveLength(1);
		expect(normalizedBot.at(-1)).toBe("pika/index.ts");
		expect(normalizedBot).toContain("bot/index.ts");
		expect(normalizedBot).toContain("orchestration/index.ts");
		expect(normalizedBot).toContain("scratch/index.ts");
		expect(normalizedBot).toContain("processes/index.ts");
		expect(normalizedBot).toContain("fff/index.ts");
		expect(normalizedBot.indexOf("bot/index.ts")).toBeLessThan(normalizedBot.indexOf("orchestration/index.ts"));

		const readOnly = resolveBotManifest({ permissionMode: "read-only" });
		expect(readOnly.runtimeModules).toEqual([...AGENT_BOT_READ_ONLY_MODULES]);
		expect(readOnly.runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(readOnly.runtimeModules).toContain("./bot/index.ts");
		expect(readOnly.runtimeModules).toContain("./fff/index.ts");
		expect(readOnly.runtimeModules).not.toContain("./orchestration/index.ts");
		expect(readOnly.runtimeModules).not.toContain("./processes/index.ts");
		expect(readOnly.runtimeModules).not.toContain("./scratch/index.ts");
		expect(readOnly.runtimeModules).not.toContain("./agent-browser/index.ts");
		expect(readOnly.runtimeModules).not.toContain("./agent-desktop/index.ts");
		expect(readOnly.skills).toEqual([]);
		expect(readOnly.prompts).toEqual([]);

		const readOnlyWithBrowser = resolveBotManifest({
			permissionMode: "read-only",
			tools: { browser: true, desktop: true },
		});
		expect(readOnlyWithBrowser.runtimeModules.at(-2)).toBe("./agent-browser/index.ts");
		expect(readOnlyWithBrowser.runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(readOnlyWithBrowser.runtimeModules).not.toContain("./agent-desktop/index.ts");
		expect(readOnlyWithBrowser.skills).toEqual(["./agent-browser/skills"]);

		const proposeOnly = resolveBotManifest({ permissionMode: "propose-only" });
		expect(proposeOnly.runtimeModules).toEqual([...AGENT_BOT_MODULES]);
		expect(proposeOnly.runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(proposeOnly.skills).toEqual(["./orchestration/skills"]);

		const fullWithTools = resolveBotManifest({
			permissionMode: "full-access",
			tools: { browser: true, desktop: true },
		});
		expect(fullWithTools.runtimeModules.at(-3)).toBe("./agent-browser/index.ts");
		expect(fullWithTools.runtimeModules.at(-2)).toBe("./agent-desktop/index.ts");
		expect(fullWithTools.runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(fullWithTools.skills).toEqual([
			"./orchestration/skills",
			"./agent-browser/skills",
			"./agent-desktop/skills",
		]);
	});

	it("accounts for every module directory with a README.md and manifest entry", () => {
		const moduleDirs = listModuleDirs();
		expect(moduleDirs).toHaveLength(20);

		const missingReadmes = moduleDirs.filter((dir) => !existsSync(path.join(modulesRoot, dir, "README.md")));
		expect(
			missingReadmes,
			`Agent module directories missing README.md: ${missingReadmes.join(", ")}`,
		).toEqual([]);

		const declared = new Set([
			...AGENT_RUNTIME_MODULES.map(moduleNameFromManifestEntry),
			...AGENT_BOT_MODULES.map(moduleNameFromManifestEntry),
			...Object.values(AGENT_OPTIONAL_MODULES).map((spec) => moduleNameFromManifestEntry(spec.entry)),
			...AGENT_SKILL_DIRS.map(moduleNameFromManifestEntry),
		]);
		const undeclared = moduleDirs.filter((dir) => !declared.has(dir));
		expect(
			undeclared,
			`Agent module directories not declared in manifest.ts: ${undeclared.join(", ")}`,
		).toEqual([]);
	});

	it("covers every module directory under packages/agent-modules/ in packages/agent-modules/package.json scripts.test", () => {
		const pkg = readAgentModulesPackage();
		const moduleDirs = listModuleDirs();
		expect(moduleDirs.length).toBeGreaterThan(0);

		const missingScripts: string[] = [];
		const covered = collectTestedModules(pkg.scripts.test ?? "", pkg.scripts, missingScripts);

		expect(
			missingScripts,
			`packages/agent-modules/package.json scripts.test references undefined scripts: ${missingScripts.join(", ")}`,
		).toEqual([]);

		const uncovered = moduleDirs.filter((dir) => !covered.has(dir));
		expect(
			uncovered,
			`Agent module directories missing from packages/agent-modules/package.json scripts.test: ${uncovered.join(", ")}`,
		).toEqual([]);
	});

	it("verifies apps/web/docs/sources.ts module publication and command parity when present", async () => {
		if (!existsSync(webDocsSourcesPath)) return;

		const mod = (await import(pathToFileURL(webDocsSourcesPath).href)) as {
			DOC_SOURCES: readonly WebDocSource[];
			DOC_COMMANDS: readonly WebDocCommand[];
		};
		const moduleDirs = listModuleDirs();

		const publishedInDocs = new Set<string>();
		const moduleSourcePattern = /^(?:\.\/)?packages\/agent-modules\/([^/]+)(?:\/|$)/;
		for (const entry of mod.DOC_SOURCES) {
			const match = entry.source.match(moduleSourcePattern);
			if (match) publishedInDocs.add(match[1]!);
		}
		const missingFromDocs = moduleDirs.filter((dir) => !publishedInDocs.has(dir));
		expect(
			missingFromDocs,
			`Agent module directories not published in apps/web/docs/sources.ts: ${missingFromDocs.join(", ")}`,
		).toEqual([]);

		const registeredCommands = discoverRegisteredModuleCommands();
		const promptCommands = extractManifestPromptCommands();
		const allDiscovered = [...registeredCommands, ...promptCommands];

		expect(registeredCommands.length, "Expected registered slash commands under packages/agent-modules/").toBeGreaterThan(0);
		expect(promptCommands.length, "Expected prompt templates in AGENT_PROMPTS").toBeGreaterThan(0);

		const seenDocCommands = new Set<string>();
		const docDuplicates: string[] = [];
		for (const entry of mod.DOC_COMMANDS) {
			if (seenDocCommands.has(entry.command)) docDuplicates.push(entry.command);
			seenDocCommands.add(entry.command);
		}
		expect(
			docDuplicates,
			`Duplicate commands in DOC_COMMANDS (apps/web/docs/sources.ts): ${docDuplicates.join(", ")}`,
		).toEqual([]);

		const discoveredNames = [...new Set(allDiscovered.map((item) => item.command))].sort();
		const documentedNames = mod.DOC_COMMANDS.map((item) => item.command).sort();
		const { missingFromDocs: missingCmds, staleInDocs } = diffCommandParity(discoveredNames, documentedNames);

		expect(
			missingCmds,
			`Registered slash commands or prompt templates missing from DOC_COMMANDS in apps/web/docs/sources.ts: ${missingCmds.join(", ")}`,
		).toEqual([]);
		expect(
			staleInDocs,
			`Stale or removed commands still listed in DOC_COMMANDS in apps/web/docs/sources.ts: ${staleInDocs.join(", ")}`,
		).toEqual([]);
		expect(documentedNames).toEqual(discoveredNames);

		const documentedByCommand = new Map(mod.DOC_COMMANDS.map((entry) => [entry.command, entry.extension]));
		const extensionMismatches: string[] = [];
		for (const item of allDiscovered) {
			if (!item.extension) continue;
			const docExtension = documentedByCommand.get(item.command);
			if (docExtension !== item.extension) {
				extensionMismatches.push(
					`${item.command}: discovered in packages/agent-modules/${item.extension}, documented under ${docExtension ?? "<none>"}`,
				);
			}
		}
		expect(
			extensionMismatches,
			`DOC_COMMANDS extension mismatches:\n${extensionMismatches.join("\n")}`,
		).toEqual([]);
	});
});

describe("command parity helpers", () => {
	it("detects both missing and stale commands (including renames) in diffCommandParity", () => {
		expect(diffCommandParity(["/alpha", "/beta"], ["/alpha", "/beta"])).toEqual({
			missingFromDocs: [],
			staleInDocs: [],
		});
		expect(diffCommandParity(["/alpha", "/beta", "/gamma"], ["/alpha", "/beta"])).toEqual({
			missingFromDocs: ["/gamma"],
			staleInDocs: [],
		});
		expect(diffCommandParity(["/alpha"], ["/alpha", "/beta"])).toEqual({
			missingFromDocs: [],
			staleInDocs: ["/beta"],
		});
		expect(diffCommandParity(["/alpha", "/beta-v2"], ["/alpha", "/beta"])).toEqual({
			missingFromDocs: ["/beta-v2"],
			staleInDocs: ["/beta"],
		});
	});

	it("discovers direct literal, local const, concatenation, and single-file for..of template registerCommand calls", () => {
		const files = new Map<string, string>([
			[
				"/repo/packages/agent-modules/alpha/index.ts",
				`
				const CONST_CMD = "alpha-const";
				const PREFIX = "alpha-";
				const KINDS = ["one", "two"] as const;
				export default function alpha(pi: any) {
					pi.registerCommand("alpha-direct", { handler: async () => {} });
					pi.registerCommand(CONST_CMD, { handler: async () => {} });
					pi.registerCommand(PREFIX + "concat", { handler: async () => {} });
					for (const kind of KINDS) {
						pi.registerCommand(\`alpha-\${kind}\`, { handler: async () => {} });
					}
					for (const suffix of ["three", "four"] as const) {
						pi.registerCommand(\`alpha-\${suffix}\`, { handler: async () => {} });
					}
				}
				`,
			],
		]);

		const discovered = discoverRegisteredCommandsFromSources(files);
		expect(discovered.map((d) => `${d.command}:${d.extension}`).sort()).toEqual([
			"/alpha-concat:alpha",
			"/alpha-const:alpha",
			"/alpha-direct:alpha",
			"/alpha-four:alpha",
			"/alpha-one:alpha",
			"/alpha-three:alpha",
			"/alpha-two:alpha",
		]);
	});

	it("fails loudly when a production registerCommand call cannot be statically resolved", () => {
		const files = new Map<string, string>([
			[
				"/repo/packages/agent-modules/dynamic/index.ts",
				`
				export default function dyn(pi: any, getName: () => string) {
					pi.registerCommand(getName(), { handler: async () => {} });
				}
				`,
			],
		]);

		expect(() => discoverRegisteredCommandsFromSources(files)).toThrow(
			/Could not statically resolve registerCommand/,
		);
	});
});
