#!/usr/bin/env node
/**
 * Signed release packager for `pika-node` (RFC-004 §3.1.3).
 *
 * Builds a platform tarball containing `pika-node`, `@pika/protocol`,
 * `@pika/agent-modules`, and (on macOS) `pika-rtc-helper` / `PikaRtcHelper.app`,
 * generates a monotonic `manifest.json` targeting GitHub Releases as an
 * independent release origin, and signs the exact manifest bytes with Ed25519
 * (`PIKA_NODE_SIGNING_KEY_PEM`).
 */

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

function printUsage() {
	process.stdout.write(`Usage: node scripts/release-node.mjs [options]

Options:
  --version <semver>          Release version (default: packages/pika-node/package.json version)
  --build-number <int>        Strictly increasing positive integer buildNumber
                              (default: BUILD_NUMBER from packages/pika-node/src/paths.ts)
  --sync-staged-build-number  Allow --build-number to differ from source paths.ts by stamping the
                              staged tarball's paths.ts so runtime and manifest stay identical
  --min-build-number <int>    Fail unless buildNumber > min-build-number
  --platform <os-arch>        Target platform label (default: ${process.platform}-${process.arch})
  --repo <owner/name>         GitHub repository (default: $GITHUB_REPOSITORY or minhuw/pika)
  --tag <tag>                 Release tag (default: v<version>)
  --release-base-url <url>    Independent release origin base URL
                              (default: https://github.com/<repo>/releases/download/<tag>)
  --out-dir <dir>             Output directory (default: dist/node-release)
  --rtc-helper-bin <path>     Path to compiled pika-rtc-helper binary to bundle
  --rtc-helper-app <path>     Path to PikaRtcHelper.app bundle to include on macOS
  --require-rtc-helper        Fail if neither rtc-helper binary nor app is present on macOS
  --signing-key-file <path>   Path to Ed25519 PKCS#8 PEM private key (overrides PIKA_NODE_SIGNING_KEY_PEM)
  --allow-unsigned            Skip Ed25519 signing (for unsigned build stages before central release signing)
  --merge-manifests <dir>     Merge platform manifest-*.json files in <dir> into unified signed manifest.json
  --verify <dir>              Verify manifest.json + pika-node-manifest.json + tarball sha256 + clean-env boot in <dir>
  --verify-embedded-key       Fail unless signing public key matches EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM in upgrade.ts
  --skip-boot-verify          Skip live clean-environment daemon socket boot verification (cross-platform/dry-run only)
  --generate-keypair          Generate a fresh Ed25519 PKCS#8 private PEM and SPKI public PEM and exit
  -h, --help                  Show this help text

Environment:
  PIKA_NODE_SIGNING_KEY_PEM         Ed25519 PKCS#8 PEM private key (literal \\n escapes supported)
  PIKA_NODE_SIGNING_KEY_PEM_BASE64  Base64-encoded Ed25519 PKCS#8 PEM private key
  PIKA_NODE_BUILD_NUMBER            Monotonic positive integer build number
  GITHUB_RUN_NUMBER                 Fallback build number in GitHub Actions
  GITHUB_REPOSITORY                 GitHub owner/repo for release artifact URLs
`);
}

function fail(message) {
	process.stderr.write(`release-node: ${message}\n`);
	process.exit(1);
}

function parseArgs(argv) {
	const opts = {
		allowUnsigned: false,
		requireRtcHelper: false,
		generateKeypair: false,
		syncStagedBuildNumber: false,
		verifyEmbeddedKey: false,
		skipBootVerify: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = () => {
			if (i + 1 >= argv.length) {
				fail(`missing value for ${arg}`);
			}
			i += 1;
			return argv[i];
		};
		switch (arg) {
			case "--version":
				opts.version = next();
				break;
			case "--build-number":
				opts.buildNumber = next();
				break;
			case "--sync-staged-build-number":
				opts.syncStagedBuildNumber = true;
				break;
			case "--min-build-number":
				opts.minBuildNumber = next();
				break;
			case "--platform":
				opts.platform = next();
				break;
			case "--repo":
				opts.repo = next();
				break;
			case "--tag":
				opts.tag = next();
				break;
			case "--release-base-url":
				opts.releaseBaseUrl = next();
				break;
			case "--out-dir":
				opts.outDir = next();
				break;
			case "--rtc-helper-bin":
				opts.rtcHelperBin = next();
				break;
			case "--rtc-helper-app":
				opts.rtcHelperApp = next();
				break;
			case "--require-rtc-helper":
				opts.requireRtcHelper = true;
				break;
			case "--signing-key-file":
				opts.signingKeyFile = next();
				break;
			case "--allow-unsigned":
				opts.allowUnsigned = true;
				break;
			case "--merge-manifests":
				opts.mergeManifests = next();
				break;
			case "--verify":
				opts.verifyDir = next();
				break;
			case "--verify-embedded-key":
				opts.verifyEmbeddedKey = true;
				break;
			case "--skip-boot-verify":
				opts.skipBootVerify = true;
				break;
			case "--generate-keypair":
				opts.generateKeypair = true;
				break;
			case "-h":
			case "--help":
				printUsage();
				process.exit(0);
				break;
			default:
				fail(`unknown option: ${arg}`);
		}
	}
	return opts;
}

function parsePositiveInt(raw, label) {
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		fail(`${label} must be a positive integer (got: ${raw})`);
	}
	return value;
}

function readNodeSourceVersionAndBuild() {
	const pathsFile = path.join(repoRoot, "packages/pika-node/src/paths.ts");
	const source = fs.readFileSync(pathsFile, "utf8");
	const versionMatch = source.match(/export\s+const\s+VERSION\s*=\s*"([^"]+)"/);
	const buildMatch = source.match(/export\s+const\s+BUILD_NUMBER\s*=\s*(\d+)/);
	if (!versionMatch || !buildMatch) {
		fail(`could not parse VERSION / BUILD_NUMBER from ${pathsFile}`);
	}
	return {
		version: versionMatch[1].trim(),
		buildNumber: parsePositiveInt(buildMatch[1], `${pathsFile} BUILD_NUMBER`),
	};
}

function readNodePackageVersion() {
	const pkgPath = path.join(repoRoot, "packages/pika-node/package.json");
	const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
	if (typeof pkg.version !== "string" || pkg.version.trim() === "") {
		fail(`invalid version in ${pkgPath}`);
	}
	return pkg.version.trim();
}

function loadSigningKey(opts) {
	let pem = "";
	if (opts.signingKeyFile) {
		pem = fs.readFileSync(opts.signingKeyFile, "utf8");
	} else if (process.env.PIKA_NODE_SIGNING_KEY_PEM) {
		pem = process.env.PIKA_NODE_SIGNING_KEY_PEM.replace(/\\n/g, "\n");
	} else if (process.env.PIKA_NODE_SIGNING_KEY_PEM_BASE64) {
		pem = Buffer.from(process.env.PIKA_NODE_SIGNING_KEY_PEM_BASE64.replace(/\s+/g, ""), "base64").toString("utf8");
	}
	pem = pem.trim();
	if (!pem) {
		return null;
	}
	try {
		const privateKey = crypto.createPrivateKey(pem);
		if (privateKey.asymmetricKeyType !== "ed25519") {
			fail(`signing key must be Ed25519 (got: ${privateKey.asymmetricKeyType ?? "unknown"})`);
		}
		const publicKey = crypto.createPublicKey(privateKey);
		return { privateKey, publicKey };
	} catch (err) {
		fail(`failed to parse Ed25519 signing key: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function parseExpectedLspLockfilesFromCatalog(catalogSource) {
	const entries = [];
	const re =
		/lockfileDirName:\s*"([^"]+)"[\s\S]*?lockfileDigests:\s*\{\s*packageJsonSha256:\s*"([0-9a-f]{64})"\s*,\s*packageLockJsonSha256:\s*"([0-9a-f]{64})"/g;
	let match;
	while ((match = re.exec(catalogSource)) !== null) {
		entries.push({
			dirName: match[1],
			packageJsonSha256: match[2],
			packageLockJsonSha256: match[3],
		});
	}
	return entries;
}

/**
 * Unconditionally verifies every bundled LSP lockfile (`package.json` + `package-lock.json`)
 * inside a release tarball against the SHA-256 digests pinned in `lsp-catalog.ts`.
 */
function verifyTarballBundledLspLockfiles(tarballPath) {
	const listOut = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	const entries = listOut
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
	const catalogMember = entries.find((e) => e.endsWith("/packages/pika-node/src/lsp-catalog.ts"));
	if (!catalogMember) {
		fail(`tarball ${tarballPath} is missing packages/pika-node/src/lsp-catalog.ts`);
	}
	const rootPrefix = catalogMember.slice(0, catalogMember.length - "/packages/pika-node/src/lsp-catalog.ts".length);
	const catalogSource = execFileSync("tar", ["-xOzf", tarballPath, catalogMember], {
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	const expected = parseExpectedLspLockfilesFromCatalog(catalogSource);
	if (expected.length === 0) {
		fail(`tarball ${tarballPath} has no lockfileDigests declared in ${catalogMember}`);
	}
	for (const spec of expected) {
		const pkgMember = `${rootPrefix}/packages/pika-node/src/lsp-lockfiles/${spec.dirName}/package.json`;
		const lockMember = `${rootPrefix}/packages/pika-node/src/lsp-lockfiles/${spec.dirName}/package-lock.json`;
		if (!entries.includes(pkgMember) || !entries.includes(lockMember)) {
			fail(`tarball ${tarballPath} is missing bundled LSP lockfile(s) for ${spec.dirName}`);
		}
		const pkgBuf = execFileSync("tar", ["-xOzf", tarballPath, pkgMember], { maxBuffer: 16 * 1024 * 1024 });
		const lockBuf = execFileSync("tar", ["-xOzf", tarballPath, lockMember], { maxBuffer: 16 * 1024 * 1024 });
		const pkgSha = crypto.createHash("sha256").update(pkgBuf).digest("hex");
		const lockSha = crypto.createHash("sha256").update(lockBuf).digest("hex");
		if (pkgSha !== spec.packageJsonSha256) {
			fail(`tarball ${tarballPath}: ${pkgMember} sha256 mismatch (${pkgSha} !== ${spec.packageJsonSha256})`);
		}
		if (lockSha !== spec.packageLockJsonSha256) {
			fail(`tarball ${tarballPath}: ${lockMember} sha256 mismatch (${lockSha} !== ${spec.packageLockJsonSha256})`);
		}
	}
}

function sha256File(filePath) {
	const hash = crypto.createHash("sha256");
	hash.update(fs.readFileSync(filePath));
	return hash.digest("hex");
}

function signManifest(manifestPath, keyPair) {
	const manifestBytes = fs.readFileSync(manifestPath);
	const signature = crypto.sign(null, manifestBytes, keyPair.privateKey);
	const verified = crypto.verify(null, manifestBytes, keyPair.publicKey, signature);
	if (!verified) {
		fail("internal error: generated Ed25519 signature failed self-verification");
	}
	const sigPath = `${manifestPath}.sig`;
	fs.writeFileSync(sigPath, `${signature.toString("base64")}\n`, "utf8");

	const pubPem = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
	const pubPath = path.join(path.dirname(manifestPath), "manifest.pub.pem");
	fs.writeFileSync(pubPath, pubPem, "utf8");
	return { sigPath, pubPath, signatureBase64: signature.toString("base64") };
}

const PRUNE_DIR_NAMES = new Set(["test", "tests", "__tests__", ".vitest", "coverage", "docs", "example", "examples"]);

function removeMatchingEntries(rootDir, predicate) {
	if (!fs.existsSync(rootDir)) return;
	for (const entry of fs.readdirSync(rootDir)) {
		const full = path.join(rootDir, entry);
		let st;
		try {
			st = fs.lstatSync(full);
		} catch {
			continue;
		}
		if (predicate(entry, full, st)) {
			fs.rmSync(full, { recursive: true, force: true });
			continue;
		}
		if (st.isDirectory()) {
			removeMatchingEntries(full, predicate);
		}
	}
}

/**
 * Writes symlink-free `.mjs` re-export shims under `node_modules/@pika/<pkg>` mirroring every
 * subpath in the staged workspace package's `package.json` `exports` map so Node 22.19+ native
 * TypeScript stripping resolves `.ts` sources placed under `packages/<dir>/` in any clean directory.
 */
function writeWorkspacePackageShim({ pkgName, stagedPkgDir, shimDir, relativePackagesDir }) {
	const rawPkg = JSON.parse(fs.readFileSync(path.join(stagedPkgDir, "package.json"), "utf8"));
	const rawExports =
		typeof rawPkg.exports === "string"
			? { ".": rawPkg.exports }
			: rawPkg.exports && typeof rawPkg.exports === "object"
				? rawPkg.exports
				: { ".": "./src/index.ts" };
	const shimExports = {};
	fs.mkdirSync(shimDir, { recursive: true });

	for (const [subpath, targetSpec] of Object.entries(rawExports)) {
		const target =
			typeof targetSpec === "string"
				? targetSpec
				: targetSpec && typeof targetSpec === "object"
					? (targetSpec.import ?? targetSpec.default)
					: null;
		if (typeof target !== "string" || target.length === 0) continue;

		const cleanSubpath = subpath === "." ? "index" : subpath.replace(/^\.\//, "");
		const shimRelPath = `./${cleanSubpath}.mjs`;
		const shimAbsPath = path.join(shimDir, `${cleanSubpath}.mjs`);
		const depth = cleanSubpath.split("/").length - 1;
		const up = "../".repeat(3 + depth);
		const normalizedTarget = target.replace(/^\.\//, "");

		fs.mkdirSync(path.dirname(shimAbsPath), { recursive: true });
		fs.writeFileSync(shimAbsPath, `export * from "${up}packages/${relativePackagesDir}/${normalizedTarget}";\n`, "utf8");
		shimExports[subpath] = shimRelPath;
	}

	fs.writeFileSync(
		path.join(shimDir, "package.json"),
		`${JSON.stringify(
			{
				name: pkgName,
				version: typeof rawPkg.version === "string" ? rawPkg.version : "0.8.0",
				private: true,
				type: "module",
				exports: shimExports,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
}

function pruneStagedRuntime(stageDir, platform) {
	const [targetOs = process.platform, targetArch = process.arch] = platform.split("-");
	const targetKey = `${targetOs}-${targetArch}`;
	const nodeModulesDir = path.join(stageDir, "node_modules");

	fs.rmSync(path.join(nodeModulesDir, ".bin"), { recursive: true, force: true });
	fs.rmSync(path.join(nodeModulesDir, "node-pty", "third_party", "conpty"), { recursive: true, force: true });
	fs.rmSync(path.join(nodeModulesDir, "@earendil-works", "pi-coding-agent", "examples"), { recursive: true, force: true });

	const ptyPrebuildsDir = path.join(nodeModulesDir, "node-pty", "prebuilds");
	if (fs.existsSync(ptyPrebuildsDir)) {
		for (const entry of fs.readdirSync(ptyPrebuildsDir)) {
			const entryPath = path.join(ptyPrebuildsDir, entry);
			if (entry !== targetKey) {
				fs.rmSync(entryPath, { recursive: true, force: true });
				continue;
			}
			const helperPath = path.join(entryPath, "spawn-helper");
			if (fs.existsSync(helperPath)) {
				fs.chmodSync(helperPath, 0o755);
			}
		}
	}

	const piTuiNativeDir = path.join(nodeModulesDir, "@earendil-works", "pi-tui", "native");
	if (fs.existsSync(piTuiNativeDir)) {
		for (const osEntry of fs.readdirSync(piTuiNativeDir)) {
			if (osEntry !== targetOs) {
				fs.rmSync(path.join(piTuiNativeDir, osEntry), { recursive: true, force: true });
			}
		}
		const osPrebuilds = path.join(piTuiNativeDir, targetOs, "prebuilds");
		if (fs.existsSync(osPrebuilds)) {
			for (const entry of fs.readdirSync(osPrebuilds)) {
				if (entry !== targetKey) {
					fs.rmSync(path.join(osPrebuilds, entry), { recursive: true, force: true });
				}
			}
		}
	}

	const agentDesktopBinDir = path.join(nodeModulesDir, "agent-desktop", "bin");
	if (fs.existsSync(agentDesktopBinDir)) {
		for (const entry of fs.readdirSync(agentDesktopBinDir)) {
			const m = /-((?:darwin|linux|win32)-(?:arm64|x64))(?:\.exe)?(?:\.sha256)?$/.exec(entry);
			if (m?.[1] && m[1] !== targetKey) {
				fs.rmSync(path.join(agentDesktopBinDir, entry), { recursive: true, force: true });
			}
		}
	}

	removeMatchingEntries(stageDir, (entry, _full, st) => {
		if (entry === ".DS_Store" || entry === ".node-path" || entry === ".node-path.tmp") return true;
		if (st.isDirectory() && PRUNE_DIR_NAMES.has(entry)) return true;
		if (st.isFile() && (entry.endsWith(".map") || entry.endsWith(".test.ts") || entry.endsWith(".test.mjs"))) return true;
		return false;
	});

	// Eliminate leftover symlinks inside node_modules so extracted archives are 100% portable.
	removeMatchingEntries(nodeModulesDir, (_entry, _full, st) => st.isSymbolicLink());
}

function formatExecError(err) {
	const base = err instanceof Error ? err.message : String(err);
	const stderr = err?.stderr ? String(err.stderr).trim() : "";
	const stdout = err?.stdout ? String(err.stdout).trim() : "";
	const details = [stderr, stdout].filter(Boolean).join("\n");
	return details ? `${base}\n${details}` : base;
}

/**
 * Stages a self-contained, symlink-free runnable `pika-node` runtime into `stageDir`
 * with hoisted production `node_modules` and `.mjs` shims for `@pika/protocol` and `@pika/agent-modules`.
 */
function stageSelfContainedNodeRuntime(stageDir, platform) {
	const deployTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pika-node-deploy-"));
	try {
		const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
		const runDeploy = (extraArgs) =>
			execFileSync(
				pnpmBin,
				["--filter", "@pika/node", "--prod", "deploy", "--legacy", "--config.node-linker=hoisted", ...extraArgs, deployTmp],
				{ cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
			);
		try {
			runDeploy(["--offline"]);
		} catch {
			// A failed `--offline` deploy can leave copied workspace files in `deployTmp`
			// (for example on a cold CI runner missing metadata cache); reset `deployTmp`
			// before retrying online so pnpm does not fail with ERR_PNPM_DEPLOY_DIR_NOT_EMPTY.
			fs.rmSync(deployTmp, { recursive: true, force: true });
			fs.mkdirSync(deployTmp, { recursive: true });
			try {
				runDeploy(["--prefer-offline"]);
			} catch (retryErr) {
				throw new Error(formatExecError(retryErr));
			}
		}

		const packagesDir = path.join(stageDir, "packages");
		const stagedNodePkgDir = path.join(packagesDir, "pika-node");
		const stagedProtocolDir = path.join(packagesDir, "protocol");
		const stagedAgentModulesDir = path.join(packagesDir, "agent-modules");
		fs.mkdirSync(stagedNodePkgDir, { recursive: true });

		const targetNodeModules = path.join(stageDir, "node_modules");
		fs.cpSync(path.join(deployTmp, "node_modules"), targetNodeModules, { recursive: true });

		const deployedProtocol = path.join(targetNodeModules, "@pika", "protocol");
		const deployedAgentModules = path.join(targetNodeModules, "@pika", "agent-modules");
		if (fs.existsSync(deployedProtocol)) {
			fs.renameSync(deployedProtocol, stagedProtocolDir);
		} else {
			fs.cpSync(path.join(repoRoot, "packages", "protocol"), stagedProtocolDir, { recursive: true });
		}
		if (fs.existsSync(deployedAgentModules)) {
			fs.renameSync(deployedAgentModules, stagedAgentModulesDir);
		} else {
			fs.cpSync(path.join(repoRoot, "packages", "agent-modules"), stagedAgentModulesDir, { recursive: true });
		}

		for (const item of ["package.json", "bin", "src", "scripts"]) {
			const srcItem = path.join(deployTmp, item);
			if (fs.existsSync(srcItem)) {
				fs.cpSync(srcItem, path.join(stagedNodePkgDir, item), { recursive: true });
			}
		}
		const launcherBin = path.join(stagedNodePkgDir, "bin", "pika-node");
		if (fs.existsSync(launcherBin)) {
			fs.chmodSync(launcherBin, 0o755);
		}
		const supervisorScript = path.join(stagedNodePkgDir, "src", "upgrade-supervisor.mjs");
		if (fs.existsSync(supervisorScript)) {
			fs.chmodSync(supervisorScript, 0o755);
		}

		writeWorkspacePackageShim({
			pkgName: "@pika/protocol",
			stagedPkgDir: stagedProtocolDir,
			shimDir: path.join(targetNodeModules, "@pika", "protocol"),
			relativePackagesDir: "protocol",
		});
		writeWorkspacePackageShim({
			pkgName: "@pika/agent-modules",
			stagedPkgDir: stagedAgentModulesDir,
			shimDir: path.join(targetNodeModules, "@pika", "agent-modules"),
			relativePackagesDir: "agent-modules",
		});

		pruneStagedRuntime(stageDir, platform);
	} finally {
		fs.rmSync(deployTmp, { recursive: true, force: true });
	}
}

function readEmbeddedPublisherPublicKey() {
	const upgradeSource = fs.readFileSync(path.join(repoRoot, "packages/pika-node/src/upgrade.ts"), "utf8");
	const m = /export\s+const\s+EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM\s*=\s*`([^`]+)`/.exec(upgradeSource);
	if (!m?.[1]) {
		fail("could not parse EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM from packages/pika-node/src/upgrade.ts");
	}
	return m[1].trim();
}

function probeSocketWelcome(socketPath, timeoutMs = 1_500) {
	return new Promise((resolve) => {
		if (!fs.existsSync(socketPath)) {
			resolve({ reachable: false });
			return;
		}
		let settled = false;
		let buffer = "";
		const sock = net.connect(socketPath);
		const finish = (res) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			sock.destroy();
			resolve(res);
		};
		const timer = setTimeout(() => finish({ reachable: false }), timeoutMs);
		timer.unref();
		sock.setEncoding("utf8");
		sock.once("error", () => finish({ reachable: false }));
		sock.once("close", () => finish({ reachable: false }));
		sock.once("connect", () => {
			sock.write(`${JSON.stringify({ type: "hello", role: "client", version: "release-verify", protocolVersion: 1 })}\n`);
		});
		sock.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const nl = buffer.indexOf("\n");
				if (nl < 0) break;
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				try {
					const msg = JSON.parse(line);
					if (msg?.type === "welcome") {
						finish({ reachable: true, version: msg.version, buildNumber: msg.buildNumber });
						return;
					}
				} catch {
					// Ignore non-JSON lines.
				}
			}
		});
	});
}

/**
 * Unpacks `tarballPath` into a clean temporary directory outside the repository, boots the
 * candidate daemon (`cli.ts run`) in an isolated `PIKA_NODE_HOME`, and verifies that `daemon.sock`
 * answers with exact `{ version, buildNumber }`.
 */
async function verifyCleanEnvDaemonBoot(tarballPath, expectedVersion, expectedBuildNumber) {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pika-node-boot-verify-"));
	const unpackDir = path.join(tmpRoot, "unpacked");
	const nodeHome = path.join(tmpRoot, "home");
	fs.mkdirSync(unpackDir, { recursive: true });
	fs.mkdirSync(nodeHome, { recursive: true, mode: 0o700 });

	let child = null;
	try {
		execFileSync("tar", ["-xzf", tarballPath, "-C", unpackDir]);
		const topEntries = fs.readdirSync(unpackDir).filter((n) => n !== "." && n !== "..");
		const rootDir =
			topEntries.length === 1 && fs.lstatSync(path.join(unpackDir, topEntries[0])).isDirectory()
				? path.join(unpackDir, topEntries[0])
				: unpackDir;
		const cliPath = path.join(rootDir, "packages", "pika-node", "src", "cli.ts");
		if (!fs.existsSync(cliPath)) {
			fail(`clean-env boot verify: missing ${cliPath}`);
		}

		let stderr = "";
		let exited = null;
		child = spawn(process.execPath, [cliPath, "run"], {
			cwd: os.tmpdir(),
			env: { ...process.env, PIKA_NODE_HOME: nodeHome },
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.once("exit", (code, signal) => {
			exited = { code, signal };
		});

		const socketPath = path.join(nodeHome, "run", "daemon.sock");
		const deadline = Date.now() + 15_000;
		let welcome = null;
		while (Date.now() < deadline) {
			if (exited) {
				fail(
					`clean-env boot verify FAILED for ${path.basename(tarballPath)}: daemon exited early (code=${exited.code}, signal=${exited.signal}):\n${stderr.slice(-2000)}`,
				);
			}
			const probe = await probeSocketWelcome(socketPath, 500);
			if (probe.reachable) {
				welcome = probe;
				break;
			}
			await new Promise((r) => setTimeout(r, 100));
		}

		if (!welcome) {
			fail(`clean-env boot verify FAILED for ${path.basename(tarballPath)}: daemon did not answer on ${socketPath}:\n${stderr.slice(-2000)}`);
		}
		if (welcome.version !== expectedVersion || welcome.buildNumber !== expectedBuildNumber) {
			fail(
				`clean-env boot verify FAILED for ${path.basename(tarballPath)}: socket reported v${welcome.version} build ${welcome.buildNumber}, expected exact v${expectedVersion} build ${expectedBuildNumber}`,
			);
		}
	} finally {
		if (child && child.exitCode === null) {
			try {
				child.kill("SIGTERM");
			} catch {
				// Ignore.
			}
			await new Promise((resolve) => {
				const t = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						// Ignore.
					}
					resolve();
				}, 5_000);
				t.unref();
				child.once("exit", () => {
					clearTimeout(t);
					resolve();
				});
			});
		}
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}

function writeSignedEnvelope(manifestPath, signatureBase64, outPath) {
	const manifestJson = fs.readFileSync(manifestPath, "utf8");
	const envelope = {
		manifestJson,
		signature: signatureBase64,
	};
	fs.writeFileSync(outPath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
	return outPath;
}

async function verifyTarballContract(tarballPath, expectedVersion, expectedBuildNumber, { platform, verifyBoot = false } = {}) {
	const listing = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	for (const entry of listing) {
		if (entry.startsWith("/") || entry.split("/").includes("..")) {
			fail(`unsafe path entry in tarball ${tarballPath}: ${entry}`);
		}
	}
	const hasCli = listing.some((e) => e.endsWith("/packages/pika-node/src/cli.ts") || e === "packages/pika-node/src/cli.ts");
	if (!hasCli) {
		fail(`tarball ${tarballPath} is missing runnable entry packages/pika-node/src/cli.ts`);
	}
	const hasProtocolShim = listing.some(
		(e) => e.endsWith("/node_modules/@pika/protocol/package.json") || e === "node_modules/@pika/protocol/package.json",
	);
	if (!hasProtocolShim) {
		fail(`tarball ${tarballPath} is missing self-contained node_modules/@pika/protocol shim`);
	}
	const hasSupervisor = listing.some(
		(e) => e.endsWith("/packages/pika-node/src/upgrade-supervisor.mjs") || e === "packages/pika-node/src/upgrade-supervisor.mjs",
	);
	if (!hasSupervisor) {
		fail(`tarball ${tarballPath} is missing independent upgrade supervisor packages/pika-node/src/upgrade-supervisor.mjs`);
	}
	const metaEntry = listing.find((e) => e.endsWith("/release-metadata.json") || e === "release-metadata.json");
	if (!metaEntry) {
		fail(`tarball ${tarballPath} is missing release-metadata.json`);
	}
	const metaRaw = execFileSync("tar", ["-xOzf", tarballPath, metaEntry], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	const meta = JSON.parse(metaRaw);
	if (meta.version !== expectedVersion || meta.buildNumber !== expectedBuildNumber) {
		fail(
			`tarball metadata mismatch in ${tarballPath}: expected v${expectedVersion} build ${expectedBuildNumber}, got v${meta.version} build ${meta.buildNumber}`,
		);
	}
	const pathsEntry = listing.find((e) => e.endsWith("/packages/pika-node/src/paths.ts") || e === "packages/pika-node/src/paths.ts");
	if (!pathsEntry) {
		fail(`tarball ${tarballPath} is missing packages/pika-node/src/paths.ts`);
	}
	const pathsSource = execFileSync("tar", ["-xOzf", tarballPath, pathsEntry], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	const vMatch = pathsSource.match(/export\s+const\s+VERSION\s*=\s*"([^"]+)"/);
	const bMatch = pathsSource.match(/export\s+const\s+BUILD_NUMBER\s*=\s*(\d+)/);
	if (!vMatch || !bMatch || vMatch[1] !== expectedVersion || Number(bMatch[1]) !== expectedBuildNumber) {
		fail(
			`staged paths.ts mismatch in ${tarballPath}: expected VERSION="${expectedVersion}" BUILD_NUMBER=${expectedBuildNumber}`,
		);
	}

	const hostPlatform = `${process.platform}-${process.arch}`;
	if (verifyBoot && (!platform || platform === hostPlatform)) {
		await verifyCleanEnvDaemonBoot(tarballPath, expectedVersion, expectedBuildNumber);
	}
}

async function verifyReleaseDir(dir, opts) {
	const manifestPath = path.join(dir, "manifest.json");
	const sigPath = path.join(dir, "manifest.json.sig");
	const envelopePath = path.join(dir, "pika-node-manifest.json");
	const pubPath = path.join(dir, "manifest.pub.pem");
	if (!fs.existsSync(manifestPath)) fail(`missing ${manifestPath}`);
	if (!fs.existsSync(sigPath)) fail(`missing ${sigPath}`);
	if (!fs.existsSync(envelopePath)) fail(`missing ${envelopePath} (default pika-node updater manifest)`);

	const manifestBytes = fs.readFileSync(manifestPath);
	const manifest = JSON.parse(manifestBytes.toString("utf8"));
	if (manifest.schemaVersion !== 1) fail(`unsupported schemaVersion: ${manifest.schemaVersion}`);
	parsePositiveInt(manifest.buildNumber, "manifest.buildNumber");
	if (typeof manifest.version !== "string" || !manifest.version) fail("manifest.version missing");

	let publicKey;
	if (fs.existsSync(pubPath)) {
		publicKey = crypto.createPublicKey(fs.readFileSync(pubPath, "utf8"));
	} else {
		const loaded = loadSigningKey(opts);
		if (!loaded) fail(`missing ${pubPath} and no signing key provided for verification`);
		publicKey = loaded.publicKey;
	}

	if (opts.verifyEmbeddedKey) {
		const embeddedKey = crypto.createPublicKey(readEmbeddedPublisherPublicKey());
		const actualDer = publicKey.export({ type: "spki", format: "der" });
		const embeddedDer = embeddedKey.export({ type: "spki", format: "der" });
		if (!actualDer.equals(embeddedDer)) {
			fail("signing public key does NOT match EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM in packages/pika-node/src/upgrade.ts");
		}
	}

	const sigBytes = Buffer.from(fs.readFileSync(sigPath, "utf8").trim(), "base64");
	const ok = crypto.verify(null, manifestBytes, publicKey, sigBytes);
	if (!ok) {
		fail(`Ed25519 signature verification FAILED for ${manifestPath}`);
	}

	// Verify single-file signed envelope consumed by `pika-node` default updater channel (`pika-node-manifest.json`).
	const envelope = JSON.parse(fs.readFileSync(envelopePath, "utf8"));
	if (typeof envelope.manifestJson !== "string" || typeof envelope.signature !== "string" || !envelope.signature.trim()) {
		fail(`${envelopePath} must contain string manifestJson and non-empty signature`);
	}
	if (envelope.manifestJson !== manifestBytes.toString("utf8")) {
		fail(`${envelopePath} manifestJson does not match ${manifestPath}`);
	}
	const envSigBytes = Buffer.from(envelope.signature.trim(), "base64");
	if (!crypto.verify(null, Buffer.from(envelope.manifestJson, "utf8"), publicKey, envSigBytes)) {
		fail(`Ed25519 signature verification FAILED for ${envelopePath}`);
	}

	const artifactEntries = manifest.artifacts ? Object.values(manifest.artifacts) : [];
	if (artifactEntries.length === 0 && manifest.artifact && manifest.sha256) {
		artifactEntries.push(manifest);
	}
	for (const entry of artifactEntries) {
		const tarballPath = path.join(dir, entry.artifact);
		if (!fs.existsSync(tarballPath)) {
			fail(`missing artifact tarball referenced by manifest: ${tarballPath}`);
		}
		const actualHash = sha256File(tarballPath);
		if (actualHash !== entry.sha256) {
			fail(`sha256 mismatch for ${entry.artifact}: expected ${entry.sha256}, got ${actualHash}`);
		}
		await verifyTarballContract(tarballPath, manifest.version, manifest.buildNumber, {
			platform: entry.platform,
			verifyBoot: !opts.skipBootVerify,
		});
	}
	process.stdout.write(
		`release-node: verified ${manifestPath} + ${envelopePath} (v${manifest.version}, build ${manifest.buildNumber}, ${artifactEntries.length} artifact(s), Ed25519 + tarball${opts.skipBootVerify ? "" : " + clean-env boot"} OK)\n`,
	);
}

async function mergeManifests(dir, opts) {
	const entries = fs
		.readdirSync(dir)
		.filter((name) => /^manifest-.+\.json$/.test(name))
		.sort();
	if (entries.length === 0) {
		fail(`no platform manifest-*.json files found in ${dir}`);
	}

	const artifacts = {};
	let version = null;
	let buildNumber = null;
	let tag = null;
	for (const name of entries) {
		const data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
		if (version === null) {
			version = data.version;
			buildNumber = parsePositiveInt(data.buildNumber, `${name}.buildNumber`);
			tag = data.tag;
		} else {
			if (data.version !== version) {
				fail(`version mismatch in ${name}: expected ${version}, got ${data.version}`);
			}
			if (data.buildNumber !== buildNumber) {
				fail(`buildNumber mismatch in ${name}: expected ${buildNumber}, got ${data.buildNumber}`);
			}
		}
		if (typeof data.platform !== "string" || !data.platform) {
			fail(`missing platform in ${name}`);
		}
		if (typeof data.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.sha256)) {
			fail(`invalid sha256 in ${name}`);
		}
		artifacts[data.platform] = {
			platform: data.platform,
			artifact: data.artifact,
			url: data.url,
			sha256: data.sha256,
			size: data.size,
			includesRtcHelper: Boolean(data.includesRtcHelper),
		};
	}

	if (opts.minBuildNumber !== undefined) {
		const minBuild = parsePositiveInt(opts.minBuildNumber, "--min-build-number");
		if (buildNumber <= minBuild) {
			fail(`buildNumber (${buildNumber}) must be strictly greater than --min-build-number (${minBuild})`);
		}
	}

	const platforms = Object.keys(artifacts).sort();
	const primary = artifacts[platforms[0]];
	const unified = {
		schemaVersion: 1,
		version,
		buildNumber,
		tag,
		publishedAt: new Date().toISOString(),
		platform: platforms.length === 1 ? primary.platform : "multi",
		sha256: primary.sha256,
		url: primary.url,
		artifacts,
	};

	const manifestPath = path.join(dir, "manifest.json");
	const envelopePath = path.join(dir, "pika-node-manifest.json");
	fs.writeFileSync(manifestPath, `${JSON.stringify(unified, null, 2)}\n`, "utf8");

	// Unconditionally verify every platform tarball's bundled LSP lockfiles strictly BEFORE signing!
	for (const p of platforms) {
		const tarballPath = path.join(dir, artifacts[p].artifact);
		if (!fs.existsSync(tarballPath)) {
			fail(`mergeManifests: missing platform tarball ${tarballPath}`);
		}
		verifyTarballBundledLspLockfiles(tarballPath);
	}

	const keyPair = loadSigningKey(opts);
	if (!keyPair && !opts.allowUnsigned) {
		fail("missing Ed25519 signing key (set PIKA_NODE_SIGNING_KEY_PEM or pass --signing-key-file / --allow-unsigned)");
	}
	if (keyPair) {
		const signed = signManifest(manifestPath, keyPair);
		writeSignedEnvelope(manifestPath, signed.signatureBase64, envelopePath);
		for (const name of entries) {
			signManifest(path.join(dir, name), keyPair);
		}
	}

	const checksumLines = platforms.map((p) => `${artifacts[p].sha256}  ${artifacts[p].artifact}`);
	checksumLines.push(`${sha256File(manifestPath)}  manifest.json`);
	if (fs.existsSync(envelopePath)) {
		checksumLines.push(`${sha256File(envelopePath)}  pika-node-manifest.json`);
	}
	fs.writeFileSync(path.join(dir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");

	if (keyPair) {
		await verifyReleaseDir(dir, opts);
	}
	process.stdout.write(`release-node: merged ${platforms.length} platform manifest(s) into ${manifestPath}\n`);
}

async function buildPlatformRelease(opts) {
	const pkgVersion = readNodePackageVersion();
	const sourceInfo = readNodeSourceVersionAndBuild();
	const version = opts.version ?? pkgVersion;
	if (!opts.syncStagedBuildNumber && version !== sourceInfo.version) {
		fail(
			`version mismatch: requested ${version}, but packages/pika-node/src/paths.ts declares VERSION="${sourceInfo.version}" (pass --sync-staged-build-number only for preview/test builds)`,
		);
	}
	const buildNumber =
		opts.buildNumber !== undefined
			? parsePositiveInt(opts.buildNumber, "--build-number")
			: process.env.PIKA_NODE_BUILD_NUMBER
				? parsePositiveInt(process.env.PIKA_NODE_BUILD_NUMBER, "PIKA_NODE_BUILD_NUMBER")
				: sourceInfo.buildNumber;
	if (!opts.syncStagedBuildNumber && buildNumber !== sourceInfo.buildNumber) {
		fail(
			`BUILD_NUMBER mismatch: requested ${buildNumber}, but packages/pika-node/src/paths.ts declares BUILD_NUMBER=${sourceInfo.buildNumber} (allocate a single BUILD_NUMBER in source, or pass --sync-staged-build-number for preview/test builds)`,
		);
	}
	if (opts.minBuildNumber !== undefined) {
		const minBuild = parsePositiveInt(opts.minBuildNumber, "--min-build-number");
		if (buildNumber <= minBuild) {
			fail(`buildNumber (${buildNumber}) must be strictly greater than --min-build-number (${minBuild})`);
		}
	}

	const platform = opts.platform ?? `${process.platform}-${process.arch}`;
	const repo = opts.repo ?? process.env.GITHUB_REPOSITORY ?? "minhuw/pika";
	const tag = opts.tag ?? `v${version}`;
	const releaseBaseUrl = (opts.releaseBaseUrl ?? `https://github.com/${repo}/releases/download/${tag}`).replace(/\/+$/, "");
	const outDir = path.resolve(opts.outDir ?? path.join(repoRoot, "dist/node-release"));
	fs.mkdirSync(outDir, { recursive: true });

	const isMac = platform.startsWith("darwin-");
	const sharedRtcBin = path.join(repoRoot, "target/release/pika-rtc-helper");
	const crateRtcBin = path.join(repoRoot, "crates/pika-rtc-helper/target/release/pika-rtc-helper");
	const defaultRtcBin = fs.existsSync(sharedRtcBin) ? sharedRtcBin : crateRtcBin;
	const defaultRtcApp = path.join(repoRoot, "crates/pika-rtc-helper/dist/PikaRtcHelper.app");
	const rtcHelperBin = opts.rtcHelperBin ? path.resolve(opts.rtcHelperBin) : isMac && fs.existsSync(defaultRtcBin) ? defaultRtcBin : null;
	const rtcHelperApp = opts.rtcHelperApp ? path.resolve(opts.rtcHelperApp) : isMac && fs.existsSync(defaultRtcApp) ? defaultRtcApp : null;

	if (isMac && opts.requireRtcHelper && !rtcHelperBin && !rtcHelperApp) {
		fail("macOS release requires pika-rtc-helper (--rtc-helper-bin or --rtc-helper-app) when --require-rtc-helper is set");
	}

	const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), "pika-node-release-"));
	const rootFolderName = `pika-node-${version}-${platform}`;
	const stageDir = path.join(stageParent, rootFolderName);
	fs.mkdirSync(stageDir, { recursive: true });

	try {
		stageSelfContainedNodeRuntime(stageDir, platform);

		if (opts.syncStagedBuildNumber) {
			const stagedPathsFile = path.join(stageDir, "packages/pika-node/src/paths.ts");
			const updatedPaths = fs
				.readFileSync(stagedPathsFile, "utf8")
				.replace(/export\s+const\s+VERSION\s*=\s*"[^"]+"/, `export const VERSION = "${version}"`)
				.replace(/export\s+const\s+BUILD_NUMBER\s*=\s*\d+/, `export const BUILD_NUMBER = ${buildNumber}`);
			fs.writeFileSync(stagedPathsFile, updatedPaths, "utf8");
		}

		let includesRtcHelper = false;
		if (rtcHelperBin) {
			if (!fs.existsSync(rtcHelperBin)) {
				fail(`rtc-helper binary not found: ${rtcHelperBin}`);
			}
			const binDir = path.join(stageDir, "bin");
			fs.mkdirSync(binDir, { recursive: true });
			const dstBin = path.join(binDir, path.basename(rtcHelperBin));
			fs.copyFileSync(rtcHelperBin, dstBin);
			fs.chmodSync(dstBin, 0o755);
			includesRtcHelper = true;
		}
		if (rtcHelperApp) {
			if (!fs.existsSync(rtcHelperApp)) {
				fail(`rtc-helper app bundle not found: ${rtcHelperApp}`);
			}
			fs.cpSync(rtcHelperApp, path.join(stageDir, "PikaRtcHelper.app"), { recursive: true });
			includesRtcHelper = true;
		}

		const metadata = {
			version,
			buildNumber,
			platform,
			tag,
			builtAt: new Date().toISOString(),
			includesRtcHelper,
		};
		fs.writeFileSync(path.join(stageDir, "release-metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

		const artifactName = `${rootFolderName}.tar.gz`;
		const tarballPath = path.join(outDir, artifactName);
		execFileSync("tar", ["-czf", tarballPath, "-C", stageParent, rootFolderName], {
			env: { ...process.env, COPYFILE_DISABLE: "1" },
			stdio: "inherit",
		});

		// Unconditionally verify bundled LSP lockfile digests inside the generated tarball before signing/boot-verify.
		verifyTarballBundledLspLockfiles(tarballPath);

		const sha256 = sha256File(tarballPath);
		const size = fs.statSync(tarballPath).size;
		const url = `${releaseBaseUrl}/${artifactName}`;

		const manifest = {
			schemaVersion: 1,
			version,
			buildNumber,
			tag,
			publishedAt: metadata.builtAt,
			platform,
			artifact: artifactName,
			url,
			sha256,
			size,
			includesRtcHelper,
			artifacts: {
				[platform]: {
					platform,
					artifact: artifactName,
					url,
					sha256,
					size,
					includesRtcHelper,
				},
			},
		};

		const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
		const platformManifestPath = path.join(outDir, `manifest-${platform}.json`);
		const manifestPath = path.join(outDir, "manifest.json");
		const envelopePath = path.join(outDir, "pika-node-manifest.json");
		fs.writeFileSync(platformManifestPath, manifestJson, "utf8");
		fs.writeFileSync(manifestPath, manifestJson, "utf8");

		const keyPair = loadSigningKey(opts);
		if (!keyPair && !opts.allowUnsigned) {
			fail("missing Ed25519 signing key (set PIKA_NODE_SIGNING_KEY_PEM or pass --signing-key-file / --allow-unsigned)");
		}
		if (keyPair) {
			signManifest(platformManifestPath, keyPair);
			const signed = signManifest(manifestPath, keyPair);
			writeSignedEnvelope(manifestPath, signed.signatureBase64, envelopePath);
			await verifyReleaseDir(outDir, opts);
		} else if (!opts.skipBootVerify && platform === `${process.platform}-${process.arch}`) {
			await verifyTarballContract(tarballPath, version, buildNumber, { platform, verifyBoot: true });
		}

		const checksumPath = path.join(outDir, `SHA256SUMS-${platform}.txt`);
		fs.writeFileSync(checksumPath, `${sha256}  ${artifactName}\n`, "utf8");

		process.stdout.write(
			`release-node: built ${tarballPath} (${size} bytes, sha256=${sha256}, buildNumber=${buildNumber}, rtcHelper=${includesRtcHelper})\n`,
		);
	} finally {
		fs.rmSync(stageParent, { recursive: true, force: true });
	}
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.generateKeypair) {
		const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
		process.stdout.write("# Store private key in PIKA_NODE_SIGNING_KEY_PEM (GitHub Secret / 1Password):\n");
		process.stdout.write(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
		process.stdout.write("\n# Embed public key in pika-node upgrade verifier:\n");
		process.stdout.write(publicKey.export({ type: "spki", format: "pem" }).toString());
		return;
	}
	if (opts.verifyDir) {
		await verifyReleaseDir(path.resolve(opts.verifyDir), opts);
		return;
	}
	if (opts.mergeManifests) {
		await mergeManifests(path.resolve(opts.mergeManifests), opts);
		return;
	}
	await buildPlatformRelease(opts);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
