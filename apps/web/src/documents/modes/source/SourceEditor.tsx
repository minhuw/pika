/** The source editor of Typst, LaTeX and web documents: Monaco on a live `Y.Text`, with comments, agent changes, and problems in place. */
import type { DocumentSession } from "@pika/documents";
import { type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { cn } from "../../../components/ui";
import { useAppliedTheme } from "../../../lib/theme";
import { MONO_FONT_FAMILY } from "../../../nodes/fonts";
import { monaco, themeName } from "../../../nodes/monaco/setup";
import { bindText, type SourceEdit, type TextBinding } from "./binding";
import { registerKeys, type SourceKeys } from "./completion";
import { registerLatex } from "./latex-language";
import { registerTypst } from "./typst-language";
import "./source.css";

registerTypst(monaco);
registerLatex(monaco);

export type SourceLanguage = "typst" | "html" | "latex" | "bibtex" | "css" | "javascript" | "json" | "xml" | "plaintext";

export interface SourceMark {
	kind: "thread" | "change";
	id: string;
	from: number;
	to: number;
	active: boolean;
}
export interface SourceProblem {
	severity: "error" | "warning";
	message: string;
	from: number;
	to: number;
}
export interface SourceHandle {
	/** Selects a range, or places the caret, and scrolls there. */
	reveal(from: number, to: number, focus?: boolean): void;
	/** Viewport coordinates of the visible part of a range. */
	rectOf(from: number, to: number): DOMRect | null;
	/** Viewport coordinates of the line of a place, also while it is out of view; null while an input method composes. */
	lineAt(offset: number): DOMRect | null;
	/** The height of a place in the text's own coordinates, stable while scrolling; null while an input method composes. */
	contentTop?(offset: number): number | null;
	/** Scrolls a range into view at once, without taking focus or changing the selection. */
	scrollTo?(from: number, to: number): void;
	/** As tall as the text and scrolled with it, in a strip beside the lines. Only with `notes`. */
	readonly notesHost: HTMLElement | null;
	/** Calls `listener` when the visible place of the text moves (scroll, layout, content size). Returns the unsubscribe. */
	watchViewport?(listener: () => void): () => void;
	focus(): void;
}

interface Props {
	ref?: Ref<SourceHandle>;
	session: DocumentSession;
	/** Give the component this text's identity as `key`. */
	text: Y.Text;
	language: SourceLanguage;
	label: string;
	undo: Y.UndoManager;
	readOnly: boolean;
	marks: readonly SourceMark[];
	problems?: readonly SourceProblem[];
	/** The keys to suggest inside \ref and \cite. Without it when the editor mounts, there are no suggestions. */
	complete?: () => SourceKeys;
	/** `byOwner` is false when the selection only moved along with an edit from elsewhere; `found` is true when Find made it. */
	onSelect(from: number, to: number, byOwner: boolean, found: boolean): void;
	/** The caret of the active editor, for the status line. Called on selection moves and after a composition ends. */
	onCaret?(line: number, column: number): void;
	onMark(kind: SourceMark["kind"], id: string): void;
	/** The lines moved. With `notes` it does not tell of scrolling: the strip sends a scroll event instead. */
	onScroll?(): void;
	/** Gives a strip for comments beside the lines, which takes room only while it is "shown". `"none"`: no strip at all, and scrolling tells `watchViewport` subscribers instead of `onScroll`. */
	notes?: "shown" | "hidden" | "overlay" | "none";
}

const OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
	automaticLayout: true,
	contextmenu: false,
	fontFamily: MONO_FONT_FAMILY,
	fontSize: 13,
	lineHeight: 20,
	lineNumbersMinChars: 3,
	lineDecorationsWidth: 8,
	folding: false,
	glyphMargin: false,
	minimap: { enabled: false },
	occurrencesHighlight: "off",
	overviewRulerLanes: 0,
	hideCursorInOverviewRuler: true,
	overviewRulerBorder: false,
	padding: { top: 12, bottom: 24 },
	quickSuggestions: false,
	renderLineHighlight: "none",
	scrollBeyondLastLine: false,
	// Source mode has no sticky headings. Even so, Monaco reserves five
	// lines for them when typing at the top of a scrolled viewport.
	stickyScroll: { enabled: false },
	scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
	tabSize: 2,
	// Chinese punctuation is not suspicious here.
	unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
	wordBasedSuggestions: "off",
	wordWrap: "on",
};

type PointerPoint = Pick<MouseEvent, "clientX" | "clientY">;

/** Keep the same text under a stationary pointer when another writer
 * inserts, removes or rewraps lines above it. Without a pointer, follow
 * the first visible line. Local typing and explicit undo reveal themselves. */
function keepLine(editor: monaco.editor.ICodeEditor, pointer: PointerPoint | undefined, edits: readonly SourceEdit[]) {
	const model = editor.getModel();
	if (!model?.getValueLength() || !edits.length) return;
	const hit = pointer && editor.getTargetAtClientPoint(pointer.clientX, pointer.clientY)?.position;
	if (!hit && !editor.getScrollTop()) return;
	const point = hit ?? editor.getVisibleRanges()[0]?.getStartPosition();
	if (!point) return;
	const offset = model.getOffsetAt(point);
	if (!edits.some((edit) => edit.from <= offset) || edits.some((edit) => edit.from <= offset && offset < edit.to)) return;
	const top = editor.getTopForPosition(point.lineNumber, point.column) - editor.getScrollTop();
	// All edits have offsets in the original model, even those held through composition.
	let mapped = offset;
	for (const { from, to, text } of edits) {
		if (to <= offset) mapped += text.length - (to - from);
	}
	return () => {
		const at = model.getPositionAt(mapped);
		const scroll = editor.getTopForPosition(at.lineNumber, at.column) - top;
		if (scroll !== editor.getScrollTop()) editor.setScrollTop(scroll, monaco.editor.ScrollType.Immediate);
	};
}

/** Monaco has no public type for it. */
type FindController = monaco.editor.IEditorContribution & { getState(): { currentMatch: monaco.IRange | null } };

export function SourceEditor(props: Props) {
	const { ref, session, text, language, label, undo, readOnly, marks, problems = [], notes } = props;
	const host = useRef<HTMLDivElement>(null);
	const notesHost = useRef<HTMLDivElement>(null);
	const editorRef = useRef<monaco.editor.IStandaloneCodeEditor>(null);
	const decorations = useRef<monaco.editor.IEditorDecorationsCollection>(null);
	const bindingRef = useRef<TextBinding>(null);
	const viewportListeners = useRef(new Set<() => void>());
	/** Counts the compositions that ended, to draw the marks that waited for it. */
	const [settled, setSettled] = useState(0);
	const latest = useRef(props);
	useLayoutEffect(() => {
		latest.current = props;
	});
	const theme = useAppliedTheme();

	useEffect(() => {
		monaco.editor.setTheme(themeName(theme));
	}, [theme]);

	useLayoutEffect(() => {
		const model = monaco.editor.createModel("", language);
		let undoing = false;
		let pointer: PointerPoint | undefined;
		const binding = bindText(model, text, session.localOrigin, (edits) =>
			!undoing && editorRef.current ? keepLine(editorRef.current, pointer, edits) : undefined,
		);
		bindingRef.current = binding;
		const suggests = latest.current.complete !== undefined;
		const editor = monaco.editor.create(host.current!, {
			...OPTIONS,
			model,
			ariaLabel: latest.current.label,
			...(suggests && { suggest: { showIcons: false } }),
		});
		editorRef.current = editor;
		decorations.current = editor.createDecorationsCollection();
		/** Whether the present selection is a result of Find, or was there when Find took the focus. */
		let found = false;
		const tellSelection = (byOwner: boolean) => {
			const selection = editor.getSelection();
			if (selection) {
				const caret = selection.getPosition();
				latest.current.onCaret?.(caret.lineNumber, caret.column);
				latest.current.onSelect(
					model.getOffsetAt(selection.getStartPosition()),
					model.getOffsetAt(selection.getEndPosition()),
					byOwner,
					found,
				);
			}
		};
		const start = editor.getPosition();
		if (start) latest.current.onCaret?.(start.lineNumber, start.column);
		binding.onOutsideChange((offset) => {
			if (!undoing) return;
			const at = model.getPositionAt(offset);
			editor.setPosition(at);
			editor.revealPositionInCenterIfOutsideViewport(at);
		});
		binding.watchComposition(editor, undo, () => {
			setSettled((count) => count + 1);
			tellSelection(true);
		});
		const markAt = (position: monaco.IPosition) => {
			const at = model.getOffsetAt(position);
			const hits = latest.current.marks.filter((mark) => mark.from <= at && at <= mark.to);
			return hits.sort((a, b) => a.to - a.from - (b.to - b.from))[0];
		};
		const moved = () => {
			for (const listener of viewportListeners.current) listener();
		};
		const subscriptions = [
			editor.onKeyDown((event) => {
				if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
				const back = event.keyCode === monaco.KeyCode.KeyZ && !event.shiftKey;
				const again = (event.keyCode === monaco.KeyCode.KeyZ && event.shiftKey) || (event.keyCode === monaco.KeyCode.KeyY && event.ctrlKey);
				if (!back && !again) return;
				event.preventDefault();
				event.stopPropagation();
				// The input method has the key while it composes; undo must not see a text that is half written.
				if (latest.current.readOnly || binding.composition === "running") return;
				binding.settle();
				undoing = true;
				try {
					if (back) undo.undo();
					else undo.redo();
				} finally {
					undoing = false;
				}
			}),
			editor.onDidChangeCursorSelection(({ selection, reason, source }) => {
				if (binding.composition !== "none") return;
				const byOwner =
					source !== "model" &&
					reason !== monaco.editor.CursorChangeReason.ContentFlush &&
					reason !== monaco.editor.CursorChangeReason.RecoverFromMarkers;
				// Find names its match before it selects it.
				if (byOwner)
					found =
						source === "api" &&
						monaco.Range.equalsRange(
							editor.getContribution<FindController>("editor.contrib.findController")?.getState().currentMatch,
							selection,
						);
				tellSelection(byOwner);
			}),
			// Monaco recycles the line DOM. Use its source hit test for hover
			// just as for click, leaving activation to the click itself.
			editor.onMouseMove(({ target, event }) => {
				const { clientX, clientY } = event.browserEvent;
				pointer = { clientX, clientY };
				if (binding.composition !== "none" || event.leftButton || target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT) return;
				const hit = markAt(target.position);
				if (hit) host.current?.dispatchEvent(new CustomEvent("document-mark-hover", { bubbles: true, detail: hit.kind + ":" + hit.id }));
			}),
			editor.onMouseLeave(() => {
				pointer = undefined;
			}),
			editor.onMouseUp(({ target }) => {
				const selection = editor.getSelection();
				if (
					binding.composition !== "none" ||
					target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT ||
					(selection && !selection.isEmpty())
				)
					return;
				const hit = markAt(target.position);
				if (hit) latest.current.onMark(hit.kind, hit.id);
			}),
			...(notesHost.current
				? [moveWithLines(editor, notesHost.current), editor.onDidScrollChange(moved)]
				: [
						editor.onDidScrollChange(() => {
							moved();
							if (latest.current.notes !== "none") latest.current.onScroll?.();
						}),
					]),
			editor.onDidLayoutChange(() => {
				moved();
				latest.current.onScroll?.();
			}),
			// Lines that wrap or fold differently move the ones below them.
			editor.onDidContentSizeChange(() => {
				moved();
				if (notesHost.current || latest.current.notes === "none") latest.current.onScroll?.();
			}),
			...(suggests ? [registerKeys(monaco, model, () => latest.current.complete?.() ?? { labels: [], citations: [] })] : []),
		];
		const onFocus = ({ target }: FocusEvent) => {
			if (found || !(target as Element).closest(".find-widget")) return;
			found = true;
			if (binding.composition === "none" && !editor.getSelection()?.isEmpty()) tellSelection(true);
		};
		const element = host.current!;
		element.addEventListener("focusin", onFocus);
		return () => {
			element.removeEventListener("focusin", onFocus);
			for (const subscription of subscriptions) subscription.dispose();
			binding.dispose();
			editor.dispose();
			model.dispose();
			editorRef.current = null;
			bindingRef.current = null;
			decorations.current = null;
		};
	}, [language, session, text, undo]);

	useEffect(() => {
		// A rename preserves the text and editor identity, including its caret.
		editorRef.current?.updateOptions({ ariaLabel: label, readOnly, domReadOnly: readOnly });
	}, [label, readOnly]);

	useEffect(() => {
		void settled;
		const model = editorRef.current?.getModel();
		// Places are offsets of the document, which the editor does not show while an input method composes.
		if (!model || bindingRef.current?.composition !== "none") return;
		const range = (from: number, to: number) => monaco.Range.fromPositions(model.getPositionAt(from), model.getPositionAt(to));
		decorations.current?.set([
			...marks.map((mark) => ({
				range: range(mark.from, mark.to),
				options: { inlineClassName: `doc-mark-${mark.kind}${mark.active ? " doc-mark-active" : ""}`, stickiness: 1 as const },
			})),
			...problems.map((problem) => ({
				range: range(problem.from, Math.max(problem.to, problem.from + 1)),
				options: {
					inlineClassName: `doc-problem-${problem.severity}`,
					hoverMessage: { value: problem.message, isTrusted: false },
					stickiness: 1 as const,
				},
			})),
		]);
	}, [marks, problems, settled]);

	// What others wrote during a composition moves the lines only now, and may leave the text as tall as before.
	useEffect(() => {
		if (settled <= 0) return;
		for (const listener of viewportListeners.current) listener();
		if (notesHost.current) latest.current.onScroll?.();
	}, [settled]);

	useImperativeHandle(ref, () => {
		const ready = () => {
			const editor = editorRef.current;
			const model = editor?.getModel();
			return editor && model ? { editor, model } : null;
		};
		return {
			reveal(from, to, focus = true) {
				const now = ready();
				if (!now) return;
				const range = monaco.Range.fromPositions(now.model.getPositionAt(from), now.model.getPositionAt(to));
				now.editor.setSelection(range, "reveal");
				now.editor.revealRangeInCenterIfOutsideViewport(range);
				if (focus) now.editor.focus();
			},
			rectOf(from, to) {
				const now = ready();
				const box = host.current?.getBoundingClientRect();
				if (!now || !box) return null;
				const [a, b] = [now.model.getPositionAt(from), now.model.getPositionAt(to)];
				const [start, end] = [now.editor.getScrolledVisiblePosition(a), now.editor.getScrolledVisiblePosition(b)];
				if (!start || !end) return null;
				const top = Math.max(0, start.top);
				const bottom = Math.min(box.height, end.top + end.height);
				if (bottom <= top) return null;
				const oneLine = start.top === end.top;
				const left = oneLine ? start.left : now.editor.getLayoutInfo().contentLeft;
				const width = oneLine ? end.left - start.left : now.editor.getLayoutInfo().contentWidth;
				return new DOMRect(box.left + left, box.top + top, Math.max(width, 2), bottom - top);
			},
			lineAt(offset) {
				const now = ready();
				const box = host.current?.getBoundingClientRect();
				// Places are offsets of the document, which the editor does not show while an input method composes.
				if (!now || !box || bindingRef.current?.composition !== "none") return null;
				const at = now.model.getPositionAt(offset);
				const { contentLeft, contentWidth } = now.editor.getLayoutInfo();
				const top = now.editor.getTopForPosition(at.lineNumber, at.column) - now.editor.getScrollTop();
				return new DOMRect(box.left + contentLeft, box.top + top, contentWidth, now.editor.getLineHeightForPosition(at));
			},
			contentTop(offset) {
				const now = ready();
				if (!now || bindingRef.current?.composition !== "none") return null;
				const at = now.model.getPositionAt(offset);
				return now.editor.getTopForPosition(at.lineNumber, at.column);
			},
			scrollTo(from, to) {
				const now = ready();
				if (!now) return;
				const range = monaco.Range.fromPositions(now.model.getPositionAt(from), now.model.getPositionAt(to));
				now.editor.revealRangeInCenterIfOutsideViewport(range, monaco.editor.ScrollType.Immediate);
			},
			get notesHost() {
				return notesHost.current;
			},
			watchViewport(listener) {
				viewportListeners.current.add(listener);
				return () => void viewportListeners.current.delete(listener);
			},
			focus: () => editorRef.current?.focus(),
		};
	}, []);

	const lines = <div ref={host} className="h-full min-h-0 w-full min-w-0 overflow-hidden" data-source-editor="" />;
	if (!notes || notes === "none") return lines;
	return (
		<div className="relative flex h-full min-h-0 w-full min-w-0">
			<div className="min-h-0 min-w-0 flex-1 overflow-hidden">{lines}</div>
			<div
				className={cn(
					"w-12 shrink-0 overflow-clip",
					notes === "overlay" ? "pointer-events-none absolute inset-y-0 right-0 z-10 [&_button]:pointer-events-auto" : "relative",
					notes === "hidden" && "hidden",
				)}
				data-source-notes=""
			>
				<div ref={notesHost} className="absolute inset-x-0 top-0" />
			</div>
		</div>
	);
}

/**
 * Keeps `host` as tall as the text and moves it with the lines, so that what stands in it needs no new place on a scroll.
 * Its strip cannot scroll by itself: the wheel over it, and a control in it that takes the focus out of view, scroll the text.
 */
function moveWithLines(editor: monaco.editor.IStandaloneCodeEditor, host: HTMLElement): monaco.IDisposable {
	const strip = host.parentElement!;
	const height = () => {
		host.style.height = `${editor.getContentHeight()}px`;
	};
	const move = () => {
		host.style.transform = `translateY(${-editor.getScrollTop()}px)`;
		// What floats at a place follows scroll events, and a transform sends none.
		strip.dispatchEvent(new Event("scroll"));
	};
	const scrollBy = (by: number) => editor.setScrollTop(editor.getScrollTop() + by);
	const onWheel = (event: WheelEvent) => scrollBy(event.deltaY);
	const onFocus = ({ target }: FocusEvent) => {
		const [at, box] = [(target as Element).getBoundingClientRect(), strip.getBoundingClientRect()];
		// The list of all comments takes the focus as well, and is as tall as the text.
		if (at.height > box.height) return;
		if (at.top < box.top) scrollBy(at.top - box.top);
		else if (at.bottom > box.bottom) scrollBy(at.bottom - box.bottom);
	};
	height();
	move();
	strip.addEventListener("wheel", onWheel, { passive: true });
	strip.addEventListener("focusin", onFocus);
	const subscriptions = [editor.onDidContentSizeChange(height), editor.onDidScrollChange(move)];
	return {
		dispose() {
			for (const subscription of subscriptions) subscription.dispose();
			strip.removeEventListener("wheel", onWheel);
			strip.removeEventListener("focusin", onFocus);
		},
	};
}
