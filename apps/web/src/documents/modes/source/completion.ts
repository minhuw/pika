/** Suggestions for labels and citation keys, inside the braces of commands such as \ref and \cite and nowhere else. */
import type { monaco } from "../../../nodes/monaco/setup";

export interface SourceKeys {
	labels: string[];
	citations: string[];
}

/** How far back the command may start; a citation can go over several lines. */
const LOOK_BACK = 1_000;

/** Which keys fit at the end of `before`, and how much of one is written there already. */
export function keyAt(before: string): { kind: keyof SourceKeys; written: string } | null {
	const [, command, inside] = /\\([a-zA-Z]+)\*?\s*(?:\[[^\]]*\]\s*)*\{([^{}\\%]*)$/.exec(before.slice(-LOOK_BACK)) ?? [];
	if (command === undefined || inside === undefined) return null;
	const kind = /cite/i.test(command) ? "citations" : /ref$/.test(command) && command !== "href" && command !== "hyperref" ? "labels" : null;
	return kind && { kind, written: /[^\s,]*$/.exec(inside)![0] };
}

export function registerKeys(
	{ languages, Range }: typeof monaco,
	model: monaco.editor.ITextModel,
	read: () => SourceKeys,
): monaco.IDisposable {
	return languages.registerCompletionItemProvider(model.getLanguageId(), {
		triggerCharacters: ["{", ",", " "],
		provideCompletionItems(asked, position) {
			// Providers belong to a language, and another editor may show the same one.
			if (asked !== model) return null;
			const offset = model.getOffsetAt(position);
			const found = keyAt(model.getValue().slice(Math.max(0, offset - LOOK_BACK), offset));
			if (!found) return null;
			// The whole key is replaced, also the part after the caret.
			const rest = /^[^\s,{}\\%]*/.exec(model.getLineContent(position.lineNumber).slice(position.column - 1))![0];
			const range = new Range(
				position.lineNumber,
				position.column - found.written.length,
				position.lineNumber,
				position.column + rest.length,
			);
			return {
				suggestions: read()[found.kind].map((key) => ({
					label: key,
					insertText: key,
					kind: languages.CompletionItemKind.Reference,
					range,
				})),
			};
		},
	});
}
