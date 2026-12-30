import { resolveAnchorRange, sourceOf } from "@pika/docs-text";
import type { AgentChange, AgentWrites, DocAnchor, DocumentSession, Proposal, ProposalEdit, ProposalRef } from "@pika/documents";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { Button, ConfirmDialog } from "../../components/ui";
import { tip } from "../../nodes/chrome/Tooltips";
import type { EditorStore, FileTab } from "../../nodes/editor";
import { dirName, type NodeFiles } from "../../nodes/files";
import { CopyDetails, ReviewCopies } from "../../nodes/ReviewCopies";
import type { FileAgents } from "../../nodes/workspace/fileAgents";
import { ChangeMenu, type ChangePlace, useWaiting } from "../ChangeMenu";
import { decisionNotice } from "../decisionNotice";
import { errorText, useContentVersion } from "../hooks";
import type { DocumentAgents } from "../host";
import type { DocumentMode, ModeHandle, ModeShell } from "../mode";
import { bindLocalImages, createFileImageResolver, repoConfineRoot } from "../modes/text/localImages";
import { Notes, type NotesProps } from "../Notes";
import { SidePanel } from "../parts";
import { AgentWritesMenu, CompareViews, DecisionList } from "../ReviewControls";
import { useFileHistory } from "./decisionHistory";
import { AlreadyInFile, type Decision, decideFiles, undoFileDecision } from "./decisions";
import { describeCopy, detailsOf, type FileSnapshot, picturesForFileEdits, plan, readProposals } from "./proposals";

const noAgents: DocumentAgents = { targets: [], activeId: undefined, missingAccess: () => undefined, select() {}, ask() {}, track() {} };
const noChanges: readonly AgentChange[] = [];

function useCopies(
	files: NodeFiles | undefined,
	path: string,
	worktreeBranch: string | undefined,
	docBranch: string | null | undefined,
	disk: FileTab["disk"],
) {
	const [snapshot, set] = useState<FileSnapshot>();
	const [error, fail] = useState("");
	const last = useRef<FileSnapshot>(undefined);
	const [tick, setTick] = useState(0);
	const reload = useCallback(() => setTick((n) => n + 1), []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: branch, disk and retry are invalidations of node state.
	useEffect(() => {
		if (!files?.fileReview) return;
		let stopped = false;
		let reading = false;
		let changed = false;
		const load = async () => {
			if (reading) {
				changed = true;
				return;
			}
			reading = true;
			try {
				const next = await readProposals(files, path, last.current);
				if (!stopped) {
					last.current = next;
					set(next);
					fail("");
				}
			} catch (e) {
				if (!stopped) fail(errorText(e));
			} finally {
				reading = false;
				if (changed && !stopped) {
					changed = false;
					void load();
				}
			}
		};
		const stop = files.channel.onEvent((event) => {
			if (event.type === "review.changed" && (!last.current || event.path === last.current.list.path || event.path === path)) void load();
		});
		void load();
		return () => {
			stopped = true;
			stop();
		};
	}, [files, path, worktreeBranch, docBranch, disk, tick]);
	return { snapshot, error, reload };
}

function useProposed(
	store: EditorStore,
	tabPath: string,
	root: string | undefined,
	session: DocumentSession,
	snapshot: FileSnapshot | undefined,
	show: boolean,
) {
	const [preview, setPreview] = useState<DocumentSession>();
	const version = useContentVersion(session);
	// biome-ignore lint/correctness/useExhaustiveDependencies: version tracks mutations of the live Y.Doc.
	useEffect(() => {
		if (!show || !snapshot?.copies.length) return setPreview(undefined);
		let text = sourceOf(session.doc).toString();
		for (const copy of snapshot.copies) {
			const ids = new Set(copy.changes.map((c) => c.id));
			text = plan(copy, text, ids, "accept").text;
		}
		const doc = new Y.Doc();
		sourceOf(doc).insert(0, text);
		const awareness = new Awareness(doc);
		const close = () => {
			awareness.destroy();
			doc.destroy();
		};
		const next: DocumentSession = { ...session, doc, readOnly: true, awareness, close };
		const copies = snapshot.copies;
		bindLocalImages(
			next,
			createFileImageResolver({
				getFiles: () => store.files,
				subscribe: store.subscribe,
				locations: () => [
					...copies.map((copy) => ({ dir: dirName(copy.info.copyPath), root: copy.info.tree })),
					{ dir: dirName(tabPath), root: repoConfineRoot(tabPath, root) },
				],
			}),
		);
		setPreview(next);
		return close;
	}, [store, tabPath, root, session, snapshot, show, version]);
	return preview;
}

type Options = {
	store: EditorStore;
	tab: FileTab;
	root?: string | undefined;
	branch?: string | undefined;
	agents: FileAgents | undefined;
	session: DocumentSession;
	mode: DocumentMode;
	view: ModeHandle | undefined;
	connected: boolean;
	compact?: boolean;
	activeChange: string | null;
	setActiveChange: (id: string | null) => void;
	revision: number;
	notify: (msg: string, tone: "info" | "error", undo?: () => void, keyboard?: boolean) => void;
};

export function useFileReview({
	store,
	tab,
	root,
	branch,
	agents,
	session,
	mode,
	view,
	connected,
	compact = false,
	activeChange,
	setActiveChange,
	revision,
	notify,
}: Options) {
	const files = connected ? store.files : undefined;
	const { snapshot, error, reload } = useCopies(files, tab.path, branch, tab.document?.branch, tab.disk);
	const { items: history, failed, record } = useFileHistory(store.place, tab.path);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [rejecting, confirmReject] = useState<{ refs: readonly ProposalRef[]; keyboard: boolean }>();
	const [show, setShow] = useState(false);
	const [writing, setWriting] = useState(false);
	const lock = useRef(false);
	const [navigation, navigate] = useState<{ id: string }>();
	const nextRef = useRef<HTMLButtonElement>(null);
	const nodeId = store.place?.node ?? "";
	const version = useContentVersion(session);
	// biome-ignore lint/correctness/useExhaustiveDependencies: version tracks mutations of the live Y.Doc.
	const groups = useMemo(() => snapshot?.copies.map((c) => describeCopy(c, session, nodeId)) ?? [], [snapshot, session, nodeId, version]);
	const items = useWaiting(session, mode, noChanges, groups, view, revision);
	const count = items.length;
	const preview = useProposed(store, tab.path, root, session, snapshot, show && !!count);
	useEffect(() => {
		if (!count) setShow(false);
	}, [count]);
	const target = files?.fileReview && { files, store, session, tab };
	const unavailable = !files
		? "Reconnect to the node to use Review."
		: !files.fileReview
			? "Update this node to use Review."
			: error || (!snapshot ? "Checking Review on this node…" : snapshot.list.issue);
	const busy = writing || !target || !!error || !!tab.document?.unreadable;
	const run = async (fn: () => Promise<void>) => {
		if (lock.current) return;
		lock.current = true;
		setWriting(true);
		try {
			await fn();
		} catch (e) {
			notify(errorText(e), "error");
		} finally {
			lock.current = false;
			setWriting(false);
			reload();
		}
	};
	const setMode = (mode: AgentWrites) =>
		void run(async () => {
			if (!target) return;
			await target.files.request("review.set", { path: tab.path, change: { kind: "mode", mode } });
			notify(
				mode === "review"
					? "Agents will propose changes for you to review."
					: "Agents now edit directly. Existing proposals still need a decision.",
				"info",
			);
		});
	const undo = (entries: Decision[]) =>
		void run(async () => {
			if (!target) throw new Error("Reconnect to undo this decision.");
			for (const entry of entries) {
				await undoFileDecision(target, entry);
				record({ id: entry.id, at: Date.now(), label: "Undid · " + entry.label });
			}
			notify("Undid the accepted change.", "info");
		});
	const decide = async (action: "accept" | "reject", refs: readonly ProposalRef[], keyboard = false, confirmed = false) => {
		if (action === "reject" && refs.length > 1 && !confirmed) {
			confirmReject({ refs, keyboard });
			return false;
		}
		let complete = false;
		if (!target || !snapshot || busy) return false;
		await run(async () => {
			const staged = new Map<string, Decision>();
			try {
				const { result, pictures } = await decideFiles(
					target,
					snapshot,
					action,
					refs,
					(entry) => {
						if (entry.inverse) staged.set(entry.id, entry);
						return record(entry);
					},
					history,
				);
				complete = !result.left.length;
				const message = [decisionNotice(action, refs, groups, result), ...pictures].join(" ");
				notify(message, pictures.length ? "error" : "info", staged.size ? () => undo([...staged.values()].reverse()) : undefined, keyboard);
			} catch (e) {
				const entry = e instanceof AlreadyInFile && history.find((d) => d.inverse && d.pending?.includes(e.editId));
				const available = entry ? [entry] : [...staged.values()].reverse();
				notify(errorText(e), "error", available.length ? () => undo(available) : undefined, keyboard);
			}
		});
		return complete;
	};
	const author = (id: string) => {
		const info = snapshot?.copies.find((c) => c.info.id === id)?.info;
		return (
			info &&
			agents?.targets.find((a) => a.agentId === info.agentId && (!info.sessionId || a.sessionId === info.sessionId) && !a.disabledReason)
		);
	};
	// A selection may span several proposals. Only infer the recipient when it is unambiguous.
	const authorAt = (anchor?: DocAnchor) => {
		if (!anchor || !groups.length) return;
		const selection = resolveAnchorRange(session.doc, anchor);
		if (!selection) return;
		const matches = groups.filter((proposal) =>
			proposal.edits.some((edit) => {
				const range = edit.anchor && resolveAnchorRange(session.doc, edit.anchor);
				if (!range) return false;
				if (range.from === range.to) return selection.from <= range.from && range.from <= selection.to;
				return selection.from < range.to && selection.to > range.from;
			}),
		);
		return matches.length === 1 ? author(matches[0]!.id)?.id : undefined;
	};
	const ask = (proposal: Proposal, edit: ProposalEdit, update: boolean) => {
		const info = snapshot?.copies.find((c) => c.info.id === proposal.id)?.info;
		const agent = author(proposal.id);
		if (!info || !agent || !agents) return notify("The agent that made this proposal is unavailable. Open Agents to reconnect.", "error");
		const range = edit.anchor && resolveAnchorRange(session.doc, edit.anchor);
		const source = sourceOf(session.doc).toString();
		const copy = snapshot?.copies.find((c) => c.info.id === proposal.id);
		const at = copy?.changes.findIndex((c) => c.id === edit.id) ?? -1;
		const before =
			copy && at >= 0
				? copy.proposed.text.slice(
						0,
						copy.changes[at]!.from + copy.changes.slice(0, at).reduce((delta, c) => delta + c.insert.length - (c.to - c.from), 0),
					)
				: source.slice(0, range?.from ?? 0);
		const line = before.split("\n").length;
		const words = edit.after?.text ?? edit.before?.text ?? edit.label;
		const prompt = update ? "Please update this proposal to fit the current file." : "About this proposal: ";
		void agents
			.ask(agent.id, { path: info.copyPath, startLine: line, endLine: line + words.split("\n").length - 1, snippet: words }, prompt)
			.then(
				(ok) => {
					if (!ok) notify("The agent composer is unavailable.", "error");
				},
				(e) => notify(errorText(e), "error"),
			);
	};
	const actions = {
		busy,
		decide,
		ask,
		details: (proposal: Proposal, edit: ProposalEdit) => {
			const copy = snapshot?.copies.find((c) => c.info.id === proposal.id);
			return copy && <CopyDetails copy={detailsOf(copy, edit.id)} />;
		},
		picturesFor: (edits: readonly ProposalEdit[]) => picturesForFileEdits(snapshot, edits),
	};
	const review = { busy, count, preview, setMode, decide };
	const shellReview: ModeShell["review"] = count ? { groups, actions, show: () => setShow(true) } : undefined;
	const deferred = useRef<ChangePlace>(undefined);
	useEffect(() => {
		const item = deferred.current;
		if (!preview && view && item && !items.find((c) => c.id === item.id)?.awaitingLayout) {
			deferred.current = undefined;
			if (!view.revealChange?.(item.id) && item.anchor) void view.reveal(item.anchor, false);
		}
	}, [preview, view, items]);
	const jump = (item: ChangePlace) => {
		setShow(false);
		setActiveChange(item.id);
		navigate({ id: item.id });
		if (preview) {
			deferred.current = item;
			return;
		}
		if (!view?.revealChange?.(item.id) && item.anchor) void view?.reveal(item.anchor, false);
	};
	const next = (step = 1, from = activeChange) => {
		const current = items.findIndex((i) => i.id === from);
		const item = items[((current === -1 && step === -1 ? 0 : current) + step + count) % count];
		if (item) jump(item);
	};
	const onKeyDownCapture = (event: KeyboardEvent) => {
		if (
			!event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			event.nativeEvent.isComposing ||
			!(event.target instanceof Element) ||
			(event.key !== "ArrowDown" && event.key !== "ArrowUp")
		)
			return;
		const el = event.target.closest<HTMLElement>("[data-note-card], [data-change-mark]");
		const id = el?.dataset.changeMark ?? el?.dataset.noteCard?.match(/^change:(.+)$/)?.[1];
		if (!id) return;
		event.preventDefault();
		event.stopPropagation();
		next(event.key === "ArrowDown" ? 1 : -1, id);
	};
	const showHistory = () => setHistoryOpen(true);
	const others = snapshot?.list.proposals.some((p) => p.otherFileCount || p.headChanged || p.issue);
	const bar = (
		<>
			{!files || (files.fileReview && (!snapshot || error)) ? (
				<Button type="button" variant="ghost" size="sm" className="shrink-0 text-subtle" disabled data-agent-writes="" title={unavailable}>
					Agent edits
				</Button>
			) : (
				<AgentWritesMenu
					localFile
					mode={snapshot?.list.mode ?? "direct"}
					review={review}
					disabled={busy}
					unavailable={unavailable}
					onShow={compact && count > 0 ? setShow : undefined}
				/>
			)}
			{rejecting && (
				<ConfirmDialog
					title={`Reject ${rejecting.refs.length} proposals?`}
					confirmLabel="Reject all"
					onCancel={() => confirmReject(undefined)}
					onConfirm={() => {
						confirmReject(undefined);
						void decide("reject", rejecting.refs, rejecting.keyboard, true);
					}}
				>
					The rejected text stays in History on this device. You can copy it there.
				</ConfirmDialog>
			)}
			{count > 0 && (
				<>
					{!compact && <CompareViews review={review} onShow={setShow} />}
					<ChangeMenu
						nextRef={nextRef}
						session={session}
						items={items}
						activeId={activeChange}
						disabled={busy}
						brief={compact}
						review={review}
						picturesFor={actions.picturesFor}
						onNext={() => next()}
						notify={notify}
					/>
				</>
			)}
			{(others || error) && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="shrink-0 text-meta text-yellow"
					aria-label="Review copies"
					{...tip("Review copies")}
					onClick={showHistory}
				>
					{compact ? "Copies" : "Review copies"}
				</Button>
			)}
		</>
	);
	const cards =
		!preview && view?.notesHost && count > 0 ? (
			<Notes
				handle={view as NotesProps["handle"]}
				threads={[]}
				changes={items.filter((i) => !i.awaitingLayout)}
				session={session}
				agents={noAgents}
				lastAgent={undefined}
				activeThread={null}
				readOnly={busy}
				onThread={() => {}}
				onReveal={(a) => void view.reveal(a)}
				notify={notify}
				revision={revision}
				onChange={setActiveChange}
				activeChange={activeChange}
				proposalActions={actions}
				onShowChange={jump}
				navigation={navigation}
				onHistory={showHistory}
				onChangeFocusLost={() => nextRef.current?.focus()}
			/>
		) : null;
	const panel = historyOpen && (
		<SidePanel name="history" label="History" onClose={() => setHistoryOpen(false)}>
			<div className="overflow-auto">
				<p className="px-4 py-2 text-meta text-subtle">Decisions on this device. The history of the file is in git.</p>
				{failed && <p className="px-4 text-meta text-red">Decision history could not be saved on this device.</p>}
				<DecisionList items={history.map((e) => ({ ...e, undo: e.inverse ? () => undo([e]) : undefined }))} disabled={busy} />
				<ReviewCopies files={files} current={tab.path} />
			</div>
		</SidePanel>
	);
	return {
		bar,
		cards,
		panel,
		preview,
		shellReview,
		authorAt,
		showHistory,
		onKeyDownCapture,
		has: (id: string) => items.some((item) => item.id === id),
	};
}
