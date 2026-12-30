/** The `latex` document type: `.tex` files, bibliographies, classes, styles, and figures, with one main file. */
import { filesDocument, type SourceFile } from "./files.ts";

const escapeTitle = (title: string) =>
	title.replace(/[\\{}#$%&_~^]/g, (char) => ({ "\\": "\\textbackslash{}", "~": "\\textasciitilde{}", "^": "\\textasciicircum{}" })[char] ?? `\\${char}`);

/** The same text with comments blanked, so that offsets stay. */
function withoutComments(source: string): string {
	return source.replace(/(\\[\\%])|%[^\n]*/g, (match, escaped: string | undefined) => escaped ?? " ".repeat(match.length));
}

const depthOf = (path: string) => path.split("/").length;

/**
 * Picks the main `.tex` file of a LaTeX project: a whole document rather than a `standalone`/`subfiles` part or a
 * fragment without `\documentclass`, preferring `main.tex`, then the shallowest path, then lexicographic order.
 */
export function chooseLatexMain(files: readonly { path: string; text: string }[]): string | undefined {
	const rank = ({ path, text }: { path: string; text: string }): number => {
		const kind = /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/.exec(withoutComments(text))?.[1]?.trim();
		return (kind === undefined ? 4 : kind === "standalone" || kind === "subfiles" ? 2 : 0) + (/(?:^|\/)main\.tex$/i.test(path) ? 0 : 1);
	};
	const candidates = files.filter((file) => /\.tex$/i.test(file.path)).map((file) => ({ path: file.path, rank: rank(file) }));
	candidates.sort((a, b) => a.rank - b.rank || depthOf(a.path) - depthOf(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return candidates[0]?.path;
}

const latex = filesDocument({
	type: "latex",
	label: "LaTeX",
	settingsRoot: "latex",
	mainName: "main.tex",
	extension: "tex",
	firstContent: (title) => `\\documentclass{article}\n\\title{${escapeTitle(title)}}\n\\author{}\n\n\\begin{document}\n\\maketitle\n\n\n\n\\end{document}\n`,
	compiled: true,
	canBeMain: (path) => /\.tex$/i.test(path),
	guessMain: (candidates) => {
		const path = chooseLatexMain(candidates.map((file) => ({ path: file.path, text: file.text!.toString() })));
		return path === undefined ? undefined : candidates.find((file) => file.path === path);
	},
	help: `A LaTeX document: .tex files, .bib, .cls, .sty and .bst files, and figures. The owner sees the PDF of the main file.
An address is a file name ("main.tex") or lines of a file ("main.tex:10-20"). Without an address, operations edit the main file.
Text in "expected", "before" and "after" must occur exactly once in the addressed place.
{"op":"replace","address":"main.tex","expected":"old text","content":"new text"}
{"op":"insert","address":"main.tex","after":"\\\\section{Introduction}\\n","content":"A first sentence.\\n"}   ("before" works too)
{"op":"rewrite","address":"main.tex","base":"<base from read>","content":"the whole new file"}   Prefer replace: it keeps the owner's comments in place.
{"op":"create_file","address":"parts/method.tex","content":"\\\\section{Method}\\n"}   Use it with \\input{parts/method}.
{"op":"add_file","address":"figures/plot.pdf","asset":"<asset id>","mimeType":"application/pdf","size":1234}   A figure (PDF, PNG or JPEG), after document_upload; then use \\includegraphics{figures/plot.pdf}.
{"op":"rename_file","address":"parts/method.tex","path":"method.tex"}   References in other files are not changed.
{"op":"delete_file","address":"method.tex","base":"<base from read>"}
{"op":"set_main","address":"main.tex"}
Paths in \\input and \\includegraphics start at the folder of the main file.
The document is compiled with Tectonic (XeTeX) and packages of TeX Live 2022, on one of the owner's machines while the document is open. After an edit, call document_output for the errors of the last compilation.
Fonts: Tectonic defaults to TU-encoded Latin Modern OpenType fonts, so \\usepackage{lmodern} and \\usepackage[T1]{fontenc} are unnecessary; bundle OpenType fonts work directly with fontspec (e.g. \\setmainfont{...}) without relying on host system fonts.
Not available: biber (use BibTeX, not biblatex), shell escape (no minted), EPS figures, \\DocumentMetadata (ignored with a warning).`,
});

export const latexModule = latex.module;
export const latexMain = latex.mainOf;
export const deleteLatexFile = latex.remove;
export const setLatexMain = latex.setMain;

export interface LatexHeading {
	level: number;
	title: string;
	start: number;
	end: number;
}

const LEVELS: Readonly<Record<string, number>> = { part: 1, chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5 };

/** The content of the group that opens at `open`, or null when it does not close. */
function group(source: string, open: number): { text: string; end: number } | null {
	let depth = 0;
	for (let at = open; at < source.length; at++) {
		const char = source[at];
		if (char === "\\") at++;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return { text: source.slice(open + 1, at), end: at + 1 };
	}
	return null;
}

function plainTitle(raw: string): string {
	return raw
		.replace(/\\(?:label|footnote|index)\s*\{[^{}]*\}/g, "")
		.replace(/\\([#$%&_{}])/g, "\u0000$1")
		.replace(/\\[a-zA-Z@]+\*?\s*/g, "")
		.replace(/[{}$]|\\\\/g, "")
		.replace(/~/g, " ")
		.replace(/\u0000/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Headings of one file; the highest level used is 1. */
export function latexOutline(source: string): LatexHeading[] {
	const text = withoutComments(source);
	const found: LatexHeading[] = [];
	for (const match of text.matchAll(/\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\]\s*)?(?=\{)/g)) {
		const title = group(text, match.index + match[0].length);
		if (title) found.push({ level: LEVELS[match[1]!]!, title: plainTitle(title.text), start: match.index, end: title.end });
	}
	const top = Math.min(...found.map((heading) => heading.level));
	return found.map((heading) => ({ ...heading, level: heading.level - top + 1 }));
}

/** Labels and citation keys of all files, for completion. */
export function latexKeys(files: readonly SourceFile[]): { labels: string[]; citations: string[] } {
	const labels = new Set<string>();
	const citations = new Set<string>();
	for (const { path, text } of files) {
		if (!text) continue;
		if (/\.bib$/i.test(path)) {
			for (const [, kind, key] of text.toString().matchAll(/@(\w+)\s*[{(]\s*([^\s,{}()]+)\s*,/g)) if (!/^(?:string|comment|preamble)$/i.test(kind!)) citations.add(key!);
			continue;
		}
		const source = withoutComments(text.toString());
		for (const [, key] of source.matchAll(/\\label\s*\{([^{}\n]+)\}/g)) labels.add(key!.trim());
		for (const [, key] of source.matchAll(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^{}\n]+)\}/g)) citations.add(key!.trim());
	}
	return { labels: [...labels].sort(), citations: [...citations].sort() };
}
