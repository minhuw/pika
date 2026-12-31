/** Source beside typeset pages, for every mode with a `SourceController`. Nothing here may load an engine. */

import { fileAnchor, lineOf, resolveFileAnchor, type SourceFile } from "@pika/docs-source";
import { createStore, type DocAnchor } from "@pika/documents";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable } from "../../../components/ui/pressable";
import { usePhoneViewport } from "../../../lib/phone";
import { sanitize } from "../../../nodes/contract";
import { clearDocumentProblems, setDocumentProblems } from "../../../nodes/editor-status";
import { isFolderSession } from "../../files/folder";
import { errorText, useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import type { SourceController } from "../source/controller";
import { Problems } from "../source/Problems";
import { problemsIdOf, problemsOpenOf, setProblemsOpen, toggleProblemsOpen } from "../source/problemsState";
import { SourceEditor, type SourceHandle, type SourceMark, type SourceProblem } from "../source/SourceEditor";
import { Split } from "../source/Split";
import type { EnginePlace, EngineProblem } from "./engine/engine";
import { type MarkedPlaces, Preview } from "./Preview";

/** How long the caret must rest before the preview follows it. */
const FOLLOW_MS = 150;
/** Two panes side by side: each keeps the width of a readable line. */
const SPLIT_MIN_PX = 720;
const NO_PLACES: MarkedPlaces = { rects: [], follow: false };
const NO_BRANCH = createStore<string | null | undefined>(undefined);
const NO_WAITING = createStore<readonly string[]>([]);

function waitingPreviewMessage(paths: readonly string[]): string {
	if (paths.length === 1) return `${sanitize(paths[0]!)} waits for your choice. Showing the files on disk.`;
	if (paths.length === 2) return `${sanitize(paths[0]!)} and ${sanitize(paths[1]!)} wait for your choice. Showing the files on disk.`;
	return `${sanitize(paths[0]!)} and ${paths.length - 1} other files wait for your choice. Showing the files on disk.`;
}

function absentMessage(branch: string | null | undefined): string {
	if (typeof branch === "string" && branch.length > 0) {
		if (branch.startsWith("HEAD ")) return `This file is not on commit ${sanitize(branch.slice(5, 12))}.`;
		return `This file is not on the branch ${sanitize(branch)}.`;
	}
	return "This file is not on disk.";
}

function AbsentFileView({
	path,
	branch,
	files,
	onOpen,
}: {
	path: string;
	branch: string | null | undefined;
	files: readonly SourceFile[];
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
								<Pressable
									className="flex h-7 items-center rounded-sm px-2 text-left text-ui text-blue hover:bg-hover hover:underline"
									onClick={() => onOpen(file.id)}
									data-absent-open={file.path}
								>
									{sanitize(file.path)}
								</Pressable>
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}

/**
 * Where an anchor is in the shown file. Reads `files`, which are new after every edit, because an edit can move the place:
 * React Compiler calculates again only for what the code reads.
 */
function placeIn(files: readonly SourceFile[], shownId: string | undefined, anchor: DocAnchor): { from: number; to: number } | null {
	const doc = files.find((file) => file.id === shownId)?.text?.doc;
	const place = doc && resolveFileAnchor(doc, anchor);
	return place && place.file.id === shownId ? place : null;
}

interface Props extends ModeProps {
	controller: SourceController;
	/** Shown by an empty preview instead of the generic note, e.g. while no LaTeX compiler is online. */
	emptyPreviewMessage?: string;
}

export function SourceCanvas({ session, shell, controller, emptyPreviewMessage, activePane = true }: Props) {
	const { doc } = session;
	const { words, files: functions, Asset } = controller.mode;
	const state = useStore(controller.state);
	const phone = usePhoneViewport();
	const problemsOpen = useStore(problemsOpenOf(session));
	const problemsId = problemsIdOf(session);
	const owner = useRef({}).current;
	const folderBranch = useStore(isFolderSession(session) ? session.branch : NO_BRANCH);
	const waitingPaths = useStore(
		isFolderSession(session) && !session.readOnly && session.compile.waitingPaths ? session.compile.waitingPaths : NO_WAITING,
	);
	const editor = useRef<SourceHandle>(null);
	const editorBox = useRef<HTMLDivElement>(null);
	const overlay = useRef<HTMLDivElement>(null);
	const follow = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [places, setPlaces] = useState(NO_PLACES);
	const active = state.files.find((file) => file.id === state.activeId);
	const { bind, setSelection, layoutChanged, notify, askAgent } = shell;

	/** What the preview marks. `follow` until the preview has scrolled there. A new object for each question to the engine. */
	const marked = useRef<{ place: EnginePlace; follow: boolean }>(undefined);
	const mark = useCallback(
		(place: EnginePlace, follow: boolean) => {
			const asked = { place, follow };
			marked.current = asked;
			if (controller.state.get().pages.length === 0) {
				setPlaces(NO_PLACES);
				return;
			}
			controller.engine?.locate(place, 200).then(
				(rects) => {
					if (marked.current !== asked) return;
					setPlaces({ rects, follow: asked.follow });
					asked.follow = false;
				},
				(error: unknown) => {
					if (marked.current !== asked || controller.state.get().pages.length === 0) return;
					notify(errorText(error), "error");
				},
			);
		},
		[controller, notify],
	);
	// The same source is somewhere else on new pages.
	const { pages } = state;
	useEffect(() => {
		if (pages.length > 0 && marked.current) mark(marked.current.place, marked.current.follow);
	}, [mark, pages]);

	useEffect(() => {
		if (!activePane) return;
		const errorProblems = state.problems.filter((problem) => problem.severity === "error");
		const errors = errorProblems.length + (state.phase === "failed" && errorProblems.length === 0 ? 1 : 0);
		const warnings = state.problems.filter((problem) => problem.severity === "warning").length;
		const first = errorProblems.find((problem) => problem.place)?.place ?? state.problems.find((problem) => problem.place)?.place;
		const folder = isFolderSession(session) ? session : undefined;
		const openedPath = folder
			? (folder.entryByPath(folder.openedRelPath)?.fullPath ?? `${folder.root.replace(/\/+$/, "")}/${folder.openedRelPath}`)
			: undefined;
		setDocumentProblems({
			key: session.id,
			owner,
			problemsId,
			problemsOpen,
			onToggleProblems: () => toggleProblemsOpen(session),
			...(openedPath ? { path: openedPath } : {}),
			errors,
			warnings,
			...(first ? { onJump: () => controller.show({ ...first, focus: true }) } : {}),
		});
		return () => clearDocumentProblems(session.id, owner);
	}, [activePane, controller, owner, problemsId, problemsOpen, session, state.phase, state.problems]);

	const failure = state.phase === "failed" ? state.failure : undefined;
	// The list stays closed while typing; only a new transition into fatal engine failure opens it by itself.
	const wasFatal = useRef(false);
	useEffect(() => {
		const fatal = state.phase === "failed" && failure !== undefined;
		if (fatal && !wasFatal.current) setProblemsOpen(session, true);
		wasFatal.current = fatal;
	}, [failure, session, state.phase]);

	const rectOf = useCallback(
		(anchor: DocAnchor): DOMRect | null => {
			const place = resolveFileAnchor(doc, anchor);
			const { activeId, view } = controller.state.get();
			return place && place.file.id === activeId && view !== "preview" ? (editor.current?.rectOf(place.from, place.to) ?? null) : null;
		},
		[controller, doc],
	);
	// The shell learns only here of the editor and of the file in it, so another view or file binds again.
	const { activeId, view } = state;
	const activeIdRef = useRef(activeId);
	const shellRef = useRef(shell);
	useLayoutEffect(() => {
		shellRef.current = shell;
	});
	useEffect(() => {
		// The preview has no source lines, so it uses the shared margin.
		const preview = view === "preview";
		const area = editorBox.current ?? undefined;
		return bind({
			reveal(anchor, focus = true) {
				const place = resolveFileAnchor(doc, anchor);
				if (place) controller.show({ path: place.file.path, start: place.from, end: place.to, focus });
				return place !== null;
			},
			rectOf,
			focus: () => editor.current?.focus(),
			...(!preview && {
				anchoredNotes: true as const,
				notePlace(anchor: DocAnchor) {
					const place = resolveFileAnchor(doc, anchor);
					if (!place) return null;
					return place.file.id === activeId ? (editor.current?.lineAt(place.from) ?? null) : "elsewhere";
				},
				noteOffset(anchor: DocAnchor) {
					const place = resolveFileAnchor(doc, anchor);
					if (!place || place.file.id !== activeId) return null;
					return editor.current?.contentTop?.(place.from) ?? null;
				},
				scrollTo(anchor: DocAnchor) {
					const place = resolveFileAnchor(doc, anchor);
					if (!place || place.file.id !== activeId) return;
					editor.current?.scrollTo?.(place.from, place.to);
				},
				watchViewport(listener: () => void) {
					return editor.current?.watchViewport?.(listener) ?? (() => {});
				},
				...(area && { noteArea: area }),
			}),
			...(view === "split" && { canvasMinPx: SPLIT_MIN_PX }),
		});
	}, [activeId, bind, controller, doc, rectOf, view]);

	// Switching files without a reveal in flight dismisses the anchored note of the file that was left.
	useEffect(() => {
		if (activeIdRef.current === activeId) return;
		activeIdRef.current = activeId;
		if (controller.state.get().target) return;
		shellRef.current.activateChange?.(null);
		shellRef.current.activateThread?.(null);
	}, [activeId, controller]);

	// A place asked for by the preview, the outline, or a comment. The editor of another file mounts first.
	const { target } = state;
	useEffect(() => {
		if (!target || active?.path !== target.path) return;
		editor.current?.reveal(target.start, target.end, target.focus);
		controller.patch({ target: undefined });
	}, [active, controller, target]);

	const select = (from: number, to: number, byOwner: boolean, found: boolean) => {
		if (!active?.text) return;
		if (byOwner) controller.rememberSelection?.(active.path, from, to);
		if (from === to) setSelection(null);
		else {
			const anchor = fileAnchor(active, from, to);
			setSelection({ anchor, quote: anchor.quote, label: anchor.label, rect: () => rectOf(anchor), quiet: found });
		}
		clearTimeout(follow.current);
		// An edit from elsewhere moved the text; the marked place on the page is no longer right.
		marked.current = undefined;
		if (!byOwner) return setPlaces(NO_PLACES);
		const { path } = active;
		follow.current = setTimeout(() => mark({ path, start: from, end: to }, true), FOLLOW_MS);
	};
	useEffect(() => () => clearTimeout(follow.current), []);

	const { files } = state;
	const marks = useMemo<SourceMark[]>(() => {
		const of = (kind: SourceMark["kind"], items: readonly { id: string; anchor: DocAnchor; active: boolean }[]) =>
			items.flatMap(({ id, anchor, active: on }) => {
				const place = placeIn(files, state.activeId, anchor);
				return place ? [{ kind, id, from: place.from, to: place.to, active: on }] : [];
			});
		const proposals = (shell.review?.groups ?? []).flatMap((proposal) =>
			proposal.edits.flatMap((edit) => (edit.anchor ? [{ id: edit.id, anchor: edit.anchor, active: edit.id === shell.activeChange }] : [])),
		);
		return [...of("change", shell.changes), ...of("change", proposals), ...of("thread", shell.threads)];
	}, [files, shell.activeChange, shell.changes, shell.review, shell.threads, state.activeId]);
	const problems = useMemo<SourceProblem[]>(
		() =>
			state.problems.flatMap(({ place, severity, message }) =>
				place && place.path === active?.path ? [{ severity, message, from: place.start, to: place.end }] : [],
			),
		[active?.path, state.problems],
	);

	const { keys } = functions;
	const complete = keys && (() => keys(controller.state.get().files));

	const lineLabel = ({ place }: EngineProblem) => {
		const file = place && state.files.find((item) => item.path === place.path);
		return file?.text ? `${file.path}:${lineOf(file.text.toString(), place!.start)}` : undefined;
	};
	const fix = (items: readonly EngineProblem[]) => {
		const [first] = items;
		const file = first?.place && state.files.find((item) => item.path === first.place!.path);
		const anchor =
			items.length === 1 && file?.text
				? fileAnchor(file, first!.place!.start, Math.max(first!.place!.end, first!.place!.start + 1))
				: undefined;
		const list = items.map((item) => `- ${[lineLabel(item), item.message, ...item.hints].filter(Boolean).join(": ")}`).join("\n");
		askAgent({
			prompt: `${words.broken}. Fix ${items.length === 1 ? "this error" : "these errors"}:\n${list}`,
			...(anchor && { anchor, quote: anchor.quote }),
		});
	};

	const problemsInPreview = state.view === "preview";
	const showProblems = problemsOpen && (failure !== undefined || state.problems.length > 0);
	const problemsPane = showProblems ? (
		<Problems
			id={problemsId}
			problems={state.problems}
			failure={failure}
			lineOf={lineLabel}
			onShow={(problem) => {
				if (problem.place) controller.show({ ...problem.place, focus: true });
				else if (phone) controller.patch({ view: "source" });
			}}
			onFix={shell.readOnly ? undefined : fix}
			onRetry={() => void controller.typeset()}
		/>
	) : null;

	return (
		<Split
			view={state.view}
			onMove={layoutChanged}
			source={
				<>
					{active && !active.text && Asset && <Asset key={active.id} session={session} file={active} />}
					{active?.text && (
						<div ref={editorBox} className="min-h-0 flex-1 overflow-hidden">
							<SourceEditor
								key={active.id}
								ref={editor}
								session={session}
								text={active.text}
								language={functions.language(active.path)}
								label={`Source of ${active.path}`}
								undo={controller.undo}
								readOnly={shell.readOnly}
								marks={marks}
								problems={problems}
								{...(complete && { complete })}
								onSelect={select}
								onCaret={(line, column) => controller.patchView({ caret: { line, column } })}
								onMark={(kind, id) => {
									// Monaco releases the pointer before the click that closes the previous card.
									setTimeout(() => (kind === "change" ? shell.activateChange(id) : shell.activateThread(id)));
								}}
								onScroll={layoutChanged}
								notes="none"
							/>
						</div>
					)}
					{!active && state.absent && (
						<AbsentFileView
							path={state.absent.path}
							branch={folderBranch}
							files={state.files.filter((file) => Boolean(file.text || Asset))}
							onOpen={(id) => controller.open(id)}
						/>
					)}
					{!problemsInPreview && problemsPane}
				</>
			}
			preview={
				<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
					<Preview
						controller={controller}
						shell={shell}
						places={places}
						overlay={overlay}
						{...(emptyPreviewMessage !== undefined && { emptyPreviewMessage })}
					/>
					<div ref={overlay} className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-col" data-preview-overlay="">
						{waitingPaths.length > 0 && (
							<div
								className="pointer-events-auto flex min-h-7 shrink-0 items-center gap-2 border-b border-line bg-yellow-soft px-3 py-1 text-meta text-ink"
								role="status"
								data-preview-waiting={waitingPaths.join(",")}
							>
								<span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-yellow-glyph" />
								<span className="min-w-0 flex-1">{waitingPreviewMessage(waitingPaths)}</span>
							</div>
						)}
					</div>
					{problemsInPreview && problemsPane}
				</div>
			}
		/>
	);
}
