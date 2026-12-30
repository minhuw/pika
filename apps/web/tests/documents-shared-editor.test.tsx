import type { DocumentSession } from "@pika/documents";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { keyAt } from "../src/documents/modes/source/completion";
import { latexLanguage } from "../src/documents/modes/source/latex-language";
import { SourceEditor, type SourceHandle, type SourceLanguage } from "../src/documents/modes/source/SourceEditor";
import { monaco } from "../src/nodes/monaco/setup";

afterEach(cleanup);

/** Each piece of the source with its token type, without the plain ones. */
async function colors(source: string, language: SourceLanguage): Promise<string[]> {
	await monaco.editor.colorize("", language, {});
	const lines = source.split("\n");
	return monaco.editor.tokenize(source, language).flatMap((tokens, line) =>
		tokens.flatMap(({ offset, type }, i) => {
			const text = lines[line]!.slice(offset, tokens[i + 1]?.offset).trim();
			return type && text ? [`${text} ${type.replace(/\.(latex|bibtex)$/, "")}`] : [];
		}),
	);
}

describe("the LaTeX colors", () => {
	it("tell commands, environments, keys, comments and formulas apart", async () => {
		expect(
			await colors("\\section{One} 50\\% % note\n\\begin{itemize}\\ref{fig:a}\\end{itemize}\nLet $x_1 = \\alpha$ be", "latex"),
		).toEqual([
			"\\section keyword",
			"{ delimiter.curly",
			"} delimiter.curly",
			"\\% string.escape",
			"% note comment",
			"\\begin keyword",
			"{ delimiter.curly",
			"itemize type",
			"} delimiter.curly",
			"\\ref keyword",
			"{ delimiter.curly",
			"fig:a tag",
			"} delimiter.curly",
			"\\end keyword",
			"{ delimiter.curly",
			"itemize type",
			"} delimiter.curly",
			"$x_1 = number",
			"\\alpha type",
			"$ number",
		]);
	});
	it("end every kind of formula", async () => {
		for (const formula of ["$a$", "$$a$$", "\\(a\\)", "\\[a\\]", "\\begin{align*}a\\\\ b\\end{align*}", "$forgotten\n"]) {
			expect((await colors(`${formula}\n\\emph{x}`, "latex")).slice(-3), formula).toEqual([
				"\\emph keyword",
				"{ delimiter.curly",
				"} delimiter.curly",
			]);
		}
	});
	it("leave verbatim text alone until its own end", async () => {
		const tokens = await colors("\\begin{verbatim}\n% $ \\end{other}\n\\end{verbatim}\n\\verb|$%| \\emph", "latex");
		expect(tokens.slice(4)).toEqual([
			"% $ \\end{other} string",
			"\\end keyword",
			"{ delimiter.curly",
			"verbatim type",
			"} delimiter.curly",
			"\\verb|$%| string",
			"\\emph keyword",
		]);
	});
	it("tell the parts of a BibTeX entry apart", async () => {
		expect(
			await colors(
				'ignored\n@article{knuth:84,\n  title = {The {\\TeX} book, 1},\n  note = "a" # jan,\n  year = 1984\n}\n@misc{b,}',
				"bibtex",
			),
		).toEqual([
			"ignored comment",
			"@article keyword",
			"{ delimiter.curly",
			"knuth:84 tag",
			"title type",
			"= delimiter",
			"{The { string",
			"\\TeX string.escape",
			"} book, 1} string",
			", delimiter",
			"note type",
			"= delimiter",
			'"a" string',
			"jan variable",
			", delimiter",
			"year type",
			"= delimiter",
			"1984 number",
			"} delimiter.curly",
			"@misc keyword",
			"{ delimiter.curly",
			"b tag",
			"} delimiter.curly",
		]);
	});
	it("follow the file name", () => {
		expect(["refs.bib", "main.tex", "acm.cls", "a.sty", "plain.bst", "README"].map(latexLanguage)).toEqual([
			"bibtex",
			"latex",
			"latex",
			"latex",
			"latex",
			"latex",
		]);
	});
});

describe("the place of a key", () => {
	it("is only inside the braces of a reference or a citation", () => {
		expect(keyAt("see \\ref{fi")).toEqual({ kind: "labels", written: "fi" });
		expect(keyAt("\\Cref{a, sec:o")).toEqual({ kind: "labels", written: "sec:o" });
		expect(keyAt("\\citep[see][p. 3]{a,")).toEqual({ kind: "citations", written: "" });
		expect(keyAt("\\parencite{a,\n  b")).toEqual({ kind: "citations", written: "b" });
		for (const text of ["\\ref", "\\ref{a}", "\\emph{a", "\\href{a", "\\hyperref{a", "\\label{a", "a, b", "\\cite{a} {b"])
			expect(keyAt(text), text).toBeNull();
	});
});

describe("the source editor", () => {
	const mount = (language: SourceLanguage, complete?: () => { labels: string[]; citations: string[] }) => {
		const doc = new Y.Doc();
		const text = doc.getText("t");
		text.insert(0, "\\ref{fig:old} x");
		const session = { doc, localOrigin: "me" } as unknown as DocumentSession;
		const undo = new Y.UndoManager(text);
		const register = vi.spyOn(monaco.languages, "registerCompletionItemProvider");
		const view = render(
			<SourceEditor
				session={session}
				text={text}
				language={language}
				label="Source"
				undo={undo}
				readOnly={false}
				marks={[]}
				onSelect={() => {}}
				onMark={() => {}}
				{...(complete && { complete })}
			/>,
		);
		const provider = register.mock.calls[0]?.[1];
		register.mockRestore();
		return { view, provider, model: monaco.editor.getModels().at(-1)! };
	};
	it("suggests the keys of now and replaces the whole key, in its own text only", async () => {
		let labels = ["fig:old"];
		const { view, provider, model } = mount("latex", () => ({ labels, citations: ["knuth"] }));
		labels = ["fig:new"];
		const ask = async (of: monaco.editor.ITextModel, column: number) =>
			(
				await provider!.provideCompletionItems(
					of,
					new monaco.Position(1, column),
					{ triggerKind: 0 },
					{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
				)
			)?.suggestions;
		expect(await ask(model, 8)).toEqual([
			expect.objectContaining({ insertText: "fig:new", range: expect.objectContaining({ startColumn: 6, endColumn: 13 }) }),
		]);
		expect(await ask(model, 15)).toBeUndefined();
		const other = monaco.editor.createModel("\\ref{", "latex");
		expect(await ask(other, 6)).toBeUndefined();
		other.dispose();
		await act(async () => view.unmount());
	});
	it("updates the accessible file name without replacing the open editor or moving the caret", () => {
		const doc = new Y.Doc();
		const text = doc.getText("t");
		text.insert(0, "Monday");
		const session = { doc, localOrigin: "me" } as unknown as DocumentSession;
		const undo = new Y.UndoManager(text);
		const source = (path: string) => (
			<SourceEditor
				session={session}
				text={text}
				language="typst"
				label={`Source of ${path}`}
				undo={undo}
				readOnly={false}
				marks={[]}
				onSelect={() => {}}
				onMark={() => {}}
			/>
		);
		const view = render(source("notes.typ"));
		const editor = monaco.editor.getEditors().at(-1)!;
		act(() => editor.setPosition({ lineNumber: 1, column: 4 }));
		view.rerender(source("schedule.typ"));
		expect(monaco.editor.getEditors().at(-1)).toBe(editor);
		expect(editor.getPosition()).toMatchObject({ lineNumber: 1, column: 4 });
		expect(editor.getOption(monaco.editor.EditorOption.ariaLabel)).toBe("Source of schedule.typ");
	});
	it("suggests nothing without keys", () => {
		expect(mount("typst").provider).toBeUndefined();
	});
	it("tells a selection made by Find from one of the owner", async () => {
		const doc = new Y.Doc();
		const text = doc.getText("t");
		text.insert(0, "one two one two");
		const told: [string, boolean][] = [];
		const handle: { current: SourceHandle | null } = { current: null };
		const view = render(
			<SourceEditor
				ref={handle}
				session={{ doc, localOrigin: "me" } as unknown as DocumentSession}
				text={text}
				language="typst"
				label="Source"
				undo={new Y.UndoManager(text)}
				readOnly={false}
				marks={[]}
				onSelect={(from, to, _byOwner, found) => told.push([`${from}-${to}`, found])}
				onMark={() => {}}
			/>,
		);
		const editor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		const run = (id: string) => act(async () => editor.getAction(id)!.run());
		const last = () => told.at(-1);
		await act(async () => handle.current!.reveal(4, 7));
		expect(last()).toEqual(["4-7", false]);
		// Find takes the word that is selected, and then has the focus.
		await run("actions.find");
		await act(async () => view.container.querySelector(".find-widget")!.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
		expect(last()).toEqual(["4-7", true]);
		await run("editor.action.nextMatchFindAction");
		expect(last()).toEqual(["12-15", true]);
		await act(async () => editor.trigger("keyboard", "closeFindWidget", null));
		// An edit from elsewhere moves the selection and makes it nobody's.
		await act(async () => doc.transact(() => text.insert(0, "x "), "remote"));
		expect(last()).toEqual(["14-17", true]);
		await act(async () => editor.trigger("keyboard", "cursorLeftSelect", null));
		expect(last()).toEqual(["14-16", false]);
		await run("editor.action.nextMatchFindAction");
		expect(last()?.[1]).toBe(true);
		await act(async () => editor.setSelection(new monaco.Selection(1, 1, 1, 4), "keyboard"));
		expect(last()).toEqual(["0-3", false]);
		await act(async () => view.unmount());
	});
});
