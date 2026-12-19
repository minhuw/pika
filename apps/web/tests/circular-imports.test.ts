import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * RFC-009 Step 3: runtime import cycles make module evaluation order load-bearing (a `const` read before its module
 * finished evaluating is a TDZ crash under Vite's ESM graph). This gate statically parses every relative, non-type-only
 * import under `apps/web/src`, builds the runtime module graph, and asserts the guarded modules sit in no strongly
 * connected component. Type-only imports (`import type`, `export type`, or braces whose every specifier is `type X`)
 * are elided by the compiler (no `verbatimModuleSyntax`), and dynamic `import()` is lazy, so neither creates an
 * evaluation-time edge.
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
const EXTENSIONS = [".ts", ".tsx"];

/** Modules (relative to `src/`, `/`-separated) that must stay out of every runtime cycle; a trailing `/` guards a directory. */
const GUARDED = [
	"trace/kinds.ts",
	"trace/breakdown.ts",
	"trace/parts.tsx",
	"session/tools/",
	"lib/turnKinds.ts",
	"components/KindBullet.tsx",
	"pages/Settings.tsx",
	"nodes/chrome/ClientSettingsView.tsx",
	"components/settings/",
];

/** Leaf modules: none of their runtime imports, transitively, may reach `trace/` or `session/tools/`. */
const LEAVES = ["lib/turnKinds.ts", "components/KindBullet.tsx", "components/settings/SettingsSections.tsx"];

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
	}
	return out;
}

function key(file: string): string {
	return relative(SRC, file).split("\\").join("/");
}

function resolveImport(from: string, spec: string): string | undefined {
	const base = resolve(dirname(from), spec);
	const candidates = [base, ...EXTENSIONS.map((ext) => base + ext), ...EXTENSIONS.map((ext) => join(base, `index${ext}`))];
	return candidates.find((candidate) => /\.(ts|tsx)$/.test(candidate) && existsSync(candidate) && statSync(candidate).isFile());
}

const CLAUSE = String.raw`(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)`;
const FROM = new RegExp(String.raw`(?:^|[\s;])(import|export)\s+(type\s+)?(${CLAUSE})\s*from\s*["']([^"']+)["']`, "g");
const BARE = /(?:^|[\s;])import\s*["']([^"']+)["']/g;

function isTypeOnly(typeKeyword: string | undefined, clause: string): boolean {
	if (typeKeyword) return true;
	const braces = /^\{([^}]*)\}$/.exec(clause.trim());
	if (!braces) return false;
	const specifiers = braces[1]
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	return specifiers.length > 0 && specifiers.every((part) => /^type\s/.test(part));
}

function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

function runtimeImports(file: string): string[] {
	const source = stripComments(readFileSync(file, "utf8"));
	const specs: string[] = [];
	for (const match of source.matchAll(FROM)) if (!isTypeOnly(match[2], match[3])) specs.push(match[4]);
	for (const match of source.matchAll(BARE)) specs.push(match[1]);
	const targets = new Set<string>();
	for (const spec of specs) {
		if (!spec.startsWith(".")) continue;
		const target = resolveImport(file, spec);
		if (target) targets.add(key(target));
	}
	return [...targets];
}

function buildGraph(): Map<string, string[]> {
	const graph = new Map<string, string[]>();
	for (const file of walk(SRC)) graph.set(key(file), runtimeImports(file));
	return graph;
}

/** Tarjan's strongly connected components; returns the cyclic ones (size > 1, or a self-import). */
function cyclicComponents(graph: Map<string, string[]>): string[][] {
	let next = 0;
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const out: string[][] = [];
	const visit = (root: string) => {
		// Iterative DFS so a deep import chain cannot overflow the call stack.
		const frames: { node: string; edge: number }[] = [{ node: root, edge: 0 }];
		index.set(root, next);
		low.set(root, next++);
		stack.push(root);
		onStack.add(root);
		while (frames.length) {
			const frame = frames[frames.length - 1];
			const edges = graph.get(frame.node) ?? [];
			if (frame.edge < edges.length) {
				const target = edges[frame.edge++];
				if (!index.has(target)) {
					index.set(target, next);
					low.set(target, next++);
					stack.push(target);
					onStack.add(target);
					frames.push({ node: target, edge: 0 });
				} else if (onStack.has(target)) {
					low.set(frame.node, Math.min(low.get(frame.node)!, index.get(target)!));
				}
				continue;
			}
			frames.pop();
			if (frames.length) {
				const parent = frames[frames.length - 1].node;
				low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!));
			}
			if (low.get(frame.node) === index.get(frame.node)) {
				const component: string[] = [];
				let member: string;
				do {
					member = stack.pop()!;
					onStack.delete(member);
					component.push(member);
				} while (member !== frame.node);
				if (component.length > 1 || edges.includes(frame.node)) out.push(component.sort());
			}
		}
	};
	for (const node of graph.keys()) if (!index.has(node)) visit(node);
	return out;
}

function guarded(module: string): boolean {
	return GUARDED.some((entry) => (entry.endsWith("/") ? module.startsWith(entry) : module === entry));
}

function reachable(graph: Map<string, string[]>, from: string): Set<string> {
	const seen = new Set<string>();
	const queue = [...(graph.get(from) ?? [])];
	while (queue.length) {
		const node = queue.pop()!;
		if (seen.has(node)) continue;
		seen.add(node);
		queue.push(...(graph.get(node) ?? []));
	}
	return seen;
}

describe("runtime import cycles", () => {
	const graph = buildGraph();

	it("parses the source graph", () => {
		for (const module of [
			"trace/kinds.ts",
			"trace/parts.tsx",
			"session/tools/agent.tsx",
			"pages/Settings.tsx",
			"nodes/chrome/ClientSettingsView.tsx",
		]) {
			expect(graph.has(module), module).toBe(true);
		}
		expect(graph.get("session/tools/registry.tsx")).toContain("session/tools/agent.tsx");
	});

	it("keeps trace/, session/tools/, and Settings modules out of every runtime cycle", () => {
		const offending = cyclicComponents(graph).filter((component) => component.some(guarded));
		expect(offending).toEqual([]);
	});

	it("keeps the shared leaf modules free of trace/ and session/tools/ imports", () => {
		for (const leaf of LEAVES) {
			expect(graph.has(leaf), leaf).toBe(true);
			const reached = [...reachable(graph, leaf)].filter((module) => module.startsWith("trace/") || module.startsWith("session/tools/"));
			expect(reached, leaf).toEqual([]);
		}
		const settingsLeaf = reachable(graph, "components/settings/SettingsSections.tsx");
		expect(settingsLeaf.has("pages/Settings.tsx")).toBe(false);
		expect(settingsLeaf.has("nodes/chrome/ClientSettingsView.tsx")).toBe(false);
	});
});
