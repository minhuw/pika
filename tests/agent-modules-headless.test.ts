import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { AGENT_RUNTIME_MODULES } from "../packages/agent-modules/manifest.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const modulesRoot = path.join(repoRoot, "packages", "agent-modules");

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
 * Stage-1 ratchet baselines for RFC-004 headless refactoring.
 * Each ceiling MUST only move downward toward 0 as RFC-004 Phase 1 strips TUI code
 * and replaces ambient `process.cwd()` lookups with session-scoped `ctx.cwd`.
 */
const STAGE1_RATCHET = {
	piTuiImportingFiles: 30,
	processCwdCalls: 36,
	uiCustomCalls: 14,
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
			"plugins/pika-relay",
		]) {
			expect(existsSync(path.join(repoRoot, deleted)), `Cut legacy path must not exist: ${deleted}`).toBe(false);
		}
	});

	it("hard-fails if pika/index.ts is not strictly last in AGENT_RUNTIME_MODULES", () => {
		expect(AGENT_RUNTIME_MODULES.filter((entry) => entry === "./pika/index.ts")).toHaveLength(1);
		expect(AGENT_RUNTIME_MODULES.at(-1)).toBe("./pika/index.ts");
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
