import { sourceOf } from "@pika/docs-text";
import { applyChanges, conflictsIn, editState, holds, hunks, merge, pick, type TextChange } from "@pika/docs-text/merge";
import type { DocumentSession, ProposalDecision, ProposalRef } from "@pika/documents";
import { sha256TextHex } from "../../lib/sha256";
import { toBase64Url } from "../../nodes/contract";
import { toLf } from "../../nodes/document-text";
import { type EditorStore, type FileTab, isDirty } from "../../nodes/editor";
import type { NodeFiles } from "../../nodes/files";
import { undoOf, viewStore } from "../modes/text/state";
import { type Copy, type FileSnapshot, plan, present, readVersion } from "./proposals";

export interface Decision {
	id: string;
	at: number;
	label: string;
	pending?: string[];
	rejected?: { before: string; after: string }[];
	inverse?: { after: string; changes: TextChange[]; branch: string | undefined };
}

interface Target {
	files: NodeFiles;
	store: EditorStore;
	session: DocumentSession;
	tab: FileTab;
}

export class AlreadyInFile extends Error {
	constructor(readonly editId: string) {
		super("This edit is already in the file. Undo the edit before rejecting it.");
	}
}

const changed = "The file changed. Check the proposal again.";
const revised = "The proposal changed. Review the latest version.";
const composing = "Finish typing before deciding this proposal.";

function current({ store, files, tab, session }: Target) {
	const now = store.tab(tab.key);
	if (store.files !== files || !files.fileReview) throw new Error("Reconnect to the node to decide.");
	if (
		now?.kind !== "file" ||
		now.tabIncarnation !== tab.tabIncarnation ||
		now.body.kind !== "text" ||
		!now.document ||
		now.document.generation !== tab.document?.generation ||
		now.disk ||
		now.document.unreadable ||
		now.loadInFlight ||
		isDirty(now) ||
		now.saving ||
		toLf(now.body.text) !== sourceOf(session.doc).toString() ||
		!now.body.stat.hash
	)
		throw new Error((now?.kind === "file" && now.saveError) || changed);
	if (store.documentComposing(tab.key)) throw new Error(composing);
	return { text: toLf(now.body.text), hash: now.body.stat.hash, branch: now.document.branch, revision: now.localRevision };
}

// A successful write can leave a newer revision in the buffer. Only retry for
// actual typing, never on a refusal, a branch change, an offline node or a conflict.
async function saveThrough(target: Target) {
	const { store, tab } = target;
	for (;;) {
		const before = store.tab(tab.key);
		if (before?.kind !== "file" || before.tabIncarnation !== tab.tabIncarnation || store.files !== target.files) throw new Error(changed);
		if (store.documentComposing(tab.key)) throw new Error(composing);
		await store.save(tab.key);
		const after = store.tab(tab.key);
		if (
			after?.kind !== "file" ||
			after.localRevision === before.localRevision ||
			!isDirty(after) ||
			after.saveError ||
			after.disk ||
			after.document?.generation !== before.document?.generation
		)
			return current(target);
	}
}

async function saveOwner(target: Target) {
	const { session, store, tab } = target;
	if (viewStore(session).getState().finish?.() === false) throw new Error(composing);
	// A press moves focus and ends a composition before its last input arrives.
	if (store.documentComposing(tab.key)) await new Promise((resolve) => setTimeout(resolve, 120));
	if (store.documentComposing(tab.key) || viewStore(session).getState().finish?.() === false) throw new Error(composing);
	return saveThrough(target);
}

// Make one ordinary local undo step. The editor's binding preserves BOM, original line endings,
// unsaved drafts, safe-write preconditions and the three-way merge on a concurrent disk edit.
async function replace(target: Target, before: ReturnType<typeof current>, next: string, beforeSave?: () => void | Promise<void>) {
	const { session } = target;
	const now = current(target);
	if (now.hash !== before.hash || now.revision !== before.revision) throw new Error(changed);
	if (now.text === next) return now.hash;
	const undo = undoOf(session);
	const text = sourceOf(session.doc);
	undo.stopCapturing();
	session.doc.transact(() => {
		for (const { from, to, insert } of hunks(now.text, next).reverse()) {
			if (to > from) text.delete(from, to - from);
			if (insert) text.insert(from, insert);
		}
	}, session.localOrigin);
	undo.stopCapturing();
	if (beforeSave) await beforeSave();
	const saved = await saveThrough(target);
	if (saved.branch !== now.branch || !holds(saved.text, now.text, next)) throw new Error(changed);
	return saved.hash;
}

async function verify(target: Target, copy: Copy, accepting: boolean) {
	const { files, tab } = target;
	const list = await files.request("review.list", { path: tab.path });
	if ("documents" in list) throw new Error(revised);
	const live = list.proposals.find((item) => item.id === copy.info.id);
	if (!live) throw new Error(revised);
	if (accepting && (list.issue || live.issue)) throw new Error(live.issue ?? list.issue);
	const [base, proposed] = await Promise.all([readVersion(files, live.basePath), readVersion(files, live.copyPath)]);
	if (base.hash !== copy.base.hash || proposed.hash !== copy.proposed.hash) throw new Error(revised);
	return live;
}

export async function decideFiles(
	target: Target,
	snapshot: FileSnapshot,
	action: "accept" | "reject",
	items: readonly ProposalRef[],
	record: (entry: Decision) => void | Promise<void>,
	history: readonly Decision[] = [],
) {
	const result: ProposalDecision = { decided: [], left: [] };
	const pictures: string[] = [];
	const pending = new Map(items.map((r) => [r.id, r.revision]));
	const accepting = action === "accept";
	if (accepting) {
		await target.store.checkFiles([target.tab.key]);
		await target.store.syncBranches([target.tab.key]);
		const fresh = target.store.tab(target.tab.key);
		if (fresh?.kind === "file" && fresh.tabIncarnation === target.tab.tabIncarnation) {
			target = { ...target, tab: fresh };
		}
	}
	for (const copy of snapshot.copies) {
		const ids = new Set(copy.changes.filter((c) => pending.get(c.id) === copy.revision).map((c) => c.id));
		if (!ids.size) continue;
		const { files, tab } = target;
		const owner = accepting ? await saveOwner(target) : undefined;
		const live = await verify(target, copy, accepting);
		const { selected, text, data } = plan(copy, owner?.text ?? "", ids, action);
		const selectedIds = new Set(selected.map((c) => c.id));
		for (const id of ids) {
			pending.delete(id);
			if (!selectedIds.has(id)) result.left.push({ id, why: copy.info.issue ?? "The words here have changed since the proposal." });
		}
		if (!selected.length) continue;
		if (!owner) {
			// A previous save may have reached disk without reaching review.set. Check
			// both versions, so even a pending save cannot turn Reject into a false success.
			const disk = (await readVersion(files, tab.path)).text;
			const buffer = sourceOf(target.session.doc).toString();
			const landed = selected.find((c) => present(copy, disk, c) || (disk !== buffer && present(copy, buffer, c)));
			if (landed) throw new AlreadyInFile(landed.id);
		}
		const common = {
			proposalId: copy.info.id,
			baseHash: copy.base.hash,
			copyHash: copy.proposed.hash,
			data: toBase64Url(new TextEncoder().encode(data)),
		};
		const first = selected[0]!;
		const line = copy.base.text.slice(0, first.from).split("\n").length;
		const count = selected.length;
		const label =
			(accepting ? "Accepted " : "Rejected ") +
			count +
			(count === 1 ? " edit" : " edits") +
			" from " +
			(copy.info.name || copy.info.agentId) +
			" · Line " +
			line +
			(count > 1 ? " and " + (count - 1) + " more" : "");
		const prior =
			owner?.text === text
				? history.find((entry) => entry.pending?.length === count && entry.pending.every((id) => selectedIds.has(id)))
				: undefined;
		const entry: Decision = {
			id: prior?.id ?? crypto.randomUUID(),
			at: Date.now(),
			label,
			...(prior?.inverse && { inverse: prior.inverse }),
			...(owner &&
				owner.text !== text && { inverse: { after: text, changes: hunks(text, owner.text), branch: owner.branch ?? undefined } }),
			...(!owner && { rejected: selected.map((c) => ({ before: copy.base.text.slice(c.from, c.to), after: c.insert })) }),
		};
		// If this window closes after safe-write, the node can finish only
		// the selected pictures of this exact save. Older nodes omit the flag.
		if (owner && owner.text !== text && live.pictureReceipts) {
			await files.request("review.set", {
				path: tab.path,
				change: { ...common, kind: "preparePictures", ownerHash: owner.hash, textHash: sha256TextHex(text) },
			});
		}
		const change = owner
			? {
					...common,
					kind: "accept" as const,
					savedHash: await replace(target, owner, text, () =>
						record({
							...entry,
							label: label.replace(/^Accepted /, "Applied locally · "),
							pending: [...selectedIds],
						}),
					),
				}
			: { ...common, kind: "reject" as const };
		const answer = await files.request("review.set", { path: tab.path, change });
		for (const p of answer.pictureIssues ?? []) pictures.push(p.path + " · " + p.issue);
		await record(entry);
		result.decided.push(...selectedIds);
	}
	for (const id of pending.keys()) result.left.push({ id, why: revised });
	return { result, pictures };
}

export async function undoFileDecision(target: Target, decision: Decision) {
	const inverse = decision.inverse;
	if (!inverse) throw new Error("This decision cannot be undone.");
	const owner = await saveOwner(target);
	if (inverse.branch !== (owner.branch ?? undefined)) throw new Error("Return to the branch where you accepted this proposal.");
	const restored = applyChanges(inverse.after, inverse.changes);
	// Cmd-Z or an earlier, unanswered Undo may already have restored this
	// paragraph. A merge alone can insert it again beside the blank line.
	const state = editState(owner.text, inverse.after, restored);
	if (state === "applied") return;
	if (state === "unclear") throw new Error("These words changed since you accepted. Your text was kept.");
	const parts = merge(inverse.after, owner.text, restored);
	const result = pick(parts, "mine");
	if (conflictsIn(parts) || !holds(result, inverse.after, restored)) {
		throw new Error("These words changed since you accepted. Your text was kept.");
	}
	await replace(target, owner, result);
}
