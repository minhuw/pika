import type { tableType } from "@pika/docs-table";
import {
	type AgentWrites,
	type DocAnchor,
	type DocumentSession,
	type DocumentTypeModule,
	inspectProposals,
	type Proposal,
	type ProposalEntry,
	type ProposalRef,
	proposedDocument,
	type RemoteOrigin,
} from "@pika/documents";
import { useCallback, useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import { decisionNotice } from "./decisionNotice";
import { errorText } from "./hooks";
import { authorName } from "./parts";
import { CHANGED_STAYS, keptNothing, placesText, revertedText, stayedText } from "./revertedText";
import type { UndoneView } from "./undoneView";

type Notify = (text: string, tone: "info" | "error", undo?: () => void, focusUndo?: boolean) => void;
type Snapshot = { entries: ProposalEntry[]; groups: Proposal[] };
const empty: Snapshot = { entries: [], groups: [] };
type Preview = { session: DocumentSession; skipped: number; generation: number };

// Only attribute a transition we actually saw. A reconnect, an unlabelled
// update, or two different writers in the same window are not evidence.
function observe(session: DocumentSession, module: DocumentTypeModule | typeof tableType, publish: (s: Snapshot) => void) {
	const entries = session.review!.entries;
	const cells = "inspectCells" in module ? module.inspectCells.bind(null, session) : undefined;
	let shown = empty;
	let last = new Map<string, { revision: number; state: string; writer?: string }>();
	const writers = new Set<string | undefined>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending: ReturnType<typeof inspectProposals> | undefined;
	function refresh() {
		timer = undefined;
		const list = entries.get();
		pending ??= inspectProposals(session.id, session.doc, module, list, cells);
		const start = performance.now();
		let step = pending.next();
		while (!step.done && performance.now() - start < 8) step = pending.next();
		if (!step.done) {
			timer = setTimeout(refresh, 0);
			return;
		}
		pending = undefined;
		const groups = step.value;
		const [source] = writers;
		const name = source === "owner" ? "You" : session.changes.get().find((c) => c.id === source)?.author;
		const writer = writers.size === 1 && name ? (typeof name === "string" ? name : authorName(name)) : undefined;
		const next: typeof last = new Map();
		for (const group of groups)
			for (const edit of group.edits) {
				const previous = last.get(edit.id);
				const who =
					edit.state === "outdated" && previous?.revision === edit.revision
						? previous.state === "open"
							? writer
							: previous.writer
						: undefined;
				if (who) edit.why = who + " edited this place.";
				next.set(edit.id, { state: edit.state, revision: edit.revision, writer: who });
			}
		last = next;
		writers.clear();
		// Typing in an unrelated paragraph neither replaces an entry nor
		// changes its presentation. Preserve the group's identity so it
		// doesn't invalidate the editor's decorations and every footer.
		// A new snapshot still refreshes an open read-only preview.
		const unchanged =
			list === shown.entries &&
			groups.every((group, i) =>
				group.edits.every((edit, j) => {
					const old = shown.groups[i]?.edits[j];
					return (
						old &&
						old.parts === edit.parts &&
						old.state === edit.state &&
						old.why === edit.why &&
						old.current?.text === edit.current?.text &&
						old.current?.cut === edit.current?.cut &&
						old.anchor === edit.anchor &&
						old.before === edit.before &&
						old.after === edit.after
					);
				}),
			);
		shown = { entries: list, groups: unchanged ? shown.groups : groups };
		publish(shown);
	}
	function schedule() {
		pending = undefined;
		timer ??= setTimeout(refresh, 80);
	}
	function onUpdate(_: unknown, origin: unknown, doc: Y.Doc, transaction: Y.Transaction) {
		// Each agent edit also installs its anchors in a separate, unlabelled
		// update. That is not evidence of a second writer.
		if (transaction.changed.size === 1 && transaction.changed.keys().next().value === doc.share.get("pika.anchors")) return;
		if (!entries.get().some((e) => e.edit.status === "open")) return;
		const remote = origin as RemoteOrigin | undefined;
		writers.add(origin === session.localOrigin ? "owner" : remote?.kind === "remote" ? remote.changeId : undefined);
		// The editor maps its decorations as the owner types. Give a
		// burst of input time to finish before checking every patch.
		if (origin === session.localOrigin && entries.get().length > 20) {
			clearTimeout(timer);
			timer = undefined;
		}
		schedule();
	}
	const unsubscribe = entries.subscribe(schedule);
	// Table writes do not touch the document Y.Doc.
	const stopCells = cells && session.anchors?.subscribe(schedule);
	const stopSchema = cells && session.table?.schema.subscribe(schedule);
	session.doc.on("update", onUpdate);
	refresh();
	return () => {
		unsubscribe();
		stopCells?.();
		stopSchema?.();
		session.doc.off("update", onUpdate);
		clearTimeout(timer);
	};
}

export function useReview(
	session: DocumentSession,
	module: DocumentTypeModule | typeof tableType | undefined,
	mode: AgentWrites | undefined,
	notify: Notify,
	/** Leads to what an undo changed. Called when the owner presses it. */
	followUndo?: (deleted?: readonly DocAnchor[]) => UndoneView,
) {
	const review = module && mode !== undefined ? session.review : undefined;
	const [snapshot, setSnapshot] = useState(empty);
	const [busy, setBusy] = useState(false);
	const inFlight = useRef(false);
	const [show, setShow] = useState(false);
	const [preview, setPreview] = useState<Preview>();
	const generation = useRef(0);
	useEffect(() => {
		if (review && module) return observe(session, module, setSnapshot);
		setSnapshot(empty);
	}, [session, review, module]);
	const { entries, groups } = snapshot;
	const count = groups.reduce((sum, g) => sum + g.edits.length, 0);
	// The visual comparison keeps deleted elements so they can be marked.
	// Files, printing and presentation must instead remove them. Never omit
	// an outdated place silently or switch to a revision the reader didn't see.
	const openProposed = useCallback(() => {
		if (!review || !module || !("resolveAnchor" in module) || review.entries.get() !== entries)
			throw new Error("The proposals changed. Review them again.");
		const { doc, skipped } = proposedDocument(session.doc, module, entries);
		try {
			if (skipped.length || entries.some(({ edit, patch }) => edit.status === "open" && !patch))
				throw new Error("Some proposals no longer fit. Review them before using the proposed version.");
			return review.preview(Y.encodeStateAsUpdate(doc));
		} finally {
			doc.destroy();
		}
	}, [session, review, module, entries]);
	useEffect(() => {
		if (!show || !review || !module || !("resolveAnchor" in module) || !count) {
			setPreview(undefined);
			setShow(false);
			return;
		}
		try {
			const { doc, skipped } = proposedDocument(session.doc, module, entries, true);
			try {
				const view = review.preview(Y.encodeStateAsUpdate(doc));
				setPreview({ session: view, skipped: skipped.length, generation: ++generation.current });
			} finally {
				doc.destroy();
			}
		} catch (error) {
			notify(errorText(error), "error");
			setShow(false);
		}
	}, [show, review, count, session, module, entries, snapshot, notify]);
	useEffect(() => () => preview?.session.close(), [preview]);
	const run = useCallback(
		async (action: () => Promise<void>) => {
			if (inFlight.current) return;
			inFlight.current = true;
			setBusy(true);
			try {
				await action();
			} catch (error) {
				notify(errorText(error), "error");
			} finally {
				inFlight.current = false;
				setBusy(false);
			}
		},
		[notify],
	);
	const decide = useCallback(
		async (action: "accept" | "reject", items: readonly ProposalRef[], keyboard = false) => {
			let complete = false;
			await run(async () => {
				if (!review) return;
				const result = await review.decide(
					action,
					items.map(({ id, revision, places }) => ({ id, revision, ...(places && { places }) })),
				);
				const { decided, left, places } = result;
				complete = left.length === 0;
				// Only undo the places the server actually decided. A rejection
				// increments its revision, so a later refresh cannot be undone by mistake.
				const revisions = new Map(items.map((item) => [item.id, item.revision + 1]));
				for (const place of places ?? []) revisions.set(place.id, place.revision + 1);
				// The record of a change does not name what it deleted.
				const chosen = new Map(items.map((item) => [item.id, item.places]));
				const deleted = groups.flatMap(({ edits }) =>
					edits
						.filter(({ id }) => chosen.has(id))
						.flatMap(
							(edit): readonly { kind: string; anchor?: DocAnchor }[] =>
								edit.parts?.filter(({ key }) => chosen.get(edit.id)?.includes(key) ?? true) ?? [edit],
						)
						.flatMap(({ kind, anchor }) => (kind === "deleted" && anchor ? [anchor] : [])),
				);
				const undoDecision = decided.length
					? () =>
							void run(async () => {
								const view = followUndo?.(deleted);
								const reopened: string[] = [];
								let undone = 0;
								let failure = "";
								let stayed = "";
								for (const id of [...decided].reverse()) {
									try {
										if (action === "reject") {
											await review.reopen({ id, revision: revisions.get(id)! });
											reopened.push(id);
										} else {
											const result = await (view ?? session).revertChange(id);
											if (!result.ok) {
												failure ||= result.detail;
												continue;
											}
											const { kept } = result;
											if (session.table && !(kept && keptNothing(kept))) stayed = decided.length === 1 ? stayedText(kept) : CHANGED_STAYS;
										}
										undone++;
									} catch (error) {
										failure ||= errorText(error);
									}
								}
								notify(
									"Undid " + undone + "." + (stayed ? " " + stayed : placesText(view?.places, undone)) + (failure && " " + failure),
									failure ? "error" : "info",
								);
								if (action === "reject") view?.showProposals(reopened);
								else view?.show();
							})
					: undefined;
				notify(decisionNotice(action, items, groups, result), "info", undoDecision, keyboard);
			});
			return complete;
		},
		[run, notify, review, session, groups, followUndo],
	);
	const setMode = (next: AgentWrites) =>
		void run(async () => {
			if (!review) return;
			await review.setMode(next);
			notify(
				next === "review"
					? "Agents will propose changes for you to review."
					: "Agents now edit directly. Existing proposals still need a decision.",
				"info",
			);
		});
	const undo = (changeId: string, direct = false) =>
		void run(async () => {
			const view = followUndo?.();
			const result = await (view ?? session).revertChange(changeId);
			view?.show();
			if (!result.ok) return notify(result.detail, "error");
			const redo =
				direct && session.undoRevertChange
					? () =>
							void run(async () => {
								const res = await session.undoRevertChange!(changeId);
								if (!res.ok) return notify(res.detail, "error");
								notify("Reapplied the edit.", "info");
							})
					: undefined;
			if (direct && session.table) {
				notify(revertedText(result.kept), "info", redo);
				return;
			}
			const stayed = session.table ? stayedText(result.kept) : "";
			notify(
				(direct ? "Undid the edit." : "Undid the accepted change.") + (stayed ? " " + stayed : placesText(view?.places, 1)),
				"info",
				redo,
			);
		});
	const reopen = ({ id, revision }: ProposalRef) =>
		void run(async () => {
			const view = followUndo?.();
			await review?.reopen({ id, revision });
			notify("Proposal reopened.", "info");
			view?.showProposals([id]);
		});
	return {
		groups,
		entries,
		count,
		preview,
		openProposed,
		setShow,
		decide,
		setMode,
		undo,
		reopen,
		busy,
		enabled: !!review && mode !== undefined,
	};
}
export type ReviewState = ReturnType<typeof useReview>;
