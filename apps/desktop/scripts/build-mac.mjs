import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installMacApp } from "./install-mac.mjs";

export const MAC_CONFIG_FILE = "electron-builder.mac.yml";
export const RTC_HELPER_BUNDLE_NAME = "PikaRtcHelper.app";
export const RTC_HELPER_BUNDLE_ID = "dev.pika.rtc-helper";
export const RTC_HELPER_EXECUTABLE_NAME = "pika-rtc-helper";
export const RTC_HELPER_STAGE_REL_DIR = join("build", "rtc-helper");
export const PIKA_NODE_STAGE_REL_DIR = join("build", "pika-node");

export const API_KEY_SOURCE_ENV_VARS = Object.freeze(["APPLE_API_KEY", "APPLE_API_KEY_CONTENT", "APPLE_API_KEY_BASE64"]);
export const API_KEY_METADATA_ENV_VARS = Object.freeze(["APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);
export const API_KEY_ENV_VARS = Object.freeze(["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]);
export const APPLE_ID_ENV_VARS = Object.freeze(["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]);
export const KEYCHAIN_PROFILE_ENV_VARS = Object.freeze(["APPLE_KEYCHAIN_PROFILE", "APPLE_KEYCHAIN"]);

const VALID_MODES = new Set(["dir", "dist"]);
const VALID_ARCHES = new Set(["arm64", "x64", "universal"]);
const BEGIN_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----";
const END_PRIVATE_KEY = "-----END PRIVATE KEY-----";
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const PIKA_NODE_PRUNE_DIR_NAMES = new Set(["tests", "test", "__tests__", ".vitest", "coverage", ".vite", ".vite-temp"]);

const DEFAULT_SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_APP_ROOT = resolve(dirname(DEFAULT_SCRIPT_PATH), "..");
const DEFAULT_REPO_ROOT = resolve(DEFAULT_APP_ROOT, "../..");

const hasEnv = (env, key) => typeof env[key] === "string" && env[key].trim().length > 0;
const isTruthyFlag = (value) => typeof value === "string" && (value.trim().toLowerCase() === "true" || value.trim() === "1");

/** Returns true in CI (GitHub Actions or CI=true/1); CI runs strictly bypass local 1Password CLI resolution. */
export function isCiEnv(env = process.env) {
	return isTruthyFlag(env.CI) || isTruthyFlag(env.GITHUB_ACTIONS);
}

export function resolveOnePasswordEnvFile(env = process.env, options = {}) {
	const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
	const cwd = options.cwd ?? process.cwd();
	const fileExists = options.exists ?? existsSync;
	if (hasEnv(env, "PIKA_OP_ENV_FILE")) {
		const raw = env.PIKA_OP_ENV_FILE.trim();
		if (isAbsolute(raw)) return raw;
		const cwdCandidate = resolve(cwd, raw);
		return fileExists(cwdCandidate) ? cwdCandidate : resolve(repoRoot, raw);
	}
	return resolve(repoRoot, ".env.op");
}

export function shouldUseOnePassword(parsed = {}, env = process.env, paths = {}) {
	if (parsed.help || parsed.noOp || parsed.fast) return false;
	if (isCiEnv(env) || isTruthyFlag(env.PIKA_NO_OP) || isTruthyFlag(env.PIKA_SECRETS_LOADED)) return false;
	const repoRoot = paths.repoRoot ?? DEFAULT_REPO_ROOT;
	const fileExists = paths.exists ?? existsSync;
	const withSecretsScript = paths.withSecretsScript ?? resolve(repoRoot, "scripts", "with-secrets.sh");
	const envFile = paths.envFile ?? resolveOnePasswordEnvFile(env, { repoRoot, cwd: paths.cwd, exists: fileExists });
	return fileExists(withSecretsScript) && fileExists(envFile);
}

export function buildOnePasswordReexecArgs({ scriptPath = DEFAULT_SCRIPT_PATH, argv = [], envFile = null, nodePath = process.execPath }) {
	return ["--scope", "macos", ...(envFile !== null ? ["--env-file", envFile] : []), "--", nodePath, scriptPath, "--no-op", ...argv];
}

function validateFlagCombos({ mode, requireNotarize, noNotarize, fast }) {
	if (!VALID_MODES.has(mode)) throw new Error(`Invalid build mode: ${mode} (expected "dir" or "dist").`);
	if (requireNotarize && noNotarize) throw new Error("Cannot combine --require-notarize and --no-notarize.");
	if (fast && requireNotarize) {
		throw new Error("Cannot combine --fast with --require-notarize (Apple notarization requires a secure timestamp).");
	}
	if (fast && mode !== "dir") {
		throw new Error("Cannot combine --fast with --mode dist (use --mode dir for local fast builds).");
	}
}

const CLI_BOOL_FLAGS = {
	"-h": "help",
	"--help": "help",
	"--require-notarize": "requireNotarize",
	"--no-notarize": "noNotarize",
	"--fast": "fast",
	"--no-op": "noOp",
	"--dry-run": "dryRun",
	"--install": "install",
	"--no-launch": "noLaunch",
	"--no-restart-node": "noRestartNode",
};

export function parseCliArgs(argv) {
	const parsed = {
		mode: "dist",
		requireNotarize: false,
		noNotarize: false,
		fast: false,
		noOp: false,
		dryRun: false,
		arch: null,
		install: false,
		noLaunch: false,
		noRestartNode: false,
		dest: null,
		help: false,
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") continue;
		if (arg in CLI_BOOL_FLAGS) {
			parsed[CLI_BOOL_FLAGS[arg]] = true;
			continue;
		}
		if (arg === "--dir" || arg === "--dist") {
			parsed.mode = arg.slice(2);
			continue;
		}
		if (arg === "--mode" || arg.startsWith("--mode=")) {
			const val = arg === "--mode" ? argv[++i] : arg.slice("--mode=".length);
			if (!val || !VALID_MODES.has(val)) {
				throw new Error(
					arg === "--mode"
						? `Invalid or missing value for --mode: ${val ?? "<none>"} (expected "dir" or "dist").`
						: `Invalid value for --mode: ${val || "<empty>"} (expected "dir" or "dist").`,
				);
			}
			parsed.mode = val;
			continue;
		}
		if (arg === "--dest" || arg.startsWith("--dest=")) {
			const val = arg === "--dest" ? argv[++i] : arg.slice("--dest=".length);
			if (!val || (arg === "--dest" && val.startsWith("-"))) throw new Error("Missing value for --dest.");
			parsed.dest = val;
			continue;
		}
		if (arg === "--arm64" || arg === "--x64" || arg === "--universal") {
			const nextArch = arg.slice(2);
			if (parsed.arch !== null && parsed.arch !== nextArch) {
				throw new Error(`Conflicting architecture flags: --${parsed.arch} and --${nextArch}. Specify at most one.`);
			}
			parsed.arch = nextArch;
			continue;
		}
		throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
	}

	validateFlagCombos(parsed);
	return parsed;
}

function validatePrivateKeyPem(pemText, source) {
	const headerErr = `Invalid ${source}: expected a PKCS#8 private key PEM containing "${BEGIN_PRIVATE_KEY}" and "${END_PRIVATE_KEY}".`;
	if (pemText.includes("\0") || pemText.includes("op://")) throw new Error(headerErr);
	const trimmed = pemText.trim();
	if (!trimmed.startsWith(BEGIN_PRIVATE_KEY) || !trimmed.endsWith(END_PRIVATE_KEY)) throw new Error(headerErr);
	const inner = trimmed.slice(BEGIN_PRIVATE_KEY.length, trimmed.length - END_PRIVATE_KEY.length);
	if (inner.includes("-----BEGIN ") || inner.includes("-----END ")) {
		throw new Error(`Invalid ${source}: expected a single PKCS#8 private key PEM block.`);
	}
	const emptyErr = `Invalid ${source}: private key PEM body between "${BEGIN_PRIVATE_KEY}" and "${END_PRIVATE_KEY}" is empty.`;
	const lines = trimmed.split("\n").map((line) => line.trim());
	if (lines.length >= 3 && lines[0] === BEGIN_PRIVATE_KEY && lines[lines.length - 1] === END_PRIVATE_KEY) {
		const bodyLines = lines.slice(1, -1).filter(Boolean);
		if (bodyLines.length === 0) throw new Error(emptyErr);
		return `${[BEGIN_PRIVATE_KEY, ...bodyLines, END_PRIVATE_KEY].join("\n")}\n`;
	}
	// Single-line / space-collapsed PEM (e.g. from 1Password single-line fields): re-wrap to 64-char lines.
	const compactBody = inner.replace(/\s+/g, "");
	if (!compactBody) throw new Error(emptyErr);
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compactBody) || compactBody.length % 4 === 1) {
		throw new Error(`Invalid ${source}: private key PEM body is not valid base64.`);
	}
	return `${[BEGIN_PRIVATE_KEY, ...(compactBody.match(/.{1,64}/g) ?? []), END_PRIVATE_KEY].join("\n")}\n`;
}

/** Decode, normalize, and validate an inline `.p8` key without ever echoing secret content in errors. */
export function parseInlineAppleApiKey(source, rawValue) {
	if (typeof rawValue !== "string" || !rawValue.trim()) throw new Error(`Invalid ${source}: value is empty.`);
	if (source === "APPLE_API_KEY_CONTENT") {
		return validatePrivateKeyPem(
			rawValue.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim(),
			source,
		);
	}
	if (source === "APPLE_API_KEY_BASE64") {
		const compact = rawValue.replace(/\s+/g, "");
		if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
			throw new Error(`Invalid ${source}: value is not valid base64-encoded .p8 PEM data.`);
		}
		return validatePrivateKeyPem(Buffer.from(compact, "base64").toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim(), source);
	}
	throw new Error(`Unsupported inline API key source: ${source}.`);
}

/** Materialize an inline `.p8` key into a `0600` file inside a `0700` temp dir with idempotent cleanup. */
export function materializeAppleApiKeyFile(source, rawValue, options = {}) {
	const pem = parseInlineAppleApiKey(source, rawValue);
	const dirPath = mkdtempSync(join(options.baseDir ?? tmpdir(), "pika-apple-api-key-"));
	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		try {
			rmSync(dirPath, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup during exit/signal handling
		}
	};
	try {
		chmodSync(dirPath, 0o700);
		const keyPath = join(dirPath, "AuthKey.p8");
		writeFileSync(keyPath, pem, { encoding: "utf8", mode: 0o600 });
		chmodSync(keyPath, 0o600);
		return { dirPath, keyPath, cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}

export function detectNotarizationConfig(env = process.env) {
	const apiSourcesPresent = API_KEY_SOURCE_ENV_VARS.filter((k) => hasEnv(env, k));
	if (apiSourcesPresent.length > 1) {
		throw new Error(
			`Conflicting App Store Connect API key sources configured (${apiSourcesPresent.join(", ")}). Provide only one of APPLE_API_KEY, APPLE_API_KEY_CONTENT, or APPLE_API_KEY_BASE64.`,
		);
	}
	const apiMetaPresent = API_KEY_METADATA_ENV_VARS.filter((k) => hasEnv(env, k));
	const apiMetaMissing = API_KEY_METADATA_ENV_VARS.filter((k) => !hasEnv(env, k));
	if (apiSourcesPresent.length > 0 || apiMetaPresent.length > 0) {
		if (apiSourcesPresent.length === 0) {
			throw new Error(
				`Incomplete App Store Connect API key notarization credentials: set ${apiMetaPresent.join(", ")}, missing ${["APPLE_API_KEY", ...apiMetaMissing].join(", ")} (or provide APPLE_API_KEY_CONTENT / APPLE_API_KEY_BASE64 instead of APPLE_API_KEY).`,
			);
		}
		if (apiMetaMissing.length > 0) {
			throw new Error(
				`Incomplete App Store Connect API key notarization credentials: set ${[...apiSourcesPresent, ...apiMetaPresent].join(", ")}, missing ${apiMetaMissing.join(", ")}.`,
			);
		}
	}

	const apiKeySource = apiSourcesPresent.length === 1 && apiMetaMissing.length === 0 ? apiSourcesPresent[0] : null;
	if (apiKeySource === "APPLE_API_KEY_CONTENT" || apiKeySource === "APPLE_API_KEY_BASE64") {
		parseInlineAppleApiKey(apiKeySource, env[apiKeySource]);
	}

	const appleIdPresent = APPLE_ID_ENV_VARS.filter((k) => hasEnv(env, k));
	const appleIdMissing = APPLE_ID_ENV_VARS.filter((k) => !hasEnv(env, k));
	const hasAppleIdCore = hasEnv(env, "APPLE_ID") || hasEnv(env, "APPLE_APP_SPECIFIC_PASSWORD");
	const hasKeychainProfile = hasEnv(env, "APPLE_KEYCHAIN_PROFILE");
	const hasKeychain = hasEnv(env, "APPLE_KEYCHAIN");

	if (hasAppleIdCore && appleIdMissing.length > 0) {
		throw new Error(`Incomplete Apple ID notarization credentials: set ${appleIdPresent.join(", ")}, missing ${appleIdMissing.join(", ")}.`);
	}
	if (hasKeychain && !hasKeychainProfile) {
		throw new Error("Incomplete Keychain notarization credentials: set APPLE_KEYCHAIN, missing APPLE_KEYCHAIN_PROFILE.");
	}
	if (!apiKeySource && !hasKeychainProfile && hasEnv(env, "APPLE_TEAM_ID") && !hasAppleIdCore) {
		throw new Error("Incomplete Apple ID notarization credentials: set APPLE_TEAM_ID, missing APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD.");
	}

	const configured = [];
	if (apiKeySource) {
		const vars = [apiKeySource, ...API_KEY_METADATA_ENV_VARS];
		configured.push({ mode: "api-key", apiKeySource, label: `App Store Connect API key (${vars.join(", ")})`, vars });
	}
	if (appleIdMissing.length === 0) {
		configured.push({
			mode: "apple-id",
			label: "Apple ID (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID)",
			vars: [...APPLE_ID_ENV_VARS],
		});
	}
	if (hasKeychainProfile) {
		const vars = hasKeychain ? ["APPLE_KEYCHAIN_PROFILE", "APPLE_KEYCHAIN"] : ["APPLE_KEYCHAIN_PROFILE"];
		configured.push({ mode: "keychain-profile", label: `Keychain profile (${vars.join(", ")})`, vars });
	}
	if (configured.length > 1) {
		throw new Error(
			`Conflicting notarization credentials configured (${configured.map((c) => c.mode).join(" and ")}). Provide only one notarization credential set.`,
		);
	}
	return configured[0] ?? { mode: "none", label: "none", vars: [] };
}

export function buildElectronBuilderArgs({ mode, notarize, fast = false, arch = null, configFile = MAC_CONFIG_FILE }) {
	if (!VALID_MODES.has(mode)) throw new Error(`Invalid build mode: ${mode} (expected "dir" or "dist").`);
	if (arch !== null && !VALID_ARCHES.has(arch)) throw new Error(`Invalid architecture: ${arch} (expected "arm64", "x64", or "universal").`);
	if (fast && mode !== "dir") throw new Error("Cannot enable fast signing for --mode dist.");
	if (fast && notarize) throw new Error("Cannot enable fast signing when notarization is enabled.");
	return [
		"--mac",
		...(mode === "dir" ? ["--dir"] : []),
		"--publish",
		"never",
		"-c",
		configFile,
		`-c.mac.notarize=${notarize ? "true" : "false"}`,
		...(fast ? ["-c.mac.timestamp=none"] : []),
		...(arch !== null ? [`--${arch}`] : []),
	];
}

export function resolveBuildPlan(options, env = process.env) {
	const { mode = "dist", requireNotarize = false, noNotarize = false, fast = false, arch = null } = options;
	validateFlagCombos({ mode, requireNotarize, noNotarize, fast });

	let notarize = false;
	let notarizeMode = "none";
	let apiKeySource = null;
	let reason = "";
	let credentialVars = [];

	if (fast || noNotarize) {
		notarizeMode = "disabled";
		reason = fast ? "disabled via --fast (local dev signing without Apple TSA timestamp)" : "disabled via --no-notarize";
	} else if (mode === "dir" && !requireNotarize) {
		notarizeMode = "skipped-dir";
		reason = "skipped by default for unpacked --dir builds (pass --require-notarize to enable)";
	} else {
		const detected = detectNotarizationConfig(env);
		if (detected.mode === "none") {
			if (requireNotarize) {
				throw new Error(
					"Notarization is required (--require-notarize), but no notarization credentials are set. " +
						"Set App Store Connect API key env vars (APPLE_API_KEY, APPLE_API_KEY_CONTENT, or APPLE_API_KEY_BASE64, plus APPLE_API_KEY_ID and APPLE_API_ISSUER), " +
						"Apple ID env vars (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID), or APPLE_KEYCHAIN_PROFILE.",
				);
			}
			reason =
				"no notarization credentials set (set APPLE_API_KEY|APPLE_API_KEY_CONTENT|APPLE_API_KEY_BASE64 + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID to enable)";
		} else {
			notarize = true;
			notarizeMode = detected.mode;
			apiKeySource = detected.apiKeySource ?? null;
			reason = `enabled via ${detected.label}`;
			credentialVars = detected.vars;
		}
	}

	return {
		mode,
		arch,
		configFile: MAC_CONFIG_FILE,
		fast,
		notarize,
		notarizeMode,
		apiKeySource,
		reason,
		credentialVars,
		args: buildElectronBuilderArgs({ mode, notarize, fast, arch, configFile: MAC_CONFIG_FILE }),
	};
}

export async function withPreparedBuildEnv(plan, env, runner, options = {}) {
	const childEnv = { ...env };
	let materializedKey = null;
	const onProcessExit = () => materializedKey?.cleanup();
	try {
		if (plan.notarize && plan.notarizeMode === "api-key") {
			if (plan.apiKeySource === "APPLE_API_KEY") {
				const keyPath = env.APPLE_API_KEY.trim();
				if (keyPath.includes("-----BEGIN ") || keyPath.includes("\n")) {
					throw new Error(
						"APPLE_API_KEY must be a path to a .p8 file on disk. Use APPLE_API_KEY_CONTENT for raw PEM text or APPLE_API_KEY_BASE64 for base64-encoded PEM.",
					);
				}
				if (!existsSync(keyPath)) {
					throw new Error(`APPLE_API_KEY file not found at ${keyPath}. APPLE_API_KEY must point to the .p8 key file on disk.`);
				}
			} else if (plan.apiKeySource === "APPLE_API_KEY_CONTENT" || plan.apiKeySource === "APPLE_API_KEY_BASE64") {
				materializedKey = materializeAppleApiKeyFile(plan.apiKeySource, env[plan.apiKeySource], { baseDir: options.tempBaseDir });
				process.once("exit", onProcessExit);
				childEnv.APPLE_API_KEY = materializedKey.keyPath;
				delete childEnv.APPLE_API_KEY_CONTENT;
				delete childEnv.APPLE_API_KEY_BASE64;
			}
		}
		return await runner(childEnv, materializedKey?.cleanup);
	} finally {
		process.off("exit", onProcessExit);
		materializedKey?.cleanup();
	}
}

function runChildProcess(bin, args, { cwd, env, label, onCleanup }) {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(bin, args, { cwd, env, stdio: "inherit" });
		let settled = false;
		let forwarded = false;
		const signalHandlers = new Map();

		const finish = (fn) => {
			if (settled) return;
			settled = true;
			for (const [sig, handler] of signalHandlers) process.off(sig, handler);
			signalHandlers.clear();
			onCleanup?.();
			fn();
		};

		for (const sig of FORWARDED_SIGNALS) {
			const handler = () => {
				onCleanup?.();
				if (child.exitCode === null && child.signalCode === null) {
					try {
						child.kill(forwarded ? "SIGKILL" : sig);
						forwarded = true;
					} catch {
						// Child may already have exited
					}
				}
			};
			signalHandlers.set(sig, handler);
			process.on(sig, handler);
		}

		child.once("error", (error) => finish(() => rejectPromise(new Error(`Failed to launch ${label} (${bin}): ${error.message}`))));
		child.once("close", (code, signal) =>
			finish(() => (signal ? rejectPromise(new Error(`${label} terminated by signal ${signal}`)) : resolvePromise(code ?? 1))),
		);
	});
}

export function formatUsage() {
	return [
		"Usage: node scripts/build-mac.mjs [options]",
		"",
		"Options:",
		"  --mode <dir|dist>    Build signed unpacked .app (dir) or .dmg + .zip (dist) [default: dist]",
		"  --dir                Shorthand for --mode dir (pack:mac:signed)",
		"  --dist               Shorthand for --mode dist (dist:mac)",
		"  --require-notarize   Require notarization credentials and fail fast if missing/partial",
		"  --no-notarize        Skip notarization even when APPLE_* env vars are present",
		"  --fast               Local dev fast signing for --mode dir (skips Apple TSA timestamp & notarization)",
		"  --no-op              Skip local 1Password (.env.op) secret injection and use current env vars only",
		"  --dry-run            Validate flags & credentials and print the build plan without running electron-builder",
		"  --arm64|--x64|--universal  Override target macOS architecture (defaults to host arch)",
		"  --install            Atomically install built pika.app into /Applications (or --dest) and relaunch",
		"  --no-launch          When used with --install, skip opening pika.app after installation",
		"  --no-restart-node    When used with --install, skip restarting com.pika.node LaunchAgent",
		"  --dest <path>        Override target install directory or .app path when used with --install",
		"  -h, --help           Show this help message",
	].join("\n");
}

function renderRtcHelperPlist(version = "0.9.0") {
	const v = String(version).replace(/[&<>"']/g, "") || "0.9.0";
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDevelopmentRegion</key>\t<string>en</string>
\t<key>CFBundleExecutable</key>\t<string>${RTC_HELPER_EXECUTABLE_NAME}</string>
\t<key>CFBundleIdentifier</key>\t<string>${RTC_HELPER_BUNDLE_ID}</string>
\t<key>CFBundleInfoDictionaryVersion</key>\t<string>6.0</string>
\t<key>CFBundleName</key>\t<string>PikaRtcHelper</string>
\t<key>CFBundlePackageType</key>\t<string>APPL</string>
\t<key>CFBundleShortVersionString</key>\t<string>${v}</string>
\t<key>CFBundleVersion</key>\t<string>${v}</string>
\t<key>LSBackgroundOnly</key>\t<true/>
\t<key>LSUIElement</key>\t<true/>
\t<key>NSHighResolutionCapable</key>\t<true/>
\t<key>NSScreenCaptureUsageDescription</key>
\t<string>Pika RTC Helper captures desktop frames only when you explicitly enable remote desktop viewing or control.</string>
</dict>
</plist>
`;
}

export function resolveRtcHelperSource(env = process.env, paths = {}) {
	const repoRoot = paths.repoRoot ?? DEFAULT_REPO_ROOT;
	const fileExists = paths.exists ?? existsSync;
	const candidates = [
		hasEnv(env, "PIKA_RTC_HELPER_APP") ? { kind: "app", path: resolve(env.PIKA_RTC_HELPER_APP.trim()) } : null,
		hasEnv(env, "PIKA_RTC_HELPER_BIN") ? { kind: "binary", path: resolve(env.PIKA_RTC_HELPER_BIN.trim()) } : null,
		{ kind: "app", path: resolve(repoRoot, "crates", "pika-rtc-helper", "dist", RTC_HELPER_BUNDLE_NAME) },
		{ kind: "binary", path: resolve(repoRoot, "target", "release", RTC_HELPER_EXECUTABLE_NAME) },
		{ kind: "binary", path: resolve(repoRoot, "crates", "pika-rtc-helper", "target", "release", RTC_HELPER_EXECUTABLE_NAME) },
	];
	for (const c of candidates) {
		if (!c) continue;
		const checkPath = c.kind === "app" ? join(c.path, "Contents", "MacOS", RTC_HELPER_EXECUTABLE_NAME) : c.path;
		if (fileExists(checkPath)) return c;
	}
	return null;
}

export function stageRtcHelperApp({ appRoot = DEFAULT_APP_ROOT, repoRoot = DEFAULT_REPO_ROOT, env = process.env, version = "0.9.0" } = {}) {
	const stageDir = resolve(appRoot, RTC_HELPER_STAGE_REL_DIR);
	const stagedAppPath = join(stageDir, RTC_HELPER_BUNDLE_NAME);
	const source = resolveRtcHelperSource(env, { repoRoot });
	if (!source) return { staged: false, appPath: stagedAppPath, bundleId: RTC_HELPER_BUNDLE_ID, source: null, cleanup: () => {} };

	mkdirSync(stageDir, { recursive: true });
	rmSync(stagedAppPath, { recursive: true, force: true });
	if (source.kind === "app") {
		cpSync(source.path, stagedAppPath, { recursive: true, preserveTimestamps: true });
	} else {
		const macOsDir = join(stagedAppPath, "Contents", "MacOS");
		mkdirSync(macOsDir, { recursive: true });
		mkdirSync(join(stagedAppPath, "Contents", "Resources"), { recursive: true });
		const binTarget = join(macOsDir, RTC_HELPER_EXECUTABLE_NAME);
		copyFileSync(source.path, binTarget);
		chmodSync(binTarget, 0o755);
		writeFileSync(join(stagedAppPath, "Contents", "Info.plist"), renderRtcHelperPlist(version), { encoding: "utf8", mode: 0o644 });
	}

	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		try {
			rmSync(stagedAppPath, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of staged bundle.
		}
	};
	return { staged: true, appPath: stagedAppPath, bundleId: RTC_HELPER_BUNDLE_ID, source, cleanup };
}

function removeMatchingEntries(dirPath, predicate) {
	if (!existsSync(dirPath)) return;
	for (const entry of readdirSync(dirPath)) {
		const full = join(dirPath, entry);
		let st;
		try {
			st = lstatSync(full);
		} catch {
			continue;
		}
		if (predicate(entry, full, st)) {
			rmSync(full, { recursive: true, force: true });
		} else if (st.isDirectory() && !st.isSymbolicLink()) {
			removeMatchingEntries(full, predicate);
		}
	}
}

function pruneDirEntries(dirPath, shouldRemove, onKeep) {
	if (!existsSync(dirPath)) return;
	for (const entry of readdirSync(dirPath)) {
		const entryPath = join(dirPath, entry);
		if (shouldRemove(entry, entryPath)) rmSync(entryPath, { recursive: true, force: true });
		else onKeep?.(entry, entryPath);
	}
}

export function pruneStagedPikaNode(stageDir, arch = process.arch) {
	const allowedDarwinArches = arch === "universal" ? new Set(["darwin-arm64", "darwin-x64"]) : new Set([`darwin-${arch || process.arch}`]);
	const nm = join(stageDir, "node_modules");

	rmSync(join(nm, ".bin"), { recursive: true, force: true });
	rmSync(join(nm, "node-pty", "third_party", "conpty"), { recursive: true, force: true });
	rmSync(join(nm, "@earendil-works", "pi-coding-agent", "examples"), { recursive: true, force: true });

	pruneDirEntries(
		join(nm, "node-pty", "prebuilds"),
		(e) => !allowedDarwinArches.has(e),
		(_e, p) => {
			const helperPath = join(p, "spawn-helper");
			if (existsSync(helperPath)) chmodSync(helperPath, 0o755);
		},
	);
	const piTuiNative = join(nm, "@earendil-works", "pi-tui", "native");
	pruneDirEntries(piTuiNative, (osEntry) => osEntry !== "darwin");
	pruneDirEntries(join(piTuiNative, "darwin", "prebuilds"), (e) => !allowedDarwinArches.has(e));
	pruneDirEntries(join(nm, "agent-desktop", "bin"), (e) => {
		if (e.includes("-linux-") || e.includes("-win32-") || e.endsWith(".exe") || e.endsWith(".exe.sha256")) return true;
		const darwinMatch = /-(darwin-(?:arm64|x64))(?:\.sha256)?$/.exec(e);
		return Boolean(darwinMatch?.[1] && !allowedDarwinArches.has(darwinMatch[1]));
	});

	removeMatchingEntries(stageDir, (entry, _full, st) => {
		if (entry === ".DS_Store" || entry === ".node-path" || entry === ".node-path.tmp") return true;
		if (st.isDirectory() && PIKA_NODE_PRUNE_DIR_NAMES.has(entry)) return true;
		return st.isFile() && (entry.endsWith(".map") || entry.endsWith(".test.ts") || entry.endsWith(".test.mjs"));
	});
	removeMatchingEntries(nm, (_entry, _full, st) => st.isSymbolicLink());
}

export function writeWorkspacePackageShim({ pkgName, stagedPkgDir, shimDir, relativePackagesDir }) {
	const rawPkg = JSON.parse(readFileSync(join(stagedPkgDir, "package.json"), "utf8"));
	const rawExports =
		typeof rawPkg.exports === "string"
			? { ".": rawPkg.exports }
			: rawPkg.exports && typeof rawPkg.exports === "object"
				? rawPkg.exports
				: { ".": "./src/index.ts" };
	const shimExports = {};
	mkdirSync(shimDir, { recursive: true });

	for (const [subpath, targetSpec] of Object.entries(rawExports)) {
		const target =
			typeof targetSpec === "string" ? targetSpec : targetSpec && typeof targetSpec === "object" ? (targetSpec.import ?? targetSpec.default) : null;
		if (typeof target !== "string" || !target) continue;
		const cleanSubpath = subpath === "." ? "index" : subpath.replace(/^\.\//, "");
		const shimAbsPath = join(shimDir, `${cleanSubpath}.mjs`);
		const up = "../".repeat(3 + cleanSubpath.split("/").length - 1);
		mkdirSync(dirname(shimAbsPath), { recursive: true });
		writeFileSync(shimAbsPath, `export * from "${up}packages/${relativePackagesDir}/${target.replace(/^\.\//, "")}";\n`, "utf8");
		shimExports[subpath] = `./${cleanSubpath}.mjs`;
	}

	writeFileSync(
		join(shimDir, "package.json"),
		`${JSON.stringify({ name: pkgName, version: typeof rawPkg.version === "string" ? rawPkg.version : "0.9.0", private: true, type: "module", exports: shimExports }, null, 2)}\n`,
		"utf8",
	);
	return shimExports;
}

function formatExecError(error) {
	const base = error instanceof Error ? error.message : String(error);
	const stderr = error?.stderr ? String(error.stderr).trim() : "";
	const stdout = error?.stdout ? String(error.stdout).trim() : "";
	const details = [stderr, stdout].filter(Boolean).join("\n");
	return details ? `${base}\n${details}` : base;
}

export function stagePikaNodeRuntime({
	appRoot = DEFAULT_APP_ROOT,
	repoRoot = DEFAULT_REPO_ROOT,
	arch = process.arch,
	env = process.env,
	execFile = execFileSync,
} = {}) {
	const stageDir = resolve(appRoot, PIKA_NODE_STAGE_REL_DIR);
	const cliPath = join(stageDir, "packages", "pika-node", "src", "cli.ts");
	if (isTruthyFlag(env.PIKA_SKIP_STAGE_PIKA_NODE) || !existsSync(resolve(repoRoot, "packages", "pika-node", "package.json"))) {
		return { staged: false, stageDir, cliPath, cleanup: () => {} };
	}

	rmSync(stageDir, { recursive: true, force: true });
	mkdirSync(stageDir, { recursive: true });
	const cleanup = () => {
		try {
			rmSync(stageDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of staged pika-node runtime.
		}
	};

	const deployTmp = mkdtempSync(join(tmpdir(), "pika-node-stage-"));
	try {
		const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
		const runDeploy = (extraArgs) =>
			execFile(
				pnpmBin,
				["--filter", "@pika/node", "--prod", "deploy", "--legacy", "--config.node-linker=hoisted", ...extraArgs, deployTmp],
				{ cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] },
			);
		try {
			runDeploy(["--offline"]);
		} catch {
			// A failed `--offline` deploy can leave copied workspace files in `deployTmp`
			// (for example on a cold CI runner missing pnpm metadata cache); reset `deployTmp`
			// before retrying online so pnpm does not fail with ERR_PNPM_DEPLOY_DIR_NOT_EMPTY.
			rmSync(deployTmp, { recursive: true, force: true });
			mkdirSync(deployTmp, { recursive: true });
			try {
				runDeploy(["--prefer-offline"]);
			} catch (retryError) {
				throw new Error(formatExecError(retryError));
			}
		}

		const packagesDir = join(stageDir, "packages");
		const stagedNodePkgDir = join(packagesDir, "pika-node");
		const targetNodeModules = join(stageDir, "node_modules");
		mkdirSync(stagedNodePkgDir, { recursive: true });
		cpSync(join(deployTmp, "node_modules"), targetNodeModules, { recursive: true });

		for (const [pkgName, dirName] of [
			["@pika/protocol", "protocol"],
			["@pika/agent-modules", "agent-modules"],
		]) {
			const deployed = join(targetNodeModules, "@pika", dirName);
			const stagedPkgDir = join(packagesDir, dirName);
			if (existsSync(deployed)) renameSync(deployed, stagedPkgDir);
			else cpSync(resolve(repoRoot, "packages", dirName), stagedPkgDir, { recursive: true });
			writeWorkspacePackageShim({ pkgName, stagedPkgDir, shimDir: deployed, relativePackagesDir: dirName });
		}

		for (const item of ["package.json", "bin", "src", "scripts"]) {
			const srcItem = join(deployTmp, item);
			if (existsSync(srcItem)) cpSync(srcItem, join(stagedNodePkgDir, item), { recursive: true });
		}
		const launcherBin = join(stagedNodePkgDir, "bin", "pika-node");
		if (existsSync(launcherBin)) chmodSync(launcherBin, 0o755);

		pruneStagedPikaNode(stageDir, arch);

		if (!isTruthyFlag(env.PIKA_SKIP_STAGE_SMOKE)) {
			try {
				execFile(
					process.execPath,
					["--input-type=module", "-e", 'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.env.PIKA_SMOKE_MODULE).href);'],
					{ cwd: stageDir, env: { ...env, PIKA_SMOKE_MODULE: join(stagedNodePkgDir, "src", "agent-host.ts") }, stdio: ["ignore", "pipe", "pipe"] },
				);
				execFile(process.execPath, [cliPath, "--version"], { cwd: stageDir, env, stdio: ["ignore", "pipe", "pipe"] });
			} catch (smokeError) {
				throw new Error(formatExecError(smokeError));
			}
		}
		return { staged: true, stageDir, cliPath, cleanup };
	} catch (error) {
		cleanup();
		throw error;
	} finally {
		rmSync(deployTmp, { recursive: true, force: true });
	}
}

function resolveElectronBuilderBin(appRoot) {
	const localBin = resolve(appRoot, "node_modules", ".bin", "electron-builder");
	return existsSync(localBin) ? localBin : "electron-builder";
}

export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
	const parsed = parseCliArgs(argv);
	if (parsed.help) {
		console.log(formatUsage());
		return 0;
	}

	const scriptPath = options.scriptPath ?? DEFAULT_SCRIPT_PATH;
	const appRoot = options.appRoot ?? resolve(dirname(scriptPath), "..");
	const repoRoot = options.repoRoot ?? resolve(appRoot, "../..");
	const cwd = options.cwd ?? process.cwd();
	const withSecretsScript = options.withSecretsScript ?? resolve(repoRoot, "scripts", "with-secrets.sh");
	const envFile = options.envFile ?? resolveOnePasswordEnvFile(env, { repoRoot, cwd });

	if (shouldUseOnePassword(parsed, env, { repoRoot, cwd, withSecretsScript, envFile })) {
		const reexecArgs = buildOnePasswordReexecArgs({
			scriptPath,
			argv,
			envFile: hasEnv(env, "PIKA_OP_ENV_FILE") || options.envFile !== undefined ? envFile : null,
		});
		return await runChildProcess(withSecretsScript, reexecArgs, { cwd: appRoot, env, label: "with-secrets.sh" });
	}

	const plan = resolveBuildPlan(parsed, env);
	console.log(`[build-mac] mode=${plan.mode} config=${plan.configFile} arch=${plan.arch ?? `${process.arch} (host)`}`);
	if (plan.fast) console.log("[build-mac] fast=true (local Developer ID signing with -c.mac.timestamp=none)");
	console.log(`[build-mac] notarization=${plan.notarize ? "enabled" : "skipped"} (${plan.reason})`);
	console.log(`[build-mac] command: electron-builder ${plan.args.join(" ")}`);
	if (parsed.install) {
		console.log(`[build-mac] post-build install: dest=${parsed.dest ?? "/Applications/pika.app"} launch=${!parsed.noLaunch} restartNode=${!parsed.noRestartNode}`);
	}
	if (parsed.dryRun) {
		console.log("[build-mac] --dry-run set; skipping electron-builder execution.");
		return 0;
	}

	const platform = options.platform ?? process.platform;
	if (platform !== "darwin") throw new Error(`Signed macOS builds must run on macOS (current platform: ${platform}).`);
	if (!existsSync(resolve(appRoot, "out", "main", "index.js")) || !existsSync(resolve(appRoot, "out", "renderer", "index.html"))) {
		throw new Error(`Missing built desktop bundle in ${resolve(appRoot, "out")}. Run 'pnpm --filter @pika/desktop run build' first.`);
	}

	const stagedRtcHelper = stageRtcHelperApp({ appRoot, repoRoot, env });
	if (stagedRtcHelper.staged) console.log(`[build-mac] staged ${RTC_HELPER_BUNDLE_NAME} (${RTC_HELPER_BUNDLE_ID}) from ${stagedRtcHelper.source.path}`);
	const stagedPikaNode = stagePikaNodeRuntime({ appRoot, repoRoot, arch: plan.arch ?? process.arch, env });
	if (stagedPikaNode.staged) console.log(`[build-mac] staged bundled pika-node runtime at ${stagedPikaNode.stageDir}`);

	const builderBin = options.builderBin ?? resolveElectronBuilderBin(appRoot);
	let exitCode = 1;
	try {
		exitCode = await withPreparedBuildEnv(
			plan,
			env,
			(childEnv, cleanup) =>
				runChildProcess(builderBin, plan.args, {
					cwd: appRoot,
					env: childEnv,
					label: "electron-builder",
					onCleanup: () => {
						cleanup?.();
						stagedRtcHelper.cleanup();
						stagedPikaNode.cleanup();
					},
				}),
			{ tempBaseDir: options.tempBaseDir },
		);
	} finally {
		stagedRtcHelper.cleanup();
		stagedPikaNode.cleanup();
	}

	if (exitCode === 0 && parsed.install) {
		await (options.installFn ?? installMacApp)({
			appRoot,
			cwd,
			arch: plan.arch,
			dest: parsed.dest,
			launch: !parsed.noLaunch,
			...(parsed.noRestartNode ? { restartNode: false } : {}),
			platform,
		});
	}
	return exitCode;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === DEFAULT_SCRIPT_PATH) {
	main()
		.then((exitCode) => {
			process.exitCode = exitCode;
		})
		.catch((error) => {
			console.error(`[build-mac] Error: ${error instanceof Error ? error.message : String(error)}`);
			process.exitCode = 1;
		});
}
