import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetPackageState, setPackageWorkflowsGate, setProjectTrusted } from "../src/package-resources.js";
import {
	listSavedWorkflows,
	readSavedWorkflow,
	resolveWorkflowScript,
	resolveWorkflowSource,
	savedWorkflowRoots,
} from "../src/workflow/saved.js";
import { createTempDirs, saveEnv, writeFiles } from "./helpers/suite-b-fixtures.js";

const SCRIPT = "export const meta = { name: 'demo', description: 'A demo' }\nreturn 1\n";

describe("saved workflows on disk", () => {
	const tmp = createTempDirs("pi-wf-");
	let tmpDir: string;
	let agentDir: string;
	let restoreEnv: () => void;

	const projectRoot = () => join(tmpDir, ".pi", "workflows");
	const workspaceRoot = () => join(tmpDir, ".agents", "workflows");
	const personalRoot = () => join(agentDir, "workflows");

	const write = (root: string, name: string, source = SCRIPT) => {
		mkdirSync(root, { recursive: true });
		const path = join(root, `${name}.js`);
		writeFileSync(path, source);
		return path;
	};

	function installPackage(name: string, ...workflowNames: string[]): string {
		const root = join(tmpDir, "packages", name);
		const wfDir = join(root, "workflows");
		const files: Record<string, string> = {
			"package.json": JSON.stringify({ name, version: "1.0.0", pi: { subagents: { workflows: ["./workflows"] } } }),
		};
		for (const wf of workflowNames) files[`workflows/${wf}.js`] = `export const meta = { name: '${wf}', description: 'from ${name}' }\n`;
		writeFiles(root, files);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [root] }));
		resetPackageState();
		setPackageWorkflowsGate(true);
		return wfDir;
	}

	beforeEach(() => {
		tmpDir = tmp.dir("pi-wf-");
		agentDir = tmp.dir("pi-wf-agentdir-");
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		resetPackageState();
		setPackageWorkflowsGate(true);
	});

	afterEach(() => {
		restoreEnv();
		resetPackageState();
		setPackageWorkflowsGate(true);
		tmp.cleanup();
	});

	it("orders roots (project, workspace, personal, package) and respects gate + project trust", () => {
		expect(savedWorkflowRoots(tmpDir)).toEqual([projectRoot(), workspaceRoot(), personalRoot()]);
		const pkgDir = installPackage("demo-flows", "shipped");
		expect(savedWorkflowRoots(tmpDir)).toEqual([projectRoot(), workspaceRoot(), personalRoot(), pkgDir]);
		setPackageWorkflowsGate(false);
		expect(savedWorkflowRoots(tmpDir)).toHaveLength(3);

		const projPkg = join(tmpDir, "packages", "proj-flows");
		writeFiles(projPkg, {
			"package.json": JSON.stringify({ name: "proj-flows", pi: { subagents: { workflows: ["./workflows"] } } }),
			"workflows/shipped.js": SCRIPT,
		});
		writeFiles(tmpDir, { ".pi/settings.json": JSON.stringify({ packages: [projPkg] }) });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
		resetPackageState();
		setPackageWorkflowsGate(true);
		setProjectTrusted(false);
		expect(savedWorkflowRoots(tmpDir)).toHaveLength(3);
		setProjectTrusted(true);
		expect(savedWorkflowRoots(tmpDir)).toContain(join(projPkg, "workflows"));
	});

	it("resolves saved workflows with root precedence, package fallback/override, and gating", () => {
		write(personalRoot(), "demo", "export const meta = { name: 'demo', description: 'personal' }\n");
		write(workspaceRoot(), "demo", "export const meta = { name: 'demo', description: 'workspace' }\n");
		write(projectRoot(), "demo", SCRIPT);
		expect(readSavedWorkflow("demo", tmpDir)).toMatchObject({ ok: true, script: SCRIPT, path: join(projectRoot(), "demo.js") });

		rmSync(join(projectRoot(), "demo.js"));
		expect(readSavedWorkflow("demo", tmpDir)).toMatchObject({ path: join(workspaceRoot(), "demo.js") });
		rmSync(join(workspaceRoot(), "demo.js"));
		expect(readSavedWorkflow("demo", tmpDir)).toMatchObject({ path: join(personalRoot(), "demo.js") });

		const pkgDir = installPackage("demo-flows", "shipped");
		expect(readSavedWorkflow("shipped", tmpDir)).toMatchObject({ ok: true, path: join(pkgDir, "shipped.js") });
		setPackageWorkflowsGate(false);
		expect(readSavedWorkflow("shipped", tmpDir).ok).toBe(false);
		setPackageWorkflowsGate(true);

		write(projectRoot(), "shipped", "export const meta = { name: 'shipped', description: 'mine' }\n");
		expect(readSavedWorkflow("shipped", tmpDir)).toMatchObject({ ok: true, path: join(projectRoot(), "shipped.js") });
	});

	it("rejects unsafe names, symlinked roots, non-workflow shadows, and reports searched roots + available", () => {
		for (const bad of ["../../etc/passwd", "a/b", "..", ".hidden", "with space"]) {
			const res = readSavedWorkflow(bad, tmpDir);
			expect(res.ok).toBe(false);
			expect(res.ok === false && res.message).toContain("not a usable workflow name");
		}

		const real = tmp.dir("pi-wf-real-");
		writeFileSync(join(real, "demo.js"), SCRIPT);
		mkdirSync(join(tmpDir, ".pi"), { recursive: true });
		symlinkSync(real, projectRoot(), "dir");
		expect(readSavedWorkflow("demo", tmpDir).ok).toBe(false);
		rmSync(projectRoot());

		write(personalRoot(), "demo");
		write(projectRoot(), "demo", "module.exports = 1\n");
		const shadow = readSavedWorkflow("demo", tmpDir);
		expect(shadow.ok).toBe(false);
		expect(shadow.ok === false && shadow.message).toContain("is not a workflow script");
		rmSync(join(personalRoot(), "demo.js"));
		rmSync(join(projectRoot(), "demo.js"));

		write(projectRoot(), "other");
		const missing = readSavedWorkflow("demo", tmpDir);
		expect(missing.ok).toBe(false);
		expect(missing.ok === false && missing.message).toContain(projectRoot());
		expect(missing.ok === false && missing.message).toContain("Available: other.");
	});

	it("lists saved workflows deduplicated, sorted, including packages, omitting non-workflows/unsafe", () => {
		expect(listSavedWorkflows(tmpDir)).toEqual([]);
		write(projectRoot(), "beta");
		write(personalRoot(), "beta");
		write(personalRoot(), "alpha");
		write(projectRoot(), "utils", "export function helper() {}\n");
		writeFileSync(join(projectRoot(), "notes.md"), SCRIPT);
		writeFileSync(join(projectRoot(), ".hidden.js"), SCRIPT);
		expect(listSavedWorkflows(tmpDir)).toEqual(["alpha", "beta"]);

		installPackage("demo-flows", "shipped");
		expect(listSavedWorkflows(tmpDir)).toEqual(["alpha", "beta", "shipped"]);
	});

	it("resolves scriptPath/script/name precedence and reports unreadable or empty inputs", () => {
		const abs = write(join(tmpDir, "elsewhere"), "script");
		expect(resolveWorkflowSource({ scriptPath: abs }, tmpDir)).toMatchObject({ ok: true, path: abs });
		write(join(tmpDir, "scripts"), "demo");
		expect(resolveWorkflowSource({ scriptPath: "scripts/demo.js" }, tmpDir)).toMatchObject({
			ok: true,
			path: join(tmpDir, "scripts", "demo.js"),
		});
		const plain = write(join(tmpDir, "elsewhere"), "plain", "module.exports = 1\n");
		expect(resolveWorkflowSource({ scriptPath: plain }, tmpDir).ok).toBe(true);

		const unreadable = resolveWorkflowSource({ scriptPath: join(tmpDir, "missing.js") }, tmpDir);
		expect(unreadable.ok).toBe(false);
		expect(unreadable.ok === false && unreadable.message).toContain("Could not read workflow script");
		expect(resolveWorkflowSource({}, tmpDir)).toMatchObject({ ok: false });
		expect(resolveWorkflowSource({ name: "  " }, tmpDir)).toMatchObject({ ok: false });

		const path = write(join(tmpDir, "elsewhere"), "from-path", "export const meta = { name: 'p', description: 'p' }\n");
		write(projectRoot(), "saved", "export const meta = { name: 's', description: 's' }\n");
		expect(resolveWorkflowScript({ scriptPath: path, script: "inline", name: "saved" }, tmpDir)).toMatchObject({
			ok: true,
			scriptPath: path,
		});
		expect(resolveWorkflowScript({ script: "inline", name: "saved" }, tmpDir)).toEqual({ ok: true, script: "inline" });
		expect(resolveWorkflowScript({ name: "saved" }, tmpDir)).toMatchObject({ ok: true, scriptPath: join(projectRoot(), "saved.js") });

		const none = resolveWorkflowScript({}, tmpDir);
		expect(none.ok).toBe(false);
		expect(none.ok === false && none.message).toContain("Saved workflows: saved.");
	});
});
