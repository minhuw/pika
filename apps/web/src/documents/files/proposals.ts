/** A checkout has two plain texts, not a Yjs patch. Only display anchors belong to the view.
 * Decisions below are made from the two original texts and the current buffer. */
import { createTextAnchor, localImageLinks, sourceOf } from "@pika/docs-text";
import { applyChanges, conflictsIn, editState, holds, hunks, merge, NEAR_CHARS, pick, type TextChange } from "@pika/docs-text/merge";
import type { DocumentSession, Proposal, ProposalEdit } from "@pika/documents";
import type { FileProposal, FileReview } from "../../nodes/contract";
import { spliceRaw, toLf } from "../../nodes/document-text";
import { splitLeadingBom, synthesizeDiskText } from "../../nodes/editor";
import type { NodeFiles } from "../../nodes/files";
import { errorText } from "../hooks";

export interface Version {
	raw: string;
	text: string;
	hash: string;
	realPath?: string;
}

export async function readVersion(files: NodeFiles, path: string): Promise<Version> {
	const { data, encoding, stat, realPath } = await files.read(path);
	if (encoding !== "utf8" || !stat.hash) throw new Error("Review needs a UTF-8 file with a saved revision.");
	return { raw: data, hash: stat.hash, text: toLf(splitLeadingBom(data).bodyText), ...(realPath ? { realPath } : {}) };
}

export function encodedLike(version: Version, text: string) {
	const { bodyText, hasLeadingBom } = splitLeadingBom(version.raw);
	return synthesizeDiskText(spliceRaw(bodyText, text), hasLeadingBom);
}

export interface Copy {
	info: FileProposal;
	base: Version;
	proposed: Version;
	revision: number;
	changes: (TextChange & { id: string })[];
}

export interface FileSnapshot {
	list: FileReview;
	copies: Copy[];
}

// For display identity only. A decision also needs the exact revision and both SHA-256s from fs.read.
function keyOf(text: string) {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return (h >>> 0).toString(36);
}

// Keep one decision for closely spaced differences in the same phrase, such as both
// halves of 17:30 or characters on either side of a shared Chinese character. Use
// the same neighbourhood as the owner's merge, never crossing a line break.
export function reviewHunks(before: string, after: string): TextChange[] {
	const result: TextChange[] = [];
	for (const h of hunks(before, after)) {
		const previous = result.at(-1);
		if (previous && h.from - previous.to <= NEAR_CHARS && !before.slice(previous.to, h.from).includes("\n")) {
			previous.insert += before.slice(previous.to, h.from) + h.insert;
			previous.to = h.to;
		} else result.push(h);
	}
	return result;
}

let revision = 0;
export function makeCopy(info: FileProposal, base: Version, proposed: Version, previous?: Copy): Copy {
	if (previous && previous.base.hash === base.hash && previous.proposed.hash === proposed.hash && previous.info.issue === info.issue)
		return { ...previous, info };
	const counts = new Map<string, number>();
	const changes = reviewHunks(base.text, proposed.text).map((change) => {
		const key = keyOf(JSON.stringify([base.text.slice(change.from, change.to), change.insert]));
		const occurrence = (counts.get(key) ?? 0) + 1;
		counts.set(key, occurrence);
		return { ...change, id: `${info.id}-${key}-${occurrence}` };
	});
	return { info, base, proposed, changes, revision: ++revision };
}

export async function readProposals(files: NodeFiles, path: string, last?: FileSnapshot): Promise<FileSnapshot> {
	const list = await files.request("review.list", { path });
	if ("documents" in list) throw new Error("The node did not return the file’s proposals.");
	const copies: Copy[] = [];
	for (const info of list.proposals) {
		if (info.state === "settled") continue;
		try {
			const [base, proposed] = await Promise.all([readVersion(files, info.basePath), readVersion(files, info.copyPath)]);
			const copy = makeCopy(
				info,
				base,
				proposed,
				last?.copies.find((c) => c.info.id === info.id),
			);
			if (copy.changes.length) copies.push(copy);
			else if (base.raw !== proposed.raw)
				info.issue ??= "Only the file encoding or line endings changed. The copy is available for inspection.";
		} catch (error) {
			info.issue ??= errorText(error);
		}
	}
	return { list, copies };
}

// Map from the common base, never by searching for the first occurrence of the same words.
export function locate(base: string, owner: readonly TextChange[], change: TextChange) {
	let shift = 0;
	let stale = false;
	let end = change.to;
	let delta = 0;
	let start = change.from;
	for (const h of owner) {
		if (h.to < start && (start - h.to > NEAR_CHARS || base.slice(h.to, start).includes("\n"))) {
			shift += h.insert.length - (h.to - h.from);
			continue;
		}
		if (h.from > change.to && (h.from - change.to > NEAR_CHARS || base.slice(change.to, h.from).includes("\n"))) break;
		// The save may have completed before the connection dropped. Retrying acknowledges exactly that save.
		const same = h.from === change.from && h.to === change.to && h.insert === change.insert;
		stale ||= !same;
		start = Math.min(start, h.from);
		end = Math.max(end, h.to);
		delta += h.insert.length - (h.to - h.from);
	}
	return { from: start + shift, to: end + shift + delta, stale };
}

export function describeCopy(copy: Copy, session: DocumentSession, nodeId: string): Proposal {
	const { info, base, changes, revision } = copy;
	const live = sourceOf(session.doc).toString();
	const owner = reviewHunks(base.text, live);
	const edits = changes.map((change): ProposalEdit => {
		const { from, to, stale } = locate(base.text, owner, change);
		const old = base.text.slice(change.from, change.to);
		const anchor = createTextAnchor(session.doc, from, Math.min(live.length, Math.max(from, to)));
		const state = owner.length ? editState(live, base.text, applyChanges(base.text, [change])) : "missing";
		const why =
			info.issue ?? (state === "unclear" || (stale && state !== "applied") ? "The words here have changed since the proposal." : undefined);
		return {
			id: change.id,
			revision,
			anchor,
			label: anchor.label,
			state: why ? "outdated" : "open",
			kind: !old ? "inserted" : !change.insert ? "deleted" : "replaced",
			...(old && { before: { text: old } }),
			...(change.insert && { after: { text: change.insert } }),
			...(why && { why, current: { text: live.slice(from, to) } }),
		};
	});
	return {
		id: info.id,
		document: { kind: "file", root: info.tree, nodeId },
		author: {
			kind: "agent",
			agent: { name: info.name || info.agentId, agentId: info.agentId, sessionId: info.sessionId ?? info.agentId, nodeId },
		},
		turnId: info.turnId ?? info.id,
		createdAt: info.createdAt,
		updatedAt: info.updatedAt,
		state: "open",
		edits,
	};
}

/** Show the pictures this decision would actually install. Use the full
 * resulting Markdown, since the edit may only change a filename or a reference. */
export function detailsOf(copy: Copy, id: string): FileProposal {
	const { info, base } = copy;
	if (!info.pictures?.length) return info;
	const change = copy.changes.find((c) => c.id === id);
	const paths = new Set<string>();
	if (change) {
		const dir = info.copyPath
			.slice(info.tree.length + 1)
			.split("/")
			.slice(0, -1);
		for (const url of localImageLinks(applyChanges(base.text, [change]))) {
			const parts = [...dir];
			for (const part of url.split("/")) {
				if (!part || part === ".") continue;
				if (part === ".." && parts.length) parts.pop();
				else parts.push(part);
			}
			paths.add(parts.join("/"));
		}
	}
	return { ...info, pictures: info.pictures.filter((p) => paths.has(p.path)) };
}

/** Unique pictures that accepting the given open edits will install. */
export function picturesForFileEdits(
	snapshot: FileSnapshot | undefined,
	edits: readonly ProposalEdit[],
): NonNullable<FileProposal["pictures"]> {
	if (!snapshot) return [];
	const openIds = new Set(edits.filter((e) => e.state === "open").map((e) => e.id));
	if (openIds.size === 0) return [];
	const byPath = new Map<string, NonNullable<FileProposal["pictures"]>[number]>();
	for (const copy of snapshot.copies) {
		const { info, base } = copy;
		if (!info.pictures?.length) continue;
		const selected = copy.changes.filter((c) => openIds.has(c.id));
		if (selected.length === 0) continue;
		const dir = info.copyPath
			.slice(info.tree.length + 1)
			.split("/")
			.slice(0, -1);
		const paths = new Set<string>();
		for (const url of localImageLinks(applyChanges(base.text, selected))) {
			const parts = [...dir];
			for (const part of url.split("/")) {
				if (!part || part === ".") continue;
				if (part === ".." && parts.length) parts.pop();
				else parts.push(part);
			}
			paths.add(parts.join("/"));
		}
		for (const pic of info.pictures) {
			if (paths.has(pic.path) && !byPath.has(pic.path)) byPath.set(pic.path, pic);
		}
	}
	return [...byPath.values()];
}

export function present(copy: Copy, owner: string, change: TextChange) {
	return holds(owner, copy.base.text, applyChanges(copy.base.text, [change]));
}

export function plan(copy: Copy, owner: string, ids: ReadonlySet<string>, action: "accept" | "reject") {
	const { base, proposed, changes } = copy;
	const requested = changes.filter((c) => ids.has(c.id));
	if (action === "reject") {
		const rest = applyChanges(
			base.text,
			changes.filter((c) => !ids.has(c.id)),
		);
		return { selected: requested, text: owner, data: rest === base.text ? base.raw : encodedLike(proposed, rest) };
	}
	const unchanged = { selected: [], text: owner, data: base.raw };
	if (copy.info.issue || !requested.length) return unchanged;
	const mine = reviewHunks(base.text, owner);
	const all = applyChanges(base.text, requested);
	const state = editState(owner, base.text, all);
	// A partial retry can include both acknowledged-on-disk edits and new ones.
	// Merge only the missing edits, but acknowledge the full selection on its base.
	const missing = new Set<(typeof requested)[number]>();
	const selected = requested.filter((c) => {
		const at = requested.length === 1 || state !== "unclear" ? state : editState(owner, base.text, applyChanges(base.text, [c]));
		if (at === "applied") return true;
		if (at === "unclear") return false;
		if (locate(base.text, mine, c).stale) return false;
		missing.add(c);
		return true;
	});
	if (!selected.length) return unchanged;
	const next = applyChanges(base.text, selected);
	let text = owner;
	if (missing.size) {
		const parts = merge(base.text, owner, applyChanges(base.text, [...missing]));
		if (conflictsIn(parts)) return unchanged;
		text = pick(parts, "mine");
	}
	// Never save or claim text which the node could not subsequently acknowledge.
	if (!holds(text, base.text, next)) return unchanged;
	return { selected, text, data: next === proposed.text ? proposed.raw : encodedLike(base, next) };
}
