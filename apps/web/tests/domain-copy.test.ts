import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
/** Dev-only fixtures are the only place "thread" is valid outside Document margin CommentThread UI. */
const EXCLUDED = new Set([resolve(srcRoot, "dev"), resolve(srcRoot, "documents/dev")]);
/** Document margin CommentThread components may name comment threads freely. */
const COMMENT_THREAD_FILES = new Set([
	"documents/ThreadNote.tsx",
	"documents/Notes.tsx",
	"documents/DraftNote.tsx",
	"documents/OpenDocument.tsx",
	"documents/drafts.ts",
	"documents/useDraftCards.ts",
	"documents/useHeldNotes.ts",
]);
/** Genuine document CommentThread copy is valid in document UI (DOMAIN.md reserves "thread" for it). */
const DOCUMENT_COMMENT_THREAD_COPY: readonly RegExp[] = [
	/\bresolve\s+(?:this\s+)?thread\b/gi,
	/\b(?:reopen|delete|remove|close|open|follow|reply\s+to|respond\s+to)\s+(?:this\s+)?thread\b/gi,
	/\bcomment\s+thread\b/gi,
	/\bthread\s+(?:is|was)\s+(?:resolved|reopened|deleted|closed)\b/gi,
];

async function workspaceSources(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const path = resolve(dir, entry.name);
		if (entry.isDirectory()) {
			if (EXCLUDED.has(path)) continue;
			files.push(...(await workspaceSources(path)));
		} else if (/\.tsx?$/.test(entry.name)) {
			files.push(path);
		}
	}
	return files;
}

function isDocumentCommentThreadFile(relPath: string): boolean {
	return COMMENT_THREAD_FILES.has(relPath) || /(?:^|\/)(?:CommentThread|ThreadNote)\.tsx?$/.test(relPath);
}

function isAllowedDocumentCommentThreadCopy(text: string, index: number, length: number): boolean {
	const end = index + length;
	for (const pattern of DOCUMENT_COMMENT_THREAD_COPY) {
		for (const allowed of text.matchAll(pattern)) {
			if (allowed.index === undefined) continue;
			if (index >= allowed.index && end <= allowed.index + allowed[0].length) return true;
		}
	}
	return false;
}

interface CopyText {
	text: string;
	line: number;
}

/** Collects user-visible strings and JSX text via the TS AST, ignoring comments and JSX punctuation. */
function collectCopyText(fileName: string, source: string): CopyText[] {
	const kind = fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
	const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
	const lineOf = (pos: number) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
	const occurrences: CopyText[] = [];
	const add = (node: ts.Node, text: string) => {
		if (text.trim().length === 0) return;
		occurrences.push({ text, line: lineOf(node.getStart(sourceFile)) });
	};
	const visit = (node: ts.Node) => {
		if (ts.isJsxText(node)) {
			add(node, `>${node.text}<`);
		} else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			add(node, `"${node.text}"`);
		} else if (ts.isTemplateExpression(node)) {
			let text = node.head.text;
			for (const span of node.templateSpans) {
				text += `\${${span.expression.getText(sourceFile)}}${span.literal.text}`;
			}
			add(node, `\`${text}\``);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return occurrences;
}

const FORBIDDEN_COPY: ReadonlyArray<{ label: string; pattern: RegExp }> = [
	{ label: "New thread", pattern: /\bnew\s+thread\b/i },
	{ label: "New agent thread", pattern: /\bnew\s+agent\s+thread\b/i },
	{ label: "Thread actions", pattern: /\bthread\s+actions\b/i },
	{ label: "Loading thread", pattern: /\bloading\s+thread\b/i },
	{ label: "Starting thread", pattern: /\bstarting\s+thread\b/i },
	{ label: "No threads", pattern: /\bno\s+threads\b/i },
	{ label: "Search threads", pattern: /\bsearch\s+threads\b/i },
	{ label: "Thread directory", pattern: /\bthread\s+directory\b/i },
	{ label: "Persistent thread", pattern: /\bpersistent\s+thread\b/i },
	{ label: "Threads in", pattern: /\bthreads\s+in\b/i },
	{ label: "Threads outside", pattern: /\bthreads\s+outside\b/i },
	{ label: "Start a thread", pattern: /\bstart\s+a\s+thread\b/i },
	{ label: "thread is / threads are", pattern: /\bthreads?\s+(?:is|are)\b/i },
	{ label: "this thread", pattern: /\bthis\s+thread\b/i },
	{ label: "1 thread", pattern: /\b1\s+thread\b/i },
	{ label: "all N threads", pattern: /\ball\s+\$\{[^}]+\}\s+threads\b/i },
	{ label: "${count} threads", pattern: /\$\{\s*count\s*\}\s+threads\b/i },
	{ label: "loaded thread entries", pattern: /\bloaded\s+thread\s+entries\b/i },
	{ label: "per thread", pattern: /\bper\s+thread\b/i },
	{ label: "new threads", pattern: /\bnew\s+threads\b/i },
	{ label: "Bot threads", pattern: /\bbot\s+threads\b/i },
	{ label: "Thread is no longer active", pattern: /\bthread\s+is\s+no\s+longer\s+active\b/i },
	{ label: "Thread cancelled before start", pattern: /\bthread\s+cancelled\s+before\s+start\b/i },
	{ label: "Failed to start thread", pattern: /\bfailed\s+to\s+start\s+thread\b/i },
	{ label: "Threads label", pattern: /(["'`])Threads\1|>\s*Threads\s*</ },
];

function scanSource(fileName: string, raw: string): string[] {
	if (isDocumentCommentThreadFile(fileName)) return [];
	const isDocument = fileName.startsWith("documents/");
	const findings: string[] = [];
	for (const occurrence of collectCopyText(fileName, raw)) {
		for (const { label, pattern } of FORBIDDEN_COPY) {
			const global = new RegExp(pattern.source, `${pattern.flags}g`);
			for (const match of occurrence.text.matchAll(global)) {
				if (match.index === undefined) continue;
				if (isDocument && isAllowedDocumentCommentThreadCopy(occurrence.text, match.index, match[0].length)) continue;
				const lineOffset = occurrence.text.slice(0, match.index).split("\n").length - 1;
				findings.push(`${fileName}:${occurrence.line + lineOffset} [${label}] ${JSON.stringify(match[0])}`);
			}
		}
	}
	return findings;
}

describe("DOMAIN.md copy: no 'thread' alias for Agent or Conversation", () => {
	it("keeps Agent and Conversation workspace copy free of forbidden 'thread' labels", async () => {
		const files = await workspaceSources(srcRoot);
		expect(files.length).toBeGreaterThan(100);
		const findings: string[] = [];
		for (const file of files) {
			findings.push(...scanSource(relative(srcRoot, file), await readFile(file, "utf8")));
		}
		expect(findings).toEqual([]);
	});

	it("catches restored 'New thread' copy in document files that are not CommentThread UI", () => {
		expect(scanSource("documents/OpenFile.tsx", 'const name = target ? target.label : "New thread";')).not.toEqual([]);
		expect(scanSource("documents/OpenFile.tsx", 'const label = "Resolve this thread";')).toEqual([]);
		expect(scanSource("documents/ThreadNote.tsx", 'const label = "Resolve this thread";')).toEqual([]);
		expect(scanSource("documents/Notes.tsx", 'const label = "Start a thread";')).toEqual([]);
	});

	it("ignores comments after apostrophes in JSX text without hiding forbidden JSX copy", () => {
		expect(
			scanSource("sample.tsx", "const view = <p>Don't do this</p>;\n// New thread in a comment\nconst other = <span>It's fine</span>;"),
		).toEqual([]);
		expect(scanSource("sample.tsx", 'const view = <p>Don\'t say "New thread"</p>;')).not.toEqual([]);
	});

	it("treats // inside JSX text as text rather than a JS line comment", () => {
		expect(scanSource("sample.tsx", "const view = <div><span>//</span> New thread copy</div>;")).not.toEqual([]);
		expect(scanSource("sample.tsx", "const view = <div><span>//</span> plain text</div>;")).toEqual([]);
		expect(scanSource("sample.ts", "const label = `all ${count} threads`;")).not.toEqual([]);
	});
});
