import { baseName } from "./files";

/** A language as Monaco's registry lists it (`monaco.languages.getLanguages()`). */
export interface LanguageInfo {
	id: string;
	extensions?: string[];
	filenames?: string[];
}

/**
 * The language for a path: an exact file name first (`Dockerfile`), then the longest matching extension, so
 * `.d.ts` beats `.ts`; `plaintext` otherwise. Case-insensitive, like the extensions Monaco registers.
 */
export function languageFor(path: string, languages: readonly LanguageInfo[]): string {
	const name = baseName(path).toLowerCase();
	for (const language of languages) if (language.filenames?.some((file) => file.toLowerCase() === name)) return language.id;
	let best: { length: number; id: string } | undefined;
	for (const language of languages) {
		for (const extension of language.extensions ?? []) {
			const lower = extension.toLowerCase();
			if (name.endsWith(lower) && name.length > lower.length && (!best || lower.length > best.length))
				best = { length: lower.length, id: language.id };
		}
	}
	return best?.id ?? "plaintext";
}

/**
 * Resolves the LSP `languageId` for `(filePath, monacoLanguageId)` (RFC-011 §4.3.1 #1).
 * Maps `.tsx` -> `"typescriptreact"` and `.jsx` -> `"javascriptreact"` because Monaco registers both
 * under `"typescript"` / `"javascript"` whereas `vtsls` requires React-specific language IDs.
 */
export function resolveLspLanguageId(filePath: string, monacoLanguageId?: string): string | undefined {
	const lower = baseName(filePath).toLowerCase();
	if (lower.endsWith(".tsx")) return "typescriptreact";
	if (lower.endsWith(".jsx")) return "javascriptreact";
	if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "typescript";
	if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
	if (lower.endsWith(".py") || lower.endsWith(".pyi")) return "python";
	if (lower.endsWith(".rs")) return "rust";
	if (
		monacoLanguageId === "typescript" ||
		monacoLanguageId === "javascript" ||
		monacoLanguageId === "python" ||
		monacoLanguageId === "rust"
	) {
		return monacoLanguageId;
	}
	return undefined;
}
