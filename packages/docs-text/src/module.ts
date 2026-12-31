import {
	type AgentOp,
	type AnchorResolution,
	type ApplyResult,
	type DocAnchor,
	DocumentError,
	type DocumentTypeModule,
	type EditPair,
	findUnique,
	normalizeNewlines,
	type ReadRequest,
	type ReadResult,
} from "@pika/documents";
import type * as Y from "yjs";
import { addressOf, itemsIn, type Place, placeAt, placeOfRange } from "./address.ts";
import { editPair, type Range } from "./edits.ts";
import { hashText as revisionOf } from "./hash.ts";
import { HELP } from "./help.ts";
import { type Block, prefixAt, type RichDocument } from "./rich/index.ts";
import {
	createTextAnchor,
	KIND_LABELS,
	labelAt,
	MAX_SOURCE_CHARS,
	outerChange,
	parsedOf,
	resolveAnchorRange,
	sectionAt,
	sourceOf,
	writeSource,
} from "./source.ts";

/** Imported Markdown keeps its bytes, except for line endings and a byte order mark. */
export function normalizeSource(source: string): string {
	return normalizeNewlines(source.replace(/^\uFEFF/, ""));
}

export const textModule: DocumentTypeModule & { readonly type: "text" } = {
	type: "text",
	schemaVersion: 1,
	roots: { source: "text" },
	initialize(doc, { source }) {
		const text = normalizeSource(source ?? "");
		if (text.length > MAX_SOURCE_CHARS) throw new DocumentError("too_large", "The Markdown file is larger than 2 million characters");
		if (text) sourceOf(doc).insert(0, text);
	},
	validate(doc) {
		const { length } = sourceOf(doc);
		return length > MAX_SOURCE_CHARS ? [`The document has ${length} characters; at most ${MAX_SOURCE_CHARS} are supported`] : [];
	},
	read,
	apply,
	proposalPlace,
	resolveAnchor,
	exportFormats: ["md"],
	async export(doc, format) {
		if (format !== "md") throw new DocumentError("invalid_request", `A text document cannot be exported as ${format}`);
		return { bytes: new TextEncoder().encode(sourceOf(doc).toString()), mimeType: "text/markdown; charset=utf-8", extension: "md" };
	},
	help: HELP,
};

/** A place as an agent sees it: without what the surrounding list or quote puts in front of its lines. */
function contentOf(source: string, place: { from: number; to: number }): string {
	const text = source.slice(place.from, place.to);
	const prefix = prefixAt(source, place.from);
	if (prefix === "") return text;
	return text
		.split("\n")
		.map((line, index) => (index === 0 ? line : line.startsWith(prefix) ? line.slice(prefix.length) : line === prefix.trimEnd() ? "" : line))
		.join("\n");
}

function withPrefix(content: string, prefix: string): string {
	if (prefix === "") return content;
	return content
		.split("\n")
		.map((line, index) => (index === 0 ? line : line === "" ? prefix.trimEnd() : prefix + line))
		.join("\n");
}

const encoder = new TextEncoder();

function read(doc: Y.Doc, { address, cursor, maxBytes }: ReadRequest): ReadResult {
	const parsed = parsedOf(doc);
	const { source } = parsed;
	const show = (range: { from: number; to: number }) => {
		const content = contentOf(source, range);
		return `@${addressOf(doc, range.from, range.to)} ~${revisionOf(content)}\n${content}\n\n`;
	};
	let ranges: { from: number; to: number }[];
	let head = "";
	if (address === "outline") {
		const headings = parsed.blocks.filter((block) => block.node.type.name === "heading");
		if (headings.length === 0) return { content: "The document has no headings." };
		ranges = headings;
	} else if (address !== undefined) {
		const place = placeAt(doc, parsed, address);
		const items = itemsIn(parsed, place);
		ranges = items.length > 0 ? items : [place];
		if (items.length > 0) head = `${place.kind === "list_item" ? "Items below" : "Items of"} ${address} ~${revisionOf(contentOf(source, place))}\n\n`;
	} else {
		head = `Document ~${revisionOf(source)}, ${parsed.blocks.length} blocks\n\n`;
		if (parsed.blocks.length === 0) return { content: `${head}The document is empty. Use insert with "at":"end".` };
		ranges = [...parsed.blocks];
	}

	let start = 0;
	let skip = 0;
	if (cursor !== undefined) {
		const match = /^(b\S+?)(?:\+(\d+))?$/.exec(cursor);
		if (!match) throw new DocumentError("invalid_request", "Unknown cursor");
		const place = placeAt(doc, parsed, match[1]);
		start = ranges.findIndex((range) => range.to >= place.from);
		if (start === -1) throw new DocumentError("invalid_request", "The document changed; read it again without a cursor");
		skip = Number(match[2] ?? 0);
		head = "";
	}
	let content = head;
	let room = maxBytes - encoder.encode(head).length;
	for (let index = start; index < ranges.length; index++) {
		const text = show(ranges[index]).slice(index === start ? skip : 0);
		const size = encoder.encode(text).length;
		if (size <= room) {
			content += text;
			room -= size;
			continue;
		}
		const next = addressOf(doc, ranges[index].from, ranges[index].to);
		if (index > start) return { content, next };
		// One block larger than an answer comes in parts. A UTF-16 unit takes at most three bytes.
		const part = Math.max(1, Math.floor(room / 3));
		return { content: content + text.slice(0, part), next: `${next}+${skip + part}` };
	}
	return { content };
}

function text(op: AgentOp, field: string): string {
	const value = op[field];
	if (typeof value !== "string") throw new DocumentError("invalid_operation", `${op.op} needs "${field}"`);
	return normalizeNewlines(value);
}

/** Blocks as they were given, without blank lines around them. */
function blocksIn(op: AgentOp): string {
	const content = text(op, "content").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
	if (!content) throw new DocumentError("invalid_operation", `${op.op} needs content; use delete to remove a block`);
	return content;
}

function guard(op: AgentOp, address: string, current: string): void {
	if (typeof op.expected !== "string" && typeof op.base !== "string") {
		throw new DocumentError("expected_required", `${op.op} needs "expected" (the present text) or "base" (its revision)`, { address });
	}
	const same = typeof op.expected === "string" ? normalizeNewlines(op.expected).trimEnd() === current.trimEnd() : op.base?.replace(/^~/, "") === revisionOf(current);
	if (same) return;
	throw DocumentError.conflict(`The block ${address} is different now (revision ${revisionOf(current)})`, [
		{ address, ...(typeof op.expected === "string" && { expected: op.expected.slice(0, 2_000) }), current: current.slice(0, 8_000) },
	]);
}

interface Edit {
	/** Offsets after the edit. */
	from: number;
	to: number;
	verb: string;
	kind: string;
	/** The place in the source before the edit; absent when nothing was there. */
	was?: Range;
	/** Only this part of `was` was replaced. */
	part?: Range;
	/** The text is the same as before, only elsewhere: there is no old and new to compare. */
	moved?: true;
}

/** Describe the net change, even when the agent has revised its own proposal. The
 * anchor names the words still in the owner's document, including for deletions. */
function proposalPlace(live: Y.Doc, proposed: Y.Doc) {
	const old = parsedOf(live),
		now = parsedOf(proposed);
	const change = outerChange(old.source, now.source);
	const { from, to, insert } = change;
	const was = old.blocks.length ? placeOfRange(old, from, to) : undefined;
	const fresh = now.blocks.length ? placeOfRange(now, from, from + insert.length) : undefined;
	const label = was ? labelAt(old, from) : labelAt(now, from);
	const anchor = was && createTextAnchor(live, was.from, was.to);
	const is = was && fresh && was.from === fresh.from ? { from: was.from, to: was.to + now.source.length - old.source.length } : fresh;
	const pair = editPair({ old, now, was, is, part: was && is ? { from, to } : undefined }, label);
	const { anchor: _index, ...description } = pair;
	return { ...description, ...(anchor && { anchor }) };
}

function apply(doc: Y.Doc, ops: AgentOp[]): ApplyResult {
	const done: { address?: string; anchor?: DocAnchor; edit: Edit }[] = [];
	const edits: EditPair[] = [];
	let anchorCount = 0;
	for (const op of ops) {
		const old = parsedOf(doc);
		const edit = applyOne(doc, op);
		const { source } = parsedOf(doc);
		// The place of an edit is its text, not the blank lines next to it.
		while (edit.from < edit.to && /\s/.test(source[edit.from])) edit.from++;
		while (edit.to > edit.from && /\s/.test(source[edit.to - 1])) edit.to--;
		const { was, part } = edit;
		const now = parsedOf(doc);
		// Around a replaced phrase the place is as before, so it ends where it ended, moved by what the source grew.
		const is = part && was ? { from: was.from, to: was.to + now.source.length - old.source.length } : edit.to > edit.from ? { from: edit.from, to: edit.to } : undefined;
		if (edit.to === edit.from) {
			done.push({ edit });
			if (was) edits.push(editPair({ old, now, was, is, part }, labelAt(old, (part ?? was).from)));
		} else {
			const { from, to } = edit;
			const place = placeOfRange(parsedOf(doc), from, to);
			const anchor = createTextAnchor(doc, from, to);
			done.push({ edit, anchor, address: addressOf(doc, place.from, place.to) });
			if (!edit.moved) edits.push(editPair({ old, now, was, is, part }, anchor.label, anchorCount));
			anchorCount++;
		}
	}
	const first = done[0]?.edit;
	const kind = first ? (KIND_LABELS[first.kind] ?? "text").toLowerCase() : "text";
	const summary = first === undefined ? "Changed nothing" : done.length === 1 ? `${first.verb} ${article(kind)}` : `Made ${done.length} edits`;
	const section = done.length === 1 && done[0].anchor ? sectionAt(parsedOf(doc), done[0].edit.from) : "";
	return {
		summary: section ? `${summary} in “${section}”` : summary,
		anchors: done.flatMap(({ anchor }) => (anchor ? [anchor] : [])),
		...(edits.length > 0 && { edits }),
		output: done
			.map(({ address, edit }, index) => {
				if (!address) return `${index + 1}. ${edit.verb}`;
				const place = placeAt(doc, parsedOf(doc), address);
				return `${index + 1}. ${edit.verb}: @${address} ~${revisionOf(contentOf(parsedOf(doc).source, place))}`;
			})
			.join("\n"),
	};
}

function article(kind: string): string {
	return kind === "text" || kind === "markdown source" || kind === "code" ? kind : `a ${kind}`;
}

function applyOne(doc: Y.Doc, op: AgentOp): Edit {
	const parsed = parsedOf(doc);
	const { source } = parsed;
	if (op.op === "insert") return insert(doc, parsed, op, blocksIn(op), "Inserted");
	if (op.op === "replace_document") {
		guard(op, "document", source);
		const content = text(op, "content");
		writeSource(doc, 0, source.length, content);
		return { from: 0, to: content.length, verb: "Rewrote", kind: "document", ...(source.trim() && { was: { from: 0, to: source.length } }) };
	}
	if (!["replace_text", "replace", "delete", "move"].includes(op.op)) {
		throw new DocumentError("invalid_operation", `Unknown operation "${op.op}"`);
	}
	const address = text(op, "address");
	const place = placeAt(doc, parsed, address);

	if (op.op === "replace_text") {
		if (typeof op.expected !== "string") throw new DocumentError("expected_required", 'replace_text needs "expected", the phrase to change', { address });
		const at = findUnique(source, normalizeNewlines(op.expected), { address, from: place.from, to: place.to });
		const content = text(op, "content");
		const part = { from: at, to: at + normalizeNewlines(op.expected).length };
		write(doc, parsed, part.from, part.to, content);
		return { from: at, to: at + content.length, verb: "Edited", kind: place.kind, was: place, part };
	}
	guard(op, address, contentOf(source, place));
	if (op.op === "replace") {
		const content = blocksIn(op);
		if (place.list) needItem(content);
		const written = withPrefix(content, prefixAt(source, place.from));
		const from = write(doc, parsed, place.from, place.to, written);
		return { from, to: from + written.length, verb: "Rewrote", kind: place.kind, was: place };
	}
	if (op.op === "delete") {
		remove(doc, parsed, place);
		return { from: 0, to: 0, verb: `Deleted ${article((KIND_LABELS[place.kind] ?? "text").toLowerCase())}`, kind: "", was: place };
	}
	return move(doc, parsed, op, place);
}

function needItem(content: string): void {
	if (!/^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/.test(content)) {
		throw new DocumentError("invalid_operation", 'A list item starts with its marker, such as "- " or "1. "');
	}
}

/** Where a new block goes: the offset, and what separates it from its neighbours. */
interface Target {
	at: number;
	lead: string;
	tail: string;
	prefix: string;
	item: boolean;
	place?: Place;
}

function targetOf(doc: Y.Doc, parsed: RichDocument, op: AgentOp): Target {
	const { source, blocks } = parsed;
	if (op.at === "start" || op.at === "end") {
		if (blocks.length === 0) return { at: 0, lead: "", tail: "", prefix: "", item: false };
		if (op.at === "end") return { at: blocks[blocks.length - 1].to, lead: "\n\n", tail: "", prefix: "", item: false };
		const front = blocks[0].node.attrs.kind === "front-matter" ? blocks[0] : undefined;
		if (front) return { at: front.to, lead: "\n\n", tail: "", prefix: "", item: false };
		return { at: blocks[0].from, lead: "", tail: "\n\n", prefix: "", item: false };
	}
	const after = typeof op.after === "string";
	if (after === (typeof op.before === "string")) {
		throw new DocumentError("invalid_operation", `${op.op} needs exactly one of "after", "before", or "at":"start"|"end"`);
	}
	const place = placeAt(doc, parsed, text(op, after ? "after" : "before"));
	const prefix = prefixAt(source, place.from);
	const gap = place.list?.tight ? `\n${prefix}` : `\n${prefix.trimEnd()}\n${prefix}`;
	return { at: after ? place.to : place.from, lead: after ? gap : "", tail: after ? "" : gap, prefix, item: place.list !== undefined, place };
}

function insert(doc: Y.Doc, parsed: RichDocument, op: AgentOp, content: string, verb: string): Edit {
	const target = targetOf(doc, parsed, op);
	if (target.item) needItem(content);
	const written = target.lead + withPrefix(content, target.prefix) + target.tail;
	const from = write(doc, parsed, target.at, target.at, written) + target.lead.length;
	const to = from + written.length - target.lead.length - target.tail.length;
	return { from, to, verb, kind: placeOfRange(parsedOf(doc), from, to).kind };
}

/** What goes when a block goes: the block and one of the gaps next to it. */
function extentOf(parsed: RichDocument, place: Place): { from: number; to: number } {
	if (place.list && place.list.count > 1) {
		const { items, index } = place.list;
		return index + 1 < items.length ? { from: place.from, to: items[index + 1].from } : { from: items[index - 1].to, to: place.to };
	}
	const { blocks } = parsed;
	if (place.list && (blocks[place.first].info.children?.length !== 1 || blocks[place.first].from !== place.from)) {
		// The only item of a nested list: the line it is on goes too.
		return { from: parsed.source.lastIndexOf("\n", place.from - 1), to: place.to };
	}
	if (place.last + 1 < blocks.length) return { from: blocks[place.first].from, to: blocks[place.last + 1].from };
	return place.first > 0 ? { from: blocks[place.first - 1].to, to: blocks[place.last].to } : { from: blocks[place.first].from, to: blocks[place.last].to };
}

function remove(doc: Y.Doc, parsed: RichDocument, place: Place): void {
	const { from, to } = extentOf(parsed, place);
	write(doc, parsed, from, to, "");
}

function move(doc: Y.Doc, parsed: RichDocument, op: AgentOp, place: Place): Edit {
	const { source } = parsed;
	const target = targetOf(doc, parsed, op);
	if (target.place && target.place.from >= place.from && target.place.to <= place.to) {
		throw new DocumentError("invalid_operation", "A block cannot be moved into itself");
	}
	const content = contentOf(source, place);
	if (target.item) needItem(content);
	const extent = extentOf(parsed, place);
	const written = target.lead + withPrefix(content, target.prefix) + target.tail;
	// One replacement of everything between the two places, so that the anchors in the block move along.
	const [from, to] = [Math.min(extent.from, target.at), Math.max(extent.to, target.at)];
	const inside = target.at > extent.from && target.at < extent.to;
	const at = inside ? extent.from : target.at;
	const next =
		at <= extent.from
			? source.slice(from, at) + written + source.slice(at, extent.from) + source.slice(extent.to, to)
			: source.slice(from, extent.from) + source.slice(extent.to, at) + written + source.slice(at, to);
	const start = (at <= extent.from ? at : at - (extent.to - extent.from)) + target.lead.length;
	writeSource(doc, from, to, next);
	return { from: start, to: start + written.length - target.lead.length - target.tail.length, verb: "Moved", kind: place.kind, moved: true };
}

/**
 * Writes the first of the texts that leaves the blocks before and after what they are, and returns where it begins.
 * The others add the blank line that two blocks need when they were separated by a line ending only.
 */
function write(doc: Y.Doc, parsed: RichDocument, from: number, to: number, content: string): number {
	const attempts = content === "" ? [["", ""]] : [["", ""], ["", "\n"], ["\n", ""], ["\n", "\n"]];
	for (const [lead, tail] of attempts) {
		const insert = lead + content + tail;
		if (!keepsNeighbours(parsed, from, to, insert)) continue;
		writeSource(doc, from, to, insert);
		return from + lead.length;
	}
	throw new DocumentError(
		"invalid_operation",
		"The content would change the blocks around it. Close every code fence and HTML tag, and begin and end with whole blocks.",
	);
}

function keepsNeighbours(parsed: RichDocument, from: number, to: number, insert: string): boolean {
	const now = parsed.update({ from, to, insert });
	const before = parsed.blocks.findLast((block) => block.to <= from);
	const after = parsed.blocks.find((block) => block.from >= to && block !== before);
	const shift = insert.length - (to - from);
	const isList = (block: Block) => block.node.type.name.endsWith("_list");
	return [[before, 0] as const, [after, shift] as const].every(([old, delta]) => {
		if (!old) return true;
		const same = now.blocks.find((block) => block.from === old.from + delta);
		if (same?.node.type === old.node.type && same.to === old.to + delta) return true;
		// Lists next to each other become one list; that is how items are added.
		return isList(old) && now.blocks.some((block) => isList(block) && block.from <= old.from + delta && block.to >= old.to + delta);
	});
}

function resolveAnchor(doc: Y.Doc, anchor: DocAnchor): AnchorResolution {
	const range = resolveAnchorRange(doc, anchor);
	if (!range) return { state: "detached" };
	const parsed = parsedOf(doc);
	const place = placeOfRange(parsed, range.from, range.to);
	return {
		state: "attached",
		order: range.from,
		address: addressOf(doc, place.from, place.to),
		label: labelAt(parsed, range.from),
		excerpt: parsed.source.slice(range.from, range.to),
	};
}
