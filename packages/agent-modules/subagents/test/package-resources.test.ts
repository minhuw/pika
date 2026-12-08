import { mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	listPiPackages,
	packageAgentDirs,
	packageAgentFiles,
	packageAllowed,
	packageNameForPath,
	packageWorkflowDirs,
	readSubagentManifest,
	resetPackageState,
	resolveDeclaredPaths,
	setPackageAgentsGate,
	setPackageWorkflowsGate,
	setProjectTrusted,
	unscopedShortName,
} from "../src/package-resources.js";
import { createTempDirs, saveEnv, writeFiles } from "./helpers/suite-b-fixtures.js";

describe("readSubagentManifest & unscopedShortName", () => {
	const d = ["./agents"];
	it.each([
		["nested object", { pi: { subagents: { agents: d, workflows: ["./flows"] } } }, { agents: d, workflows: ["./flows"] }],
		["pi.subagents shorthand", { pi: { subagents: d } }, { agents: d }],
		["top-level object", { "pi-subagents": { agents: d } }, { agents: d }],
		["top-level shorthand", { "pi-subagents": d }, { agents: d }],
		["prefers pi.subagents", { pi: { subagents: ["./a"] }, "pi-subagents": ["./b"] }, { agents: ["./a"] }],
		["ignores pi-only resources", { pi: { extensions: ["./src/index.ts"], skills: ["./skills"] } }, undefined],
		["drops non-string entries", { pi: { subagents: { agents: ["./a", 7] } } }, undefined],
		["plain / absent / primitive", { name: "plain" }, undefined],
		["undefined", undefined, undefined],
		["non-object", "not an object", undefined],
	])("readSubagentManifest: %s", (_label, manifest, expected) => {
		expect(readSubagentManifest(manifest)).toEqual(expected);
	});

	it("unscopedShortName strips npm scope and lowercases", () => {
		expect(unscopedShortName("@tintinweb/pi-subagents")).toBe("pi-subagents");
		expect(unscopedShortName("My-Package")).toBe("my-package");
	});
});

describe("resolveDeclaredPaths", () => {
	const temps = createTempDirs("pi-pkg-");
	let root: string;

	beforeEach(() => {
		root = temps.dir();
		mkdirSync(join(root, "extra"), { recursive: true });
		writeFiles(root, { "agents/one.md": "x", "loose.md": "x", "notes.txt": "x" });
	});
	afterEach(() => temps.cleanup());

	it.each([
		["splits dirs and files", ["./agents", "./loose.md"], "agents", ["agents"], ["loose.md"], 0],
		["ignores wrong ext", ["./notes.txt"], "agents", [], [], 0],
		["applies ! exclusions", ["./agents", "./extra", "!./extra"], "agents", ["agents"], [], 1],
		["refuses root escape", ["../", "../../etc", "/etc"], "agents", [], [], 0],
		["drops nonexistent", ["./nope"], "agents", [], [], 0],
		["dedupes entries", ["./agents", "agents", "./agents/"], "agents", ["agents"], [], 0],
		["absent declaration", undefined, "workflows", [], [], 0],
		["! for nonexistent path", ["./agents", "!./agents/later.md"], "agents", ["agents"], [], 1],
		["! escaping root", ["./agents", "!../../etc/passwd"], "agents", ["agents"], [], 0],
	] as const)("%s", (_label, entries, kind, expDirs, expFiles, exclSize) => {
		const res = resolveDeclaredPaths(root, entries ? [...entries] : undefined, kind);
		expect(res.dirs).toEqual(expDirs.map((d) => join(root, d)));
		expect(res.files).toEqual(expFiles.map((f) => join(root, f)));
		expect(res.excluded.size).toBe(exclSize);
	});

	it("records ! for an existing file inside an included directory", () => {
		const { dirs, excluded } = resolveDeclaredPaths(root, ["./agents", "!./agents/one.md"], "agents");
		expect(dirs).toEqual([join(root, "agents")]);
		expect([...excluded]).toEqual([realpathSync(join(root, "agents", "one.md"))]);
	});

	it("refuses escaping symlinks while resolving packages installed under a symlinked path", () => {
		const outside = temps.dir("pi-outside-");
		writeFileSync(join(outside, "sneaky.md"), "x");
		symlinkSync(outside, join(root, "escape"), "dir");
		expect(resolveDeclaredPaths(root, ["./escape"], "agents")).toMatchObject({ dirs: [], files: [] });

		const link = join(temps.dir("pi-link-"), "pkg");
		symlinkSync(root, link, "dir");
		try {
			expect(resolveDeclaredPaths(link, ["./agents"], "agents").dirs).toEqual([join(link, "agents")]);
		} finally {
			unlinkSync(link);
		}
	});
});

describe("packageAllowed", () => {
	const pkg = {
		source: "npm:@acme/tools",
		name: "@acme/tools",
		shortName: "tools",
		scope: "user" as const,
		root: "/x",
		declared: { agents: ["./agents"] },
	};

	it("enforces boolean gates and case-insensitive trimmed allowlists", () => {
		const cases: Array<[any, boolean]> = [
			[true, true],
			[undefined, false],
			[false, false],
			[["tools"], true],
			[["@acme/tools"], true],
			[["npm:@acme/tools"], true],
			[["  TOOLS "], true],
			[["other"], false],
			[[], false],
		];
		for (const [gate, expected] of cases) expect(packageAllowed(pkg, gate)).toBe(expected);
	});
});

describe("discovery through pi's configured packages", () => {
	const temps = createTempDirs("pi-pkgdisc-");
	let tmpDir: string;
	let agentDir: string;
	let projectDir: string;
	let restoreEnv: () => void;

	beforeEach(() => {
		tmpDir = temps.dir();
		agentDir = join(tmpDir, "agentdir");
		projectDir = join(tmpDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		restoreEnv = saveEnv(["HOME", "PI_CODING_AGENT_DIR"]);
		process.env.HOME = tmpDir;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		resetPackageState();
		setPackageAgentsGate(true);
		setPackageWorkflowsGate(true);
	});

	afterEach(() => {
		restoreEnv();
		resetPackageState();
		temps.cleanup();
	});

	function makePackage(name: string, manifest: Record<string, unknown>, dir = join(tmpDir, name)): string {
		writeFiles(dir, {
			"package.json": JSON.stringify({ name, version: "1.0.0", ...manifest }),
			[`agents/${name}-agent.md`]: `---\nname: ${name}-agent\ndescription: from ${name}\n---\nBody.\n`,
			"workflows/flow.js": "export const meta = { name: 'flow', description: 'd' }\n",
		});
		return dir;
	}

	const installGlobal = (...packages: string[]) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages }));
	const installLocal = (...packages: string[]) => writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ packages }));
	const pkgOf = (p: string, kind?: "agents" | "workflows") => packageNameForPath(p, projectDir, kind);

	it("discovers declared agent dirs, workflow dirs, and file entries, returning defensive copies", () => {
		const aRoot = makePackage("demo", { pi: { subagents: { agents: ["./agents"] } } });
		installGlobal(aRoot);
		expect(listPiPackages(projectDir).map((p) => p.root)).toEqual([aRoot]);
		const copy = packageAgentDirs(projectDir);
		expect(copy).toEqual([join(aRoot, "agents")]);
		copy.length = 0;
		expect(packageAgentDirs(projectDir)).toHaveLength(1);

		resetPackageState();
		setPackageAgentsGate(true);
		setPackageWorkflowsGate(true);
		const wRoot = makePackage("flows", { pi: { subagents: { workflows: ["./workflows"] } } });
		installGlobal(wRoot);
		expect(packageWorkflowDirs(projectDir)).toEqual([join(wRoot, "workflows")]);
		expect(packageAgentDirs(projectDir)).toEqual([]);

		resetPackageState();
		setPackageAgentsGate(true);
		setPackageWorkflowsGate(true);
		const fRoot = makePackage("filedecl", { pi: { subagents: { agents: ["./agents/filedecl-agent.md"] } } });
		installGlobal(fRoot);
		expect(packageAgentDirs(projectDir)).toEqual([]);
		expect(packageAgentFiles(projectDir)).toEqual([join(fRoot, "agents", "filedecl-agent.md")]);
	});

	it.each([
		["pi extensions only", () => makePackage("plain", { pi: { extensions: ["./index.js"] } })],
		["undeclared agents/ dir", () => makePackage("conv", {})],
		["absent from disk", () => join(tmpDir, "never-installed")],
		[
			"malformed package.json",
			() => {
				const r = join(tmpDir, "broken");
				writeFiles(r, { "package.json": "{ not json" });
				return r;
			},
		],
	] as const)("ignores %s", (_label, makeRoot) => {
		installGlobal(makeRoot());
		expect(listPiPackages(projectDir)).toEqual([]);
		expect(packageAgentDirs(projectDir)).toEqual([]);
	});

	describe("project trust", () => {
		it.each([
			["hides untrusted local pkg", "local", false, false],
			["shows trusted local pkg", "local", true, true],
			["shows global pkg when untrusted", "global", false, true],
		] as const)("%s", (_label, scope, trusted, visible) => {
			const root = makePackage("pkg", { pi: { subagents: ["./agents"] } });
			if (scope === "local") installLocal(root);
			else installGlobal(root);
			setProjectTrusted(trusted);
			if (scope === "local" && !trusted) expect(listPiPackages(projectDir, false)).toEqual([]);
			expect(packageAgentDirs(projectDir)).toEqual(visible ? [join(root, "agents")] : []);
		});
	});

	describe("gating", () => {
		let a: string;
		let b: string;

		beforeEach(() => {
			const decl = { pi: { subagents: { agents: ["./agents"], workflows: ["./workflows"] } } };
			a = makePackage("alpha", decl);
			b = makePackage("beta", decl);
			installGlobal(a, b);
		});

		it.each([
			["default admits all", undefined, ["alpha", "beta"]],
			["false admits none", false, []],
			["allowlist admits match", ["beta"], ["beta"]],
			["empty allowlist admits none", [], []],
		] as const)("%s", (_label, gate, expected) => {
			if (gate !== undefined) setPackageAgentsGate(gate as any);
			const dirs = { alpha: join(a, "agents"), beta: join(b, "agents") };
			expect(packageAgentDirs(projectDir)).toEqual(expected.map((k) => dirs[k]));
		});

		it("gates agents and workflows independently and re-scans after gate changes", () => {
			expect(packageAgentDirs(projectDir)).toHaveLength(2);
			setPackageAgentsGate(["alpha"]);
			expect(packageAgentDirs(projectDir)).toEqual([join(a, "agents")]);
			setPackageAgentsGate(false);
			setPackageWorkflowsGate(true);
			expect(packageAgentDirs(projectDir)).toEqual([]);
			expect(packageWorkflowDirs(projectDir)).toEqual([join(a, "workflows"), join(b, "workflows")]);
			setPackageAgentsGate(true);
			expect(packageAgentDirs(projectDir)).toHaveLength(2);
		});
	});

	describe("packageNameForPath", () => {
		it("traces dirs, files, scoped names, nested packages, nameless fallback, and rejects unowned/prefix siblings", () => {
			const d = makePackage("demo", { pi: { subagents: { agents: ["./agents"] } } });
			const f = makePackage("filedecl", { pi: { subagents: { agents: ["./agents/filedecl-agent.md"] } } });
			const scoped = join(tmpDir, "node_modules", "@acme", "tools");
			writeFiles(scoped, {
				"package.json": JSON.stringify({ name: "@acme/tools", version: "1.0.0", pi: { subagents: ["./agents"] } }),
				"agents/reviewer.md": "---\nname: reviewer\n---\nBody.\n",
			});
			const outer = makePackage("outer", { pi: { subagents: ["./agents"] } });
			const inner = makePackage("inner", { pi: { subagents: ["./agents"] } }, join(outer, "node_modules", "inner"));
			const foo = makePackage("foo", { pi: { subagents: ["./agents"] } });
			const nameless = join(tmpDir, "nameless");
			writeFiles(nameless, {
				"package.json": JSON.stringify({ pi: { subagents: ["./agents"] } }),
				"agents/a.md": "---\nname: a\n---\nBody.\n",
			});

			installGlobal(d, f, scoped, outer, inner, foo, nameless);
			expect(pkgOf(join(d, "agents", "demo-agent.md"))).toBe("demo");
			expect(pkgOf(join(f, "agents", "filedecl-agent.md"))).toBe("filedecl");
			expect(pkgOf(join(scoped, "agents", "reviewer.md"))).toBe("@acme/tools");
			expect(pkgOf(join(inner, "agents", "inner-agent.md"))).toBe("inner");
			expect(pkgOf(join(outer, "agents", "outer-agent.md"))).toBe("outer");
			expect(pkgOf(join(nameless, "agents", "a.md"))).toBe(nameless);
			expect(pkgOf(join(projectDir, ".pi", "agents", "local.md"))).toBeUndefined();
			expect(pkgOf(join(tmpDir, "foo-bar", "agents", "a.md"))).toBeUndefined();
		});

		it("returns undefined for gate-excluded packages and consults the requested kind", () => {
			const a = makePackage("alpha", { pi: { subagents: { agents: ["./agents"], workflows: ["./workflows"] } } });
			const b = makePackage("beta", { pi: { subagents: ["./agents"] } });
			installGlobal(a, b);
			setPackageAgentsGate(["beta"]);
			expect(pkgOf(join(a, "agents", "alpha-agent.md"))).toBeUndefined();
			expect(pkgOf(join(b, "agents", "beta-agent.md"))).toBe("beta");
			setPackageAgentsGate(false);
			setPackageWorkflowsGate(true);
			expect(pkgOf(join(b, "agents", "beta-agent.md"))).toBeUndefined();
			expect(pkgOf(join(a, "workflows", "flow.js"), "workflows")).toBe("alpha");
		});
	});
});
