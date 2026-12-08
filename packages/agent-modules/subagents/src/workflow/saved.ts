/**
 * saved.ts — Resolve `SubagentWorkflow({ name / scriptPath / script })` to workflow source on disk.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../internal-helpers.js";
import { isSymlink, isUnsafeName, safeReadFile } from "../memory.js";
import { isPackageResourceExcluded, packageWorkflowDirs, packageWorkflowFiles } from "../package-resources.js";
import { hasMetaDeclaration } from "./meta.js";
import { MAX_SCRIPT_LENGTH } from "./runtime.js";

const WORKFLOW_EXTENSION = ".js";

/** Saved workflow lookup roots, highest precedence first. */
export function savedWorkflowRoots(cwd: string): string[] {
	return [join(cwd, ".pi", "workflows"), join(cwd, ".agents", "workflows"), join(getAgentDir(), "workflows"), ...packageWorkflowDirs(cwd)];
}

export type SavedWorkflow = { ok: true; script: string; path: string } | { ok: false; message: string };

function readWorkflowAt(path: string): SavedWorkflow | undefined {
	const script = safeReadFile(path);
	if (script === undefined) return undefined;
	if (!hasMetaDeclaration(script)) {
		return {
			ok: false,
			message:
				`"${path}" is not a workflow script — it has no \`export const meta = { name, description }\` ` + "declaration. Nothing was run.",
		};
	}
	return { ok: true, script, path };
}

/** Read a saved workflow by name across project, workspace, user, and package roots. */
export function readSavedWorkflow(name: string, cwd: string): SavedWorkflow {
	const trimmed = name.trim();
	if (isUnsafeName(trimmed)) {
		return {
			ok: false,
			message:
				`"${name}" is not a usable workflow name. Use letters, digits, dots, hyphens and underscores only ` +
				"— a path is what `scriptPath` is for.",
		};
	}

	const roots = savedWorkflowRoots(cwd);
	for (const root of roots) {
		if (isSymlink(root)) continue;
		const path = join(root, `${trimmed}${WORKFLOW_EXTENSION}`);
		if (isPackageResourceExcluded(path, cwd, "workflows")) continue;
		const hit = readWorkflowAt(path);
		if (hit !== undefined) return hit;
	}

	const declared = packageWorkflowFiles(cwd).get(trimmed);
	if (declared !== undefined) {
		const hit = readWorkflowAt(declared);
		if (hit !== undefined) return hit;
	}

	const known = listSavedWorkflows(cwd);
	return {
		ok: false,
		message:
			`No saved workflow named "${trimmed}". Looked in: ${roots.join(", ")}. ` +
			(known.length > 0
				? `Available: ${known.join(", ")}.`
				: "Save one as `<name>.js` in one of those directories, or pass `script`/`scriptPath` instead."),
	};
}

/** Resolve a `scriptPath` or saved `name` reference to workflow source. */
export function resolveWorkflowSource(ref: { name?: string; scriptPath?: string }, cwd: string): SavedWorkflow {
	const path = ref.scriptPath?.trim();
	if (path) {
		const resolved = isAbsolute(path) ? path : join(cwd, path);
		try {
			return { ok: true, script: readFileSync(resolved, "utf-8"), path: resolved };
		} catch (err) {
			return { ok: false, message: `Could not read workflow script "${resolved}": ${errorMessage(err)}` };
		}
	}
	const name = ref.name?.trim();
	if (name) return readSavedWorkflow(name, cwd);
	return { ok: false, message: "A workflow reference needs a `name` or a `scriptPath`." };
}

/** List all deduplicated, sorted saved workflow names across roots and package files. */
export function listSavedWorkflows(cwd: string): string[] {
	const names = new Set<string>();
	for (const root of savedWorkflowRoots(cwd)) {
		if (!existsSync(root) || isSymlink(root)) continue;
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.endsWith(WORKFLOW_EXTENSION)) continue;
			const name = entry.slice(0, -WORKFLOW_EXTENSION.length);
			if (isUnsafeName(name)) continue;
			const path = join(root, entry);
			if (isPackageResourceExcluded(path, cwd, "workflows")) continue;
			if (isWorkflowFile(path)) names.add(name);
		}
	}
	for (const [name, path] of packageWorkflowFiles(cwd)) {
		if (!isUnsafeName(name) && isWorkflowFile(path)) names.add(name);
	}
	return [...names].sort();
}

function isWorkflowFile(path: string): boolean {
	try {
		if (statSync(path).size > MAX_SCRIPT_LENGTH) return false;
	} catch {
		return false;
	}
	const source = safeReadFile(path);
	return source !== undefined && hasMetaDeclaration(source);
}

/** Resolve which source a `SubagentWorkflow` call runs (`scriptPath` > `script` > `name`). */
export function resolveWorkflowScript(
	params: { script?: string; scriptPath?: string; name?: string },
	cwd: string,
): { ok: true; script: string; scriptPath?: string } | { ok: false; message: string } {
	const path = params.scriptPath?.trim();
	if (path) {
		const resolved = resolveWorkflowSource({ scriptPath: path }, cwd);
		return resolved.ok ? { ok: true, script: resolved.script, scriptPath: resolved.path } : resolved;
	}
	if (params.script !== undefined && params.script.trim() !== "") return { ok: true, script: params.script };

	const name = params.name?.trim();
	if (name) {
		const saved = resolveWorkflowSource({ name }, cwd);
		return saved.ok ? { ok: true, script: saved.script, scriptPath: saved.path } : saved;
	}

	const known = listSavedWorkflows(cwd);
	return {
		ok: false,
		message:
			"Provide `script` (inline source), `scriptPath` (a file to read), or `name` (a saved workflow). " +
			"`scriptPath` takes precedence, then `script`, then `name`." +
			(known.length > 0 ? ` Saved workflows: ${known.join(", ")}.` : ""),
	};
}
