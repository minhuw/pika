import type { ReactElement } from "react";
import { cn } from "./ui";

export type FileIconKind =
	| "folder"
	| "rust"
	| "typescript"
	| "react"
	| "javascript"
	| "python"
	| "go"
	| "json"
	| "markdown"
	| "css"
	| "html"
	| "shell"
	| "config"
	| "sql"
	| "docker"
	| "git"
	| "image"
	| "code"
	| "file";

export interface ParsedFileLink {
	/** Normalized `file://...` href preserved for rendering/tooltip. */
	href: string;
	/** Decoded filesystem path (POSIX `/...` or Windows `C:/...`). */
	path: string;
	/** Trailing segment suitable as short display label. */
	basename: string;
	/** True when the path ends with `/` (directory reference). */
	isDir: boolean;
	/** Optional 1-based start line from `#L10` / `#L10-L20` / `:10`. */
	line?: number;
	/** Optional 1-based end line from `#L10-L20`. */
	endLine?: number;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const HASH_LINE_RE = /^L(\d+)(?:-L?(\d+))?$/i;
const PATH_COLON_LINE_RE = /:(\d+)(?::\d+)?$/;
const WINDOWS_DRIVE_RE = /^\/([A-Za-z]:\/.*)$/;

function safeDecodePath(raw: string): string | null {
	try {
		return decodeURIComponent(raw);
	} catch {
		return null;
	}
}

function parsePositiveInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const n = Number.parseInt(raw, 10);
	return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Parses a local `file://` href (`file:///abs/path`, `file:///abs/path#L10-L20`, or
 * `file://localhost/abs/path`) into a safe normalized file reference.
 * Rejects non-local hosts (`file://remote-host/...`), control characters, and empty paths.
 */
export function parseFileLinkHref(href: string | undefined): ParsedFileLink | null {
	if (!href || typeof href !== "string") return null;
	const trimmed = href.trim();
	if (!/^file:\/\//i.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) return null;

	const rest = trimmed.slice("file://".length);
	let rawPathAndHash: string;
	if (rest.startsWith("/")) {
		rawPathAndHash = rest;
	} else if (/^localhost\//i.test(rest)) {
		rawPathAndHash = rest.slice("localhost".length);
	} else {
		// Reject remote host file:// URLs.
		return null;
	}

	const hashIdx = rawPathAndHash.indexOf("#");
	let rawPath = hashIdx >= 0 ? rawPathAndHash.slice(0, hashIdx) : rawPathAndHash;
	const rawHash = hashIdx >= 0 ? rawPathAndHash.slice(hashIdx + 1) : "";
	const queryIdx = rawPath.indexOf("?");
	if (queryIdx >= 0) rawPath = rawPath.slice(0, queryIdx);

	let decoded = safeDecodePath(rawPath);
	if (!decoded || CONTROL_CHAR_RE.test(decoded)) return null;

	let line: number | undefined;
	let endLine: number | undefined;
	if (rawHash) {
		const m = HASH_LINE_RE.exec(rawHash);
		if (m) {
			line = parsePositiveInt(m[1]);
			endLine = parsePositiveInt(m[2]);
			if (line !== undefined && endLine !== undefined && endLine < line) endLine = line;
		}
	}

	if (line === undefined) {
		const colon = PATH_COLON_LINE_RE.exec(decoded);
		if (colon) {
			line = parsePositiveInt(colon[1]);
			decoded = decoded.slice(0, colon.index);
		}
	}

	const win = WINDOWS_DRIVE_RE.exec(decoded);
	const normalizedPath = win ? win[1]! : decoded;
	if (!normalizedPath || normalizedPath === "/") return null;

	const isDir = normalizedPath.endsWith("/");
	const stripped = isDir ? normalizedPath.replace(/\/+$/, "") : normalizedPath;
	const slash = stripped.lastIndexOf("/");
	const basename = slash >= 0 ? stripped.slice(slash + 1) : stripped;
	if (!basename) return null;

	return {
		href: trimmed,
		path: isDir ? stripped : normalizedPath,
		basename: isDir ? `${basename}/` : basename,
		isDir,
		...(line !== undefined ? { line } : {}),
		...(endLine !== undefined ? { endLine } : {}),
	};
}

/** Formats a parsed file link for hover tooltips (full path plus optional `:L10-L20`). */
export function formatFileLinkTitle(parsed: Pick<ParsedFileLink, "path" | "line" | "endLine">): string {
	if (parsed.line === undefined) return parsed.path;
	return parsed.endLine !== undefined && parsed.endLine !== parsed.line
		? `${parsed.path}:${parsed.line}-${parsed.endLine}`
		: `${parsed.path}:${parsed.line}`;
}

const EXACT_NAME_KIND: Readonly<Record<string, FileIconKind>> = {
	dockerfile: "docker",
	"docker-compose.yml": "docker",
	"docker-compose.yaml": "docker",
	"compose.yml": "docker",
	"compose.yaml": "docker",
	".gitignore": "git",
	".gitattributes": "git",
	".gitmodules": "git",
	".dockerignore": "docker",
	makefile: "shell",
	justfile: "shell",
	"cargo.toml": "rust",
	"cargo.lock": "rust",
	"package.json": "json",
	"tsconfig.json": "typescript",
};

const EXT_KIND: Readonly<Record<string, FileIconKind>> = {
	rs: "rust",
	ts: "typescript",
	mts: "typescript",
	cts: "typescript",
	tsx: "react",
	jsx: "react",
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	pyi: "python",
	go: "go",
	json: "json",
	jsonc: "json",
	jsonl: "json",
	md: "markdown",
	mdx: "markdown",
	css: "css",
	scss: "css",
	sass: "css",
	less: "css",
	html: "html",
	htm: "html",
	xml: "html",
	svg: "html",
	sh: "shell",
	bash: "shell",
	zsh: "shell",
	fish: "shell",
	toml: "config",
	yaml: "config",
	yml: "config",
	ini: "config",
	conf: "config",
	env: "config",
	lock: "config",
	tf: "config",
	tfvars: "config",
	hcl: "config",
	sql: "sql",
	sqlite: "sql",
	db: "sql",
	dockerfile: "docker",
	png: "image",
	jpg: "image",
	jpeg: "image",
	gif: "image",
	webp: "image",
	ico: "image",
	avif: "image",
	c: "code",
	h: "code",
	cc: "code",
	cpp: "code",
	hpp: "code",
	java: "code",
	kt: "code",
	kts: "code",
	swift: "code",
	rb: "code",
	php: "code",
	lua: "code",
	zig: "code",
	vue: "code",
	svelte: "code",
	astro: "html",
	graphql: "code",
	gql: "code",
	proto: "code",
	prisma: "sql",
	nix: "config",
	cs: "code",
	dart: "code",
	scala: "code",
	ex: "code",
	exs: "code",
};

export interface ParsedInlineFileRef {
	/** Normalized file path without trailing `:line` or `#Lline` suffix. */
	path: string;
	/** Basename of the referenced file (e.g. `global.css`). */
	basename: string;
	/** Semantic file-type icon kind. */
	kind: FileIconKind;
	/** Optional 1-based start line from `:273`, `:273:10`, `:273-290`, or `#L273-L290`. */
	line?: number;
	/** Optional 1-based end line. */
	endLine?: number;
}

const INLINE_DISALLOWED_CHARS_RE = /[\s\u0000-\u001f\u007f"'`()[\]{}<>=;?*|$&%!^,\\]/;
const INLINE_COLON_RANGE_RE = /:(\d+)(?::\d+|-(?:L)?(\d+))?$/;
const INLINE_HASH_RANGE_RE = /#L(\d+)(?:-L?(\d+))?$/i;
const AMBIGUOUS_SINGLE_CHAR_EXTS = new Set(["c", "h"]);
const AMBIGUOUS_BARE_PROP_EXTS = new Set(["env", "db", "lock"]);
const KNOWN_LOCKFILES = new Set([
	"cargo.lock",
	"yarn.lock",
	"bun.lock",
	"uv.lock",
	"flake.lock",
	"poetry.lock",
	"gemfile.lock",
	"composer.lock",
	"pdm.lock",
]);
const NON_FILE_RECEIVER_PREFIXES = new Set(["this", "self", "super", "process", "window", "document", "console", "globalthis", "import"]);

function classifyExactKnownFile(lowerName: string): FileIconKind | null {
	const exact = EXACT_NAME_KIND[lowerName];
	if (exact) return exact;
	if (KNOWN_LOCKFILES.has(lowerName)) return lowerName === "cargo.lock" ? "rust" : "config";
	if (lowerName.startsWith("dockerfile.") || lowerName.endsWith(".dockerfile")) return "docker";
	if (lowerName === ".env" || lowerName.startsWith(".env.")) return "config";
	if (lowerName.startsWith("tsconfig.") && lowerName.endsWith(".json")) return "typescript";
	return null;
}

/**
 * Parses an inline Markdown code token (e.g. `` `global.css:273` ``, `` `src/app.tsx:10-24` ``,
 * `` `Cargo.toml` ``, `` `schema.rs#L12` ``) into a typed file reference when unambiguous.
 * Strictly rejects commands, URLs, flags, directory paths, version numbers, and common member expressions.
 */
export function parseInlineFileRef(raw: string): ParsedInlineFileRef | null {
	if (!raw || raw.length < 2 || raw.length > 260) return null;
	if (INLINE_DISALLOWED_CHARS_RE.test(raw)) return null;
	if (raw.includes("://") || raw.endsWith("/")) return null;
	if (raw.startsWith("-") || raw.startsWith("@") || raw.startsWith("#")) return null;

	let pathPart = raw;
	let line: number | undefined;
	let endLine: number | undefined;

	const hashMatch = INLINE_HASH_RANGE_RE.exec(pathPart);
	if (hashMatch) {
		line = parsePositiveInt(hashMatch[1]);
		endLine = parsePositiveInt(hashMatch[2]);
		if (line !== undefined && endLine !== undefined && endLine < line) endLine = line;
		pathPart = pathPart.slice(0, hashMatch.index);
	} else {
		const colonMatch = INLINE_COLON_RANGE_RE.exec(pathPart);
		if (colonMatch) {
			line = parsePositiveInt(colonMatch[1]);
			endLine = parsePositiveInt(colonMatch[2]);
			if (line !== undefined && endLine !== undefined && endLine < line) endLine = line;
			pathPart = pathPart.slice(0, colonMatch.index);
		}
	}

	if (!pathPart || pathPart.includes("#")) return null;
	// Allow only Windows drive colon (`C:/...`); reject `node:sqlite`, `std::fs`, etc.
	const colonIdx = pathPart.indexOf(":");
	if (colonIdx >= 0 && !(colonIdx === 1 && /^[A-Za-z]:\//.test(pathPart) && pathPart.indexOf(":", 2) === -1)) {
		return null;
	}

	const hasSlash = pathPart.includes("/");
	const slash = pathPart.lastIndexOf("/");
	const basename = slash >= 0 ? pathPart.slice(slash + 1) : pathPart;
	if (!basename || basename === "." || basename === ".." || basename.endsWith(".")) return null;

	const lowerName = basename.toLowerCase();
	const exactKind = classifyExactKnownFile(lowerName);
	if (exactKind) {
		return {
			path: pathPart,
			basename,
			kind: exactKind,
			...(line !== undefined ? { line } : {}),
			...(endLine !== undefined ? { endLine } : {}),
		};
	}

	const dot = lowerName.lastIndexOf(".");
	if (dot <= 0 || dot >= lowerName.length - 1) return null;
	const stem = lowerName.slice(0, dot);
	const ext = lowerName.slice(dot + 1);
	const kind = EXT_KIND[ext];
	if (!kind) return null;

	if (!hasSlash) {
		// Reject member chains (`a.b.c.ts`) and common code receivers (`process.env`, `this.db`, `window.css`).
		const firstDot = stem.indexOf(".");
		const leadingSegment = firstDot >= 0 ? stem.slice(0, firstDot) : stem;
		if (NON_FILE_RECEIVER_PREFIXES.has(leadingSegment)) return null;
		let dotCount = 1;
		for (let i = 0; i < stem.length; i++) {
			if (stem.charCodeAt(i) === 46) dotCount++;
		}
		if (dotCount > 2) return null;
		if (AMBIGUOUS_BARE_PROP_EXTS.has(ext)) return null;
		if (AMBIGUOUS_SINGLE_CHAR_EXTS.has(ext) && line === undefined) return null;
		if (stem.length < 2 && line === undefined) return null;
	}

	return {
		path: pathPart,
		basename,
		kind,
		...(line !== undefined ? { line } : {}),
		...(endLine !== undefined ? { endLine } : {}),
	};
}

function normalizeRelativeCandidate(filePath: string, normRoot: string): string {
	const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
	if (filePath.startsWith(prefix)) return filePath.slice(prefix.length).replace(/^\/+/, "");
	return filePath.replace(/^\.\//, "").replace(/^\/+/, "");
}

function indexUniqueBasenames(paths: readonly string[]): Map<string, string | null> {
	const map = new Map<string, string | null>();
	for (const rel of paths) {
		const slash = rel.lastIndexOf("/");
		const base = slash >= 0 ? rel.slice(slash + 1) : rel;
		if (!base) continue;
		const existing = map.get(base);
		if (existing === undefined) map.set(base, rel);
		else if (existing !== rel) map.set(base, null);
	}
	return map;
}

export interface WorkspaceFileIndex {
	readonly normRoot: string;
	readonly normalizedPaths: readonly string[];
	readonly exactSet: ReadonlySet<string>;
	readonly byBasename: ReadonlyMap<string, string | null>;
}

export interface WorkspaceRecentFileIndex {
	readonly exactSet: ReadonlySet<string>;
	readonly byBasename: ReadonlyMap<string, string | null>;
}

/** Builds the O(F) workspace repository file index depending only on `(root, filePaths)`. */
export function createWorkspaceFileIndex(root: string | undefined, filePaths: readonly string[]): WorkspaceFileIndex | undefined {
	const trimmedRoot = root?.trim();
	if (!trimmedRoot) return undefined;
	const normRoot = trimmedRoot === "/" ? "/" : trimmedRoot.replace(/\/+$/, "");
	const normalizedPaths: string[] = [];
	const exactSet = new Set<string>();
	for (let i = 0; i < filePaths.length; i++) {
		const rel = normalizeRelativeCandidate(filePaths[i]!, normRoot);
		if (rel.length > 0) {
			normalizedPaths.push(rel);
			exactSet.add(rel);
		}
	}
	const byBasename = indexUniqueBasenames(normalizedPaths);
	return { normRoot, normalizedPaths, exactSet, byBasename };
}

/** Builds the small O(C) index for recently changed workspace files used for basename disambiguation. */
export function createWorkspaceRecentIndex(normRoot: string, recentFilePaths?: readonly string[]): WorkspaceRecentFileIndex | undefined {
	if (!recentFilePaths || recentFilePaths.length === 0) return undefined;
	const normalizedRecent: string[] = [];
	const exactSet = new Set<string>();
	for (let i = 0; i < recentFilePaths.length; i++) {
		const rel = normalizeRelativeCandidate(recentFilePaths[i]!, normRoot);
		if (rel.length > 0) {
			normalizedRecent.push(rel);
			exactSet.add(rel);
		}
	}
	if (normalizedRecent.length === 0) return undefined;
	return { exactSet, byBasename: indexUniqueBasenames(normalizedRecent) };
}

/** Resolves an inline Markdown file reference against a prebuilt `WorkspaceFileIndex` and optional `WorkspaceRecentFileIndex`. */
export function resolveWorkspaceFile(index: WorkspaceFileIndex, rawPath: string, recent?: WorkspaceRecentFileIndex): string | undefined {
	if (!rawPath) return undefined;
	if (rawPath.startsWith("/") || /^[A-Za-z]:\//.test(rawPath)) return rawPath;
	const clean = rawPath.replace(/^\.\//, "");
	if (!clean || clean.startsWith("../") || clean.includes("/../")) return undefined;

	const joinRoot = (rel: string) => (index.normRoot === "/" ? `/${rel}` : `${index.normRoot}/${rel}`);

	if (index.exactSet.has(clean) || recent?.exactSet.has(clean)) return joinRoot(clean);

	if (!clean.includes("/")) {
		const match = index.byBasename.get(clean);
		if (match) return joinRoot(match);
		const recentMatch = recent?.byBasename.get(clean);
		if (recentMatch) return joinRoot(recentMatch);
		return undefined;
	}

	// Unique path-suffix match (e.g. `styles/global.css` -> `src/styles/global.css`).
	const suffix = `/${clean}`;
	let suffixMatch: string | undefined;
	for (const rel of index.normalizedPaths) {
		if (rel.endsWith(suffix)) {
			if (suffixMatch !== undefined && suffixMatch !== rel) return undefined;
			suffixMatch = rel;
		}
	}
	return suffixMatch ? joinRoot(suffixMatch) : undefined;
}

/**
 * Builds an O(1) resolver mapping inline Markdown file references (like `global.css` or `src/styles/global.css`)
 * to absolute workspace paths under `root`. Ambiguous basenames only resolve when uniquely disambiguated by
 * `recentFilePaths` (files modified in the active workspace).
 */
export function createWorkspaceFileResolver(
	root: string | undefined,
	filePaths: readonly string[],
	recentFilePaths?: readonly string[],
): ((rawPath: string) => string | undefined) | undefined {
	const index = createWorkspaceFileIndex(root, filePaths);
	if (!index) return undefined;
	const recent = createWorkspaceRecentIndex(index.normRoot, recentFilePaths);
	return (rawPath: string): string | undefined => resolveWorkspaceFile(index, rawPath, recent);
}

/** Classifies a file or directory path into a semantic `FileIconKind`. */
export function classifyFileIcon(filePath: string, isDir = false): FileIconKind {
	if (isDir || filePath.endsWith("/")) return "folder";
	const clean = filePath.replace(/\/+$/, "");
	const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
	const name = (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase();
	if (!name) return "file";

	const exact = EXACT_NAME_KIND[name];
	if (exact) return exact;
	if (name.startsWith("dockerfile.") || name.endsWith(".dockerfile")) return "docker";
	if (name.startsWith(".env")) return "config";
	if (name.startsWith("tsconfig.") && name.endsWith(".json")) return "typescript";

	const dot = name.lastIndexOf(".");
	if (dot > 0 && dot < name.length - 1) {
		const ext = name.slice(dot + 1);
		const kind = EXT_KIND[ext];
		if (kind) return kind;
	}
	return "file";
}

function renderGlyph(kind: FileIconKind): ReactElement {
	switch (kind) {
		case "folder":
			return (
				<>
					<path
						d="M2.25 4.25A1.25 1.25 0 0 1 3.5 3h2.65c.38 0 .74.17.98.47l.62.78h4.75a1.25 1.25 0 0 1 1.25 1.25v6.25A1.25 1.25 0 0 1 12.5 13h-9a1.25 1.25 0 0 1-1.25-1.25v-7.5Z"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinejoin="round"
					/>
				</>
			);
		case "rust":
			return (
				<>
					<circle
						cx="8"
						cy="8"
						r="5.5"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeDasharray="2.3 1.15"
					/>
					<path
						d="M5.75 10.6V5.55h2.45c1.1 0 1.75.56 1.75 1.48 0 .7-.4 1.18-1.08 1.38l1.28 2.19H8.82l-1.1-2h-.78v2H5.75Zm1.19-2.92h1.1c.48 0 .76-.24.76-.64 0-.38-.28-.6-.76-.6h-1.1v1.24Z"
						fill="currentColor"
					/>
				</>
			);
		case "typescript":
			return (
				<>
					<rect
						x="2"
						y="2"
						width="12"
						height="12"
						rx="2.2"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M4.2 6.2h3.4v1H6.45v3.6h-1.1V7.2H4.2v-1Zm4.1 3.55c.34.25.8.4 1.32.4.55 0 .88-.2.88-.52 0-.3-.2-.45-.86-.62l-.38-.1c-.82-.22-1.25-.62-1.25-1.3 0-.82.7-1.41 1.76-1.41.64 0 1.18.17 1.56.45l-.44.84c-.33-.22-.72-.35-1.13-.35-.47 0-.75.18-.75.46 0 .27.2.42.82.58l.39.1c.92.24 1.35.64 1.35 1.34 0 .88-.73 1.46-1.88 1.46-.75 0-1.36-.2-1.8-.53l.41-.8Z"
						fill="currentColor"
					/>
				</>
			);
		case "react":
			return (
				<>
					<circle cx="8" cy="8" r="1.35" fill="currentColor" />
					<ellipse cx="8" cy="8" rx="6" ry="2.45" fill="none" stroke="currentColor" strokeWidth="1.15" />
					<ellipse cx="8" cy="8" rx="6" ry="2.45" fill="none" stroke="currentColor" strokeWidth="1.15" transform="rotate(60 8 8)" />
					<ellipse cx="8" cy="8" rx="6" ry="2.45" fill="none" stroke="currentColor" strokeWidth="1.15" transform="rotate(120 8 8)" />
				</>
			);
		case "javascript":
			return (
				<>
					<rect
						x="2"
						y="2"
						width="12"
						height="12"
						rx="2.2"
						fill="currentColor"
						fillOpacity="0.18"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M7.15 6.1v3.2c0 1.05-.58 1.65-1.6 1.65-.56 0-1.02-.17-1.33-.45l.47-.82c.2.18.45.3.74.3.42 0 .64-.24.64-.73V6.1h1.08Zm1.25 3.65c.34.25.8.4 1.32.4.55 0 .88-.2.88-.52 0-.3-.2-.45-.86-.62l-.38-.1c-.82-.22-1.25-.62-1.25-1.3 0-.82.7-1.41 1.76-1.41.64 0 1.18.17 1.56.45l-.44.84c-.33-.22-.72-.35-1.13-.35-.47 0-.75.18-.75.46 0 .27.2.42.82.58l.39.1c.92.24 1.35.64 1.35 1.34 0 .88-.73 1.46-1.88 1.46-.75 0-1.36-.2-1.8-.53l.41-.8Z"
						fill="currentColor"
					/>
				</>
			);
		case "python":
			return (
				<>
					<path
						d="M7.9 2.2c-2.1 0-2.7.9-2.7 2.05V5.6h2.8v.65H4.1c-1.05 0-1.9.8-1.9 2.25 0 1.45.75 2.2 1.8 2.2h.95V9.45c0-1.1.85-1.95 2-1.95h2.55c.9 0 1.6-.7 1.6-1.6V4.25c0-1.15-.85-2.05-3.2-2.05Zm-1.2 1.15a.65.65 0 1 1 0 1.3.65.65 0 0 1 0-1.3Z"
						fill="currentColor"
					/>
					<path
						d="M8.1 13.8c2.1 0 2.7-.9 2.7-2.05V10.4H8v-.65h3.9c1.05 0 1.9-.8 1.9-2.25 0-1.45-.75-2.2-1.8-2.2h-.95v1.25c0 1.1-.85 1.95-2 1.95H6.5c-.9 0-1.6.7-1.6 1.6v1.65c0 1.15.85 2.05 3.2 2.05Zm1.2-1.15a.65.65 0 1 1 0-1.3.65.65 0 0 1 0 1.3Z"
						fill="currentColor"
						fillOpacity="0.65"
					/>
				</>
			);
		case "go":
			return (
				<>
					<rect
						x="1.75"
						y="3.5"
						width="12.5"
						height="9"
						rx="2.5"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M6.85 8.1v1.45c-.38.28-.86.44-1.42.44-1.22 0-2.08-.8-2.08-1.99 0-1.2.88-2 2.13-2 .66 0 1.18.2 1.54.54l-.56.68c-.24-.22-.56-.34-.94-.34-.68 0-1.15.46-1.15 1.12 0 .67.45 1.13 1.12 1.13.24 0 .45-.05.61-.14V8.7h-.72v-.6h1.47Zm3.7 1.89c-1.2 0-2.03-.8-2.03-1.99s.83-2 2.03-2 2.03.8 2.03 2-.83 1.99-2.03 1.99Zm0-.88c.6 0 1.02-.45 1.02-1.11s-.42-1.12-1.02-1.12-1.02.46-1.02 1.12.42 1.11 1.02 1.11Z"
						fill="currentColor"
					/>
				</>
			);
		case "json":
			return (
				<>
					<path
						d="M5.75 3.25c-1.1 0-1.5.55-1.5 1.45v1.65c0 .7-.35 1.25-1.15 1.65.8.4 1.15.95 1.15 1.65v1.65c0 .9.4 1.45 1.5 1.45M10.25 3.25c1.1 0 1.5.55 1.5 1.45v1.65c0 .7.35 1.25 1.15 1.65-.8.4-1.15.95-1.15 1.65v1.65c0 .9-.4 1.45-1.5 1.45"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.45"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
					<circle cx="8" cy="8" r="1" fill="currentColor" />
				</>
			);
		case "markdown":
			return (
				<>
					<rect
						x="1.75"
						y="3.25"
						width="12.5"
						height="9.5"
						rx="2"
						fill="currentColor"
						fillOpacity="0.14"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M4 10.25v-4.5h1.1l1.25 1.75 1.25-1.75h1.1v4.5H7.65V7.5L6.35 9.2 5.05 7.5v2.75H4Zm6.35-4.5h1.1v2.55h.95L10.9 10.3l-1.5-2h.95V5.75Z"
						fill="currentColor"
					/>
				</>
			);
		case "css":
			return (
				<>
					<path
						d="M6.4 3.25 4.8 12.75M11.2 3.25l-1.6 9.5M3 6.25h10.25M2.75 9.75H13"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
						strokeLinecap="round"
					/>
				</>
			);
		case "html":
			return (
				<>
					<path
						d="M5.5 4.5 2.25 8 5.5 11.5M10.5 4.5 13.75 8 10.5 11.5M8.9 3.75 7.1 12.25"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "shell":
			return (
				<>
					<rect
						x="2"
						y="2.75"
						width="12"
						height="10.5"
						rx="2"
						fill="currentColor"
						fillOpacity="0.14"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M4.75 6 7 8l-2.25 2M8.25 10h3"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.35"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "config":
			return (
				<>
					<circle cx="8" cy="8" r="2.25" fill="none" stroke="currentColor" strokeWidth="1.35" />
					<path
						d="M8 2.25v1.6M8 12.15v1.6M2.25 8h1.6M12.15 8h1.6M3.95 3.95l1.15 1.15M10.9 10.9l1.15 1.15M12.05 3.95 10.9 5.1M5.1 10.9l-1.15 1.15"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.35"
						strokeLinecap="round"
					/>
				</>
			);
		case "sql":
			return (
				<>
					<ellipse cx="8" cy="4.4" rx="4.75" ry="1.8" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.2" />
					<path
						d="M3.25 4.4v7.2c0 1 2.13 1.8 4.75 1.8s4.75-.8 4.75-1.8V4.4M3.25 8c0 1 2.13 1.8 4.75 1.8s4.75-.8 4.75-1.8"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
				</>
			);
		case "docker":
			return (
				<>
					<rect
						x="2.25"
						y="7.5"
						width="11.5"
						height="5.25"
						rx="1.6"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<rect x="4" y="4.5" width="2.2" height="2" rx="0.4" fill="currentColor" />
					<rect x="6.9" y="4.5" width="2.2" height="2" rx="0.4" fill="currentColor" />
					<rect x="9.8" y="4.5" width="2.2" height="2" rx="0.4" fill="currentColor" />
				</>
			);
		case "git":
			return (
				<>
					<circle cx="5.25" cy="4.25" r="1.45" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<circle cx="10.75" cy="11.75" r="1.45" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<circle cx="5.25" cy="11.75" r="1.45" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<path
						d="M5.25 5.7v4.6M6.5 4.8c2.25.55 4.25 1.85 4.25 5.5"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.3"
						strokeLinecap="round"
					/>
				</>
			);
		case "image":
			return (
				<>
					<rect
						x="2.25"
						y="3"
						width="11.5"
						height="10"
						rx="1.8"
						fill="currentColor"
						fillOpacity="0.12"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<circle cx="5.75" cy="6.25" r="1.05" fill="currentColor" />
					<path
						d="m3.5 11.5 3.1-3.1 2.15 2.15 1.65-1.65 2.1 2.6"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "code":
			return (
				<>
					<path
						d="M4 2.25h5.25L12.5 5.5v8.25H4a.75.75 0 0 1-.75-.75V3A.75.75 0 0 1 4 2.25Z"
						fill="currentColor"
						fillOpacity="0.1"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<path
						d="M6.35 8 5.1 9.25 6.35 10.5M9.65 8l1.25 1.25-1.25 1.25"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		default:
			return (
				<>
					<path
						d="M4 2.25h5.25L12.5 5.5v8.25H4a.75.75 0 0 1-.75-.75V3A.75.75 0 0 1 4 2.25Z"
						fill="currentColor"
						fillOpacity="0.08"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<path d="M9 2.5v3.25h3.25M5.75 8.25h4.5M5.75 10.75h3" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
				</>
			);
	}
}

export interface FileTypeIconProps {
	path: string;
	isDir?: boolean;
	size?: number;
	className?: string;
}

/** Crisp 14px file-type icon shared across Markdown file links, File Explorer, and Changes lists. */
export function FileTypeIcon({ path, isDir = false, size = 14, className }: FileTypeIconProps) {
	const kind = classifyFileIcon(path, isDir);
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			aria-hidden="true"
			data-file-icon={kind}
			className={cn("inline-block shrink-0 file-icon", `file-icon-${kind}`, className)}
		>
			{renderGlyph(kind)}
		</svg>
	);
}
