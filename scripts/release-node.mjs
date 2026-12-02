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

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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
                              (default: $PIKA_NODE_BUILD_NUMBER or $GITHUB_RUN_NUMBER or UTC YYYYMMDDHH)
  --min-build-number <int>    Fail unless buildNumber > min-build-number
  --platform <os-arch>        Target platform label (default: ${process.platform}-${process.arch})
  --repo <owner/name>         GitHub repository (default: $GITHUB_REPOSITORY or pika/pika)
  --tag <tag>                 Release tag (default: node-v<version>)
  --release-base-url <url>    Independent release origin base URL
                              (default: https://github.com/<repo>/releases/download/<tag>)
  --out-dir <dir>             Output directory (default: dist/node-release)
  --rtc-helper-bin <path>     Path to compiled pika-rtc-helper binary to bundle
  --rtc-helper-app <path>     Path to PikaRtcHelper.app bundle to include on macOS
  --require-rtc-helper        Fail if neither rtc-helper binary nor app is present on macOS
  --signing-key-file <path>   Path to Ed25519 PKCS#8 PEM private key (overrides PIKA_NODE_SIGNING_KEY_PEM)
  --allow-unsigned            Skip Ed25519 signing (for unsigned build stages before central release signing)
  --merge-manifests <dir>     Merge platform manifest-*.json files in <dir> into unified signed manifest.json
  --verify <dir>              Verify manifest.json + manifest.json.sig + tarball sha256 in <dir>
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

function defaultBuildNumber() {
	if (process.env.PIKA_NODE_BUILD_NUMBER) {
		return parsePositiveInt(process.env.PIKA_NODE_BUILD_NUMBER, "PIKA_NODE_BUILD_NUMBER");
	}
	if (process.env.GITHUB_RUN_NUMBER) {
		return parsePositiveInt(process.env.GITHUB_RUN_NUMBER, "GITHUB_RUN_NUMBER");
	}
	const now = new Date();
	const pad = (n) => String(n).padStart(2, "0");
	const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}`;
	return parsePositiveInt(stamp, "default buildNumber");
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

function copyFilteredTree(srcDir, dstDir) {
	const excludedNames = new Set(["node_modules", "tests", "test", "dist", "target", ".node-path", ".DS_Store", ".vitest", "coverage"]);
	fs.cpSync(srcDir, dstDir, {
		recursive: true,
		filter: (src) => {
			const base = path.basename(src);
			if (excludedNames.has(base)) return false;
			if (base.endsWith(".test.ts") || base.endsWith(".test.mjs")) return false;
			return true;
		},
	});
}

function verifyReleaseDir(dir, opts) {
	const manifestPath = path.join(dir, "manifest.json");
	const sigPath = path.join(dir, "manifest.json.sig");
	const pubPath = path.join(dir, "manifest.pub.pem");
	if (!fs.existsSync(manifestPath)) fail(`missing ${manifestPath}`);
	if (!fs.existsSync(sigPath)) fail(`missing ${sigPath}`);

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

	const sigBytes = Buffer.from(fs.readFileSync(sigPath, "utf8").trim(), "base64");
	const ok = crypto.verify(null, manifestBytes, publicKey, sigBytes);
	if (!ok) {
		fail(`Ed25519 signature verification FAILED for ${manifestPath}`);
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
	}
	process.stdout.write(
		`release-node: verified ${manifestPath} (v${manifest.version}, build ${manifest.buildNumber}, ${artifactEntries.length} artifact(s), Ed25519 OK)\n`,
	);
}

function mergeManifests(dir, opts) {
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
	fs.writeFileSync(manifestPath, `${JSON.stringify(unified, null, 2)}\n`, "utf8");

	const keyPair = loadSigningKey(opts);
	if (!keyPair && !opts.allowUnsigned) {
		fail("missing Ed25519 signing key (set PIKA_NODE_SIGNING_KEY_PEM or pass --signing-key-file / --allow-unsigned)");
	}
	if (keyPair) {
		signManifest(manifestPath, keyPair);
		for (const name of entries) {
			signManifest(path.join(dir, name), keyPair);
		}
	}

	const checksumLines = platforms.map((p) => `${artifacts[p].sha256}  ${artifacts[p].artifact}`);
	checksumLines.push(`${sha256File(manifestPath)}  manifest.json`);
	fs.writeFileSync(path.join(dir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");

	if (keyPair) {
		verifyReleaseDir(dir, opts);
	}
	process.stdout.write(`release-node: merged ${platforms.length} platform manifest(s) into ${manifestPath}\n`);
}

function buildPlatformRelease(opts) {
	const version = opts.version ?? readNodePackageVersion();
	const buildNumber = opts.buildNumber !== undefined ? parsePositiveInt(opts.buildNumber, "--build-number") : defaultBuildNumber();
	if (opts.minBuildNumber !== undefined) {
		const minBuild = parsePositiveInt(opts.minBuildNumber, "--min-build-number");
		if (buildNumber <= minBuild) {
			fail(`buildNumber (${buildNumber}) must be strictly greater than --min-build-number (${minBuild})`);
		}
	}

	const platform = opts.platform ?? `${process.platform}-${process.arch}`;
	const repo = opts.repo ?? process.env.GITHUB_REPOSITORY ?? "pika/pika";
	const tag = opts.tag ?? `node-v${version}`;
	const releaseBaseUrl = (opts.releaseBaseUrl ?? `https://github.com/${repo}/releases/download/${tag}`).replace(/\/+$/, "");
	const outDir = path.resolve(opts.outDir ?? path.join(repoRoot, "dist/node-release"));
	fs.mkdirSync(outDir, { recursive: true });

	const isMac = platform.startsWith("darwin-");
	const defaultRtcBin = path.join(repoRoot, "crates/pika-rtc-helper/target/release/pika-rtc-helper");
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
		copyFilteredTree(path.join(repoRoot, "packages/pika-node"), path.join(stageDir, "packages/pika-node"));
		copyFilteredTree(path.join(repoRoot, "packages/protocol"), path.join(stageDir, "packages/protocol"));
		copyFilteredTree(path.join(repoRoot, "packages/agent-modules"), path.join(stageDir, "packages/agent-modules"));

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
		fs.writeFileSync(platformManifestPath, manifestJson, "utf8");
		fs.writeFileSync(manifestPath, manifestJson, "utf8");

		const keyPair = loadSigningKey(opts);
		if (!keyPair && !opts.allowUnsigned) {
			fail("missing Ed25519 signing key (set PIKA_NODE_SIGNING_KEY_PEM or pass --signing-key-file / --allow-unsigned)");
		}
		if (keyPair) {
			signManifest(platformManifestPath, keyPair);
			signManifest(manifestPath, keyPair);
			verifyReleaseDir(outDir, opts);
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

function main() {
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
		verifyReleaseDir(path.resolve(opts.verifyDir), opts);
		return;
	}
	if (opts.mergeManifests) {
		mergeManifests(path.resolve(opts.mergeManifests), opts);
		return;
	}
	buildPlatformRelease(opts);
}

main();
