/** The Markdown itself in Monaco, on the same text as the rich view. Loaded with the first look at the source. */
import { createTextAnchor, diffText, formatDocumentLink, outerChange, resolveAnchorRange, sourceOf, writeSource } from "@pika/docs-text";
import type { DocAnchor } from "@pika/documents";
import { useEffect, useLayoutEffect, useRef } from "react";
import type * as Y from "yjs";
import { useAppliedTheme } from "../../../lib/theme";
import { MONO_FONT_FAMILY } from "../../../nodes/fonts";
import { monaco, themeName } from "../../../nodes/monaco/setup";
import type { ModeProps } from "../../mode";
import { type Delta, mapOffset, mapRange, writeHeld } from "./binding";
import { isImage, uploadImages } from "./images";
import { canLinkAt, holdWikilink, linkAt, typedLink, writeResolved } from "./links";
import { undoOf, undoStep, viewStore } from "./state";
import { WikilinkMenu } from "./WikilinkMenu";

export default function SourceView({ session, shell }: ModeProps) {
	const place = useRef<HTMLDivElement>(null);
	const live = useRef<{ editor: monaco.editor.IStandaloneCodeEditor; mark: () => void; settle: () => void } | undefined>(undefined);
	const shellRef = useRef(shell);
	shellRef.current = shell;
	const theme = useAppliedTheme();
	useEffect(() => monaco.editor.setTheme(themeName(theme)), [theme]);

	useEffect(() => {
		if (!place.current) return;
		const { doc } = session;
		const text = sourceOf(doc);
		const model = monaco.editor.createModel(text.toString(), "markdown");
		model.setEOL(0 as monaco.editor.EndOfLineSequence);
		const editor = monaco.editor.create(place.current, {
			model,
			automaticLayout: true,
			readOnly: shellRef.current.readOnly,
			fontFamily: MONO_FONT_FAMILY,
			fontSize: 13,
			lineHeight: 21,
			wordWrap: "on",
			minimap: { enabled: false },
			lineNumbersMinChars: 4,
			scrollBeyondLastLine: true,
			renderLineHighlight: "none",
			padding: { top: 20, bottom: 20 },
			contextmenu: false,
			quickSuggestions: false,
			wordBasedSuggestions: "off",
			occurrencesHighlight: "off",
			unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
			ariaLabel: "Markdown source",
		});

		// What an input method composes is held back, and edits from elsewhere wait, as in the rich view.
		let applying = false;
		let writing = false;
		/** The edits of others since a composition began from the text `base`. Undefined when there is none. */
		let held: Delta[] | undefined;
		let base = "";
		/** What was selected then, at every cursor. */
		let selected: { from: number; to: number; backwards: boolean }[] = [];
		let ending: ReturnType<typeof setTimeout> | undefined;
		const bring = () => {
			const change = outerChange(model.getValue(), text.toString());
			if (change.from === change.to && change.insert === "") return undefined;
			applying = true;
			const range = monaco.Range.fromPositions(model.getPositionAt(change.from), model.getPositionAt(change.to));
			model.applyEdits([{ range, text: change.insert }]);
			applying = false;
			return change;
		};
		const write = (run: () => void) => {
			writing = true;
			try {
				doc.transact(run, session.localOrigin);
			} catch (error) {
				shellRef.current.notify(error instanceof Error ? error.message : String(error), "error");
			} finally {
				writing = false;
			}
		};
		const observe = (event: Y.YTextEvent) => {
			if (writing) return;
			if (held) return void held.push(event.delta);
			const change = bring();
			if (change && event.transaction.origin === undo) editor.setPosition(model.getPositionAt(change.from + change.insert.length));
		};
		text.observe(observe);
		/** Writes a composition as the editor shows it. The edits of others are not shown yet. */
		const commit = () => {
			clearTimeout(ending);
			ending = undefined;
			if (!held) return undefined;
			const waited = held;
			held = undefined;
			const value = model.getValue();
			let caret = model.getOffsetAt(editor.getPosition() ?? { lineNumber: 1, column: 1 });
			if (value === base) caret = waited.reduce((at, delta) => mapOffset(at, delta, 1), caret);
			else {
				undo.stopCapturing();
				write(() => {
					caret = writeHeld(doc, base, { from: 0, to: base.length, insert: value }, waited, caret);
				});
				undo.stopCapturing();
			}
			return { waited, caret };
		};
		/** Whether the composition has no result: all that it did is to remove what was selected. */
		const isCancelled = () => {
			let [rest, at] = ["", 0];
			for (const { from, to } of [...selected].sort((a, b) => a.from - b.from)) {
				rest += base.slice(at, from);
				at = to;
			}
			return model.getValue() === rest + base.slice(at);
		};
		/** Shows the document again, with what was selected selected. Nothing is written. */
		const restore = (waited: readonly Delta[]) => {
			clearTimeout(ending);
			ending = undefined;
			bring();
			editor.setSelections(
				selected.map(({ backwards, ...range }) => {
					const { from, to } = mapRange(range, waited);
					const [start, end] = [model.getPositionAt(from), model.getPositionAt(to)];
					return monaco.Selection.fromPositions(backwards ? end : start, backwards ? start : end);
				}),
			);
			held = undefined;
			editor.render(true);
			mark();
			select();
		};
		const settle = () => {
			if (held && isCancelled()) return restore(held);
			const done = commit();
			if (!done) return;
			bring();
			if (done.waited.length > 0) {
				editor.setPosition(model.getPositionAt(done.caret));
				// Monaco tells the browser of a new text only when it draws; a composition that begins earlier would go wrong.
				editor.render(true);
			}
			mark();
			select();
			readLink(false);
		};
		const begin = () => {
			if (held && isCancelled()) {
				// It goes on in the place of the one that was cancelled, and replaces the same text.
				clearTimeout(ending);
				ending = undefined;
				return;
			}
			commit();
			base = model.getValue();
			selected = (editor.getSelections() ?? []).map((each) => ({
				from: model.getOffsetAt(each.getStartPosition()),
				to: model.getOffsetAt(each.getEndPosition()),
				backwards: each.getDirection() === monaco.SelectionDirection.RTL,
			}));
			// The browser already composes at a place in the text on the screen, so what others wrote goes on waiting.
			let at = 0;
			const delta: Delta = diffText(base, text.toString()).flatMap(({ from, to, insert }) => {
				const steps = [{ retain: from - at }, { delete: to - from }, { insert }];
				at = to;
				return steps;
			});
			held = delta.length > 0 ? [delta] : [];
		};
		const end = () => {
			// The last change can come after the event.
			if (held) ending ??= setTimeout(settle);
		};
		window.addEventListener("pagehide", settle);

		const anchorRange = (anchor: DocAnchor) => {
			// Places are those of the document, which the editor does not show while an input method composes.
			const range = held ? null : resolveAnchorRange(doc, anchor);
			return range && monaco.Range.fromPositions(model.getPositionAt(range.from), model.getPositionAt(range.to));
		};
		const rectOf = (anchor: DocAnchor): DOMRect | null => {
			const range = anchorRange(anchor);
			const frame = editor.getDomNode()?.getBoundingClientRect();
			const start = range && editor.getScrolledVisiblePosition(range.getStartPosition());
			const end = range && editor.getScrolledVisiblePosition(range.getEndPosition());
			if (!range || !frame || !start || !end) return null;
			const oneLine = start.top === end.top;
			const left = oneLine ? start.left : editor.getLayoutInfo().contentLeft;
			const right = oneLine ? end.left : frame.width - 24;
			return new DOMRect(frame.left + left, frame.top + start.top, Math.max(2, right - left), end.top + end.height - start.top);
		};
		const marks = editor.createDecorationsCollection();
		const owners = new Map<string, { kind: "thread" | "change"; id: string }>();
		const mark = () => {
			if (held) return;
			const { threads, changes } = shellRef.current;
			const items = [
				...changes.map((item) => ({ ...item, kind: "change" as const })),
				...threads.map((item) => ({ ...item, kind: "thread" as const })),
			].flatMap((item) => {
				const range = anchorRange(item.anchor);
				return range ? [{ ...item, range }] : [];
			});
			const ids = marks.set(
				items.map(({ range, kind, active }) => ({
					range,
					options: { className: `doc-mark doc-mark-${kind}${active ? " doc-mark-active" : ""}` },
				})),
			);
			owners.clear();
			for (const [index, { kind, id }] of items.entries()) owners.set(ids[index], { kind, id });
		};
		const markAt = (position: monaco.Position) =>
			model
				.getDecorationsInRange(monaco.Range.fromPositions(position))
				.map((item) => owners.get(item.id))
				.findLast((owner) => owner !== undefined);

		const store = viewStore(session);
		const undo = undoOf(session);
		const select = () => {
			if (held) return;
			const selection = editor.getSelection();
			if (!selection || selection.isEmpty() || model.getValueLength() !== text.length) return shellRef.current.setSelection(null);
			const [from, to] = [model.getOffsetAt(selection.getStartPosition()), model.getOffsetAt(selection.getEndPosition())];
			const anchor = createTextAnchor(doc, from, to);
			shellRef.current.setSelection({ anchor, quote: anchor.quote, label: anchor.label, rect: () => rectOf(anchor) });
		};
		const rectAt = (offset: number): DOMRect => {
			const frame = editor.getDomNode()!.getBoundingClientRect();
			const at = editor.getScrolledVisiblePosition(model.getPositionAt(offset));
			return new DOMRect(frame.left + (at?.left ?? 0), frame.top + (at?.top ?? 0), 0, at?.height ?? 0);
		};
		/** The `[[` before the caret, and what is typed behind it. */
		const typedLinkAt = () => {
			const at = editor.getSelection()?.isEmpty() ? editor.getPosition() : null;
			const query = at ? typedLink(model.getLineContent(at.lineNumber).slice(0, at.column - 1)) : undefined;
			if (!at || query === undefined) return undefined;
			const to = model.getOffsetAt(at);
			return { from: to - query.length - 2, to, query };
		};
		/** `[[` opens the menu of documents, as in the rich view. */
		let typed = false;
		/** How many of the last brackets typed the editor closed by itself: both, one, or none. Those go with what was typed. */
		let closing = 0;
		let closed = 0;
		const readLink = (isTyped: boolean) => {
			// It stays while an input method composes a title, and follows once that is written.
			if (held) return;
			const { link: open } = store.getState();
			const { links, readOnly } = shellRef.current;
			const now = links && !readOnly ? typedLinkAt() : undefined;
			if (!now) return open && store.setState({ link: undefined });
			if (!open && (!isTyped || now.query !== "" || !canLinkAt(model.getValue(), now.from, now.to))) return;
			if (!open) closed = Math.min(closing, 2);
			const put = (write: (query: string) => string) => {
				// Unfinished letters of an input method are at rest without the focus.
				if (held && document.activeElement instanceof HTMLElement) document.activeElement.blur();
				settle();
				// Others can have written since the menu was drawn.
				const place = typedLinkAt();
				if (place) {
					const source = model.getValue();
					let end = place.to;
					while (end < place.to + closed && source[end] === "]") end += 1;
					const range = monaco.Range.fromPositions(model.getPositionAt(place.from), model.getPositionAt(end));
					editor.pushUndoStop();
					editor.executeEdits("link", [{ range, text: write(place.query) }], ([done]) => [
						monaco.Selection.fromPositions(done!.range.getEndPosition()),
					]);
				}
				editor.focus();
			};
			store.setState({
				link: {
					query: now.query,
					keys: editor.getDomNode()!,
					rect: () => rectAt(typedLinkAt()?.from ?? now.from),
					insert: (target) => put(() => formatDocumentLink(target)),
					// As it was typed: in a table the bar may be escaped.
					insertTitle: () => put((query) => `[[${query.trim()}]]`),
				},
			});
		};
		/** With ⌘ or Ctrl, as for every link in an editor of code; the plain click puts the caret there. */
		const pressSource = (position: monaco.Position): boolean => {
			const { links } = shellRef.current;
			const source = model.getValue();
			const link = links && !held ? linkAt(source, model.getOffsetAt(position)) : undefined;
			if (!links || !link) return false;
			if (link.kind === "resolved") links.open(link.targetDocId);
			else {
				const find = holdWikilink(doc, link.from);
				links.follow(link.targetTitle, rectAt(link.from), (found) => {
					if (model.isDisposed() || shellRef.current.readOnly) return;
					settle();
					const at = find();
					if (at) writeResolved(session, at, found);
				});
			}
			return true;
		};
		const subscriptions = [
			model.onDidChangeContent(({ changes: [change] }) => {
				if (applying) return;
				typed = true;
				if (change?.text === "[]") closing += 1;
				else if (change?.text !== "[") closing = 0;
			}),
			// It comes after the change that moved the caret.
			editor.onDidChangeCursorPosition(() => {
				if (!typed) closing = 0;
				readLink(typed);
				typed = false;
			}),
			model.onDidChangeContent((event) => {
				if (applying || held) return;
				// Offsets of one event all refer to the text before it; from the end, none moves another.
				for (const { rangeOffset, rangeLength, text: insert } of [...event.changes].sort((a, b) => b.rangeOffset - a.rangeOffset)) {
					write(() => writeSource(doc, rangeOffset, rangeOffset + rangeLength, insert.replace(/\r\n?/g, "\n")));
				}
				if (model.getValueLength() !== text.length) bring();
			}),
			editor.onDidCompositionStart(begin),
			editor.onDidCompositionEnd(end),
			editor.onDidBlurEditorText(end),
			editor.onKeyDown((event) => {
				if (event.browserEvent.isComposing || event.keyCode === monaco.KeyCode.KEY_IN_COMPOSITION) return;
				const mod = event.metaKey || event.ctrlKey;
				const step =
					mod && event.keyCode === monaco.KeyCode.KeyZ
						? event.shiftKey
							? "redo"
							: "undo"
						: mod && event.keyCode === monaco.KeyCode.KeyY
							? "redo"
							: undefined;
				if (!step) return;
				event.preventDefault();
				event.stopPropagation();
				undoStep(session, step);
			}),
			editor.onDidChangeCursorSelection(select),
			editor.onMouseUp(({ target, event }) => {
				const isFollowing = event.leftButton && (event.metaKey || event.ctrlKey || shellRef.current.readOnly);
				if (isFollowing && target.position && editor.getSelection()?.isEmpty() && pressSource(target.position)) return;
				const hit = target.position && editor.getSelection()?.isEmpty() ? markAt(target.position) : undefined;
				if (hit?.kind === "thread") shellRef.current.activateThread(hit.id);
				else if (hit) shellRef.current.activateChange(hit.id);
			}),
			editor.onDidScrollChange(() => {
				const line = editor.getVisibleRanges()[0]?.startLineNumber ?? 1;
				const frame = editor.getDomNode()?.getBoundingClientRect();
				const read = frame && editor.getTargetAtClientPoint(frame.left + editor.getLayoutInfo().contentLeft + 4, frame.top + 72)?.position;
				const top = model.getOffsetAt({ lineNumber: line, column: 1 });
				store.setState({ top, reading: read ? model.getOffsetAt(read) : top });
				shellRef.current.layoutChanged();
			}),
		];
		const addImages = async (files: File[]) => {
			const images = await uploadImages(session, shellRef.current, files);
			const selection = editor.getSelection();
			if (images.length === 0 || !selection || model.isDisposed()) return;
			editor.executeEdits("image", [
				{ range: selection, text: images.map(({ src, alt }) => `![${alt.replace(/[[\]\\]/g, "\\$&")}](${src})`).join("\n") },
			]);
		};
		const onPaste = (event: ClipboardEvent) => {
			const files = [...(event.clipboardData?.files ?? [])].filter(isImage);
			if (files.length === 0 || event.clipboardData?.getData("text/plain").trim() || shellRef.current.readOnly) return;
			event.preventDefault();
			event.stopPropagation();
			void addImages(files);
		};
		const frame = place.current;
		frame.addEventListener("paste", onPaste, true);

		const show = (range: monaco.Range, focus = true) => {
			editor.setSelection(range);
			editor.revealRangeInCenterIfOutsideViewport(range, 1 as monaco.editor.ScrollType);
			if (focus) editor.focus();
		};
		const goTo = (offset: number) => {
			settle();
			const at = model.getPositionAt(offset);
			editor.setPosition(at);
			editor.setScrollTop(editor.getTopForPosition(at.lineNumber, at.column) - 48, 1 as monaco.editor.ScrollType);
			editor.focus();
		};
		const finish = () => {
			if (held && ending === undefined) return false;
			settle();
			return true;
		};
		store.setState({ goTo, finish });
		const unbind = shellRef.current.bind({
			reveal(anchor, focus = true) {
				settle();
				const range = anchorRange(anchor);
				if (range) show(range, focus);
				return range !== null;
			},
			rectOf,
			focus: () => editor.focus(),
		});
		live.current = { editor, mark, settle };
		mark();
		return () => {
			unbind();
			settle();
			window.removeEventListener("pagehide", settle);
			live.current = undefined;
			shellRef.current.setSelection(null);
			text.unobserve(observe);
			frame.removeEventListener("paste", onPaste, true);
			for (const subscription of subscriptions) subscription.dispose();
			if (store.getState().goTo === goTo) store.setState({ goTo: undefined, finish: undefined, link: undefined });
			editor.dispose();
			model.dispose();
		};
	}, [session]);

	// Leaving the document closes the session before the effects of its views are cleaned up, but after the layout effects.
	useLayoutEffect(() => () => void (session && live.current?.settle()), [session]);
	const { threads, changes, readOnly } = shell;
	useEffect(() => {
		live.current?.editor.updateOptions({ readOnly });
	}, [readOnly]);
	useEffect(() => {
		void threads;
		void changes;
		live.current?.mark();
	}, [threads, changes]);
	return (
		<>
			<div ref={place} className="doc-source min-h-0 min-w-0 flex-1" data-text-view="source" />
			<WikilinkMenu session={session} shell={shell} />
		</>
	);
}
