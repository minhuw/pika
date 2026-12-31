/**
 * React hook wiring folder Review (`review.list` / `review.set` on `session.root`) into `FolderFileView` in `OpenFile.tsx`.
 * Mirrors `useFileReview.tsx`'s exact return shape while adding `remarkPath(relPath)` for copy-targeted remarks.
 */
import { lineOf, resolveFileAnchor, resolveWebAnchor, webSource } from "@pika/docs-source";
import type { AgentChange, AgentWrites, DocAnchor, Proposal, ProposalEdit, ProposalRef } from "@pika/documents";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, ConfirmDialog } from "../../components/ui";
import { tip } from "../../nodes/chrome/Tooltips";
import type { EditorStore, FileTab } from "../../nodes/editor";
import { joinPath, type NodeFiles } from "../../nodes/files";
import { CopyDetails, ReviewCopies } from "../../nodes/ReviewCopies";
import type { FileAgents } from "../../nodes/workspace/fileAgents";
import { ChangeMenu, type ChangePlace, useWaiting } from "../ChangeMenu";
import { decisionNotice } from "../decisionNotice";
import { errorText, useStore } from "../hooks";
import type { DocumentAgents } from "../host";
import type { DocumentMode, ModeHandle, ModeShell } from "../mode";
import { Notes } from "../Notes";
import { AgentWritesMenu, CompareViews, DecisionList } from "../ReviewControls";
import { useFileHistory } from "./decisionHistory";
import { snapshotLocalDraft } from "./localHistory";
import { AlreadyInFile } from "./decisions";
import type { FolderSession } from "./folder";
import {
	createProposedFolderSession,
	decideFolderFiles,
	describeFolderCopy,
	detailsOfFolder,
	type FolderDecision,
	type FolderSnapshot,
	findFolderEdit,
	picturesForFolderEdits,
	readFolderProposals,
	undoFolderDecision,
} from "./folderReview";

const noAgents: DocumentAgents = { targets: [], activeId: undefined, missingAccess: () => undefined, select() {}, ask() {}, track() {} };
const noChanges: readonly AgentChange[] = [];

function useFolderDocVersion(session: FolderSession): number {
	const [version, setVersion] = useState(0);
	useEffect(() => {
		const filesMap = session.doc.getMap("files");
		const bump = () => setVersion((n) => n + 1);
		filesMap.observeDeep(bump);
		if (session.modeType === "web") {
			const html = webSource(session.doc);
			html.observe(bump);
			return () => {
				filesMap.unobserveDeep(bump);
				html.unobserve(bump);
			};
		}
		return () => filesMap.unobserveDeep(bump);
	}, [session]);
	return version;
}

function useFolderCopies(
	files: NodeFiles | undefined,
	folderRoot: string,
	worktreeBranch: string | undefined,
	docBranch: string | null | undefined,
	disk: FileTab["disk"],
) {
	const [snapshot, set] = useState<FolderSnapshot>();
	const [error, fail] = useState("");
	const last = useRef<FolderSnapshot>(undefined);
	const [tick, setTick] = useState(0);
	const reload = useCallback(() => setTick((n) => n + 1), []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: branch, disk and retry are invalidations of node state.
	useEffect(() => {
		if (!files?.folderReview) {
			last.current = undefined;
			set(undefined);
			fail("");
			return;
		}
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
				const next = await readFolderProposals(files, folderRoot, last.current);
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
			if (event.type === "review.changed" && (!last.current || event.path === last.current.list.path || event.path === folderRoot)) {
				void load();
			}
		});
		void load();
		return () => {
			stopped = true;
			stop();
		};
	}, [files, folderRoot, worktreeBranch, docBranch, disk, tick]);
	return { snapshot, error, reload };
}

function useProposedFolder(
	session: FolderSession,
	files: NodeFiles | undefined,
	snapshot: FolderSnapshot | undefined,
	show: boolean,
	nodeName?: string,
) {
	const [preview, setPreview] = useState<FolderSession>();
	const copy = snapshot?.copies[0];
	const copyRef = useRef(copy);
	copyRef.current = copy;
	const copyId = copy?.info.id;
	const copyRevision = copy?.revision;
	const copyPath = copy?.info.copyPath;
	// Only recreate Proposed when the proposal copy identity/revision/path changes — never on unrelated Current edits or poll ticks.
	// biome-ignore lint/correctness/useExhaustiveDependencies: copyId/copyRevision/copyPath uniquely identify copyRef.current.
	useEffect(() => {
		const activeCopy = copyRef.current;
		if (!show || !activeCopy || !copyId || !copyPath) {
			setPreview(undefined);
			return;
		}
		const proposed = createProposedFolderSession(session, files, activeCopy, session.modeType, nodeName);
		setPreview(proposed);
		return () => proposed.close();
	}, [session, files, show, copyId, copyRevision, copyPath, nodeName]);
	return preview;
}

export interface UseFolderReviewOptions {
	store: EditorStore;
	tab: FileTab;
	/** Of the worktree: a file that is the same on both branches does not tell of a switch. */
	branch?: string | undefined;
	/** The bar is narrow: its controls fold as those of `useFileReview`. */
	compact?: boolean;
	nodeName?: string;
	agents: FileAgents | undefined;
	session: FolderSession;
	mode: DocumentMode;
	view: ModeHandle | undefined;
	connected: boolean;
	activeChange: string | null;
	setActiveChange: (id: string | null) => void;
	revision: number;
	notify: (msg: string, tone: "info" | "error", undo?: () => void, keyboard?: boolean) => void;
}

export function useFolderReview({
	store,
	tab,
	branch,
	compact = false,
	nodeName,
	agents,
	session,
	mode,
	view,
	connected,
	activeChange,
	setActiveChange,
	revision,
	notify,
}: UseFolderReviewOptions) {
	const files = connected ? store.files : undefined;
	const activeFolderTab = useStore(session.activeTab) ?? tab;
	const { snapshot, error, reload } = useFolderCopies(files, session.root, branch, activeFolderTab.document?.branch, activeFolderTab.disk);
	const { items: rawHistory, failed, record } = useFileHistory(store.place, session.root);
	const history = rawHistory as FolderDecision[];
	const [historyOpen, setHistoryOpen] = useState(false);
	const [rejecting, confirmReject] = useState<{ refs: readonly ProposalRef[]; keyboard: boolean }>();
	const [show, setShow] = useState(false);
	const [writing, setWriting] = useState(false);
	const lock = useRef(false);
	const [navigation, navigate] = useState<{ id: string }>();
	const nextRef = useRef<HTMLButtonElement>(null);
	const nodeId = store.place?.node ?? "";
	const version = useFolderDocVersion(session);
	// biome-ignore lint/correctness/useExhaustiveDependencies: version tracks mutations of the live folder Y.Doc.
	const groups = useMemo(
		() => snapshot?.copies.map((c) => describeFolderCopy(c, session, nodeId)) ?? [],
		[snapshot, session, nodeId, version],
	);
	const items = useWaiting(session, mode, noChanges, groups, view, revision);
	const count = items.length;
	const preview = useProposedFolder(session, files, snapshot, show && count > 0, nodeName);

	useEffect(() => {
		if (!count) setShow(false);
	}, [count]);

	const target = files?.folderReview
		? {
				files,
				store,
				session,
				...(files.fileHistory
					? { snapshotDraft: (path: string, content: string, summary?: string) => void snapshotLocalDraft(files, path, content, summary) }
					: {}),
			}
		: undefined;
	const unavailable = !files
		? "Reconnect to the node to use Review."
		: !files.folderReview
			? "Update this node to use Review on folders."
			: error || (!snapshot ? "Checking Review on this node…" : snapshot.list.issue);
	const busy = writing || !target || !!error || !!activeFolderTab.document?.unreadable;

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

	const setMode = (nextMode: AgentWrites) =>
		void run(async () => {
			if (!target) return;
			await target.files.request("review.set", { path: session.root, change: { kind: "mode", mode: nextMode } });
			notify(
				nextMode === "review"
					? "Agents will propose changes for you to review."
					: "Agents now edit directly. Existing proposals still need a decision.",
				"info",
			);
		});

	const undo = (entries: FolderDecision[]) =>
		void run(async () => {
			if (!target) throw new Error("Reconnect to undo this decision.");
			for (const entry of entries) {
				await undoFolderDecision(target, entry);
				record({ id: entry.id, at: Date.now(), label: `Undid · ${entry.label}` });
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
			const staged = new Map<string, FolderDecision>();
			let decidedSoFar = 0;
			try {
				const { result, pictures } = await decideFolderFiles(
					target,
					snapshot,
					action,
					refs,
					(entry) => {
						if (entry.inverse) staged.set(entry.id, entry);
						if (!entry.pending) decidedSoFar++;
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
				const prefix =
					decidedSoFar > 0 && refs.length > 1
						? `${action === "accept" ? "Accepted" : "Rejected"} part of the selection before stopping. `
						: "";
				notify(prefix + errorText(e), "error", available.length ? () => undo(available) : undefined, keyboard);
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

	const authorAt = (anchor?: DocAnchor) => {
		if (!anchor || !groups.length) return;
		const isFileAnchor = (a: DocAnchor): boolean =>
			a.kind === "range" && typeof (a.data as { file?: unknown } | undefined)?.file === "string";
		if (isFileAnchor(anchor)) {
			const selection = resolveFileAnchor(session.doc, anchor);
			if (!selection) return;
			const matches = groups.filter((proposal) =>
				proposal.edits.some((edit) => {
					const range = edit.anchor && isFileAnchor(edit.anchor) ? resolveFileAnchor(session.doc, edit.anchor) : null;
					if (!range || range.file.id !== selection.file.id) return false;
					if (range.from === range.to) return selection.from <= range.from && range.from <= selection.to;
					return selection.from < range.to && selection.to > range.from;
				}),
			);
			return matches.length === 1 ? author(matches[0]!.id)?.id : undefined;
		}
		if (session.modeType === "web") {
			const selection = resolveWebAnchor(session.doc, anchor);
			if (!selection) return;
			const matches = groups.filter((proposal) =>
				proposal.edits.some((edit) => {
					const range = edit.anchor && !isFileAnchor(edit.anchor) ? resolveWebAnchor(session.doc, edit.anchor) : null;
					if (!range) return false;
					if (range.from === range.to) return selection.from <= range.from && range.from <= selection.to;
					return selection.from < range.to && selection.to > range.from;
				}),
			);
			return matches.length === 1 ? author(matches[0]!.id)?.id : undefined;
		}
		return undefined;
	};

	const remarkPath = (relPath: string): string | undefined => {
		if (snapshot?.list.mode !== "review") return undefined;
		const openCopies = snapshot.copies.filter((c) => c.info.state === "open");
		if (openCopies.length === 0) return undefined;
		const preferred = agents?.activeId !== undefined ? openCopies.find((c) => author(c.info.id)?.id === agents.activeId) : undefined;
		const chosen = preferred ?? (openCopies.length === 1 ? openCopies[0] : openCopies[0]);
		return chosen ? joinPath(chosen.info.copyPath, relPath) : undefined;
	};

	const ask = (proposal: Proposal, edit: ProposalEdit, update: boolean) => {
		const found = findFolderEdit(snapshot, proposal.id, edit.id);
		const info = found?.copy.info ?? snapshot?.copies.find((c) => c.info.id === proposal.id)?.info;
		const agent = author(proposal.id);
		if (!info || !agent || !agents) {
			return notify("The agent that made this proposal is unavailable. Open Agents to reconnect.", "error");
		}
		const relPath = found?.fileCopy.path;
		const targetPath = relPath ? joinPath(info.copyPath, relPath) : info.copyPath;
		const line = found ? lineOf(found.fileCopy.base.text, found.change.from) : 1;
		const words = edit.after?.text ?? edit.before?.text ?? edit.label;
		const prompt = update ? "Please update this proposal to fit the current folder." : "About this proposal: ";
		void agents
			.ask(agent.id, { path: targetPath, startLine: line, endLine: line + words.split("\n").length - 1, snippet: words }, prompt)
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
			return copy && <CopyDetails copy={detailsOfFolder(copy, edit.id)} />;
		},
		picturesFor: (edits: readonly ProposalEdit[]) => picturesForFolderEdits(snapshot, edits),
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
		) {
			return;
		}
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
			{!files || (files.folderReview && (!snapshot || error)) ? (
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

	const anchored = view?.anchoredNotes === true;
	const cards =
		!preview && view && (anchored || view.notesHost) && count > 0 ? (
			<Notes
				handle={view}
				anchored={anchored}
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

	const recentDecisions = (
		<>
			{failed && <p className="px-3 pt-2 text-meta text-red">Decision history could not be saved on this device.</p>}
			<DecisionList items={history.map((e) => ({ ...e, undo: e.inverse ? () => undo([e]) : undefined }))} disabled={busy} />
			<ReviewCopies files={files} current={session.root} />
		</>
	);

	return {
		bar,
		cards,
		preview,
		shellReview,
		authorAt,
		showHistory,
		onKeyDownCapture,
		remarkPath,
		has: (id: string) => items.some((item) => item.id === id),
		historyOpen,
		setHistoryOpen,
		recentDecisions,
	};
}
