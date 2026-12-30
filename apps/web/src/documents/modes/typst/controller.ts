/** The controller of a Typst document. It loads the compiler and the fonts, so only the Typst mode may import it. */

import { deleteTypstFile, setTypstMain, typstMain } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { FilesController, useSourceController } from "../source/controller";
import { LoadError } from "./engine/download";
import type { EngineFile, EnginePlace, EngineProblem, TypesetEngine } from "./engine/engine";
import { missingCharacters } from "./engine/fonts";
import { createTypstEngine, startTypstWorker } from "./engine/typst";

export class TypstController extends FilesController {
	constructor(session: DocumentSession, createEngine: () => TypesetEngine = () => createTypstEngine(startTypstWorker)) {
		super(session, {
			words: {
				loading: "Loading Typst…",
				broken: "This Typst document does not compile",
				noMain: "The document has no source file.",
				addFiles: "Image",
				accept: "image/png,image/jpeg,image/gif,image/webp,image/svg+xml",
				extension: ".typ",
			},
			files: {
				settingsRoot: "typst",
				mainOf: typstMain,
				remove: deleteTypstFile,
				setMain: setTypstMain,
				canBeMain: () => true,
				isText: () => false,
				language: () => "typst",
			},
			createEngine,
			isLoadFailure: (error) => error instanceof LoadError,
			// Typesetting a page takes less time than this; for long documents the engine drops what is out of date.
			typingPauseMs: 60,
			explain,
			inputProblems: missingProblems,
		});
	}
}

/** Typst says a package was not found; here none ever is, so say that. */
export function explain(problem: EngineProblem): EngineProblem {
	const name = /package not found \(searched for (@[^)]+)\)/.exec(problem.message)?.[1];
	if (!name) return problem;
	return {
		...problem,
		message: `This document needs the Typst package ${name}. Packages are not available in pika.`,
		hints: ["Remove the import, or add the package's source files to this document."],
	};
}

const NAMED_CHARACTERS = 5;

/** Typst draws a character that no font has as an empty box and says nothing, so say that. */
export function missingProblems(files: readonly EngineFile[]): EngineProblem[] {
	const names = new Set<string>();
	let place: EnginePlace | undefined;
	for (const { path, content } of files) {
		if (!("text" in content)) continue;
		for (const { text, start, end } of missingCharacters(content.text, NAMED_CHARACTERS + 1)) {
			names.add(text);
			place ??= { path, start, end };
		}
	}
	if (!place) return [];
	const named = [...names].slice(0, NAMED_CHARACTERS).join(" ");
	const what = names.size === 1 ? "this character, so an empty box is shown for it" : "these characters, so empty boxes are shown for them";
	return [
		{
			severity: "warning",
			message: `No font in pika has ${what}: ${named}${names.size > NAMED_CHARACTERS ? " and others" : ""}`,
			hints: ["Use other characters, or add an image."],
			place,
		},
	];
}

const controllers = new WeakMap<DocumentSession, TypstController>();
const create = (session: DocumentSession) => new TypstController(session);

export const useTypst = (session: DocumentSession): TypstController => useSourceController(controllers, session, create);
export const typstControllerOf = (session: DocumentSession): TypstController | undefined => controllers.get(session);
