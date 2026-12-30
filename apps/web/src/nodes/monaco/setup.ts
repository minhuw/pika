/**
 * Monaco, bundled and set up for pika's Content Security Policy (NODE.md, "Server hardening": `script-src 'self'`,
 * `worker-src 'self' blob:`, no eval). Shared by Code, diffs and document sources.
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
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import {
	type ITextModelReference,
	type ITextModelServiceOverride,
	StandaloneServices,
} from "monaco-editor/editor/standalone/browser/standaloneServices";
import type { Theme } from "../../lib/theme";
import { blend, selectionGround, WORKSPACE_TOKENS } from "../chrome/tokens";
import { CODE_FONT } from "../fonts";

declare global {
	interface Window {
		MonacoEnvironment?: { getWorker(workerId: string, label: string): Worker };
	}
}

window.MonacoEnvironment = { getWorker: () => new EditorWorker() };

// Monaco measures each font size and display scale separately, but a web font
// replacing its fallback has the same cache key. Invalidate all sizes as each
// face arrives. Monaco preserves the model selection and viewport as it rewraps.
// Watching FontFace.loaded neither starts a download nor delays the first paint.
document.fonts?.forEach((face) => {
	if (face.family.replace(/["']/g, "") !== CODE_FONT || face.status === "loaded") return;
	void face.loaded.then(
		() => monaco.editor.remeasureFonts(),
		() => {
			/* The fallback measurements still apply. */
		},
	);
});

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

/**
 * Monaco's own colours of words that are too faint on the ground of a selection, moved towards ink until they reach
 * 4.5:1 there: Monaco cannot give selected words another colour. By colour, the tokens that have it.
 */
const SHADES: Record<Theme, Record<string, readonly string[]>> = {
	light: {
		"007300": ["comment"],
		"08714b": ["number", "attribute.value.number", "attribute.value.unit"],
		"006e6e": ["type"],
		a500ce: ["keyword.flow"],
		c90000: ["constant", "metatag", "metatag.content.html", "attribute.name", "string.sql"],
		ba2c2c: ["invalid"],
		"636363": ["annotation", "metatag.html", "metatag.xml", "operator.scss", "operator.swift"],
		"586471": ["operator.sql"],
		"4660a4": ["variable.predefined"],
		"446493": ["tag.id.pug", "tag.class.pug"],
		b000b0: ["predefined.sql"],
	},
	dark: {
		"88a87a": ["comment"],
		"65a5da": ["constant", "tag", "metatag.html", "metatag.xml", "keyword", "keyword.flow.scss"],
		c78bc3: ["keyword.flow"],
		f77979: ["invalid"],
		c88eb1: ["regexp"],
		d88b8b: ["annotation"],
		a0a0a0: ["delimiter.html", "delimiter.xml", "operator.scss", "operator.swift"],
		"94a1ae": ["operator.sql"],
		"8e9fca": ["variable.predefined"],
		"87a2c7": ["tag.id.pug", "tag.class.pug"],
		ac9e7b: ["meta.scss"],
		e38589: ["metatag"],
		ff7373: ["string.sql"],
		ff52ff: ["predefined.sql"],
	},
};

/** The same for the brackets that Monaco colours by depth, and for one without a partner. */
const BRACKETS: Record<Theme, Record<string, string>> = {
	light: { "editorBracketHighlight.foreground2": "#257125", "editorBracketHighlight.unexpectedBracket.foreground": "#c60e0e" },
	dark: {
		"editorBracketHighlight.foreground2": "#dd7bd9",
		"editorBracketHighlight.foreground3": "#25a5ff",
		"editorBracketHighlight.unexpectedBracket.foreground": "#ff7373",
	},
};

// Workspace's ground, ink, and accent (`chrome/tokens.ts`), as the terminal uses them.
for (const theme of ["light", "dark"] as const) {
	const tokens = WORKSPACE_TOKENS[theme];
	monaco.editor.defineTheme(`pika-${theme}`, {
		base: theme === "dark" ? "vs-dark" : "vs",
		inherit: true,
		rules: Object.entries(SHADES[theme]).flatMap(([foreground, tokens]) => tokens.map((token) => ({ token, foreground }))),
		colors: {
			"editor.background": tokens.ground,
			"editor.foreground": tokens.ink,
			"editorCursor.foreground": tokens.accent,
			"editor.selectionBackground": selectionGround(theme),
			// Grey while the keyboard is elsewhere; Monaco's own is bluish.
			"editor.inactiveSelectionBackground": blend(tokens.ink, tokens.ground, 0.12),
			"editor.lineHighlightBackground": tokens.chrome,
			"editor.lineHighlightBorder": tokens.chrome,
			"editorLineNumber.foreground": tokens.subtle,
			"editorLineNumber.activeForeground": tokens.ink,
			"editorGutter.background": tokens.ground,
			"editorWidget.background": tokens.chrome,
			"editorWidget.border": tokens.line,
			focusBorder: tokens.focus,
			...BRACKETS[theme],
		},
	});
}

export const themeName = (theme: Theme): string => (theme === "dark" ? "pika-dark" : "pika-light");

export { monaco };
