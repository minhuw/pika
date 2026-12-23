import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FffHost } from "../src/fff-host.ts";
import {
	applyPreserveCase,
	parseGlobList,
	replaceInFiles,
	replaceTextContent,
	resolveRipgrepPath,
	searchFiles,
} from "../src/search.ts";

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pika-search-"));
	tempDirs.push(dir);
	await mkdir(join(dir, "src"), { recursive: true });
	await mkdir(join(dir, "dist"), { recursive: true });
	await mkdir(join(dir, ".hidden"), { recursive: true });

	await writeFile(join(dir, ".gitignore"), "dist/\nignored.txt\n");
	await writeFile(join(dir, "dist", "bundle.js"), "const Alpha = 'alpha';\n");
	await writeFile(join(dir, "ignored.txt"), "alpha in ignored file\n");
	await writeFile(join(dir, ".hidden", "secret.ts"), "export const alphaHidden = 'alpha';\n");
	await writeFile(join(dir, "src", "main.ts"), "export const alpha = 1;\nexport const Alpha = 2;\nconst alphaBeta = 3;\n");
	await writeFile(join(dir, "src", "unicode.ts"), "const msg = '你好 alpha 世界 alpha';\n");
	await writeFile(join(dir, "src", "crlf.ts"), "\uFEFFconst foo = 'alpha';\r\nconst bar = 'ALPHA';\r\n");
	await writeFile(join(dir, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x61, 0x6c, 0x70, 0x68, 0x61]));

	execFileSync("git", ["init", "-q"], { cwd: dir });
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

describe("pika-node search & replace", () => {
	it("parses comma-separated VS Code globs without splitting brace groups", () => {
		expect(parseGlobList("src/**/*.{ts,tsx}, !dist/**, *.md")).toEqual(["src/**/*.{ts,tsx}", "!dist/**", "*.md"]);
	});

	it("preserves case for UPPER, lower, and Title matches", () => {
		expect(applyPreserveCase("ALPHA", "beta")).toBe("BETA");
		expect(applyPreserveCase("alpha", "Beta")).toBe("beta");
		expect(applyPreserveCase("Alpha", "beta")).toBe("Beta");
		expect(applyPreserveCase("aLpHa", "Beta")).toBe("Beta");
	});

	it("supports exact single-match and regex capture replacement while preserving BOM and CRLF", () => {
		const raw = "\uFEFFconst a = foo(12, 34);\r\nconst b = foo(56, 78);\r\n";
		const single = replaceTextContent(raw, "foo\\((\\d+), (\\d+)\\)", "bar($2, $1)", {
			regex: true,
			target: { line: 2, column: 11, length: 11 },
		});
		expect(single.replacements).toBe(1);
		expect(single.text).toBe("\uFEFFconst a = foo(12, 34);\r\nconst b = bar(78, 56);\r\n");
	});

	it("searches with ripgrep (UTF-16 offsets, case/wholeWord/regex/globs/ignore/hidden) when rg is available", async () => {
		const rg = await resolveRipgrepPath();
		if (!rg) return;
		const repo = await makeTempRepo();

		// Default: case-insensitive, respects .gitignore, hides dotfiles, skips binary
		const base = await searchFiles({ root: repo, query: "alpha" }, { assertAllowed: () => {} });
		expect(base.engine).toBe("rg");
		expect(base.files.map((f) => f.relativePath)).toEqual(["src/crlf.ts", "src/main.ts", "src/unicode.ts"]);

		// Verify exact UTF-16 offsets on CJK line: "const msg = '你好 alpha 世界 alpha';"
		const uni = base.files.find((f) => f.relativePath === "src/unicode.ts")!;
		expect(uni.matches).toHaveLength(1);
		expect(uni.matches[0]!.submatches).toEqual([
			{ start: 16, end: 21, match: "alpha" },
			{ start: 25, end: 30, match: "alpha" },
		]);
		expect(uni.matches[0]!.column).toBe(17);

		// Case-sensitive + wholeWord filters out `Alpha` and `alphaBeta`
		const strict = await searchFiles(
			{ root: repo, query: "alpha", caseSensitive: true, wholeWord: true, include: "src/main.ts" },
			{ assertAllowed: () => {} },
		);
		expect(strict.totalMatches).toBe(1);
		expect(strict.files[0]!.matches[0]!.line).toBe(1);

		// useIgnoreFiles: false surfaces gitignored files; hidden: true surfaces .hidden/
		const all = await searchFiles(
			{ root: repo, query: "alpha", useIgnoreFiles: false, hidden: true },
			{ assertAllowed: () => {} },
		);
		const rels = all.files.map((f) => f.relativePath);
		expect(rels).toContain("dist/bundle.js");
		expect(rels).toContain("ignored.txt");
		expect(rels).toContain(".hidden/secret.ts");

		// Invalid regex throws structured `invalid` error
		await expect(
			searchFiles({ root: repo, query: "[unterminated", regex: true }, { assertAllowed: () => {} }),
		).rejects.toThrow();
	});

	it("falls back to FffHost and pure-Node walk cleanly when rg is absent", async () => {
		const repo = await makeTempRepo();

		// 1. Pure-Node walk fallback (`rgPath: null`, no fffHost)
		const walkRes = await searchFiles(
			{ root: repo, query: "alpha", caseSensitive: true, wholeWord: true, include: "src/**", exclude: "**/crlf.ts" },
			{ assertAllowed: () => {}, rgPath: null },
		);
		expect(walkRes.engine).toBe("walk");
		expect(walkRes.files.map((f) => f.relativePath)).toEqual(["src/main.ts", "src/unicode.ts"]);
		const uniWalk = walkRes.files.find((f) => f.relativePath === "src/unicode.ts")!;
		expect(uniWalk.matches[0]!.submatches[0]).toEqual({ start: 16, end: 21, match: "alpha" });

		// 2. Shared FffHost Rust sidecar fallback (`rgPath: null`, with fffHost) — respects .gitignore!
		const fffHost = new FffHost({ log: () => {} });
		try {
			const fffRes = await searchFiles(
				{ root: repo, query: "alpha", caseSensitive: true, wholeWord: true },
				{ assertAllowed: () => {}, rgPath: null, fffHost },
			);
			expect(fffRes.engine).toBe("fff");
			expect(fffRes.files.map((f) => f.relativePath)).toEqual(["src/crlf.ts", "src/main.ts", "src/unicode.ts"]);
		} finally {
			await fffHost.dispose();
		}
	});

	it("replaces atomically across files with preserveCase, excludePaths, target single-match, and symlink-escape protection", async () => {
		const repo = await makeTempRepo();
		const outside = await mkdtemp(join(tmpdir(), "pika-outside-"));
		tempDirs.push(outside);
		const outsideFile = join(outside, "escape.ts");
		await writeFile(outsideFile, "const alpha = 1;\n");
		const escapeLink = join(repo, "src", "escape-link.ts");
		await symlink(outsideFile, escapeLink);

		const written: string[] = [];

		// 1. Single-match replace on unicode.ts (replace only the 2nd occurrence!)
		const singleRes = await replaceInFiles(
			{
				root: repo,
				query: "alpha",
				replacement: "omega",
				target: { path: join(repo, "src", "unicode.ts"), line: 1, column: 26, length: 5 },
			},
			{ assertAllowed: () => {}, onFileWritten: (p) => written.push(p) },
		);
		expect(singleRes.totalReplacements).toBe(1);
		expect(await readFile(join(repo, "src", "unicode.ts"), "utf8")).toBe("const msg = '你好 alpha 世界 omega';\n");

		// 2. Bulk replace with preserveCase + excludePaths (skipping main.ts) + symlink escape attempt
		const bulkRes = await replaceInFiles(
			{
				root: repo,
				query: "alpha",
				replacement: "gamma",
				preserveCase: true,
				paths: [join(repo, "src", "crlf.ts"), join(repo, "src", "main.ts"), join(repo, "src", "bin.dat"), escapeLink],
				excludePaths: [join(repo, "src", "main.ts")],
			},
			{ assertAllowed: () => {}, onFileWritten: (p) => written.push(p) },
		);
		expect(bulkRes.totalFiles).toBe(1);
		expect(bulkRes.totalReplacements).toBe(2);
		expect(bulkRes.skipped).toEqual(
			expect.arrayContaining([
				{ path: join(repo, "src", "bin.dat"), reason: "binary" },
				{ path: escapeLink, reason: "outside_root" },
			]),
		);
		// BOM + CRLF + Preserve Case preserved intact!
		expect(await readFile(join(repo, "src", "crlf.ts"), "utf8")).toBe("\uFEFFconst foo = 'gamma';\r\nconst bar = 'GAMMA';\r\n");
		// Excluded file and symlink target outside root untouched!
		expect(await readFile(join(repo, "src", "main.ts"), "utf8")).toContain("export const alpha = 1;");
		expect(await readFile(outsideFile, "utf8")).toBe("const alpha = 1;\n");
		expect(written).toContain(join(repo, "src", "unicode.ts"));
		expect(written).toContain(join(repo, "src", "crlf.ts"));
	});
});
