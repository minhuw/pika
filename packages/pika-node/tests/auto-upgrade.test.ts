/**
 * Idle auto-upgrade scheduler, `node.upgrade_status` / `node.upgrade_config` RPCs,
 * and end-to-end offline verification of `scripts/install-node.sh` (private Node bootstrap,
 * Ed25519 manifest signature check, SHA-256 checksum, atomic `runtime/current` switch,
 * downgrade protection, and stable `~/.local/bin/pika-node` wrapper).
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { AutoUpgradeManager, type AutoUpgradeLaunchContext } from "../src/auto-upgrade.ts";
import { ensureDirs, paths as makePaths, writeAtomic } from "../src/paths.ts";
import { type Config, effectiveAutoUpgradeConfig, loadConfig, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv } from "./support.ts";

const execFileAsync = promisify(execFile);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const installScript = join(repoRoot, "scripts", "install-node.sh");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeSignedReleaseFixture(options: {
	version: string;
	buildNumber: number;
	platformKey: string;
	artifactUrl: string;
	privateKeyPem: string;
}) {
	const stage = makeTempDir("pika-rel-stage-");
	const pkgRoot = join(stage, `pika-node-${options.version}-${options.platformKey}`);
	const cliPath = join(pkgRoot, "packages", "pika-node", "src", "cli.ts");
	mkdirSync(dirname(cliPath), { recursive: true });
	writeFileSync(
		cliPath,
		[
			`if (process.argv.includes("--build-info")) {`,
			`  process.stdout.write(JSON.stringify({ version: ${JSON.stringify(options.version)}, buildNumber: ${options.buildNumber} }) + "\\n");`,
			`  process.exit(0);`,
			`}`,
			`process.stdout.write("fake-pika-node-ok\\n");`,
		].join("\n"),
		"utf8",
	);
	const tarballPath = join(stage, `pika-node-${options.version}-${options.platformKey}.tar.gz`);
	execFileSync("tar", ["-czf", tarballPath, "-C", stage, `pika-node-${options.version}-${options.platformKey}`]);
	const tarballBytes = readFileSync(tarballPath);
	const sha256 = createHash("sha256").update(tarballBytes).digest("hex");

	const manifestJson = JSON.stringify({
		version: options.version,
		buildNumber: options.buildNumber,
		artifacts: {
			[options.platformKey]: {
				url: options.artifactUrl,
				sha256,
				size: tarballBytes.length,
			},
		},
	});
	const signature = sign(null, Buffer.from(manifestJson, "utf8"), options.privateKeyPem).toString("base64");
	return { tarballBytes, sha256, envelope: { manifestJson, signature } };
}

function makeFakePrivateNodeTarball(version: string, platformKey: string): { tarballBytes: Buffer; sha256: string; fileName: string } {
	const stage = makeTempDir("pika-node-dist-");
	const rootName = `node-v${version}-${platformKey}`;
	const binDir = join(stage, rootName, "bin");
	mkdirSync(binDir, { recursive: true });
	const nodeWrapper = join(binDir, "node");
	writeFileSync(nodeWrapper, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, "utf8");
	chmodSync(nodeWrapper, 0o755);
	const fileName = `${rootName}.tar.gz`;
	const tarballPath = join(stage, fileName);
	execFileSync("tar", ["-czf", tarballPath, "-C", stage, rootName]);
	const tarballBytes = readFileSync(tarballPath);
	const sha256 = createHash("sha256").update(tarballBytes).digest("hex");
	return { tarballBytes, sha256, fileName };
}

async function startFixtureServer(routes: Record<string, { status?: number; body: Buffer | string; headers?: Record<string, string> }>): Promise<{
	baseUrl: string;
	server: Server;
}> {
	const server = createServer((req, res) => {
		const route = routes[req.url ?? "/"];
		if (!route) {
			res.writeHead(404).end("not found");
			return;
		}
		res.writeHead(route.status ?? 200, route.headers ?? {});
		res.end(route.body);
	});
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
	cleanups.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("failed to bind fixture HTTP server");
	return { baseUrl: `http://127.0.0.1:${addr.port}`, server };
}

describe("AutoUpgradeManager idle scheduling, safety boundaries, and Daemon RPCs", () => {
	it("pre-stages verified updates while busy and activates strictly once idle on managed runtimes", async () => {
		const home = makePaths(makeTempDir("pika-autoup-managed-"));
		ensureDirs(home);
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const platformKey = `${process.platform}-${process.arch}`;
		const artifactUrl = "http://127.0.0.1:9999/pika-node-0.7.0.tar.gz";
		const fixture = makeSignedReleaseFixture({
			version: "0.7.0",
			buildNumber: 99,
			platformKey,
			artifactUrl,
			privateKeyPem: privPem,
		});

		let cfg: Config = { version: 1, buildNumber: 7, autoUpgrade: { enabled: true } };
		saveConfig(home, cfg);

		let idle = false;
		let locked = false;
		const launched: AutoUpgradeLaunchContext[] = [];
		let manifestCalls = 0;

		const fetchFn: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/manifest.json")) {
				manifestCalls++;
				const headers = init?.headers as Record<string, string> | undefined;
				if (headers?.["if-none-match"] === '"etag-b99"') {
					return new Response(null, { status: 304, headers: { etag: '"etag-b99"' } });
				}
				return new Response(JSON.stringify(fixture.envelope), {
					status: 200,
					headers: { "content-type": "application/json", etag: '"etag-b99"' },
				});
			}
			if (url === artifactUrl) {
				return new Response(new Uint8Array(fixture.tarballBytes), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		};

		const mgr = new AutoUpgradeManager({
			paths: home,
			config: () => cfg,
			saveConfig: (next) => {
				cfg = next;
				saveConfig(home, next);
			},
			currentVersion: "0.6.0",
			currentBuildNumber: 7,
			isManagedRuntime: () => true,
			isIdleForAutoUpgrade: () => idle,
			isUpgradeInFlight: () => locked,
			acquireUpgradeLock: () => {
				if (locked) return false;
				locked = true;
				return true;
			},
			releaseUpgradeLock: () => {
				locked = false;
			},
			onLaunchSupervisor: (ctx) => {
				launched.push(ctx);
			},
			releaseUrl: "http://127.0.0.1:9999/manifest.json",
			publisherPublicKey: pubPem,
			platformKey,
			fetchFn,
		});
		cleanups.push(() => mgr.stop());

		// While busy (`idle = false`), downloads & verifies release into runtime/releases, does NOT launch supervisor!
		await mgr.checkAndMaybeStage({ allowActivate: true });
		const stagedStatus = await mgr.status();
		expect(stagedStatus.state).toBe("staged");
		expect(stagedStatus.stagedVersion).toBe("0.7.0");
		expect(stagedStatus.stagedBuildNumber).toBe(99);
		expect(launched).toHaveLength(0);
		expect(locked).toBe(false);

		// Conditional check honors 304 Not Modified while keeping staged state.
		await mgr.checkAndMaybeStage({ allowActivate: false });
		expect(manifestCalls).toBe(2);
		expect((await mgr.status()).state).toBe("staged");

		// Once strictly idle, hands off to independent supervisor cleanly.
		idle = true;
		expect(mgr.tryActivateStagedIfIdle()).toBe(true);
		expect(launched).toHaveLength(1);
		expect(launched[0]).toMatchObject({ targetVersion: "0.7.0", targetBuildNumber: 99 });
		expect(existsSync(launched[0]!.supervisorScript)).toBe(true);
		expect((await mgr.status()).state).toBe("upgrading");
	});

	it("never auto-stages or auto-activates on unmanaged developer checkouts and skips rolled-back builds until manual retry", async () => {
		const home = makePaths(makeTempDir("pika-autoup-unmanaged-"));
		ensureDirs(home);
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const platformKey = `${process.platform}-${process.arch}`;
		const artifactUrl = "http://127.0.0.1:9998/pika-node-0.7.0.tar.gz";
		const fixture = makeSignedReleaseFixture({
			version: "0.7.0",
			buildNumber: 99,
			platformKey,
			artifactUrl,
			privateKeyPem: privPem,
		});

		let cfg: Config = {
			version: 1,
			buildNumber: 7,
			autoUpgrade: { enabled: true, futureAutoFlag: "keep-me" },
		};
		saveConfig(home, cfg);

		let artifactDownloads = 0;
		const launched: AutoUpgradeLaunchContext[] = [];
		const fetchFn: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/manifest.json")) {
				return new Response(JSON.stringify(fixture.envelope), { status: 200 });
			}
			artifactDownloads++;
			return new Response(new Uint8Array(fixture.tarballBytes), { status: 200 });
		};

		// 1. Unmanaged checkout: detects availability on checkNow, NEVER downloads or launches supervisor.
		let managed = false;
		const mgr = new AutoUpgradeManager({
			paths: home,
			config: () => cfg,
			saveConfig: (next) => {
				cfg = next;
				saveConfig(home, next);
			},
			currentVersion: "0.6.0",
			currentBuildNumber: 7,
			isManagedRuntime: () => managed,
			isIdleForAutoUpgrade: () => true,
			isUpgradeInFlight: () => false,
			acquireUpgradeLock: () => true,
			releaseUpgradeLock: () => {},
			onLaunchSupervisor: (ctx) => launched.push(ctx),
			releaseUrl: "http://127.0.0.1:9998/manifest.json",
			publisherPublicKey: pubPem,
			platformKey,
			fetchFn,
		});
		cleanups.push(() => mgr.stop());

		const unmanagedStatus = await mgr.status({ checkNow: true });
		expect(unmanagedStatus.managedRuntime).toBe(false);
		expect(unmanagedStatus.state).toBe("available");
		expect(unmanagedStatus.availableVersion).toBe("0.7.0");
		expect(artifactDownloads).toBe(0);
		expect(launched).toHaveLength(0);

		// 2. Managed runtime with prior rollback for build 99: records lastFailedBuildNumber (preserving unknown keys!) and skips auto-staging.
		managed = true;
		writeAtomic(
			home.upgradeResult,
			JSON.stringify({ status: "rolled_back", targetVersion: "0.7.0", targetBuildNumber: 99, reason: "boot timeout", at: 12345 }),
		);
		await mgr.checkAndMaybeStage({ allowActivate: true });
		const afterRollback = await mgr.status();
		expect(afterRollback.lastFailedBuildNumber).toBe(99);
		expect(afterRollback.state).toBe("available");
		expect(artifactDownloads).toBe(0);
		expect(launched).toHaveLength(0);
		expect((loadConfig(home).autoUpgrade as Record<string, unknown>)?.futureAutoFlag).toBe("keep-me");
		expect(effectiveAutoUpgradeConfig(loadConfig(home)).lastFailedBuildNumber).toBe(99);

		// 3. Explicit manual upgrade clears lastFailedBuildNumber so owner retry is never blocked.
		mgr.onManualUpgradeStarted();
		expect(effectiveAutoUpgradeConfig(loadConfig(home)).lastFailedBuildNumber).toBeUndefined();
	});

	it("wires node.upgrade_status and node.upgrade_config through Daemon E2E RPCs", async () => {
		const env = createDaemonTestEnv({
			server: null,
			autoUpgradeOptions: {
				isManagedRuntime: () => true,
				releaseUrl: "http://127.0.0.1:9997/manifest.json",
				fetchFn: async () => new Response("offline", { status: 503 }),
			},
		});
		cleanups.push(() => env.cleanup());
		const client = env.connect("admin");

		const initial = await client.request<{ autoUpgradeEnabled: boolean; managedRuntime: boolean; checkIntervalMinutes: number }>(
			"node.upgrade_status",
			{},
		);
		expect(initial.managedRuntime).toBe(true);
		expect(initial.autoUpgradeEnabled).toBe(false);
		expect(initial.checkIntervalMinutes).toBe(360);

		const updated = await client.request<{ autoUpgradeEnabled: boolean; checkIntervalMinutes: number }>("node.upgrade_config", {
			autoUpgrade: true,
			checkIntervalMinutes: 120,
		});
		expect(updated.autoUpgradeEnabled).toBe(true);
		expect(updated.checkIntervalMinutes).toBe(120);
		expect(loadConfig(env.home).autoUpgrade?.enabled).toBe(true);
		expect(loadConfig(env.home).autoUpgrade?.checkIntervalMinutes).toBe(120);
	});
});

describe.skipIf(process.platform === "win32")("scripts/install-node.sh end-to-end offline verification", () => {
	it("bootstraps private Node.js (SHASUMS256 verified), verifies Ed25519 manifest + tarball, installs wrapper, and rejects downgrades", async () => {
		const platformKey = `${process.platform}-${process.arch}`;
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

		const nodeDist = makeFakePrivateNodeTarball("22.19.0", platformKey);
		const routes: Record<string, { status?: number; body: Buffer | string; headers?: Record<string, string> }> = {};
		const { baseUrl } = await startFixtureServer(routes);

		const artifactPath = `/releases/pika-node-0.7.0-${platformKey}.tar.gz`;
		const rel = makeSignedReleaseFixture({
			version: "0.7.0",
			buildNumber: 99,
			platformKey,
			artifactUrl: `${baseUrl}${artifactPath}`,
			privateKeyPem: privPem,
		});
		routes["/pika-node-manifest.json"] = {
			body: JSON.stringify(rel.envelope),
			headers: { "content-type": "application/json" },
		};
		routes[artifactPath] = { body: rel.tarballBytes };
		routes["/dist/v22.19.0/SHASUMS256.txt"] = { body: `${nodeDist.sha256}  ${nodeDist.fileName}\n` };
		routes[`/dist/v22.19.0/${nodeDist.fileName}`] = { body: nodeDist.tarballBytes };

		const homeDir = makeTempDir("pika-install-home-");
		const binDir = makeTempDir("pika-install-bin-");

		await execFileAsync(
			"bash",
			[
				installScript,
				"--home", homeDir,
				"--bin-dir", binDir,
				"--release-url", `${baseUrl}/pika-node-manifest.json`,
				"--node-dist-base-url", `${baseUrl}/dist`,
				"--publisher-key", pubPem,
				"--force-private-node",
			],
			{ encoding: "utf8", timeout: 30_000 },
		);

		// 1. Private Node runtime & runtime/current symlink installed cleanly.
		expect(existsSync(join(homeDir, "runtime", "node", "bin", "node"))).toBe(true);
		expect(readlinkSync(join(homeDir, "runtime", "current"))).toBe(join(homeDir, "runtime", "releases", "b99-0.7.0"));

		// 2. config.json persists buildNumber + autoUpgrade.enabled=true.
		const savedCfg = loadConfig(makePaths(homeDir));
		expect(savedCfg.buildNumber).toBe(99);
		expect(savedCfg.autoUpgrade?.enabled).toBe(true);

		// 3. Installed wrapper runs the staged release via private Node.
		const wrapper = join(binDir, "pika-node");
		const buildInfo = JSON.parse(execFileSync(wrapper, ["--build-info"], { encoding: "utf8" }).trim()) as {
			version: string;
			buildNumber: number;
		};
		expect(buildInfo).toEqual({ version: "0.7.0", buildNumber: 99 });

		// 4. Downgrade attempt (build 50 < 99) MUST fail closed and leave runtime/current untouched!
		const oldArtPath = `/releases/pika-node-0.5.0-${platformKey}.tar.gz`;
		const oldRel = makeSignedReleaseFixture({
			version: "0.5.0",
			buildNumber: 50,
			platformKey,
			artifactUrl: `${baseUrl}${oldArtPath}`,
			privateKeyPem: privPem,
		});
		routes["/pika-node-manifest-old.json"] = {
			body: JSON.stringify(oldRel.envelope),
			headers: { "content-type": "application/json" },
		};
		routes[oldArtPath] = { body: oldRel.tarballBytes };

		await expect(
			execFileAsync(
				"bash",
				[
					installScript,
					"--home", homeDir,
					"--bin-dir", binDir,
					"--release-url", `${baseUrl}/pika-node-manifest-old.json`,
					"--publisher-key", pubPem,
				],
				{ encoding: "utf8", timeout: 15_000 },
			),
		).rejects.toThrow(/downgrade/i);
		expect(readlinkSync(join(homeDir, "runtime", "current"))).toBe(join(homeDir, "runtime", "releases", "b99-0.7.0"));
	}, 30_000);
});
