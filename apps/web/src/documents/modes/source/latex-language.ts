/** Colors for LaTeX and BibTeX source. Monaco ships neither grammar; these are rough tokenizers and not parsers. */
import type { monaco } from "../../../nodes/monaco/setup";

/** The language of a text file in a LaTeX document. */
export const latexLanguage = (path: string): "latex" | "bibtex" => (/\.bib$/i.test(path) ? "bibtex" : "latex");

/** Keys such as `fig:first-plot` and `knuth_84` are one word, so that completion goes on after their punctuation. */
const WORD = /[^\s\\{}[\](),;%$&#~^="'|]+/g;

export function registerLatex({ languages }: typeof monaco): void {
	if (languages.getLanguages().some((language) => language.id === "latex")) return;
	languages.register({ id: "latex", extensions: [".tex", ".sty", ".cls", ".bst", ".ltx"] });
	languages.setLanguageConfiguration("latex", {
		wordPattern: WORD,
		comments: { lineComment: "%" },
		brackets: [
			["{", "}"],
			["[", "]"],
			["(", ")"],
		],
		autoClosingPairs: [
			{ open: "{", close: "}" },
			{ open: "[", close: "]" },
			{ open: "(", close: ")" },
			{ open: "$", close: "$" },
		],
	});
	languages.setMonarchTokensProvider("latex", {
		tokenizer: {
			root: [
				{ include: "@common" },
				[
					/(\\begin\s*)(\{)((?:[vV]erbatim|lstlisting|minted|comment)\*?)(\})/,
					["keyword", "@brackets", "type", { token: "@brackets", next: "@verbatim.$3" }],
				],
				[
					/(\\begin\s*)(\{)((?:equation|align|alignat|gather|multline|flalign|eqnarray|displaymath|math)\*?)(\})/,
					["keyword", "@brackets", "type", { token: "@brackets", next: "@formula.$3" }],
				],
				[/(\\(?:begin|end)\s*)(\{)([^{}]*)(\})/, ["keyword", "@brackets", "type", "@brackets"]],
				[
					/(\\(?!href|hyperref)(?:label|bibitem|[a-zA-Z]*ref|[a-zA-Z]*[cC]ite[a-zA-Z]*)\*?)((?:\[[^\]]*\])*)(\{)([^{}]*)(\})/,
					["keyword", "", "@brackets", "tag", "@brackets"],
				],
				[/\\verb\*?([^\sa-zA-Z*]).*?\1/, "string"],
				[/\\\[/, "number", "@display"],
				[/\\\(/, "number", "@inline"],
				[/\$\$/, "number", "@dollars"],
				[/\$/, "number", "@dollar"],
				[/\\[a-zA-Z@]+\*?/, "keyword"],
				[/\\./, "string.escape"],
				[/[{}[\]]/, "@brackets"],
				[/#+\d/, "type"],
				[/[^\\%${}[\]#]+/, ""],
			],
			common: [[/%.*$/, "comment"]],
			dollar: [[/\$/, "number", "@pop"], { include: "@math" }],
			dollars: [[/\$\$/, "number", "@pop"], { include: "@math" }],
			inline: [[/\\\)/, "number", "@pop"], { include: "@math" }],
			display: [[/\\\]/, "number", "@pop"], { include: "@math" }],
			formula: [
				[/\\end\s*\{([^{}]*)\}/, { cases: { "$1==$S2": { token: "@rematch", next: "@pop" }, "@default": "type" } }],
				{ include: "@symbols" },
			],
			math: [
				// TeX ends a formula at an empty line too, so a forgotten $ does not color the rest of the file.
				[/^\s*$/, "", "@pop"],
				{ include: "@symbols" },
			],
			symbols: [{ include: "@common" }, [/\\[a-zA-Z@]+\*?/, "type"], [/\\./, "number"], [/[^\\%$]+|\$/, "number"]],
			verbatim: [
				[/\\end\s*\{([^{}]*)\}/, { cases: { "$1==$S2": { token: "@rematch", next: "@pop" }, "@default": "string" } }],
				[/[^\\]+|\\/, "string"],
			],
		},
	});

	languages.register({ id: "bibtex", extensions: [".bib"] });
	languages.setLanguageConfiguration("bibtex", {
		wordPattern: WORD,
		comments: { lineComment: "%" },
		brackets: [
			["{", "}"],
			["(", ")"],
		],
		autoClosingPairs: [
			{ open: "{", close: "}" },
			{ open: "(", close: ")" },
			{ open: '"', close: '"' },
		],
	});
	languages.setMonarchTokensProvider("bibtex", {
		tokenizer: {
			// BibTeX ignores what is outside of an entry.
			root: [
				[/%.*$/, "comment"],
				[/(@\w+)(\s*)([{(])/, ["keyword", "", { token: "@brackets", next: "@entry" }]],
				[/[^@%]+|@/, "comment"],
			],
			entry: [
				[/[})]/, "@brackets", "@pop"],
				[/=/, "delimiter", "@value"],
				[/[{"]/, { token: "@rematch", next: "@value" }],
				[/[^\s,={}()"#]+(?=\s*=)/, "type"],
				[/[^\s,={}()"#]+/, "tag"],
				[/[\s,(#]+/, ""],
			],
			value: [
				[/\{/, "string", "@braces"],
				[/"/, "string", "@quoted"],
				[/,/, "delimiter", "@pop"],
				[/[})]/, { token: "@rematch", next: "@pop" }],
				[/\d+/, "number"],
				[/[^\s,{}()"#]+/, "variable"],
				[/[\s#(]+/, ""],
			],
			braces: [[/\{/, "string", "@push"], [/\}/, "string", "@pop"], { include: "@words" }],
			quoted: [[/\{/, "string", "@braces"], [/"/, "string", "@pop"], { include: "@words" }, [/\}/, "string"]],
			words: [
				[/\\(?:[a-zA-Z]+|.)/, "string.escape"],
				[/[^{}"\\]+|["\\]/, "string"],
			],
		},
	});
}
