declare module "monaco-editor/editor/standalone/browser/standaloneServices" {
	import type * as monaco from "monaco-editor/editor/editor.api";

	export interface ServiceIdentifier<T> {
		(...args: unknown[]): void;
		readonly _serviceBrand?: T;
	}

	export interface ITextModelReferenceObject {
		readonly textEditorModel: monaco.editor.ITextModel | null;
		isDisposed?(): boolean;
		dispose?(): void;
	}

	export interface ITextModelReference {
		readonly object: ITextModelReferenceObject;
		dispose(): void;
	}

	export interface ITextModelServiceOverride {
		createModelReference(resource: monaco.Uri): Promise<ITextModelReference>;
		createSyntheticDocument?(value: string, languageSelection?: unknown): Promise<ITextModelReference>;
		canHandleResource?(resource: monaco.Uri): boolean;
		registerTextModelContentProvider?(scheme: string, provider: unknown): monaco.IDisposable;
	}

	export namespace StandaloneServices {
		function initialize(overrides: Record<string, unknown>): unknown;
		function get<T>(serviceId: ServiceIdentifier<T>): T;
		function get<T = unknown>(serviceId: unknown): T;
	}
}

declare module "monaco-editor/editor/common/services/languageFeatures" {
	import type * as monaco from "monaco-editor/editor/editor.api";
	import type { ServiceIdentifier } from "monaco-editor/editor/standalone/browser/standaloneServices";

	export interface LanguageFeatureRegistry<T> {
		all(model: monaco.editor.ITextModel): T[];
	}

	export interface ILanguageFeaturesServiceInstance {
		readonly hoverProvider: LanguageFeatureRegistry<monaco.languages.HoverProvider>;
		readonly definitionProvider: LanguageFeatureRegistry<monaco.languages.DefinitionProvider>;
		readonly typeDefinitionProvider: LanguageFeatureRegistry<monaco.languages.TypeDefinitionProvider>;
		readonly referenceProvider: LanguageFeatureRegistry<monaco.languages.ReferenceProvider>;
		readonly completionProvider: LanguageFeatureRegistry<monaco.languages.CompletionItemProvider>;
		readonly signatureHelpProvider: LanguageFeatureRegistry<monaco.languages.SignatureHelpProvider>;
		readonly codeActionProvider: LanguageFeatureRegistry<monaco.languages.CodeActionProvider>;
	}

	export const ILanguageFeaturesService: ServiceIdentifier<ILanguageFeaturesServiceInstance>;
}

declare module "monaco-editor/editor/common/services/resolverService" {
	import type { ITextModelServiceOverride, ServiceIdentifier } from "monaco-editor/editor/standalone/browser/standaloneServices";

	export const ITextModelService: ServiceIdentifier<ITextModelServiceOverride>;
}

declare module "monaco-editor/platform/commands/common/commands" {
	export interface ICommandDescriptor {
		readonly id: string;
		handler(accessor: unknown, ...args: unknown[]): unknown;
	}

	export const CommandsRegistry: {
		getCommand(id: string): ICommandDescriptor | undefined;
	};
}

declare module "monaco-editor/editor/standalone/common/standaloneTheme" {
	export const IStandaloneThemeService: unknown;
}

declare module "monaco-editor/editor/standalone/common/themes" {
	interface BuiltinTheme {
		readonly rules: readonly { readonly token: string }[];
	}
	export const vs: BuiltinTheme;
	export const vs_dark: BuiltinTheme;
}

declare module "monaco-editor/platform/undoRedo/common/undoRedo" {
	import type * as monaco from "monaco-editor/editor/editor.api";
	import type { ServiceIdentifier } from "monaco-editor/editor/standalone/browser/standaloneServices";

	export const IUndoRedoService: ServiceIdentifier<{ removeElements(resource: monaco.Uri): void }>;
}
