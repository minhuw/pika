/**
 * Monaco, bundled and set up for pika's Content Security Policy (NODE.md, "Server hardening": `script-src 'self'`,
 * `worker-src 'self' blob:`, no eval). Only Workspace's editor imports this module, through a dynamic import, so
 * no other page loads it.
 *
 * - **Workers:** the one editor worker (diffs, word suggestions, links) is a Vite `?worker` chunk served from 'self';
 *   `getWorker` hands Monaco that worker, so it never builds a worker from a blob or another origin.
 * - **Languages:** syntax highlighting for every Monarch language Monaco ships, each tokenizer loaded on first use.
 *   Built-in TypeScript/CSS/HTML/JSON workers stay disabled; live language intelligence runs over E2E `lsp.*` via `LspBridge`.
 * - **ITextModelService:** initialized strictly BEFORE `defineTheme` (RFC-011 §4.3.1 #3) so disjoint
 *   `pika-node://`, `pika-preview://`, and `pika-readonly://` hover references route cleanly through `LspBridge`.
 */
import "monaco-editor/internal/common/workers";
import "monaco-editor/features/find/register";
import "monaco-editor/languages/definitions/register.all";
import * as monaco from "monaco-editor/editor/editor.api";
import {
	type ITextModelReference,
	type ITextModelServiceOverride,
	StandaloneServices,
} from "monaco-editor/editor/standalone/browser/standaloneServices";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import type { Theme } from "../../lib/theme";
import { blend, WORKSPACE_TOKENS } from "../chrome/tokens";

declare global {
	interface Window {
		MonacoEnvironment?: { getWorker(workerId: string, label: string): Worker };
	}
}

window.MonacoEnvironment = { getWorker: () => new EditorWorker() };

export type TextModelReferenceHandler = (resource: monaco.Uri) => Promise<ITextModelReference>;

let customTextModelRefHandler: TextModelReferenceHandler | undefined;

/** Installs or clears the custom `ITextModelService.createModelReference` delegate used by `LspBridge`. */
export function setTextModelReferenceHandler(handler: TextModelReferenceHandler | undefined): void {
	customTextModelRefHandler = handler;
}

const pikaTextModelService: ITextModelServiceOverride = {
	canHandleResource(resource: monaco.Uri): boolean {
		if (resource.scheme === "pika-node" || resource.scheme === "pika-preview" || resource.scheme === "pika-readonly") {
			return true;
		}
		return monaco.editor.getModel(resource) !== null;
	},
	async createModelReference(resource: monaco.Uri): Promise<ITextModelReference> {
		if (
			customTextModelRefHandler &&
			(resource.scheme === "pika-node" || resource.scheme === "pika-preview" || resource.scheme === "pika-readonly")
		) {
			return await customTextModelRefHandler(resource);
		}
		const existing = monaco.editor.getModel(resource);
		return {
			object: { textEditorModel: existing ?? null },
			dispose() {},
		};
	},
	async createSyntheticDocument(value: string): Promise<ITextModelReference> {
		const model = monaco.editor.createModel(value);
		return {
			object: { textEditorModel: model },
			dispose() {
				if (!model.isDisposed()) model.dispose();
			},
		};
	},
	registerTextModelContentProvider() {
		return { dispose() {} };
	},
};

// Initialize StandaloneServices with our custom `textModelService` strictly BEFORE `defineTheme`!
try {
	StandaloneServices.initialize({ textModelService: pikaTextModelService });
} catch {
	// Already initialized in a test environment.
}

// Workspace's ground, ink, and accent (`chrome/tokens.ts`), as the terminal uses them.
for (const theme of ["light", "dark"] as const) {
	const tokens = WORKSPACE_TOKENS[theme];
	monaco.editor.defineTheme(`pika-${theme}`, {
		base: theme === "dark" ? "vs-dark" : "vs",
		inherit: true,
		rules: [],
		colors: {
			"editor.background": tokens.ground,
			"editor.foreground": tokens.ink,
			"editorCursor.foreground": tokens.accent,
			"editor.selectionBackground": blend(tokens.accent, tokens.ground, theme === "dark" ? 0.32 : 0.2),
			"editor.lineHighlightBackground": tokens.chrome,
			"editor.lineHighlightBorder": tokens.chrome,
			"editorLineNumber.foreground": blend(tokens.ink2, tokens.ground, 0.7),
			"editorLineNumber.activeForeground": tokens.ink,
			"editorGutter.background": tokens.ground,
			"editorWidget.background": tokens.chrome,
			"editorWidget.border": tokens.line,
			"focusBorder": tokens.accent,
		},
	});
}

export const themeName = (theme: Theme): string => (theme === "dark" ? "pika-dark" : "pika-light");

export { monaco };
