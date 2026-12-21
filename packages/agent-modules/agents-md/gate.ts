// agents-md's review gate: a built-in `edit` or `write` of an agent context file (AGENTS.md, CLAUDE.md, ...) in a
// top-level interactive session waits until the user has seen its diff and the lint findings it adds, and applies only
// on their Apply. Children (subagents, Herder steps, dreams) and sessions without a UI pass; when a propose-only
// policy or propose-only session mode is active, the change is refused so it waits for user review in a report or
// proposal. `bash` is not gated.
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext } from "../host-context.ts";
import { canonicalPath, normalizeFileToolPath, resolveToolPath } from "../shared/path-policy.ts";
import { buildPathIndex, CONTEXT_FILE_NAMES, formatFinding, lintContextFile, newFindings, repositoryRoot, type LintFinding } from "./lint.ts";
import { CHOICES, DEFAULT_CONTEXT, diffPatch, hasStructuredUiBridge, hunkHeader, MAX_FINDINGS, NO_NEWLINE_MARKER, promptReviewDialog, REVIEW_CHOICES, reviewAction } from "./review-ui.ts";

const SESSION_LINK_TYPE = "pi-extensions.session-link";

export { CHOICES, resolveToolPath };
/** The diff lines (hunk headers and body) the dialog shows at most. */
export const MAX_DIFF_LINES = 40;
const MAX_LINE_CHARS = 300;

export const reasons = {
	rejected: (path: string, note?: string) => {
		const trimmed = note?.trim().replace(/[\s.]+$/, "");
		return `The user rejected this change to ${path}${trimmed ? `: ${trimmed}` : ""}. Do not retry it unchanged.`;
	},
	away: (path: string) =>
		`Propose-only mode is active, and changes to ${path} wait for user review. Do not make this change now; describe it in your report or proposal instead.`,
	inexact: (path: string, index: number) =>
		`edits[${index}].oldText matches ${path} only after ignoring trailing whitespace or Unicode quotes, dashes, or spaces, and the user reviews the exact result of every change to it. Read the file and retry with its exact text.`,
};

// ---- Sessions ----

const childSessionCache = new WeakMap<
	object,
	{ sessionId: string | undefined; sessionFile: string | undefined; isChild: boolean }
>();

/**
 * A child session: subagents, Herder steps, and dreams. Live children bind extensions with no mode (Pi runs them as
 * print), and persisted children carry a `pi-extensions.session-link` entry; `parentSession` cannot tell, forks set it.
 */
export function isChildSession(ctx: Pick<ExtensionContext, "mode" | "sessionManager">): boolean {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return true;
	const sm = ctx.sessionManager;
	if (!sm) return false;
	const sessionId = sm.getSessionId?.();
	const sessionFile = sm.getSessionFile?.();
	const cached = childSessionCache.get(sm);
	if (cached && cached.sessionId === sessionId && cached.sessionFile === sessionFile) {
		return cached.isChild;
	}
	const entries = sm.getEntries?.() ?? [];
	const isChild = entries.some((entry) => entry.type === "custom" && entry.customType === SESSION_LINK_TYPE);
	childSessionCache.set(sm, { sessionId, sessionFile, isChild });
	return isChild;
}

/** Whether direct context-file edits should be deferred: some session holds a propose-only policy or propose-only mode. */
export function userAway(host?: AgentHostContext): boolean {
	return Boolean(host?.proposeOnly.hasActive() || host?.sessionModes.hasAny("propose-only"));
}

// ---- Paths (shared symlink-safe canonicalization) ----

const CONTEXT_FILE_NAMES_LOWER = new Set(CONTEXT_FILE_NAMES.map((name) => name.toLowerCase()));

/** Whether `path` (absolute or relative) names a context file by its base name, case-insensitively. */
export function isGatedContextFile(path: string): boolean {
	return CONTEXT_FILE_NAMES_LOWER.has(basename(path).toLowerCase());
}

function normalizeToolPath(raw: string, cwd: string): string | undefined {
	try {
		return resolve(canonicalPath(cwd), normalizeFileToolPath(raw));
	} catch {
		return undefined;
	}
}

/** `file` relative to `root` when inside it, else absolute. */
export function displayPath(root: string, file: string): string {
	const rel = relative(root, file);
	return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? file : rel;
}

/** The repository root lint resolves against for `file`: from its nearest existing directory. */
export async function rootFor(file: string): Promise<string> {
	let dir = dirname(file);
	while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
	try {
		return await repositoryRoot(dir);
	} catch {
		return dirname(file);
	}
}

// ---- Edits ----

const normalizeToLF = (text: string): string => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
const stripBom = (text: string): string => (text.startsWith("\uFEFF") ? text.slice(1) : text);

/** Pi's edit tool falls back to this normalization when an oldText does not match exactly. */
const fuzzy = (text: string): string =>
	text.normalize("NFKC").split("\n").map((line) => line.trimEnd()).join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, "\"")
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

const occurrences = (text: string, part: string): number => text.split(part).length - 1;

type EditOutcome =
	| { kind: "applied"; text: string }
	/** The edit tool will fail on its own (missing, repeated, empty, overlapping, or no-op edits). */
	| { kind: "invalid" }
	/** edits[index] matches only through the edit tool's fuzzy fallback, whose result the gate cannot show exactly. */
	| { kind: "inexact"; index: number };

/** `edits` applied to `current` (LF-normalized, without BOM) the way the edit tool applies exact matches. */
export function applyEdits(current: string, edits: readonly { oldText: string; newText: string }[]): EditOutcome {
	if (edits.length === 0) return { kind: "invalid" };
	const matches: { start: number; end: number; newText: string }[] = [];
	for (const [index, edit] of edits.entries()) {
		const oldText = normalizeToLF(edit.oldText);
		if (oldText.length === 0) return { kind: "invalid" };
		const count = occurrences(current, oldText);
		if (count === 1) {
			const start = current.indexOf(oldText);
			matches.push({ start, end: start + oldText.length, newText: normalizeToLF(edit.newText) });
			continue;
		}
		if (count === 0 && fuzzy(current).includes(fuzzy(oldText))) return { kind: "inexact", index };
		return { kind: "invalid" };
	}
	matches.sort((a, b) => a.start - b.start);
	for (let i = 1; i < matches.length; i++) if (matches[i - 1]!.end > matches[i]!.start) return { kind: "invalid" };
	let text = current;
	for (const match of [...matches].reverse()) text = text.slice(0, match.start) + match.newText + text.slice(match.end);
	return text === current ? { kind: "invalid" } : { kind: "applied", text };
}

// ---- Diff ----

/** A unified diff of `before` → `after` (hunks only, without file headers), or [] when the lines are the same. */
export function unifiedDiff(before: string, after: string, context = DEFAULT_CONTEXT): string[] {
	const patch = diffPatch(before, after, context);
	if (!patch) return [];
	const out: string[] = [];
	for (const hunk of patch.hunks) {
		out.push(hunkHeader(hunk));
		for (const line of hunk.lines) {
			if (line !== NO_NEWLINE_MARKER) out.push(line);
		}
	}
	return out;
}

/** At most `max` diff lines, each at most a few hundred characters, with a count of what was left out. */
export function truncateDiff(lines: string[], max = MAX_DIFF_LINES): string[] {
	const clip = (line: string) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line);
	if (lines.length <= max) return lines.map(clip);
	const rest = lines.slice(max);
	const added = rest.filter((line) => line.startsWith("+")).length;
	const removed = rest.filter((line) => line.startsWith("-")).length;
	return [...lines.slice(0, max).map(clip), `… ${rest.length} more diff lines (${added} added, ${removed} removed) not shown`];
}

// ---- Review ----

/** The findings `after` adds to `before`, or the error lint threw. */
async function addedFindings(
	before: string,
	after: string,
	file: string,
	root: string,
): Promise<{ findings: LintFinding[] } | { error: string }> {
	try {
		const index = await buildPathIndex(root);
		const [beforeFindings, afterFindings] = await Promise.all([
			lintContextFile(before, { file, root, index }),
			lintContextFile(after, { file, root, index }),
		]);
		return { findings: newFindings(beforeFindings, afterFindings) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** The dialog's text: what changes, its diff, and the lint findings it adds. */
function reviewText(
	path: string,
	tool: "edit" | "write",
	before: string,
	after: string,
	added: Awaited<ReturnType<typeof addedFindings>>,
	existed: boolean,
): string {
	const action = reviewAction(tool, existed);
	const diff = unifiedDiff(before, after);
	const lines = [`Review this change to ${path}: the agent's ${tool} ${action} it.`, ""];
	if (diff.length > 0) lines.push(`--- a/${path}`, `+++ b/${path}`, ...truncateDiff(diff));
	else lines.push("(Only line endings or the final newline change.)");
	lines.push("");
	if ("error" in added) lines.push(`Lint could not run: ${added.error}`);
	else if (added.findings.length === 0) lines.push("No new lint findings.");
	else {
		lines.push(`New lint findings (${added.findings.length}):`, ...added.findings.slice(0, MAX_FINDINGS).map((finding) => `- ${formatFinding(finding)}`));
		if (added.findings.length > MAX_FINDINGS) lines.push(`- … and ${added.findings.length - MAX_FINDINGS} more`);
	}
	return lines.join("\n");
}

/** The proposed change: the file's current and new text, or undefined when the gate stands aside. */
type Proposal = { kind: "change"; before: string; after: string; existed: boolean } | { kind: "allow" } | { kind: "block"; reason: string };

function propose(tool: "edit" | "write", input: Record<string, unknown>, file: string, path: string): Proposal {
	let current: string | undefined;
	try {
		current = statSync(file).isFile() ? stripBom(normalizeToLF(readFileSync(file, "utf8"))) : undefined;
	} catch {
		current = undefined;
	}
	if (tool === "write") {
		if (typeof input.content !== "string") return { kind: "allow" };
		const after = normalizeToLF(input.content);
		if (current !== undefined && after === current) return { kind: "allow" };
		return { kind: "change", before: current ?? "", after, existed: current !== undefined };
	}
	if (current === undefined || !Array.isArray(input.edits)) return { kind: "allow" };
	const edits = input.edits.filter((edit): edit is { oldText: string; newText: string } =>
		typeof edit?.oldText === "string" && typeof edit?.newText === "string");
	if (edits.length !== input.edits.length) return { kind: "allow" };
	const outcome = applyEdits(current, edits);
	if (outcome.kind === "invalid") return { kind: "allow" };
	if (outcome.kind === "inexact") return { kind: "block", reason: reasons.inexact(path, outcome.index) };
	return { kind: "change", before: current, after: outcome.text, existed: true };
}

/** The gate's verdict on one tool call: undefined lets it run. */
export async function reviewToolCall(
	toolName: string,
	input: unknown,
	ctx: ExtensionContext,
	host?: AgentHostContext,
): Promise<ToolCallEventResult | undefined> {
	if (toolName !== "edit" && toolName !== "write") return undefined;
	const args = (input ?? {}) as Record<string, unknown>;
	const raw = typeof args.path === "string" ? args.path : undefined;
	const rawTrimmed = raw?.trim();
	if (!raw || !rawTrimmed) return undefined;

	// Short-circuit cheaply for non-context files before scanning session history or canonicalizing cwd/path.
	let rawNormalized: string;
	try {
		rawNormalized = normalizeFileToolPath(raw);
	} catch {
		return undefined;
	}
	if (!rawNormalized) return undefined;
	const rawResolved = resolve(ctx.cwd, rawNormalized);
	const maybeContextFile =
		isGatedContextFile(rawTrimmed.replace(/^@/, "")) ||
		isGatedContextFile(rawNormalized) ||
		isGatedContextFile(rawResolved);
	if (!maybeContextFile) {
		const st = lstatSync(rawResolved, { throwIfNoEntry: false });
		if (!st?.isSymbolicLink()) return undefined;
	}

	if (isChildSession(ctx)) return undefined;
	const normalized = normalizeToolPath(raw, ctx.cwd);
	const file = normalized ? canonicalPath(normalized) : undefined;
	// The written file, or the name the agent wrote through: an AGENTS.md symlink makes its target a context file.
	if (!file || !(isGatedContextFile(file) || isGatedContextFile(normalized!) || isGatedContextFile(rawTrimmed.replace(/^@/, "")))) return undefined;

	const root = await rootFor(file);
	const path = displayPath(root, file);
	if (userAway(host)) return { block: true, reason: reasons.away(path) };
	if (!ctx.hasUI && !hasStructuredUiBridge(host)) return undefined;

	const proposal = propose(toolName, args, file, path);
	if (proposal.kind === "allow") return undefined;
	if (proposal.kind === "block") return { block: true, reason: proposal.reason };

	const added = await addedFindings(proposal.before, proposal.after, file, root);
	const options = { signal: ctx.signal };
	let choice: string | undefined;
	let note: string | undefined;
	if (hasStructuredUiBridge(host)) {
		const decision = await promptReviewDialog(
			ctx,
			{ path, tool: toolName, before: proposal.before, after: proposal.after, existed: proposal.existed, added },
			ctx.signal,
			host,
		);
		choice = decision?.choice;
		note = decision?.note;
	} else {
		const text = reviewText(path, toolName, proposal.before, proposal.after, added, proposal.existed);
		try {
			if (typeof ctx.ui.select === "function") {
				choice = await ctx.ui.select(text, [...REVIEW_CHOICES], options);
			} else if (typeof ctx.ui.confirm === "function") {
				const approved = await ctx.ui.confirm(`Review ${path}`, text, options);
				choice = approved ? CHOICES.apply : CHOICES.reject;
			}
		} catch {
			choice = undefined;
		}
	}
	if (choice === CHOICES.apply && !ctx.signal?.aborted) return undefined;
	if (choice === CHOICES.note && note === undefined && !ctx.signal?.aborted) {
		try {
			note = await ctx.ui.input(`Why reject the change to ${path}?`, "a note for the agent", options);
		} catch {
			note = undefined;
		}
	}
	return { block: true, reason: reasons.rejected(path, note) };
}

/** Registers the review gate on `tool_call`. */
export function registerGate(pi: ExtensionAPI, host?: AgentHostContext): void {
	pi.on("tool_call", (event, ctx) => reviewToolCall(event.toolName, event.input, ctx, host));
}
