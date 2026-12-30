import { deleteTypstFile, setTypstMain, typstMain, typstModule } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { FilesController, type FilesControllerOptions } from "../src/documents/modes/source/controller";
import type { TypesetEngine } from "../src/documents/modes/typst/engine/engine";

/** An engine that fails once, in a mode that says what a failed load is, or not. */
function failingOnce(isLoadFailure?: (error: unknown) => boolean) {
	const doc = new Y.Doc();
	typstModule.initialize(doc, { title: "T" });
	const compile = vi
		.fn<TypesetEngine["compile"]>()
		.mockRejectedValueOnce(new Error("failed"))
		.mockResolvedValue({ ok: true, pages: [], diagnostics: [], milliseconds: 1 });
	const options: FilesControllerOptions = {
		words: { loading: "", broken: "", noMain: "", addFiles: "", accept: "", extension: ".typ" },
		files: {
			settingsRoot: "typst",
			mainOf: typstMain,
			remove: deleteTypstFile,
			setMain: setTypstMain,
			canBeMain: () => true,
			isText: () => false,
			language: () => "typst",
		},
		createEngine: () => ({ compile, outline: async () => [], dispose: () => {} }) as unknown as TypesetEngine,
		typingPauseMs: 1,
		...(isLoadFailure && { isLoadFailure }),
	};
	const controller = new FilesController({ doc, localOrigin: {} } as unknown as DocumentSession, options);
	return { compile, controller };
}

describe("a source mode and the browser's connection", () => {
	it("tries again only after what the mode calls a failed load", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const added = vi.spyOn(window, "addEventListener");
		for (const [isLoadFailure, tries] of [
			[() => true, 2],
			[() => false, 1],
			[undefined, 1],
		] as const) {
			added.mockClear();
			const { compile, controller } = failingOnce(isLoadFailure);
			const release = controller.use();
			await vi.waitFor(() => expect(controller.state.get().phase).toBe("failed"));
			// Each mode waits for the connection, as any may have a part that is loaded late (`LateError`).
			expect(added.mock.calls.some(([name]) => name === "online")).toBe(true);
			window.dispatchEvent(new Event("online"));
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(compile).toHaveBeenCalledTimes(tries);
			release();
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		vi.restoreAllMocks();
	});
});
