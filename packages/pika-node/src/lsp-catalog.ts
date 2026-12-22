/**
 * Pinned LSP server catalog, language-id routing, safe workspace configuration,
 * bidirectional LSP root path policy, project root resolution, and toolchain-first
 * host binary discovery (RFC-011 §4.1.2 & §4.2.1).
 */
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { execGit, inside } from "./checkouts.ts";
import { NodeError } from "./errors.ts";
import { POSIX_STANDARD_BINS } from "./service.ts";
import { isDeniedNodePath, type PathPolicyOptions, resolveRealPathForPolicy } from "./store.ts";

export interface LspServerSpec {
	serverId: string;
	displayName: string;
	languageIds: readonly string[];
	pinnedVersion: string;
	sdkVersion?: string;
	trustRequired: boolean;
	installSupported: boolean;
	hostBinaries: readonly string[];
	hostArgs: readonly string[];
	/** Entry script relative to managed install generation directory (for JS npm servers). */
	managedEntryRelPath?: string;
	/** Read-only stdlib directories relative to managed generation dir. */
	managedStdlibRelPaths: readonly string[];
	/** Relative directory under `src/lsp-lockfiles/` containing bundled `package.json` & `package-lock.json`. */
	lockfileDirName?: string;
	/** Expected SHA-256 digests of bundled `package.json` and `package-lock.json` (populated in Step 2). */
	lockfileDigests?: { packageJsonSha256: string; packageLockJsonSha256: string };
	/** True when server omits `PublishDiagnosticsParams.version` (confirmed for `vtsls@0.3.0`). */
	unversionedDiagnosticsFallback: boolean;
	/** User-approved Option A: strip no-op `_typescript.applyCodeActionCommand` when complete single-file edit is present. */
	allowNoopTsCodeActionCommand: boolean;
	/** Safe settings returned for `workspace/configuration`. */
	workspaceConfiguration: Record<string, unknown>;
}

export const LSP_CATALOG: readonly LspServerSpec[] = [
	{
		serverId: "vtsls",
		displayName: "TypeScript (vtsls)",
		languageIds: ["typescript", "javascript", "typescriptreact", "javascriptreact"],
		pinnedVersion: "0.3.0",
		sdkVersion: "5.9.3",
		trustRequired: false,
		installSupported: true,
		hostBinaries: ["vtsls"],
		hostArgs: ["--stdio"],
		managedEntryRelPath: "node_modules/@vtsls/language-server/bin/vtsls.js",
		managedStdlibRelPaths: [
			"node_modules/typescript/lib",
			"node_modules/@vtsls/language-service/node_modules/typescript/lib",
		],
		lockfileDirName: "vtsls",
		lockfileDigests: {
			packageJsonSha256: "26d227f20a3485afb72de1eceefcef0d5e1e0e0d6836fc1eabf6ff9da096036e",
			packageLockJsonSha256: "c2b20d09e79b3f46a8dd5d2595463de9911e7f016926793ff8c575b9030bd952",
		},
		unversionedDiagnosticsFallback: true,
		allowNoopTsCodeActionCommand: true,
		workspaceConfiguration: {
			vtsls: {
				autoUseWorkspaceTsdk: false,
			},
			typescript: {
				tsserver: {
					pluginPaths: [],
					maxTsServerMemory: 1024,
				},
				disableAutomaticTypeAcquisition: true,
				suggest: {
					autoImports: false,
				},
			},
			javascript: {
				suggest: {
					autoImports: false,
				},
			},
		},
	},
	{
		serverId: "basedpyright",
		displayName: "Python (basedpyright)",
		languageIds: ["python"],
		pinnedVersion: "1.28.0",
		trustRequired: false,
		installSupported: false,
		hostBinaries: ["basedpyright-langserver", "pyright-langserver"],
		hostArgs: ["--stdio"],
		managedStdlibRelPaths: [],
		unversionedDiagnosticsFallback: false,
		allowNoopTsCodeActionCommand: false,
		workspaceConfiguration: {
			basedpyright: {
				analysis: {
					autoImportCompletions: false,
				},
			},
			python: {
				analysis: {
					autoImportCompletions: false,
				},
			},
		},
	},
	{
		serverId: "rust-analyzer",
		displayName: "Rust (rust-analyzer)",
		languageIds: ["rust"],
		pinnedVersion: "2025-03-03",
		trustRequired: true,
		installSupported: false,
		hostBinaries: ["rust-analyzer"],
		hostArgs: [],
		managedStdlibRelPaths: [],
		unversionedDiagnosticsFallback: false,
		allowNoopTsCodeActionCommand: false,
		workspaceConfiguration: {},
	},
] as const;

export function findLspSpecById(serverId: string): LspServerSpec | undefined {
	return LSP_CATALOG.find((s) => s.serverId === serverId);
}

export function findLspSpecByLanguage(languageId: string): LspServerSpec | undefined {
	const normalized = languageId.trim().toLowerCase();
	return LSP_CATALOG.find((s) => s.languageIds.includes(normalized));
}

/**
 * Bidirectional LSP root isolation (RFC-011 §4.1.2 #1):
 * Rejects `$PIKA_NODE_HOME` (INCLUDING `$PIKA_NODE_HOME/uploads/`), `~/.pi/agent`,
 * AND any ancestor of `$PIKA_NODE_HOME` or `~/.pi/agent` (including `/` and `homedir()`).
 */
export function isAllowedLspRoot(canonicalRoot: string, policy: PathPolicyOptions): boolean {
	const resolvedRoot = resolveRealPathForPolicy(canonicalRoot);
	const resolvedNodeHome = resolveRealPathForPolicy(policy.nodeHome);
	const resolvedUserHome = resolveRealPathForPolicy(policy.userHome ?? homedir());
	const resolvedPiAgent = resolveRealPathForPolicy(join(resolvedUserHome, ".pi", "agent"));

	// Reject anything inside $PIKA_NODE_HOME (including uploads/) or ~/.pi/agent.
	if (inside(resolvedRoot, resolvedNodeHome)) return false;
	if (inside(resolvedRoot, resolvedPiAgent)) return false;
	// Reject any ancestor of $PIKA_NODE_HOME or ~/.pi/agent (including / and $HOME!).
	if (inside(resolvedNodeHome, resolvedRoot)) return false;
	if (inside(resolvedPiAgent, resolvedRoot)) return false;
	if (resolvedRoot === resolvedUserHome || resolvedRoot === "/") return false;
	return true;
}

export function assertAllowedLspRoot(canonicalRoot: string, policy: PathPolicyOptions): void {
	if (!isAllowedLspRoot(canonicalRoot, policy)) {
		throw new NodeError("permission_denied", `LSP root path is not allowed: ${canonicalRoot}`);
	}
}

/** Builds the canonicalized set of trusted toolchain roots exempted from workspace-root rejection. */
export function buildExemptToolchainRoots(userHome = homedir()): Set<string> {
	const homeReal = resolveRealPathForPolicy(userHome);
	const rels = [
		".nvm",
		".asdf",
		".pyenv",
		".local",
		".local/share/pnpm",
		"Library/pnpm",
		".cargo",
		".rustup",
		".volta",
		".mise",
		".fnm",
		".nodenv",
		".rbenv",
		".sdkman",
		".nix-profile",
		".bun",
	];
	const roots = new Set<string>();
	for (const rel of rels) {
		roots.add(resolveRealPathForPolicy(join(homeReal, rel)));
	}
	roots.add(resolveRealPathForPolicy("/opt/homebrew"));
	return roots;
}

const SYSTEM_BIN_PREFIXES = ["/usr/", "/opt/local/", "/nix/store/"];

function isInsideAny(target: string, dirs: Iterable<string>): boolean {
	for (const dir of dirs) {
		if (inside(target, dir)) return true;
	}
	return false;
}

function isExecutableFile(filePath: string): boolean {
	try {
		accessSync(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export interface HostBinaryDiscoveryOptions {
	/** Optional active projectRoot (always rejected even if inside an exempt toolchain root!). */
	projectRoot?: string;
	/** Pre-truncation canonical workspace roots from `Checkouts.rawWorkspaceRoots()`. */
	rawWorkspaceRoots: ReadonlySet<string>;
	userHome?: string;
	envPath?: string;
	extraBins?: readonly string[];
	/** Optional override for exempt toolchain roots (tests). */
	exemptToolchainRoots?: ReadonlySet<string>;
}

/**
 * Toolchain-first trusted host binary resolution (RFC-011 §4.1.2 #3, 5-rule precedence):
 * 1. Ignore relative `PATH` entries; resolve candidate via `realpath`.
 * 2. First reject unconditionally if `realpath` lies inside `projectRoot` OR any `nonToolchainWorkspaceRoots`.
 * 3. Explicit toolchain & system exemption NEXT (`EXEMPT_TOOLCHAIN_ROOTS`, `/usr/`, `/opt/local/`, `/nix/store/`).
 * 4. Reject if `realpath` contains a `/node_modules/` path segment.
 * 5. Default allow any remaining absolute executable.
 */
export function resolveTrustedHostBinary(
	binaryNames: readonly string[],
	options: HostBinaryDiscoveryOptions,
): string | undefined {
	const userHome = options.userHome ?? homedir();
	const homeReal = resolveRealPathForPolicy(userHome);
	const exemptRoots = options.exemptToolchainRoots ?? buildExemptToolchainRoots(userHome);
	const canonicalProjectRoot = options.projectRoot ? resolveRealPathForPolicy(options.projectRoot) : undefined;

	// Subtract canonical $HOME and any exempt toolchain roots from workspace roots so dotfiles repos &
	// ~/.nvm or /opt/homebrew git clones never block trusted user toolchains.
	const nonToolchainWorkspaceRoots = new Set<string>();
	for (const rawRoot of options.rawWorkspaceRoots) {
		const root = resolveRealPathForPolicy(rawRoot);
		if (root === homeReal) continue;
		if (isInsideAny(root, exemptRoots)) continue;
		nonToolchainWorkspaceRoots.add(root);
	}

	const rawPath = options.envPath ?? process.env.PATH ?? "";
	const extraDirs = [
		...POSIX_STANDARD_BINS,
		dirname(process.execPath),
		join(userHome, ".local", "bin"),
		join(userHome, ".cargo", "bin"),
		join(userHome, "go", "bin"),
		"/usr/local/go/bin",
		...(options.extraBins ?? []),
	];
	const seenDirs = new Set<string>();
	const searchDirs: string[] = [];
	for (const dir of [...rawPath.split(":"), ...extraDirs]) {
		// Rule 1: ignore all relative PATH entries (empty, ".", "./node_modules/.bin", etc.).
		if (!dir || !isAbsolute(dir)) continue;
		const normalizedDir = resolve(dir);
		if (seenDirs.has(normalizedDir)) continue;
		seenDirs.add(normalizedDir);
		searchDirs.push(normalizedDir);
	}

	for (const binName of binaryNames) {
		for (const dir of searchDirs) {
			const candidate = join(dir, binName);
			if (!isExecutableFile(candidate)) continue;
			let realBin: string;
			try {
				realBin = realpathSync(candidate);
			} catch {
				continue;
			}
			// Rule 2: First reject unconditionally inside projectRoot OR nonToolchainWorkspaceRoots.
			if (canonicalProjectRoot && inside(realBin, canonicalProjectRoot)) continue;
			if (isInsideAny(realBin, nonToolchainWorkspaceRoots)) continue;

			// Rule 3: Explicit toolchain & system prefix exemption.
			if (isInsideAny(realBin, exemptRoots)) return realBin;
			if (SYSTEM_BIN_PREFIXES.some((prefix) => realBin.startsWith(prefix))) return realBin;

			// Rule 4: Reject unregistered /node_modules/ binaries.
			if (realBin.includes("/node_modules/")) continue;

			// Rule 5: Default allow remaining absolute executable.
			return realBin;
		}
	}
	return undefined;
}

const STRIPPED_LSP_ENV_KEYS = new Set([
	"PIKA_TOKEN",
	"PIKA_URL",
	"PIKA_NODE_CREDENTIAL",
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
]);

/** Sanitizes child LSP environment (strips Pika/LLM secrets, keeps AWS_* intact, augments absolute PATH). */
export function buildSanitizedLspEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	options: { userHome?: string; extraEnv?: Record<string, string> } = {},
): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(baseEnv)) {
		if (STRIPPED_LSP_ENV_KEYS.has(k) || v === undefined) continue;
		clean[k] = v;
	}
	const userHome = options.userHome ?? homedir();
	const currentParts = (clean.PATH ?? "").split(":").filter((p) => p.length > 0 && isAbsolute(p));
	const augmented = [
		...currentParts,
		...POSIX_STANDARD_BINS,
		dirname(process.execPath),
		join(userHome, ".local", "bin"),
		join(userHome, ".cargo", "bin"),
		join(userHome, "go", "bin"),
		"/usr/local/go/bin",
	];
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const p of augmented) {
		const r = resolve(p);
		if (!seen.has(r)) {
			seen.add(r);
			deduped.push(r);
		}
	}
	clean.PATH = deduped.join(":");
	if (options.extraEnv) {
		for (const [k, v] of Object.entries(options.extraEnv)) clean[k] = v;
	}
	return clean;
}

/** Walks upward from `startDir` (bounded by `stopDir` and LSP root policy) looking for any marker filename. */
function findNearestMarkerDir(
	startDir: string,
	markers: readonly string[],
	policy: PathPolicyOptions,
	stopDir?: string,
	predicate?: (markerPath: string) => boolean,
): string | undefined {
	let cursor = resolveRealPathForPolicy(startDir);
	const boundary = stopDir ? resolveRealPathForPolicy(stopDir) : undefined;
	for (;;) {
		if (!isAllowedLspRoot(cursor, policy)) return undefined;
		if (boundary && !inside(cursor, boundary)) return undefined;
		for (const marker of markers) {
			const candidate = join(cursor, marker);
			if (existsSync(candidate) && (!predicate || predicate(candidate))) {
				return cursor;
			}
		}
		if (boundary && cursor === boundary) return undefined;
		const parent = dirname(cursor);
		if (parent === cursor) return undefined;
		cursor = parent;
	}
}

async function resolveGitWorktreeTop(dir: string): Promise<string | undefined> {
	const result = await execGit(["-C", dir, "rev-parse", "--show-toplevel"], { timeout: 5_000 });
	if (result.code !== 0) return undefined;
	const printed = result.stdout.toString("utf8").trim();
	if (!printed) return undefined;
	try {
		return realpathSync(printed);
	} catch {
		return undefined;
	}
}

/**
 * Resolves canonical `projectRoot` for `(serverId, canonicalFilePath)` per RFC-011 §4.1.2 #4.
 * Always enforces `assertAllowedLspRoot` on the returned root.
 */
export async function resolveLspProjectRoot(
	serverId: string,
	canonicalFilePath: string,
	options: {
		rootPathHint?: string;
		policy: PathPolicyOptions;
		gitTopCache?: Map<string, { at: number; top: string | undefined }>;
	},
): Promise<string> {
	const fileDir = dirname(canonicalFilePath);
	const { policy } = options;

	let validatedHint: string | undefined;
	if (options.rootPathHint) {
		const resolvedHint = resolveRealPathForPolicy(options.rootPathHint);
		if (isAllowedLspRoot(resolvedHint, policy) && inside(canonicalFilePath, resolvedHint)) {
			validatedHint = resolvedHint;
		}
	}

	const getGitTop = async (): Promise<string | undefined> => {
		const cache = options.gitTopCache;
		const now = Date.now();
		if (cache) {
			const hit = cache.get(fileDir);
			if (hit && now - hit.at < 30_000) return hit.top;
		}
		const top = await resolveGitWorktreeTop(fileDir);
		const safeTop = top && isAllowedLspRoot(top, policy) ? top : undefined;
		if (cache) {
			if (cache.size >= 128) {
				const oldest = cache.keys().next().value;
				if (oldest !== undefined) cache.delete(oldest);
			}
			cache.set(fileDir, { at: now, top: safeTop });
		}
		return safeTop;
	};

	let candidate: string | undefined;
	if (serverId === "vtsls") {
		const gitTop = await getGitTop();
		if (gitTop) {
			candidate = gitTop;
		} else {
			candidate =
				findNearestMarkerDir(fileDir, ["tsconfig.json", "jsconfig.json", "package.json"], policy, validatedHint) ??
				validatedHint ??
				fileDir;
		}
	} else if (serverId === "basedpyright") {
		const gitTop = await getGitTop();
		const bound = gitTop ?? validatedHint;
		candidate = findNearestMarkerDir(fileDir, ["pyproject.toml", "pyrightconfig.json"], policy, bound) ?? bound ?? fileDir;
	} else if (serverId === "rust-analyzer") {
		const gitTop = await getGitTop();
		const bound = gitTop ?? validatedHint;
		const workspaceDir = findNearestMarkerDir(fileDir, ["Cargo.toml"], policy, bound, (cargoPath) => {
			try {
				return /^\s*\[workspace\]/m.test(readFileSync(cargoPath, "utf8"));
			} catch {
				return false;
			}
		});
		candidate = workspaceDir ?? findNearestMarkerDir(fileDir, ["Cargo.toml"], policy, bound) ?? bound ?? fileDir;
	} else {
		candidate = (await getGitTop()) ?? validatedHint ?? fileDir;
	}

	const resolved = resolveRealPathForPolicy(candidate);
	assertAllowedLspRoot(resolved, policy);
	return resolved;
}

/**
 * Discovers validated host-mode read-only stdlib directories adjacent to a resolved host binary
 * (e.g. TypeScript `lib/` next to a host-installed `vtsls`), strictly passing `isDeniedNodePath === false`.
 */
export function discoverHostReadableRoots(serverId: string, binaryPath: string, policy: PathPolicyOptions): string[] {
	const roots: string[] = [];
	const tryAdd = (dir: string) => {
		if (!existsSync(dir)) return;
		try {
			const real = realpathSync(dir);
			if (!isDeniedNodePath(real, policy) && !roots.includes(real)) {
				roots.push(real);
			}
		} catch {
			// Ignore unreadable candidate.
		}
	};

	if (serverId === "vtsls") {
		// Common layouts: <pkg>/bin/vtsls.js -> <pkg>/node_modules/typescript/lib OR sibling @vtsls/language-service/node_modules/typescript/lib
		const binDir = dirname(binaryPath);
		const pkgRoot = dirname(binDir);
		const parentScope = dirname(pkgRoot);
		const nodeModulesRoot = dirname(parentScope);
		tryAdd(join(pkgRoot, "node_modules", "typescript", "lib"));
		tryAdd(join(pkgRoot, "node_modules", "@vtsls", "language-service", "node_modules", "typescript", "lib"));
		tryAdd(join(nodeModulesRoot, "@vtsls", "language-service", "node_modules", "typescript", "lib"));
		tryAdd(join(nodeModulesRoot, "typescript", "lib"));
	}
	return roots;
}
