import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
/** Document margin CommentThread UI and dev-only fixtures are the only places "thread" is valid. */
const EXCLUDED = new Set([resolve(srcRoot, "documents"), resolve(srcRoot, "dev")]);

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

/** Blanks comments while leaving strings and JSX text intact. */
function stripComments(source: string): string {
	let out = "";
	let i = 0;
	while (i < source.length) {
		const ch = source[i]!;
		const next = source[i + 1];
		if (ch === "/" && next === "/") {
			while (i < source.length && source[i] !== "\n") {
				out += " ";
				i += 1;
			}
			continue;
		}
		if (ch === "/" && next === "*") {
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
				out += source[i] === "\n" ? "\n" : " ";
				i += 1;
			}
			out += "  ";
			i += 2;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			out += ch;
			i += 1;
			while (i < source.length) {
				const inner = source[i]!;
				out += inner;
				i += 1;
				if (inner === "\\" && i < source.length) {
					out += source[i]!;
					i += 1;
				} else if (inner === quote) {
					break;
				}
			}
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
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

describe("DOMAIN.md copy: no 'thread' alias for Agent or Conversation", () => {
	it("keeps Agent and Conversation workspace copy free of forbidden 'thread' labels", async () => {
		const files = await workspaceSources(srcRoot);
		expect(files.length).toBeGreaterThan(100);
		const findings: string[] = [];
		for (const file of files) {
			const source = stripComments(await readFile(file, "utf8"));
			for (const { label, pattern } of FORBIDDEN_COPY) {
				const match = pattern.exec(source);
				if (!match) continue;
				const line = source.slice(0, match.index).split("\n").length;
				findings.push(`${relative(srcRoot, file)}:${line} [${label}] ${JSON.stringify(match[0])}`);
			}
		}
		expect(findings).toEqual([]);
	});
});
