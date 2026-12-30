/** Code that is loaded late goes through `lib/late.ts`, so that a failure is told in its place and loading again works. */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = `${resolve(dirname(fileURLToPath(import.meta.url)), "../src")}/`;
const LOADERS = new Set(["late", "latePart", "onDemand", "overlay"]);
/** By file and what it imports, with the reason. */
const EXCEPTIONS: Record<string, string> = {
	'App.tsx "./dev/DesignPlayground"': "left out of builds",
	'App.tsx "./documents/dev/DocumentsDev"': "left out of builds",
	'main.tsx "./DevAgentation"': "left out of builds",
	'documents/dev/DocumentsDev.tsx "./sampleMode"': "left out of builds",
	'documents/dev/DocumentsDev.tsx "@pika/docs-table/memory"': "left out of builds",
	"nodes/ghostty.ts fsSpec": "Node only, for tests",
	"nodes/ghostty.ts modSpec": "Node only, for tests",
};

/** The names of the calls around a place in the code, from the inside out. */
function callsAround(code: string, at: number): string[] {
	const names: string[] = [];
	let depth = 0;
	for (let i = at - 1; i >= 0; i--) {
		if (code[i] === ")") depth++;
		else if (code[i] === "(" && depth-- === 0) {
			depth = 0;
			names.push(/([\w$]+)\s*(?:<[^()]*>)?$/.exec(code.slice(Math.max(0, i - 200), i))?.[1] ?? "");
		}
	}
	return names;
}

export function bareImports(source: string): string[] {
	const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
	const found: string[] = [];
	for (const match of code.matchAll(/(typeof\s+)?\bimport\(\s*([^)\s]+)\s*\)(\.[A-Z])?/g)) {
		// `typeof import("x")` and `import("x").Type` are types.
		if (match[1] || match[3]) continue;
		if (!callsAround(code, match.index).some((name) => LOADERS.has(name))) found.push(match[2]!);
	}
	return found;
}

it("finds an import() that no loader has, and leaves types alone", () => {
	expect(bareImports('const A = lazy(() => import("./A"));')).toEqual(['"./A"']);
	expect(bareImports('run(async () => { await import("./A"); });')).toEqual(['"./A"']);
	expect(bareImports('const a = late(() => Promise.all([import("./A"), import("./a.css")]).then(([a]) => a));')).toEqual([]);
	expect(bareImports('const A = latePart<Props & { a: B }>(\n\t() => import("./A").then((module) => module.A),\n);')).toEqual([]);
	expect(bareImports('type A = typeof import("./A"); let b: import("./b").B; // import("./c")')).toEqual([]);
});

it("loads every late part of the app through late.ts", () => {
	const bare = readdirSync(SRC, { recursive: true, encoding: "utf8" })
		.filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".d.ts"))
		.flatMap((file) => bareImports(readFileSync(SRC + file, "utf8")).map((what) => `${file} ${what}`));
	expect(
		bare.filter((each) => !(each in EXCEPTIONS)),
		"load it with late, latePart or onDemand (src/lib/late.ts)",
	).toEqual([]);
	expect(
		Object.keys(EXCEPTIONS).filter((each) => !bare.includes(each)),
		"exceptions that are not needed any more",
	).toEqual([]);
});
