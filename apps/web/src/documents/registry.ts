/**
 * The one place that knows the document modes. A mode's directory is `modes/<type>/`, its `index.tsx` exports the
 * `DocumentMode` as default, and it loads with the first document of its type. A type without a loader is listed but
 * can be neither created nor opened.
 */
import {
	createStore,
	type DocumentList,
	type DocumentsClient,
	type DocumentType,
	type KnownDocumentType,
	type Store,
	type WritableStore,
} from "@pika/documents";
import { late } from "../lib/late";
import type { DocumentMode } from "./mode";
import { typeInfo } from "./typeInfo";

export { DOCUMENT_TYPE_INFO, type DocumentTypeInfo, typeInfo } from "./typeInfo";

export type ModeLoader = () => Promise<{ default: DocumentMode }>;
export type ModeLoaders = Partial<Record<KnownDocumentType, ModeLoader>>;

export const MODE_LOADERS: ModeLoaders = {
	text: late(() => import("./modes/text")),
	slides: late(() => import("./modes/slides")),
	diagram: late(() => import("./modes/diagram")),
	typst: late(() => import("./modes/typst")),
	latex: late(() => import("./modes/latex")),
	web: late(() => import("./modes/web")),
	table: late(() => import("./modes/table")),
};

/** What a server that does not say `types` can create. Diagrams came after these and before the field, so such a server may lack them. */
const FIRST_TYPES: readonly string[] = ["text", "slides", "typst", "web"];
const created = new WeakMap<DocumentsClient, WritableStore<readonly string[]>>();

function createdBy(client: DocumentsClient): WritableStore<readonly string[]> {
	let store = created.get(client);
	if (!store) created.set(client, (store = createStore(FIRST_TYPES)));
	return store;
}
/** The types the server can create, by its last answer: a list that cannot be loaded changes nothing. */
export const creatableTypes = (client: DocumentsClient): Store<readonly string[]> => createdBy(client);
export const learnTypes = (client: DocumentsClient, { types = [...FIRST_TYPES] }: Pick<DocumentList, "types">): void =>
	createdBy(client).set(types);

export async function loadMode(loaders: ModeLoaders, type: DocumentType): Promise<DocumentMode> {
	const info = typeInfo(type);
	const loader = info && loaders[info.type];
	if (!loader) throw new Error(`This version of pika cannot open documents of type "${type}".`);
	const mode = (await loader()).default;
	if (mode.module.type !== type) throw new Error(`The mode for "${type}" documents says it is for "${mode.module.type}".`);
	return mode;
}
