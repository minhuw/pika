// agents-md: AGENTS.md (and CLAUDE.md, ...) is the repository's reviewed, versioned rule store. The review gate
// (gate.ts) shows the user every edit/write of one before it applies; `agents_md_lint` checks them offline (lint.ts).
import { readFile, stat } from "node:fs/promises";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createAgentHostContext, type AgentHostContext } from "../host-context.ts";
import { displayPath, registerGate, resolveToolPath, rootFor } from "./gate.ts";
import {
	buildPathIndex,
	discoverRepositoryContextFiles,
	formatFinding,
	lintContextFile,
	type LintFinding,
	type PathIndex,
} from "./lint.ts";

export interface FileReport {
	/** Relative to the repository root when inside it, else absolute. */
	path: string;
	findings: LintFinding[];
	/** Why the file could not be read; it has no findings then. */
	error?: string;
}
export interface LintDetails {
	root: string;
	files: FileReport[];
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Lints `path` (resolved against `cwd`), or every context file of the repository holding `cwd`. */
async function lintReport(cwd: string, path?: string): Promise<LintDetails> {
	let root: string;
	let files: string[];
	let index: PathIndex | undefined;
	const raw = path?.trim();
	if (raw) {
		const file = resolveToolPath(raw, cwd);
		let isFile = false;
		try {
			isFile = file !== undefined && (await stat(file)).isFile();
		} catch {}
		if (!file || !isFile) throw new Error(`${raw} is not a file.`);
		root = await rootFor(file);
		index = await buildPathIndex(root);
		files = [file];
	} else {
		({ root, files, index } = await discoverRepositoryContextFiles(cwd));
	}
	const reports = await Promise.all(
		files.map(async (file): Promise<FileReport> => {
			const shown = displayPath(root, file);
			let text: string;
			try {
				text = await readFile(file, "utf8");
			} catch (error) {
				return { path: shown, findings: [], error: error instanceof Error ? error.message : String(error) };
			}
			return { path: shown, findings: await lintContextFile(text, { file, root, index }) };
		}),
	);
	return { root, files: reports };
}

/** The tool's text: per file, its path and findings with line numbers, or "no findings". */
export function formatReport(details: LintDetails): string {
	if (details.files.length === 0) return `No context files (AGENTS.md, CLAUDE.md, ...) in ${details.root}.`;
	return details.files.map((file) => {
		if (file.error) return `${file.path}: could not be read (${file.error})`;
		if (file.findings.length === 0) return `${file.path}: no findings`;
		return [`${file.path}: ${plural(file.findings.length, "finding")}`, ...file.findings.map((finding) => `- ${formatFinding(finding)}`)].join("\n");
	}).join("\n");
}

function registerLintTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "agents_md_lint",
		label: "AGENTS.md Lint",
		description: "Lint the repository's agent context files (AGENTS.md, CLAUDE.md, ...) offline: paths, `npm run` scripts, and links that name nothing, duplicate lines, and files past the size budget. Without path, lints every context file of the repository; with path, that file. Returns each file's findings with line numbers, or \"no findings\".",
		promptSnippet: "Check the repository's AGENTS.md files for dead paths, scripts, links, duplicates, and size",
		promptGuidelines: [
			"AGENTS.md holds the standing rules every session in this repository must follow: commands, conventions that differ from defaults, pitfalls, do-not-touch areas. When the user states such a rule for the repository ('always', 'never', 'in this repo'), add it to AGENTS.md with edit rather than to memory; the user reviews every change to an AGENTS.md file.",
			"Keep AGENTS.md small and true: one line per rule, nothing the code already shows, no task-specific decisions; run agents_md_lint after changing it and fix what it reports.",
		],
		parameters: Type.Object({
			path: Type.Optional(Type.String({ description: "A context file to lint, relative to the working directory; leave out to lint every one in the repository" })),
		}),
		async execute(_id, params, _signal, _update, ctx) {
			const details = await lintReport(ctx.cwd, params.path);
			return { content: [{ type: "text" as const, text: formatReport(details) }], details };
		},
	});
}

/** The review gate for edits and writes of context files, and the `agents_md_lint` tool. */
export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return function agentsMdExtension(pi: ExtensionAPI): void {
		registerGate(pi, host);
		registerLintTool(pi);
	};
}

export default function agentsMdExtension(pi: ExtensionAPI): void {
	createModule()(pi);
}
