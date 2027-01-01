import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = join(repoRoot, "scripts", "bump-version.mjs");
const SENTINEL_FILES = ["pnpm-lock.yaml", "crates/typst-wasm/Cargo.toml"];
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface BumpVersionModule {
	UNVERSIONED_ALLOWLIST: Set<string>;
	CARGO_MANIFESTS: string[];
	CARGO_LOCK_WORKSPACE_PACKAGES: Map<string, string[]>;
	DYNAMIC_VERSION_HELPERS: string[];
	PATHS_FILE: string;
	UPGRADE_FILE: string;
}

async function loadBumpModule(): Promise<BumpVersionModule> {
	return (await import(pathToFileURL(scriptPath).href)) as BumpVersionModule;
}

function scanPackageJsonFiles(root: string): string[] {
	const files = new Set(["package.json", "e2e/package.json", "workers/pika-conv/package.json"]);
	for (const parent of ["packages", "apps", "workers"]) {
		const dir = join(root, parent);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const rel = `${parent}/${entry.name}/package.json`;
			if (existsSync(join(root, rel))) files.add(rel);
		}
	}
	return [...files].sort();
}

function snapshotTree(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (dir: string, prefix: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const abs = join(dir, entry.name);
			if (entry.isDirectory()) walk(abs, rel);
			else if (entry.isFile()) out[rel] = readFileSync(abs, "utf8");
		}
	};
	walk(root, "");
	return out;
}

function runBump(args: string[], root?: string) {
	const fullArgs = root ? [...args, "--root", root] : args;
	const result = spawnSync(process.execPath, [scriptPath, ...fullArgs], {
		cwd: root ?? repoRoot,
		encoding: "utf8",
	});
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrites only lockstep version fields when normalizing a fixture to another base version/build. */
function rewriteFixtureVersion(
	rel: string,
	content: string,
	mod: BumpVersionModule,
	realVersion: string,
	baseVersion: string,
	realBuild: number,
	baseBuild: number,
): string {
	if (rel.endsWith("/package.json") || rel === "package.json") {
		const re = /^((?:\t| {2})"version"[ \t]*:[ \t]*")([^"]*)("[ \t]*,?)\r?$/m;
		const match = re.exec(content);
		if (!match) {
			if (mod.UNVERSIONED_ALLOWLIST.has(rel)) return content;
			throw new Error(`${rel}: missing top-level version field in fixture source`);
		}
		if (match[2] !== realVersion) throw new Error(`${rel}: version ${match[2]} != ${realVersion}`);
		return content.replace(re, (_m, prefix: string, _old: string, suffix: string) => `${prefix}${baseVersion}${suffix}`);
	}
	if (mod.CARGO_MANIFESTS.includes(rel)) {
		const re = new RegExp(`^(version\\s*=\\s*")${escapeRegExp(realVersion)}("[ \\t]*)$`, "m");
		if (!re.test(content)) throw new Error(`${rel}: missing package version ${realVersion}`);
		return content.replace(re, (_m, prefix: string, suffix: string) => `${prefix}${baseVersion}${suffix}`);
	}
	if (mod.CARGO_LOCK_WORKSPACE_PACKAGES.has(rel)) {
		let next = content;
		for (const name of mod.CARGO_LOCK_WORKSPACE_PACKAGES.get(rel)!) {
			const re = new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${escapeRegExp(name)}"\\r?\\nversion = ")${escapeRegExp(realVersion)}(")`);
			if (!re.test(next)) throw new Error(`${rel}: missing ${name} workspace version ${realVersion}`);
			next = next.replace(re, (_m, prefix: string, suffix: string) => `${prefix}${baseVersion}${suffix}`);
		}
		return next;
	}
	if (rel === mod.PATHS_FILE) {
		let next = content;
		const versionRe = new RegExp(`^(export\\s+const\\s+VERSION\\s*=\\s*")${escapeRegExp(realVersion)}(")`, "m");
		if (!versionRe.test(next)) throw new Error(`${rel}: missing VERSION ${realVersion}`);
		next = next.replace(versionRe, (_m, prefix: string, suffix: string) => `${prefix}${baseVersion}${suffix}`);
		const buildRe = /^(export\s+const\s+BUILD_NUMBER\s*=\s*)\d+/m;
		if (!buildRe.test(next)) throw new Error(`${rel}: missing BUILD_NUMBER`);
		next = next.replace(buildRe, `$1${baseBuild}`);
		return next;
	}
	return content;
}

async function createFixture(baseVersion = "0.10.0", baseBuild = 12): Promise<string> {
	const mod = await loadBumpModule();
	const root = mkdtempSync(join(tmpdir(), "pika-bump-version-"));
	tempDirs.push(root);

	const realVersion = (JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string }).version;
	const realPaths = readFileSync(join(repoRoot, mod.PATHS_FILE), "utf8");
	const realBuild = Number(/export\s+const\s+BUILD_NUMBER\s*=\s*(\d+)/.exec(realPaths)?.[1] ?? "0");
	const versionedFiles = [
		...scanPackageJsonFiles(repoRoot),
		...mod.CARGO_MANIFESTS,
		...mod.CARGO_LOCK_WORKSPACE_PACKAGES.keys(),
		mod.PATHS_FILE,
		mod.UPGRADE_FILE,
		...mod.DYNAMIC_VERSION_HELPERS,
	];
	for (const rel of versionedFiles) {
		const dest = join(root, rel);
		mkdirSync(dirname(dest), { recursive: true });
		const content = rewriteFixtureVersion(rel, readFileSync(join(repoRoot, rel), "utf8"), mod, realVersion, baseVersion, realBuild, baseBuild);
		writeFileSync(dest, content, "utf8");
	}
	for (const rel of SENTINEL_FILES) {
		const dest = join(root, rel);
		mkdirSync(dirname(dest), { recursive: true });
		cpSync(join(repoRoot, rel), dest);
	}
	return root;
}

function readFixtureJson(root: string, rel: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(root, rel), "utf8")) as Record<string, unknown>;
}

describe("scripts/bump-version.mjs", () => {
	it("--check passes on the current real repository", () => {
		const version = (JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string }).version;
		const pathsSrc = readFileSync(join(repoRoot, "packages/pika-node/src/paths.ts"), "utf8");
		const build = Number(/export\s+const\s+BUILD_NUMBER\s*=\s*(\d+)/.exec(pathsSrc)?.[1] ?? "0");
		const result = runBump(["--check"]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain(`Verified lockstep release v${version} (BUILD_NUMBER=${build})`);
		const expectedPackages = scanPackageJsonFiles(repoRoot).filter((rel) => rel !== "packages/docs-script/package.json").length;
		expect(result.stdout).toContain(`${expectedPackages} package.json`);
	});

	it("--dry-run computes patch, minor, major, explicit SemVer, and --build without writing any file", async () => {
		const root = await createFixture("0.10.0", 12);
		const before = snapshotTree(root);
		const cases: Array<{ args: string[]; expected: string }> = [
			{ args: ["patch", "--dry-run"], expected: "Dry run: 0.10.0 -> 0.10.1, build 12 -> 13" },
			{ args: ["minor", "--dry-run"], expected: "Dry run: 0.10.0 -> 0.11.0, build 12 -> 13" },
			{ args: ["major", "--dry-run"], expected: "Dry run: 0.10.0 -> 1.0.0, build 12 -> 13" },
			{ args: ["0.12.3", "--dry-run"], expected: "Dry run: 0.10.0 -> 0.12.3, build 12 -> 13" },
			{ args: ["0.12.3", "--build", "20", "--dry-run"], expected: "Dry run: 0.10.0 -> 0.12.3, build 12 -> 20" },
		];
		for (const { args, expected } of cases) {
			const result = runBump(args, root);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain(expected);
			expect(result.stdout).toContain("package.json");
			expect(result.stdout).toContain("Cargo.lock");
			expect(result.stdout).toContain("workers/pika-edge/Cargo.lock");
			expect(result.stdout).toContain("crates/pika-rtc-helper/Cargo.lock");
			expect(result.stdout).toContain("packages/pika-node/src/paths.ts");
			expect(result.stdout).not.toContain("pnpm-lock.yaml");
			expect(result.stdout).not.toContain("crates/typst-wasm/Cargo.toml");
			expect(result.stdout).not.toContain("packages/docs-script/package.json");
		}
		expect(snapshotTree(root)).toEqual(before);
	});

	it("bumps every lockstep file in a copied workspace, passes --check afterwards, and leaves unrelated files untouched", async () => {
		const mod = await loadBumpModule();
		const root = await createFixture("0.10.0", 12);
		const sentinelBefore = new Map(SENTINEL_FILES.map((rel) => [rel, readFileSync(join(root, rel), "utf8")]));
		const lockBefore = new Map([...mod.CARGO_LOCK_WORKSPACE_PACKAGES.keys()].map((rel) => [rel, readFileSync(join(root, rel), "utf8")]));

		const bump = runBump(["patch"], root);
		expect(bump.status, bump.stderr).toBe(0);
		expect(bump.stdout).toContain("Bumped 0.10.0 -> 0.10.1, build 12 -> 13");

		const check = runBump(["--check"], root);
		expect(check.status, check.stderr).toBe(0);
		expect(check.stdout).toContain("Verified lockstep release v0.10.1 (BUILD_NUMBER=13)");

		for (const rel of scanPackageJsonFiles(root)) {
			if (rel === "packages/docs-script/package.json") continue;
			expect(readFixtureJson(root, rel).version, rel).toBe("0.10.1");
		}
		expect(readFixtureJson(root, "workers/pika-conv/package.json").version).toBe("0.10.1");
		expect(readFixtureJson(root, "packages/docs-script/package.json").version).toBeUndefined();

		for (const rel of mod.CARGO_MANIFESTS) {
			const content = readFileSync(join(root, rel), "utf8");
			expect(content, rel).toMatch(/^version = "0\.10\.1"$/m);
		}

		for (const [rel, names] of mod.CARGO_LOCK_WORKSPACE_PACKAGES) {
			const before = lockBefore.get(rel)!;
			let expected = before;
			for (const name of names) {
				const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				expected = expected.replace(
					new RegExp(`(\\[\\[package\\]\\]\\nname = "${escaped}"\\nversion = ")0\\.10\\.0(")`),
					(_match, prefix: string, suffix: string) => `${prefix}0.10.1${suffix}`,
				);
			}
			expect(readFileSync(join(root, rel), "utf8"), rel).toBe(expected);
			expect(readFileSync(join(root, rel), "utf8"), rel).toContain("0.10.1");
		}

		const paths = readFileSync(join(root, mod.PATHS_FILE), "utf8");
		expect(paths).toContain('export const VERSION = "0.10.1";');
		expect(paths).toContain("export const BUILD_NUMBER = 13;");

		for (const rel of SENTINEL_FILES) {
			expect(readFileSync(join(root, rel), "utf8"), rel).toBe(sentinelBefore.get(rel));
		}
	});

	it("refuses to bump when a manifest, lock entry, or helper literal has drifted, and writes nothing", async () => {
		{
			const root = await createFixture("0.10.0", 12);
			const manifestPath = join(root, "apps/web/package.json");
			const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string };
			parsed.version = "9.9.9";
			writeFileSync(manifestPath, `${JSON.stringify(parsed, null, "\t")}\n`, "utf8");
			const before = snapshotTree(root);
			const result = runBump(["patch"], root);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("apps/web/package.json");
			expect(result.stderr).toContain("9.9.9");
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const lockPath = join(root, "Cargo.lock");
			const drifted = readFileSync(lockPath, "utf8").replace('name = "pika-core"\nversion = "0.10.0"', 'name = "pika-core"\nversion = "0.9.9"');
			writeFileSync(lockPath, drifted, "utf8");
			const before = snapshotTree(root);
			const result = runBump(["patch"], root);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("Cargo.lock");
			expect(result.stderr).toContain("pika-core version=0.9.9");
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const helperPath = join(root, "apps/desktop/scripts/build-mac.mjs");
			writeFileSync(helperPath, `${readFileSync(helperPath, "utf8")}\n// hardcoded 0.10.0\n`, "utf8");
			const before = snapshotTree(root);
			const result = runBump(["--check"], root);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("apps/desktop/scripts/build-mac.mjs");
			expect(result.stderr).toContain("hardcodes release version 0.10.0");
			const bump = runBump(["patch"], root);
			expect(bump.status).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
	});

	it("rejects non-increasing --build values and invalid or non-increasing SemVer targets", async () => {
		const root = await createFixture("0.10.0", 12);
		const before = snapshotTree(root);
		for (const build of ["12", "11", "0", "013", "abc"]) {
			const result = runBump(["patch", "--build", build, "--dry-run"], root);
			expect(result.status, `--build ${build}`).not.toBe(0);
			expect(result.stderr, `--build ${build}`).toContain("--build");
		}
		const accepted = runBump(["patch", "--build", "13", "--dry-run"], root);
		expect(accepted.status, accepted.stderr).toBe(0);
		expect(accepted.stdout).toContain("build 12 -> 13");

		for (const target of ["1.2", "1.2.3.4", "1.2.3-beta", "v1.2.3", "not-a-version", "0.11.01", "01.0.0", "1.00.0"]) {
			const result = runBump([target, "--dry-run"], root);
			expect(result.status, target).not.toBe(0);
			expect(result.stderr, target).toContain("invalid version bump target");
		}
		for (const target of ["0.10.0", "0.9.9"]) {
			const result = runBump([target, "--dry-run"], root);
			expect(result.status, target).not.toBe(0);
			expect(result.stderr, target).toContain("must be greater than current version");
		}
		expect(snapshotTree(root)).toEqual(before);
	}, 20_000);

	it("normalizes a 1.0.0 fixture without corrupting external Cargo.lock entries", async () => {
		const root = await createFixture("1.0.0", 20);
		const check = runBump(["--check"], root);
		expect(check.status, check.stderr).toBe(0);
		expect(check.stdout).toContain("Verified lockstep release v1.0.0 (BUILD_NUMBER=20)");
		const dry = runBump(["patch", "--dry-run"], root);
		expect(dry.status, dry.stderr).toBe(0);
		expect(dry.stdout).toContain("Dry run: 1.0.0 -> 1.0.1, build 20 -> 21");
	});

	it("updates only the top-level package.json version and supports two-space indentation", async () => {
		const root = await createFixture("0.10.0", 12);
		const pkgPath = join(root, "e2e/package.json");
		const original = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
		writeFileSync(pkgPath, `${JSON.stringify({ ...original, nested: { version: "7.7.7" } }, null, 2)}\n`, "utf8");
		const bump = runBump(["patch"], root);
		expect(bump.status, bump.stderr).toBe(0);
		const updated = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string; nested: { version: string } };
		expect(updated.version).toBe("0.10.1");
		expect(updated.nested.version).toBe("7.7.7");
		const raw = readFileSync(pkgPath, "utf8");
		expect(raw).toContain('  "version": "0.10.1"');
		expect(raw).toContain('    "version": "7.7.7"');
	});

	it("rolls back earlier writes when a later write fails", async () => {
		const root = await createFixture("0.10.0", 12);
		const before = snapshotTree(root);
		chmodSync(join(root, "packages/pika-node/src/paths.ts"), 0o444);
		const result = runBump(["patch"], root);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("write failed");
		expect(snapshotTree(root)).toEqual(before);
	});

	it("rejects an unallowlisted package.json without version and missing expected lockstep literals", async () => {
		{
			const root = await createFixture("0.10.0", 12);
			const extraDir = join(root, "packages", "new-package");
			mkdirSync(extraDir, { recursive: true });
			writeFileSync(join(extraDir, "package.json"), JSON.stringify({ name: "@pika/new-package", private: true }, null, "\t"), "utf8");
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status).not.toBe(0);
			expect(check.stderr).toContain("packages/new-package/package.json");
			expect(check.stderr).toContain("version=<missing>");
			const bump = runBump(["patch"], root);
			expect(bump.status).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const cargoPath = join(root, "crates/pika-core/Cargo.toml");
			writeFileSync(cargoPath, readFileSync(cargoPath, "utf8").replace('version = "0.10.0"', 'version = "0.10"'), "utf8");
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status).not.toBe(0);
			expect(check.stderr).toContain("crates/pika-core/Cargo.toml");
			expect(check.stderr).toContain("not strict SemVer");
			const bump = runBump(["patch"], root);
			expect(bump.status).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const cargoPath = join(root, "workers/pika-edge/Cargo.toml");
			writeFileSync(cargoPath, readFileSync(cargoPath, "utf8").replace(/^version = "0\.10\.0"\n/m, ""), "utf8");
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status).not.toBe(0);
			expect(check.stderr).toContain("workers/pika-edge/Cargo.toml: expected exactly 1 package version line, found 0");
			const bump = runBump(["patch"], root);
			expect(bump.status).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const lockPath = join(root, "workers/pika-edge/Cargo.lock");
			writeFileSync(lockPath, readFileSync(lockPath, "utf8").replace(/\[\[package\]\]\nname = "pika-edge"\nversion = "0\.10\.0"\n/, ""), "utf8");
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status).not.toBe(0);
			expect(check.stderr).toContain('expected exactly 1 [[package]] block for pika-edge, found 0');
			expect(snapshotTree(root)).toEqual(before);
		}
		for (const forbiddenLine of ['source = "registry+https://github.com/rust-lang/crates.io-index"', 'checksum = "abc123"']) {
			const root = await createFixture("0.10.0", 12);
			const lockPath = join(root, "crates/pika-rtc-helper/Cargo.lock");
			const drifted = readFileSync(lockPath, "utf8").replace(
				'[[package]]\nname = "pika-rtc-helper"\nversion = "0.10.0"\n',
				`[[package]]\nname = "pika-rtc-helper"\nversion = "0.10.0"\n${forbiddenLine}\n`,
			);
			writeFileSync(lockPath, drifted, "utf8");
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status, forbiddenLine).not.toBe(0);
			expect(check.stderr, forbiddenLine).toContain("pika-rtc-helper");
			expect(check.stderr, forbiddenLine).toContain("source/checksum");
			const bump = runBump(["patch"], root);
			expect(bump.status, forbiddenLine).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const cargoPath = join(root, "crates/pika-core/Cargo.toml");
			writeFileSync(cargoPath, readFileSync(cargoPath, "utf8").replace('version = "0.10.0"', 'version = "0.10.01"'), "utf8");
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status).not.toBe(0);
			expect(check.stderr).toContain('crates/pika-core/Cargo.toml: version="0.10.01" is not strict SemVer X.Y.Z');
			const bump = runBump(["patch"], root);
			expect(bump.status).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const pathsPath = join(root, "packages/pika-node/src/paths.ts");
			writeFileSync(pathsPath, readFileSync(pathsPath, "utf8").replace("export const BUILD_NUMBER = 12;", "export const BUILD_NUMBER = 013;"), "utf8");
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status).not.toBe(0);
			expect(check.stderr).toContain("packages/pika-node/src/paths.ts: invalid BUILD_NUMBER=013");
			const bump = runBump(["patch"], root);
			expect(bump.status).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
		{
			const root = await createFixture("0.10.0", 12);
			const upgradePath = join(root, "packages/pika-node/src/upgrade.ts");
			writeFileSync(
				upgradePath,
				readFileSync(upgradePath, "utf8").replace(
					'import { BUILD_NUMBER, type Paths, rotateLogIfOversizedSync, VERSION, writeAtomic } from "./paths.ts";',
					'import type { Paths } from "./paths.ts";',
				),
				"utf8",
			);
			const before = snapshotTree(root);
			const check = runBump(["--check"], root);
			expect(check.status).not.toBe(0);
			expect(check.stderr).toContain("packages/pika-node/src/upgrade.ts: must import VERSION and BUILD_NUMBER from ./paths.ts");
			const bump = runBump(["patch"], root);
			expect(bump.status).not.toBe(0);
			expect(snapshotTree(root)).toEqual(before);
		}
	});
});
