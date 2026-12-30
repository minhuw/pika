/** Colors for Typst source. Monaco ships no Typst grammar; this one is a rough tokenizer and not a parser. */
import type { monaco } from "../../../nodes/monaco/setup";

export function registerTypst({ languages }: typeof monaco): void {
	if (languages.getLanguages().some((language) => language.id === "typst")) return;
	languages.register({ id: "typst", extensions: [".typ"] });
	languages.setLanguageConfiguration("typst", {
		comments: { lineComment: "//", blockComment: ["/*", "*/"] },
		brackets: [
			["{", "}"],
			["[", "]"],
			["(", ")"],
		],
		autoClosingPairs: [
			{ open: "{", close: "}" },
			{ open: "[", close: "]" },
			{ open: "(", close: ")" },
			{ open: '"', close: '"' },
			{ open: "$", close: "$" },
		],
	});
	languages.setMonarchTokensProvider("typst", {
		keywords: [
			"let",
			"set",
			"show",
			"if",
			"else",
			"for",
			"in",
			"while",
			"break",
			"continue",
			"return",
			"import",
			"include",
			"as",
			"context",
			"none",
			"auto",
			"true",
			"false",
			"and",
			"or",
			"not",
		],
		tokenizer: {
			root: [
				[/^\s*=+\s.*$/, "keyword"],
				[/^\s*(?:[-+/]|\d+\.)\s/, "keyword"],
				{ include: "@comments" },
				[/```/, "string", "@raw"],
				[/`[^`]*`/, "string"],
				[/\\./, "string.escape"],
				[/\$/, "number", "@math"],
				[/<[\w:.-]+>/, "tag"],
				[/@[\w:.-]*\w/, "tag"],
				[/#(?=[{([])/, "type"],
				[/#(?:let|set|show|if|for|while|import|include|context|return)\b/, "keyword", "@code"],
				[/#[a-zA-Z_][\w-]*(?:\.[a-zA-Z_][\w-]*)*/, "type"],
				[/"/, "string", "@string"],
				[/\*[^*\n]+\*/, "strong"],
				[/_[^_\n]+_/, "emphasis"],
			],
			code: [
				[/$/, "", "@pop"],
				{ include: "@comments" },
				[/"/, "string", "@string"],
				[/\b\d+(?:\.\d+)?(?:pt|mm|cm|in|em|fr|deg|rad|%)?/, "number"],
				[/[a-zA-Z_][\w-]*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
			],
			math: [
				[/\$/, "number", "@pop"],
				[/"/, "string", "@string"],
				[/[a-zA-Z]{2,}/, "type"],
				[/[^$"a-zA-Z]+|[a-zA-Z]/, "number"],
			],
			raw: [
				[/```/, "string", "@pop"],
				[/[^`]+|`/, "string"],
			],
			string: [
				[/\\./, "string.escape"],
				[/"/, "string", "@pop"],
				[/[^"\\]+/, "string"],
			],
			comments: [
				[/(?<!:)\/\/.*$/, "comment"],
				[/\/\*/, "comment", "@block"],
			],
			block: [
				[/\*\//, "comment", "@pop"],
				[/[^*]+|\*/, "comment"],
			],
		},
	});
}
