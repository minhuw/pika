import {
	elementAnchor,
	elementAt,
	fileAnchor,
	lineOf,
	type PageElement,
	resolveFileAnchor,
	resolveWebAnchor,
	sourceAnchor,
	webSource,
} from "@pika/docs-source";
import { createStore, type DocAnchor } from "@pika/documents";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../components/ui/button";
import { sanitize } from "../../../nodes/contract";
import { clearDocumentProblems, setDocumentProblems } from "../../../nodes/editor-status";
import { isFolderSession } from "../../files/folder";
import { useStore } from "../../hooks";
import type { ModeProps, ModeSelection } from "../../mode";
import { type Problem, Problems } from "../source/Problems";
import { SourceEditor, type SourceHandle, type SourceLanguage, type SourceMark, type SourceProblem } from "../source/SourceEditor";
import { Split } from "../source/Split";
import { useWeb, webMainPath } from "./controller";
import { Preview, type PreviewHandle, type PreviewMark } from "./Preview";

/** Two panes side by side: each keeps the width of a readable line. */
const SPLIT_MIN_PX = 720;
const NO_BRANCH = createStore<string | null | undefined>(undefined);
const NO_ABSENT = createStore<boolean>(false);

function absentMessage(branch: string | null | undefined): string {
	if (typeof branch === "string" && branch.length > 0) {
		if (branch.startsWith("HEAD ")) return `This file is not on commit ${sanitize(branch.slice(5, 12))}.`;
		return `This file is not on the branch ${sanitize(branch)}.`;
	}
	return "This file is not on disk.";
}

function AbsentWebFileView({
	path,
	branch,
	files,
	onOpen,
}: {
	path: string;
	branch: string | null | undefined;
	files: readonly { id: string; path: string }[];
	onOpen: (id: string) => void;
}) {
	return (
		<div className="flex min-h-0 flex-1 flex-col items-start gap-3 overflow-y-auto px-6 py-6 text-ui text-ink" data-absent-file={path}>
			<div className="flex flex-col gap-1">
				<p className="font-mono text-meta text-subtle">{sanitize(path)}</p>
				<p className="text-ui text-ink" role="status">
					{absentMessage(branch)}
				</p>
			</div>
			{files.length > 0 && (
				<div className="flex flex-col gap-1.5">
					<p className="text-meta text-muted">Other files in this folder</p>
					<ul className="flex flex-col gap-px">
						{files.map((file) => (
							<li key={file.id}>
								<Button
									type="button"
									variant="ghost"
									className="h-7 justify-start px-2 font-normal text-blue hover:underline"
									onClick={() => onOpen(file.id)}
									data-absent-open={file.path}
								>
									{sanitize(file.path)}
								</Button>
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}

function isFileAnchor(anchor: DocAnchor): boolean {
	return anchor.kind === "range" && typeof (anchor.data as { file?: unknown } | undefined)?.file === "string";
}

function languageOfWebFile(path: string): SourceLanguage {
	const ext = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
	if (ext === "html" || ext === "htm") return "html";
	if (ext === "css") return "css";
	if (ext === "js" || ext === "mjs" || ext === "cjs") return "javascript";
	if (ext === "json") return "json";
	if (ext === "xml" || ext === "svg") return "xml";
	return "plaintext";
}

export function WebCanvas({ session, shell, activePane = true }: ModeProps) {
	const { doc } = session;
	const folder = isFolderSession(session) ? session : undefined;
	const controller = useWeb(session);
	const state = useStore(controller.state);
	const folderBranch = useStore(folder ? folder.branch : NO_BRANCH);
	const mainAbsent = useStore(folder ? folder.mainAbsent : NO_ABSENT);
	const { tree, view, selected, target, activeFileId, files, absent } = state;
	const activeFile = folder && activeFileId !== "main" ? files.find((file) => file.id === activeFileId && file.text) : undefined;
	const isMain = !activeFile;
	const mainPath = folder ? webMainPath(folder) : undefined;
	const otherPresentFiles = useMemo(() => {
		if (!folder || !absent) return [];
		const list: { id: string; path: string }[] = [];
		if (mainPath && !mainAbsent && absent.id !== "main") list.push({ id: "main", path: mainPath });
		for (const file of files) {
			if (file.text && file.id !== absent.id) list.push({ id: file.id, path: file.path });
		}
		return list;
	}, [absent, files, folder, mainAbsent, mainPath]);
	const editor = useRef<SourceHandle>(null);
	const preview = useRef<PreviewHandle>(null);
	/** Set while the editor follows a selection made elsewhere, so that its own event does not replace it. */
	const following = useRef(false);
	const { bind, layoutChanged, askAgent } = shell;

	/** While the owner writes above the page or uses it, nothing may float over it, so the shell has no selection then. */
	const [writing, setWriting] = useState(false);
	const quiet = view !== "source" && (writing || state.pointer === "interact");
	const quietNow = useRef(quiet);
	const picked = useRef<ModeSelection>(null);
	const tellShell = shell.setSelection;
	const setSelection = useCallback(
		(selection: ModeSelection | null) => {
			picked.current = selection;
			if (!quietNow.current) tellShell(selection);
		},
		[tellShell],
	);
	useLayoutEffect(() => {
		quietNow.current = quiet;
		if (quiet) tellShell(null);
		else if (picked.current) tellShell(picked.current);
		// A comment being written has no place then either: its field is hidden, and comes back with its text.
		layoutChanged();
	}, [layoutChanged, quiet, tellShell]);

	const holderOf = useCallback(
		(from: number, to: number): number | null => {
			const now = controller.state.get().tree;
			let element = elementAt(now, from);
			while (element && element.end < to) element = element.parent === null ? null : (now.elements[element.parent] ?? null);
			return element?.id ?? null;
		},
		[controller],
	);
	const rectOf = useCallback(
		(anchor: DocAnchor): DOMRect | null => {
			const nowState = controller.state.get();
			if (folder && isFileAnchor(anchor)) {
				const place = resolveFileAnchor(doc, anchor);
				if (!place || place.file.id !== nowState.activeFileId || nowState.view === "preview") return null;
				return editor.current?.rectOf(place.from, place.to) ?? null;
			}
			const { tree: now, view: shown } = nowState;
			const place = resolveWebAnchor(doc, anchor, now);
			if (!place) return null;
			const element = place.element?.id ?? holderOf(place.from, place.to);
			const inPreview = shown !== "source" && element !== null ? preview.current?.rectOf(element) : null;
			const inSource =
				shown !== "preview" && nowState.activeFileId === "main" ? (editor.current?.rectOf(place.from, place.to) ?? null) : null;
			return inPreview ?? inSource;
		},
		[controller, doc, folder, holderOf],
	);

	const select = useCallback(
		(anchor: DocAnchor | null, from: number, to: number, quiet = false) => {
			controller.patch({ selected: anchor ? { from, to, element: anchor.kind === "element" } : null });
			setSelection(
				anchor && { anchor, quote: anchor.quote, label: anchor.label, rect: () => (quietNow.current ? null : rectOf(anchor)), quiet },
			);
		},
		[controller, rectOf, setSelection],
	);
	const showInSource = useCallback((from: number, to: number) => {
		following.current = true;
		editor.current?.reveal(from, to, false);
		following.current = false;
	}, []);
	const pick = useCallback(
		(element: PageElement) => {
			const nowState = controller.state.get();
			if (folder && nowState.activeFileId !== "main") {
				controller.open("main");
				controller.patch({ target: { fileId: "main", from: element.start, to: element.end, focus: false } });
			} else {
				showInSource(element.start, element.end);
			}
			select(elementAnchor(doc, nowState.tree, element), element.start, element.end);
		},
		[controller, doc, folder, select, showInSource],
	);

	useEffect(() => {
		const notesHost = folder && view !== "preview" ? editor.current?.notesHost : null;
		return bind({
			reveal(anchor) {
				const nowState = controller.state.get();
				if (folder && isFileAnchor(anchor)) {
					const place = resolveFileAnchor(doc, anchor);
					if (!place?.file.text) return false;
					if (nowState.activeFileId !== place.file.id) {
						controller.open(place.file.id);
						controller.patch({
							target: { fileId: place.file.id, from: place.from, to: place.to, focus: false },
							...(nowState.view === "preview" && { view: "split" as const }),
						});
					} else {
						if (nowState.view === "preview") controller.patch({ view: "split" });
						showInSource(place.from, place.to);
					}
					controller.patch({ selected: null });
					setSelection({
						anchor,
						quote: anchor.quote,
						label: anchor.label,
						rect: () => (quietNow.current ? null : rectOf(anchor)),
						quiet: false,
					});
					return true;
				}
				const place = resolveWebAnchor(doc, anchor, nowState.tree);
				if (!place) return false;
				if (folder && nowState.activeFileId !== "main") {
					controller.open("main");
					controller.patch({ target: { fileId: "main", from: place.from, to: place.to, focus: false } });
				} else {
					showInSource(place.from, place.to);
				}
				const element = place.element?.id ?? holderOf(place.from, place.to);
				if (element !== null) preview.current?.reveal(element);
				select(anchor, place.from, place.to);
				return true;
			},
			rectOf,
			focus: () => editor.current?.focus(),
			...(notesHost && {
				notesHost,
				notePlace(anchor: DocAnchor) {
					if (isFileAnchor(anchor)) {
						const place = resolveFileAnchor(doc, anchor);
						if (!place) return null;
						return place.file.id === activeFileId ? (editor.current?.lineAt(place.from) ?? null) : "elsewhere";
					}
					const place = resolveWebAnchor(doc, anchor, controller.state.get().tree);
					if (!place) return null;
					return activeFileId === "main" ? (editor.current?.lineAt(place.from) ?? null) : "elsewhere";
				},
			}),
			...(folder && view === "split" && { canvasMinPx: SPLIT_MIN_PX, noteSide: "right" as const }),
		});
	}, [activeFileId, bind, controller, doc, folder, holderOf, rectOf, select, setSelection, showInSource, view]);
	useEffect(() => {
		if (!target || (folder && absent)) return;
		const wantedFileId = target.fileId ?? "main";
		if (folder && activeFileId !== wantedFileId) {
			controller.open(wantedFileId);
			return;
		}
		if (target.focus === false) showInSource(target.from, target.to);
		else editor.current?.reveal(target.from, target.to, true);
		if (wantedFileId === "main") {
			const element = holderOf(target.from, target.to);
			if (element !== null) preview.current?.reveal(element);
		}
		controller.patch({ target: undefined });
	}, [absent, activeFileId, controller, folder, holderOf, showInSource, target]);

	const proposals = useMemo(
		() =>
			(shell.review?.groups ?? []).flatMap((proposal) =>
				proposal.edits.flatMap((edit) =>
					edit.anchor ? [{ id: edit.id, anchor: edit.anchor, active: edit.id === shell.activeChange }] : [],
				),
			),
		[shell.activeChange, shell.review],
	);

	const placed = useMemo(() => {
		const of = (kind: SourceMark["kind"], items: readonly { id: string; anchor: DocAnchor; active: boolean }[]) =>
			items.flatMap(({ id, anchor, active }) => {
				if (folder && isFileAnchor(anchor)) return [];
				const place = resolveWebAnchor(doc, anchor, tree);
				return place
					? [{ kind, id, active, from: place.from, to: place.to, element: place.element?.id ?? holderOf(place.from, place.to) }]
					: [];
			});
		return [...of("change", shell.changes), ...of("change", proposals), ...of("thread", shell.threads)];
	}, [doc, folder, holderOf, proposals, shell.changes, shell.threads, tree]);

	const siblingMarks = useMemo<SourceMark[]>(() => {
		if (!activeFile) return [];
		const of = (kind: SourceMark["kind"], items: readonly { id: string; anchor: DocAnchor; active: boolean }[]) =>
			items.flatMap(({ id, anchor, active }) => {
				if (!isFileAnchor(anchor)) return [];
				const place = resolveFileAnchor(doc, anchor);
				return place && place.file.id === activeFile.id ? [{ kind, id, active, from: place.from, to: place.to }] : [];
			});
		return [...of("change", shell.changes), ...of("change", proposals), ...of("thread", shell.threads)];
	}, [activeFile, doc, proposals, shell.changes, shell.threads]);

	const previewMarks = useMemo(
		() => placed.filter((mark): mark is typeof mark & { element: number } => mark.element !== null) satisfies PreviewMark[],
		[placed],
	);

	const problems: Problem[] = useMemo(
		() => [...state.reports, ...state.missing.map((message) => ({ severity: "warning" as const, message, hints: [] }))],
		[state.missing, state.reports],
	);
	const showProblem = useCallback(
		({ place }: Problem) => {
			if (!place) return;
			if (folder && place.path && place.path !== mainPath) {
				const file = files.find((item) => item.path === place.path && item.text);
				if (file) {
					controller.patch({ target: { fileId: file.id, from: place.start, to: place.end } });
					return;
				}
			}
			controller.patch({ target: { fileId: "main", from: place.start, to: place.end } });
		},
		[controller, files, folder, mainPath],
	);
	const owner = useRef({}).current;
	useEffect(() => {
		if (!activePane) return;
		const errorProblems = problems.filter((problem) => problem.severity === "error");
		const errors = errorProblems.length;
		const warnings = problems.filter((problem) => problem.severity === "warning").length;
		const first = errorProblems.find((problem) => problem.place) ?? problems.find((problem) => problem.place);
		const openedPath = folder
			? (folder.entryByPath(folder.openedRelPath)?.fullPath ?? `${folder.root.replace(/\/+$/, "")}/${folder.openedRelPath}`)
			: undefined;
		setDocumentProblems({
			key: session.id,
			owner,
			...(openedPath ? { path: openedPath } : {}),
			errors,
			warnings,
			...(first ? { onJump: () => showProblem(first) } : {}),
		});
		return () => clearDocumentProblems(session.id, owner);
	}, [activePane, folder, owner, problems, session.id, showProblem]);
	const inSource = useMemo<SourceProblem[]>(() => {
		if (activeFile) {
			return state.reports.flatMap(({ place, severity, message }) => {
				if (!place || place.path !== activeFile.path || place.end <= place.start) return [];
				return [{ severity, message, from: place.start, to: place.end }];
			});
		}
		return state.reports.flatMap(({ place, severity, message }) => {
			if (!place) return [];
			if (place.path && place.path !== mainPath) return [];
			if (place.path && place.end <= place.start) return [];
			const end = place.end > place.start ? place.end : tree.source.indexOf("\n", place.start);
			return [{ severity, message, from: place.start, to: end < 0 ? tree.source.length : end }];
		});
	}, [activeFile, mainPath, state.reports, tree]);
	const lineLabel = ({ place }: Problem) => {
		if (!place) return undefined;
		if (!place.path) return `Line ${lineOf(tree.source, place.start)}`;
		const file = files.find((item) => item.path === place.path);
		if (file?.text && place.end > place.start) return `${place.path}:${lineOf(file.text.toString(), place.start)}`;
		return place.path;
	};
	const fix = (items: readonly Problem[]) => {
		const first = items.find((item) => item.place);
		let anchor: DocAnchor | undefined;
		if (folder && first?.place) {
			if (!first.place.path || first.place.path === mainPath) {
				const len = webSource(doc).length;
				if (len > 0) {
					const start = Math.min(first.place.start, len - 1);
					anchor = sourceAnchor(doc, start, Math.min(len, Math.max(first.place.end, start + 1)));
				}
			} else {
				const file = files.find((item) => item.path === first.place!.path && item.text);
				if (file?.text && file.text.length > 0) {
					const start = Math.min(first.place.start, file.text.length - 1);
					anchor = fileAnchor(file, start, Math.min(file.text.length, Math.max(first.place.end, start + 1)));
				}
			}
		}
		askAgent({
			...(anchor && { anchor }),
			prompt: `This page reports ${items.length === 1 ? "an error" : "errors"} when it runs. Fix ${items.length === 1 ? "it" : "them"}:\n${items.map((item) => `- ${[lineLabel(item), item.message].filter(Boolean).join(": ")}`).join("\n")}`,
		});
	};

	return (
		<Split
			view={view}
			onMove={layoutChanged}
			source={
				<>
					{folder && absent ? (
						<AbsentWebFileView path={absent.path} branch={folderBranch} files={otherPresentFiles} onOpen={(id) => controller.open(id)} />
					) : (
						<div className="min-h-0 flex-1 overflow-hidden">
							<SourceEditor
								key={activeFile ? activeFile.id : "main"}
								ref={editor}
								session={session}
								text={activeFile?.text ?? webSource(doc)}
								language={activeFile ? languageOfWebFile(activeFile.path) : "html"}
								label={activeFile ? `Source of ${activeFile.path}` : "Source of the page"}
								undo={controller.undo}
								readOnly={shell.readOnly}
								marks={isMain ? placed : siblingMarks}
								problems={inSource}
								onSelect={(from, to, byOwner, found) => {
									if (following.current || !byOwner) return;
									if (folder) {
										const path = activeFile ? activeFile.path : mainPath;
										if (path) controller.rememberSelection(path, from, to);
									}
									if (activeFile) {
										if (from === to) {
											setSelection(null);
										} else {
											const anchor = fileAnchor(activeFile, from, to);
											controller.patch({ selected: null });
											setSelection({
												anchor,
												quote: anchor.quote,
												label: anchor.label,
												rect: () => (quietNow.current ? null : rectOf(anchor)),
												quiet: found,
											});
										}
										return;
									}
									if (from === to) {
										controller.patch({ selected: { from, to, element: false } });
										setSelection(null);
									} else select(sourceAnchor(doc, from, to), from, to, found);
								}}
								onMark={(kind, id) => {
									const activate = () => (kind === "thread" ? shell.activateThread(id) : shell.activateChange(id));
									// Monaco releases the pointer before the click that closes the previous card.
									if (folder) setTimeout(activate);
									else activate();
								}}
								onScroll={layoutChanged}
								{...(folder && {
									notes: (shell.notesVisible ?? shell.threads.length > 0) ? (shell.notesOverlay ? "overlay" : "shown") : "hidden",
								})}
							/>
						</div>
					)}
					<Problems
						problems={problems}
						lineOf={lineLabel}
						onShow={showProblem}
						onFix={shell.readOnly ? undefined : fix}
						onRetry={() => controller.patch({ restarts: state.restarts + 1 })}
					/>
				</>
			}
			preview={
				<Preview
					ref={preview}
					controller={controller}
					session={session}
					shell={shell}
					marks={previewMarks}
					selected={selected ? holderOf(selected.from, selected.to) : null}
					onPickElement={pick}
					onWriting={setWriting}
					// The owner is done here: the actions on the element would cover what comes below it.
					onWritten={() => setSelection(null)}
					onPickRange={(from, to) => {
						if (folder && controller.state.get().activeFileId !== "main") {
							controller.open("main");
							controller.patch({ target: { fileId: "main", from, to, focus: false } });
						} else {
							showInSource(from, to);
						}
						select(sourceAnchor(doc, from, to), from, to);
					}}
				/>
			}
		/>
	);
}
