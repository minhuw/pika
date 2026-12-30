/** The document types this Worker serves. The list for clients, creating, and opening all use it, so they cannot disagree. */
import { tableType } from "@pika/docs-table";
import { createModuleRegistry, DocumentError, type DocumentTypeModule } from "@pika/documents";
import type { DocumentKind } from "./host.ts";
import { type PrepareTableScript, tableKind } from "./table-host.ts";
import { type RunYjsScript, yjsKind } from "./yjs-host.ts";

export interface ServedTypes {
	types(): string[];
	get(type: string): DocumentKind;
	/** The content module behind a type (the table page module for tables). */
	module(type: string): DocumentTypeModule;
	/** Throws when a new document cannot be made like this. */
	forNew(type: string, source: string | undefined): DocumentKind;
}

export function servedTypes(options: {
	modules: readonly DocumentTypeModule[];
	/** The type of the pages of table rows. */
	pages: DocumentTypeModule;
	runScript: RunYjsScript;
	prepareTableScript: PrepareTableScript;
}): ServedTypes {
	const registry = createModuleRegistry(options.modules);
	const kinds = new Map(registry.types().map((type) => [type as string, yjsKind(registry.get(type), options.runScript)]));
	kinds.set(tableType.type, tableKind(options.pages, options.prepareTableScript));
	const get = (type: string): DocumentKind => {
		const kind = kinds.get(type);
		if (!kind) throw new DocumentError("unsupported_type", `Document type "${type}" is not supported here`);
		return kind;
	};
	return {
		types: () => [...kinds.keys()],
		module: (type) => (type === tableType.type ? options.pages : registry.get(type)),
		get,
		forNew(type, source) {
			const kind = get(type);
			if (source !== undefined && !kind.takesSource) throw new DocumentError("invalid_operation", `A document of type "${type}" is created empty, without \`source\``);
			return kind;
		},
	};
}
