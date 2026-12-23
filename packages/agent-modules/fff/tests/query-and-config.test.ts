import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_FILE_NAME, loadConfig } from "../config.ts";
import { fffFileAnnotation } from "../index.ts";
import { canonicalRoot, HOME_DIR, isFsRoot, isHomeDir, resolveDbPaths } from "../paths.ts";
import { buildQuery, normalizeExcludes, normalizePathConstraint, rootCovers, routePathConstraint } from "../query.ts";
import { createEnvSnapshot, createTempDirTracker } from "./support/test-helpers.ts";

const tempDirs = createTempDirTracker("pi-fff-test-");
const env = createEnvSnapshot(["XDG_CACHE_HOME", "XDG_DATA_HOME"]);
const escapeRegExp = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

beforeEach(() => env.capture());
afterEach(() => {
	env.restore();
	tempDirs.cleanup();
});
afterAll(() => tempDirs.cleanup());

describe("loadConfig", () => {
	it("returns {} when pi-fff.json is missing", () => {
		expect(loadConfig(tempDirs.make())).toEqual({});
	});

	it("parses a valid full config across all fields and modes", () => {
		const agentDir = tempDirs.make();
		const configPath = path.join(agentDir, CONFIG_FILE_NAME);
		const full = {
			$schema: "https://example.com/pi-fff.schema.json",
			mode: "override" as const,
			frecencyDbPath: "/custom/frecency",
			historyDbPath: "/custom/history",
			enableFsRootScanning: true,
			enableHomeDirScanning: false,
			warnOnHomeDirScan: false,
			followSymlinks: true,
		};
		fs.writeFileSync(configPath, JSON.stringify(full), "utf8");
		expect(loadConfig(agentDir)).toEqual(full);

		for (const mode of ["tools-and-ui", "tools-only", "override"] as const) {
			fs.writeFileSync(configPath, JSON.stringify({ mode }), "utf8");
			expect(loadConfig(agentDir).mode).toBe(mode);
		}
	});

	it("throws descriptive errors naming the config path on invalid inputs", () => {
		const agentDir = tempDirs.make();
		const configPath = path.join(agentDir, CONFIG_FILE_NAME);
		const expectInvalid = (raw: string, pattern: RegExp) => {
			fs.writeFileSync(configPath, raw, "utf8");
			expect(() => loadConfig(agentDir)).toThrowError(new RegExp(`${escapeRegExp(configPath)}.*${pattern.source}`));
		};

		const cases: [string, RegExp][] = [
			["{not-json", /not valid JSON/],
			...["null", "[]", '"string"', "42", "true"].map((raw): [string, RegExp] => [raw, /expected a JSON object/]),
			[JSON.stringify({ extraKey: true }), /unknown option "extraKey"/],
			[JSON.stringify({ mode: "bogus" }), /"mode" must be one of tools-and-ui, tools-only, override/],
			[JSON.stringify({ frecencyDbPath: "" }), /"frecencyDbPath" must be a non-empty string/],
			[JSON.stringify({ historyDbPath: "" }), /"historyDbPath" must be a non-empty string/],
			[JSON.stringify({ frecencyDbPath: 123 }), /"frecencyDbPath" must be a non-empty string/],
			[JSON.stringify({ $schema: "" }), /"\$schema" must be a non-empty string/],
			...["enableFsRootScanning", "enableHomeDirScanning", "warnOnHomeDirScan", "followSymlinks"].flatMap((flag): [string, RegExp][] => [
				[JSON.stringify({ [flag]: "true" }), new RegExp(`"${flag}" must be a boolean`)],
				[JSON.stringify({ [flag]: 1 }), new RegExp(`"${flag}" must be a boolean`)],
			]),
		];
		for (const [raw, pattern] of cases) expectInvalid(raw, pattern);
	});
});

describe("paths", () => {
	it("canonicalRoot resolves symlinks to identical canonical paths and falls back on missing paths", () => {
		const base = tempDirs.make();
		const realDir = path.join(base, "real");
		const linkDir = path.join(base, "link");
		fs.mkdirSync(realDir);
		fs.symlinkSync(realDir, linkDir, "dir");

		expect(canonicalRoot(linkDir)).toBe(canonicalRoot(realDir));
		expect(canonicalRoot(realDir)).toBe(fs.realpathSync.native(realDir));

		const missing = path.join(base, "does-not-exist", "nested");
		expect(canonicalRoot(missing)).toBe(path.resolve(missing));
	});

	it("isHomeDir detects the home directory (including via symlink) and rejects others", () => {
		const base = tempDirs.make();
		const homeLink = path.join(base, "home-link");
		fs.symlinkSync(HOME_DIR, homeLink, "dir");
		expect([isHomeDir(HOME_DIR), isHomeDir(homeLink), isHomeDir(base)]).toEqual([true, true, false]);
	});

	it("isFsRoot detects the filesystem root and rejects subdirectories", () => {
		expect([isFsRoot(path.parse(process.cwd()).root), isFsRoot(tempDirs.make()), isFsRoot(HOME_DIR)]).toEqual([true, false, false]);
	});

	it("resolveDbPaths enforces explicit overrides > existing nvim dirs > agentDir defaults", () => {
		const sandbox = tempDirs.make();
		const agentDir = path.join(sandbox, "agent");
		const xdgCache = path.join(sandbox, "cache");
		const xdgData = path.join(sandbox, "data");
		process.env.XDG_CACHE_HOME = xdgCache;
		process.env.XDG_DATA_HOME = xdgData;

		const defaultPaths = { frecency: path.join(agentDir, "fff", "frecency"), history: path.join(agentDir, "fff", "history") };
		expect(resolveDbPaths({}, agentDir)).toEqual(defaultPaths);

		// Stray regular files at nvim db locations are ignored (must be directories).
		const nvimFrecency = path.join(xdgCache, "nvim", "fff_nvim");
		const nvimHistory = path.join(xdgData, "nvim", "fff_queries");
		fs.mkdirSync(path.dirname(nvimFrecency), { recursive: true });
		fs.mkdirSync(path.dirname(nvimHistory), { recursive: true });
		fs.writeFileSync(nvimFrecency, "not-a-dir");
		fs.writeFileSync(nvimHistory, "not-a-dir");
		expect(resolveDbPaths({}, agentDir)).toEqual(defaultPaths);

		// Existing nvim db directories beat agentDir defaults.
		fs.rmSync(nvimFrecency);
		fs.rmSync(nvimHistory);
		fs.mkdirSync(nvimFrecency, { recursive: true });
		fs.mkdirSync(nvimHistory, { recursive: true });
		expect(resolveDbPaths({}, agentDir)).toEqual({ frecency: nvimFrecency, history: nvimHistory });

		// Explicit overrides beat existing nvim dirs.
		const explicit = { frecency: "/explicit/frecency-db", history: "/explicit/history-db" };
		expect(resolveDbPaths(explicit, agentDir)).toEqual(explicit);
	});
});

describe("query helpers", () => {
	const cwd = "/workspace/project";

	describe("normalizePathConstraint", () => {
		it.each<[string, string | null]>([
			["", ""],
			["   ", ""],
			[".", null],
			["./", null],
			["**", null],
			["**/", null],
			["**/*", null],
			["./**/*", null],
			[".agents/**", ".agents/"],
			[".agents/**/*", ".agents/"],
			["src/**/*.ts", "src/**/*.ts"],
			["./**/*.rs", "**/*.rs"],
			["src/foo", "src/foo/"],
			["src/foo/", "src/foo/"],
			["main.rs", "main.rs"],
			["src/config.json", "src/config.json"],
			["/workspace/project", null],
			["/workspace/project/src/foo", "src/foo/"],
			["/workspace/project/main.rs", "main.rs"],
		])("normalizes %j -> %j", (input, expected) => {
			expect(normalizePathConstraint(input, cwd)).toBe(expected);
		});

		it.each(["/outside/other/src", "/workspace"])("throws on outside absolute path %j", (outside) => {
			expect(() => normalizePathConstraint(outside, cwd)).toThrow(/Path constraint must be relative to the workspace/);
		});

		it("targets existing extensionless files exactly and keeps directories and missing paths as prefixes", () => {
			const dir = tempDirs.make();
			fs.mkdirSync(path.join(dir, "docker", "build"), { recursive: true });
			fs.mkdirSync(path.join(dir, "app", "[id]"), { recursive: true });
			for (const file of ["LICENSE", "main.rs", "docker/Dockerfile", "app/[id]/Dockerfile", "a*b?c\\d"]) {
				fs.writeFileSync(path.join(dir, file), "", "utf8");
			}

			for (const root of ["LICENSE", "./LICENSE", "docker/../LICENSE", path.join(dir, "LICENSE")]) {
				expect(normalizePathConstraint(root, dir)).toBe("./LICENSE{,}");
			}
			expect(normalizePathConstraint("docker/Dockerfile", dir)).toBe("./docker/Dockerfile{,}");
			expect(normalizePathConstraint("app/[id]/Dockerfile", dir)).toBe("./app/[[]id]/Dockerfile{,}");
			expect(normalizePathConstraint("a*b?c\\d", dir)).toBe("./a[*]b[?]c[\\]d{,}");

			expect(normalizePathConstraint("main.rs", dir)).toBe("main.rs");
			expect(normalizePathConstraint("docker/build", dir)).toBe("docker/build/");
			expect(normalizePathConstraint("docker/missing", dir)).toBe("docker/missing/");
			expect(normalizePathConstraint("LICENSE/child", dir)).toBe("LICENSE/child/");
			// A file outside the queried root is not reachable from it.
			expect(normalizePathConstraint("../LICENSE", path.join(dir, "docker"))).toBe("../LICENSE/");

			expect(buildQuery("docker", "FROM", "LICENSE, !docker/Dockerfile", dir)).toBe(
				"docker/ !./LICENSE{,} !./docker/Dockerfile{,} FROM",
			);
		});
	});

	describe("normalizeExcludes and buildQuery", () => {
		it("normalizes comma/space/array excludes without double-negation", () => {
			expect(normalizeExcludes(undefined, cwd)).toEqual([]);
			expect(normalizeExcludes("", cwd)).toEqual([]);
			expect(normalizeExcludes("test/, *.min.js !vendor/ !build", cwd)).toEqual(["!test/", "!*.min.js", "!vendor/", "!build/"]);
			expect(normalizeExcludes(["!dist/**", "config.json", "."], cwd)).toEqual(["!dist/", "!config.json"]);
		});

		it.each<[string, string, string | string[] | undefined, string]>([
			["src/foo", "mySymbol", "test/, !*.min.js", "src/foo/ !test/ !*.min.js mySymbol"],
			[".", "mySymbol", undefined, "mySymbol"],
			[".agents/**", "skill", ["!vendor"], ".agents/ !vendor/ skill"],
		])("builds query (%j, %j, %j) -> %j", (pathConstraint, pattern, exclude, expected) => {
			expect(buildQuery(pathConstraint, pattern, exclude, cwd)).toBe(expected);
		});
	});

	describe("routePathConstraint", () => {
		it("returns null for workspace-relative constraints and inside-workspace paths", () => {
			const workspace = path.join(tempDirs.make(), "workspace");
			fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
			for (const input of [undefined, "", "src/foo", "./src/foo.ts", path.join(workspace, "src"), "../workspace/src"]) {
				expect(routePathConstraint(input, workspace)).toBeNull();
			}
		});

		it("resolves ../sibling, ~/..., and outside absolute paths to deepest existing ancestor + suffix", () => {
			const parent = tempDirs.make();
			const workspace = path.join(parent, "workspace");
			const siblingPkg = path.join(parent, "sibling", "pkg");
			fs.mkdirSync(workspace, { recursive: true });
			fs.mkdirSync(siblingPkg, { recursive: true });
			fs.writeFileSync(path.join(siblingPkg, "entry.ts"), "export const x = 1;\n", "utf8");

			expect(routePathConstraint("../sibling/pkg/missing/sub", workspace)).toEqual({ root: siblingPkg, suffix: "missing/sub" });
			expect(routePathConstraint("../sibling/pkg/entry.ts", workspace)).toEqual({ root: siblingPkg, suffix: "entry.ts" });
			expect(routePathConstraint(path.join(siblingPkg, "*", "index.ts"), workspace)).toEqual({
				root: siblingPkg,
				suffix: "*/index.ts",
			});
			expect(routePathConstraint("~", workspace)).toEqual({ root: HOME_DIR, suffix: "" });
			expect(routePathConstraint("~/__definitely_nonexistent_pi_fff_test_dir__/foo.ts", workspace)).toEqual({
				root: HOME_DIR,
				suffix: "__definitely_nonexistent_pi_fff_test_dir__/foo.ts",
			});
		});
	});

	describe("rootCovers", () => {
		it.each<[string, string, boolean]>([
			["/a/b", "/a/b", true],
			["/a/b", "/a/b/c/d.ts", true],
			["/", "/a/b", true],
			["/a/bar", "/a/barbaz", false],
			["/a/b", "/a", false],
		])("rootCovers(%j, %j) === %s", (root, target, expected) => {
			expect(rootCovers(root, target)).toBe(expected);
		});
	});
});

describe("fffFileAnnotation", () => {
	it("prioritizes dirty git status over hot frecency", () => {
		expect(fffFileAnnotation({ gitStatus: "modified", totalFrecencyScore: 100 })).toBe("  [modified in git]");
		expect(fffFileAnnotation({ gitStatus: "untracked", accessFrecencyScore: 50 })).toBe("  [untracked in git]");
	});

	it.each([undefined, "", "clean", "unknown"])("falls through gitStatus=%j to hot/warm/empty frecency", (gitStatus) => {
		expect(fffFileAnnotation({ gitStatus, totalFrecencyScore: 25 })).toBe("  [VERY often touched file]");
		expect(fffFileAnnotation({ gitStatus, accessFrecencyScore: 30 })).toBe("  [VERY often touched file]");
		expect(fffFileAnnotation({ gitStatus, totalFrecencyScore: 20 })).toBe("  [often touched file]");
		expect(fffFileAnnotation({ gitStatus, totalFrecencyScore: 24 })).toBe("  [often touched file]");
		expect(fffFileAnnotation({ gitStatus, totalFrecencyScore: 19 })).toBe("");
		expect(fffFileAnnotation({ gitStatus })).toBe("");
	});
});

describe("package.json manifest invariants", () => {
	it("registers fff before scratch and pika (with pika last), declares @ff-labs/fff-node, and wires test:fff", async () => {
		const { AGENT_RUNTIME_MODULES } = await import("../../manifest.ts");
		const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
		const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/agent-modules/package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
			scripts?: Record<string, string>;
		};

		const fffIdx = AGENT_RUNTIME_MODULES.indexOf("./fff/index.ts");
		expect(fffIdx).toBeGreaterThanOrEqual(0);
		expect(AGENT_RUNTIME_MODULES.indexOf("./scratch/index.ts")).toBeGreaterThan(fffIdx);
		expect(AGENT_RUNTIME_MODULES.indexOf("./pika/index.ts")).toBeGreaterThan(fffIdx);
		expect(AGENT_RUNTIME_MODULES.at(-1)).toBe("./pika/index.ts");

		expect(pkg.dependencies?.["@ff-labs/fff-node"]).toBeTruthy();
		expect(pkg.scripts?.["test:fff"]).toBeTruthy();
		const vitestTargets =
			pkg.scripts?.test
				?.split(" && ")
				.find((step) => step.startsWith("vitest run "))
				?.split(/\s+/) ?? [];
		expect(vitestTargets).toContain("fff");
	});
});
