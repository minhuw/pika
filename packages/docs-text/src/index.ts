export { addressOf, type Place, placeAt, placeOfRange } from "./address.ts";
export { diffText, type TextChange } from "./diff.ts";
export { editPair, type Range } from "./edits.ts";
export {
	type DocumentLink,
	type DocumentReferences,
	extractDocumentLinks,
	extractDocumentReferences,
	extractDocumentTags,
	hashExtractedLinks,
	MAX_LINK_HEADING_CHARS,
	MAX_SNIPPET_CHARS,
	type ResolvedDocumentLink,
	type UnresolvedDocumentLink,
} from "./links.ts";
export { normalizeSource, textModule } from "./module.ts";
export {
	createTextAnchor,
	KIND_LABELS,
	labelAt,
	MAX_SOURCE_CHARS,
	outerChange,
	parsedOf,
	resolveAnchorRange,
	SOURCE_ROOT,
	sourceOf,
	writeSource,
} from "./source.ts";
export {
	type DocumentTarget,
	documentHref,
	formatDocumentLink,
	formatWikilink,
	parseDocumentHref,
	parseWikilink,
	type Wikilink,
} from "./wikilink.ts";
export { localImageLinks } from "./local-images.ts";
