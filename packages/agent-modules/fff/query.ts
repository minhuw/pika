import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "./paths.ts";

const GLOB_RE = /[*?[{]/;
const FILE_EXT_RE = /\.[a-zA-Z][a-zA-Z0-9]{0,9}$/;

// FFF expands braces before it reads character classes and splits the query on
// spaces, so `[{]` and `[ ]` do not work. Match those characters by negating the
// rest of ASCII instead.
const GLOB_ESCAPES: Record<string, string> = {
	" ": "[!\x01-\x1f!-\x7f]",
	"{": "[!\x01-z|-\x7f]",
	"}": "[!\x01-|~-\x7f]",
};

// Constraint matching exactly one file, or null when `relativePath` is not an
// existing file under `cwd`. The parser reads a bare `LICENSE` as search text and
// `LICENSE/` as a directory; the empty `{,}` alternation makes it a glob, and the
// leading `./` makes ffgrep honor that glob for root-level files too.
function exactFileConstraint(relativePath: string, cwd: string): string | null {
	const absolute = path.resolve(cwd, relativePath);
	const relative = path.relative(cwd, absolute);
	if (isOutsideWorkspaceRelativePath(relative)) return null;
	try {
		if (!fs.statSync(absolute).isFile()) return null;
	} catch {
		return null;
	}
	const escaped = relative
		.replaceAll(path.sep, "/")
		.replace(/[*?[\\{} ]/g, (char) => GLOB_ESCAPES[char] ?? `[${char}]`);
	return `./${escaped}{,}`;
}

export function normalizePathConstraint(pathConstraint: string, cwd?: string): string | null {
	let trimmed = pathConstraint.trim();
	if (!trimmed) return trimmed;

	if (path.isAbsolute(trimmed)) {
		if (!cwd) throw new Error(`Path constraint must be relative to the workspace: ${pathConstraint}`);
		const relative = path.relative(cwd, trimmed).replaceAll(path.sep, "/");
		if (relative === "") return null;
		if (relative.startsWith("../") || relative === ".." || path.isAbsolute(relative)) {
			throw new Error(`Path constraint must be relative to the workspace: ${pathConstraint}`);
		}
		trimmed = relative;
	}

	if (trimmed === "." || trimmed === "./") return null;
	if (trimmed.startsWith("./")) trimmed = trimmed.slice(2);
	if (trimmed === "**" || trimmed === "**/" || trimmed === "**/*") return null;

	// Collapse simple trailing recursive directory globs (e.g. `.agents/**`) to directory prefixes
	// because FFF's glob matcher can treat hidden-dir root globs as empty; keep file globs intact.
	const recursiveDir = trimmed.match(/^(.*)\/\*\*(?:\/\*)?$/);
	if (recursiveDir?.[1] && !GLOB_RE.test(recursiveDir[1])) return `${recursiveDir[1]}/`;

	if (trimmed.startsWith("/") || trimmed.endsWith("/")) return trimmed;
	const hasExtension = FILE_EXT_RE.test(trimmed.split("/").pop() ?? "");
	// Existing file without an extension (`Dockerfile`). Checked before globs
	// because a real path may contain glob characters (`app/[id]/Dockerfile`).
	if (!hasExtension && cwd) {
		const exactFile = exactFileConstraint(trimmed, cwd);
		if (exactFile) return exactFile;
	}
	if (GLOB_RE.test(trimmed)) return trimmed;
	if (hasExtension) return trimmed;
	return `${trimmed}/`;
}

// Exclusions are emitted as `!<constraint>` tokens; strip any leading `!` to avoid double-negation.
export function normalizeExcludes(exclude: string | string[] | undefined, cwd?: string): string[] {
	if (!exclude) return [];
	const out: string[] = [];
	for (const raw of Array.isArray(exclude) ? exclude : [exclude]) {
		for (const part of raw.split(/[,\s]+/)) {
			const token = part.trim();
			if (!token) continue;
			const normalized = normalizePathConstraint(token.startsWith("!") ? token.slice(1) : token, cwd);
			if (normalized) out.push(`!${normalized}`);
		}
	}
	return out;
}

export function buildQuery(pathConstraint: string | undefined, pattern: string, exclude?: string | string[], cwd?: string): string {
	const normalized = pathConstraint ? normalizePathConstraint(pathConstraint, cwd) : null;
	return [...(normalized ? [normalized] : []), ...normalizeExcludes(exclude, cwd), pattern].join(" ");
}

// Split an absolute path into the deepest existing ancestor directory and a relative suffix.
export function resolveAuxRoot(absPath: string): { root: string; suffix: string } | null {
	const trimmed = path.normalize(absPath.trim()).replace(/\/+$/, "") || "/";
	if (!path.isAbsolute(trimmed)) return null;
	if (trimmed === path.sep) return { root: path.sep, suffix: "" };

	const parts = trimmed.split(path.sep);
	const firstGlob = parts.findIndex((p) => GLOB_RE.test(p));
	const boundary = firstGlob === -1 ? parts.length : firstGlob;

	for (let i = boundary; i > 0; i--) {
		const candidate = parts.slice(0, i).join(path.sep) || path.sep;
		let stat: fs.Stats;
		try {
			stat = fs.statSync(candidate);
		} catch {
			continue;
		}
		if (stat.isFile()) {
			return { root: parts.slice(0, i - 1).join(path.sep) || path.sep, suffix: parts.slice(i - 1).join("/") };
		}
		return { root: candidate, suffix: parts.slice(i).join("/") };
	}
	return null;
}

export function isOutsideWorkspaceRelativePath(relativePath: string): boolean {
	return path.isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith(`..${path.sep}`);
}

// Route absolute, `~/`, and escaping `../` paths outside cwd to an aux root; return null for workspace paths.
export function routePathConstraint(pathConstraint: string | undefined, cwd: string): { root: string; suffix: string } | null {
	let candidate = pathConstraint?.trim();
	if (!candidate) return null;
	if (candidate === "~" || candidate.startsWith("~/")) {
		candidate = path.join(HOME_DIR, candidate.slice(1));
	}
	if (!path.isAbsolute(candidate)) {
		if (candidate !== ".." && !candidate.startsWith("../")) return null;
		candidate = path.resolve(cwd, candidate);
	}
	return isOutsideWorkspaceRelativePath(path.relative(cwd, candidate)) ? resolveAuxRoot(candidate) : null;
}

export function rootCovers(root: string, target: string): boolean {
	return root === target || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}
