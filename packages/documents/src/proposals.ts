/** Cloud preview. The same check is repeated by the authority at decision time. */
import * as Y from "yjs";
import { requireEdits } from "./edit-pairs.ts";
import { fromBase64 } from "./encoding.ts";
import type { DocumentTypeModule, PlaceDelta } from "./module.ts";
import { checkProposal, forkDocument, type ProposalPatch } from "./proposal-check.ts";
import { describePlaces, previewPlaces, unpackPlaces } from "./proposal-places.ts";
import {
	type AgentChange,
	type DocAnchor,
	DocumentError,
	type Proposal,
	type ProposalEdit,
	type ProposalPlace,
	type ProposalRef,
} from "./types.ts";

/** The session id of a coding agent is scoped to its node. A cloud
 * conversation may have the same identifier, but is a different writer. */
export function proposalAuthor({ agent }: AgentChange["author"]): string {
	return agent.conversationId ? "conversation:" + agent.conversationId : JSON.stringify([agent.nodeId, agent.sessionId]);
}

/** Compact the visible decision at a word boundary. Keep scripts without
 * spaces readable, and never split a surrogate pair. */
export function decisionExcerpt(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "");
	const whole = /[\p{Script=Latin}\p{N}]/u.test(text[limit - 1]!) ? prefix.replace(/[\p{Script=Latin}\p{N}\p{M}]+$/u, "") : prefix;
	return (whole.trimEnd() || prefix) + "…";
}

export interface CloudEdit extends ProposalRef {
	author: AgentChange["author"];
	turnId: string;
	createdAt: number;
	updatedAt: number;
	summary: string;
	/** What the owner decided, separate from the agent’s original summary. */
	decisionSummary?: string;
	/** Original size of a partially decided script. Absent until its first split. */
	originalPlaces?: number;
	place: ProposalPlace;
	status: "open" | "rejected";
}
export interface ProposalEntry {
	edit: CloudEdit;
	patch?: ProposalPatch;
}
export type ProposalEvent = { type: "proposal"; id: string; entry?: ProposalEntry };

// An entire passage can be replaced, leaving both of its original ends
// detached. Recover display text only when both surrounding contexts still
// identify one interval in the original Y.Text. Never use this for applying.
function replacementExcerpt(live: Y.Doc, { data }: DocAnchor): string | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return;
	const { start, end, prefix, suffix } = data;
	if (typeof start !== "string" || typeof end !== "string" || typeof prefix !== "string" || typeof suffix !== "string") return;
	try {
		const at = (encoded: string) => Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(fromBase64(encoded)), live);
		const a = at(start),
			b = at(end);
		if (!a || !b || !(a.type instanceof Y.Text) || a.type !== b.type || a.type._item?.deleted) return;
		const content = a.type.toString();
		const left = prefix ? content.indexOf(prefix) : 0;
		const right = suffix ? content.indexOf(suffix) : content.length;
		if (left < 0 || right <= left + prefix.length) return;
		if ((prefix && left !== content.lastIndexOf(prefix)) || (suffix && right !== content.lastIndexOf(suffix))) return;
		if ([a.index, b.index].some((i) => i < left + prefix.length || i > right)) return;
		return content.slice(left + prefix.length, right);
	} catch {
		return; // A different module may use these field names for another kind of anchor.
	}
}

type InspectCells = (parts: PlaceDelta[]) => Map<string, string>;
export function presentProposal(live: Y.Doc, module: DocumentTypeModule | { type: "table" }, entry: ProposalEntry, inspectCells?: InspectCells): ProposalEdit {
	const {
		edit: { id, revision, place },
		patch,
	} = entry;
	if (!("resolveAnchor" in module)) {
		if (!patch) return { ...place, id, revision, state: "open" };
		const parts = unpackPlaces(patch);
		return describePlaces({ id, revision }, parts, inspectCells?.(parts) ?? new Map());
	}
	if (module.reviewPlaces && patch) {
		const parts = unpackPlaces(patch);
		const conflicts = module.reviewPlaces.inspect(live, parts);
		for (const part of parts) Object.assign(part, module.reviewPlaces.describe?.(live, part, conflicts.has(part.key)));
		return describePlaces({ id, revision }, parts, conflicts);
	}
	const anchor = place.anchor;
	const hit = anchor && module.resolveAnchor(live, anchor);
	const changed = !!anchor && hit?.state === "attached" && hit.excerpt !== anchor.quote;
	const check = patch && checkProposal(live, patch, module, changed);
	const edit = { ...place, id, revision };
	if (!check || check.ok) {
		if (!check?.place) return { ...edit, state: "open" };
		const { anchor: at, ...pair } = check.place;
		const { anchor: _index, ...current } = requireEdits([pair], 0)[0]!;
		return { ...current, ...(at && { anchor: at }), id, revision, state: "open" };
	}
	const current = hit?.state === "attached" ? hit.excerpt : anchor && replacementExcerpt(live, anchor);
	return {
		...edit,
		state: "outdated",
		why: check.why,
		...(current !== undefined && { current: { text: current.slice(0, 2000), ...(current.length > 2000 && { cut: true }) } }),
	};
}
export function groupProposals(documentId: string, live: Y.Doc, module: DocumentTypeModule, entries: readonly ProposalEntry[]): Proposal[] {
	const work = inspectProposals(documentId, live, module, entries);
	let step = work.next();
	while (!step.done) step = work.next();
	return step.value;
}

/** Yield between checks so a long review list need not block an input method.
 * If live changes before the end, discard the iterator and start again. */
export function* inspectProposals(
	documentId: string,
	live: Y.Doc,
	module: DocumentTypeModule | { type: "table" },
	entries: readonly ProposalEntry[],
	inspectCells?: InspectCells,
): Generator<void, Proposal[]> {
	const groups = new Map<string, Proposal>();
	for (const entry of entries) {
		const { edit } = entry;
		if (edit.status !== "open" || !entry.patch) continue;
		const id = proposalAuthor(edit.author);
		let group = groups.get(id);
		if (!group) {
			group = {
				id,
				document: { kind: "cloud", id: documentId },
				author: edit.author,
				turnId: edit.turnId,
				createdAt: edit.createdAt,
				updatedAt: edit.updatedAt,
				state: "open",
				edits: [],
			};
			groups.set(id, group);
		}
		group.edits.push(presentProposal(live, module, entry, inspectCells));
		if (edit.updatedAt >= group.updatedAt) {
			group.turnId = edit.turnId;
			group.updatedAt = edit.updatedAt;
		}
		yield;
	}
	return [...groups.values()];
}

/** A choice of proposals can overlap. Apply them in creation order, as Accept does, and report any omissions. */
export function proposedDocument(live: Y.Doc, module: DocumentTypeModule, entries: readonly ProposalEntry[], showRemoved = false) {
	const doc = forkDocument(live, module);
	const skipped: string[] = [];
	try {
		for (const { edit, patch } of entries.slice().sort((a, b) => a.edit.createdAt - b.edit.createdAt)) {
			if (edit.status !== "open" || !patch) continue;
			if (module.reviewPlaces) {
				const { conflicts } = previewPlaces(doc, module.reviewPlaces, unpackPlaces(patch), showRemoved);
				for (const key of conflicts.keys()) skipped.push(edit.id + ":" + key);
				continue;
			}
			if (!checkProposal(doc, patch, module).ok) {
				skipped.push(edit.id);
				continue;
			}
			Y.applyUpdate(doc, patch.update);
		}
		return { doc, skipped };
	} catch (e) {
		doc.destroy();
		throw e;
	}
}

// A frame holds one small JSON header and the two binary pieces, without base64 expansion.
// An empty payload means that this edit was accepted or folded into another one.
export function encodeProposal(entry?: ProposalEntry): Uint8Array {
	if (!entry) return new Uint8Array();
	const header = new TextEncoder().encode(JSON.stringify(entry.edit));
	const n = entry.patch?.base.length ?? 0;
	const bytes = new Uint8Array(8 + header.length + n + (entry.patch?.update.length ?? 0));
	const view = new DataView(bytes.buffer);
	view.setUint32(0, header.length);
	view.setUint32(4, n);
	bytes.set(header, 8);
	if (entry.patch) {
		bytes.set(entry.patch.base, 8 + header.length);
		bytes.set(entry.patch.update, 8 + header.length + n);
	}
	return bytes;
}
export function decodeProposal(bytes: Uint8Array): ProposalEntry {
	const invalid = () => new DocumentError("invalid_request", "Incomplete proposal");
	if (bytes.length < 8) throw invalid();
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const end = 8 + view.getUint32(0),
		start = end + view.getUint32(4);
	if (start > bytes.byteLength) throw invalid();
	const edit = JSON.parse(new TextDecoder().decode(bytes.subarray(8, end))) as CloudEdit;
	if (edit.status === "rejected") return { edit };
	if (start === end || start === bytes.length) throw invalid();
	return { edit, patch: { base: bytes.slice(end, start), update: bytes.slice(start) } };
}

export { checkProposal } from "./proposal-check.ts";
