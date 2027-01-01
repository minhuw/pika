/** The rich view: ProseMirror on the Markdown source. */
import { createTextAnchor, parseDocumentHref, resolveAnchorRange, sourceOf } from "@pika/docs-text";
import { insertDocumentLink, insertWikilink, RichDocument, resolveWikilink, schema, toMarkdown } from "@pika/docs-text/rich";
import type { DocAnchor } from "@pika/documents";
import { dropCursor } from "prosemirror-dropcursor";
import { gapCursor } from "prosemirror-gapcursor";
import { keymap } from "prosemirror-keymap";
import { type Node as RichNode, Slice } from "prosemirror-model";
import { EditorState, NodeSelection, Plugin, TextSelection, type Transaction } from "prosemirror-state";
import { isInTable, tableEditing } from "prosemirror-tables";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import { type MouseEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { finishFields } from "../../../lib/useField";
import type { ModeProps } from "../../mode";
import { FROM_SOURCE, RichBinding } from "./binding";
import { changeDecorations, type InlineChange, inlineProposals, planChanges } from "./changes";
import { atClosedEnd, baseKeymap, enterInTable, KEYS, linkAround } from "./commands";
import { cursorsKey, cursorsPlugin, readCursors, writeCursor } from "./cursors";
import { besideOldWords, codePlugin, drawnWords, type MarkRange, marksKey, marksPlugin } from "./decorations";
import { insertImages, isImage, pickImages, storeDataImages } from "./images";
import { holdWikilink, pressLink, shownWords, typedLink } from "./links";
import { nodeViews } from "./nodeViews";
import { BlockHandle, BlockMenu, caretAnchor, LinkField, SlashMenu } from "./Overlays";
import { cleanHtml } from "./paste";
import { markdownRules } from "./rules";
import { type LinkQuery, type SlashQuery, undoOf, undoStep, viewStore } from "./state";
import { TableControl } from "./TableControl";
import { WikilinkMenu } from "./WikilinkMenu";

export function RichView({ session, shell }: ModeProps) {
	const place = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const notes = useRef<HTMLDivElement>(null);
	const [hasNotes, setHasNotes] = useState(false);
	const changePlaces = useRef(new Map<string, { inline: boolean; look?: string; order: number }>());
	/** Old words that the owner opened. */
	const opened = useRef(new Set<string>());
	const live = useRef<
		{ view: EditorView; binding: RichBinding; rangeOf: (anchor: DocAnchor) => { from: number; to: number } | null } | undefined
	>(undefined);
	const shellRef = useRef(shell);
	shellRef.current = shell;

	useEffect(() => {
		if (!place.current) return;
		const store = viewStore(session);
		const { doc } = session;
		const binding = new RichBinding(session, (error) => {
			console.error("pika: an edit could not be stored", error);
			shellRef.current.notify(error instanceof Error ? error.message : String(error), "error");
		});
		// The history holds only what is written after it was made, so it has to be there before the first edit.
		undoOf(session);
		const canLink = () => shellRef.current.links !== undefined && !shellRef.current.readOnly;
		const places = {
			toSource: (pos: number) => binding.toSource(pos, -1),
			toPos: (offset: number) => binding.rich.toPos(offset, -1),
			composing: () => binding.composing,
			atEnd: () => binding.inSpare,
		};
		const addFiles = (files: readonly File[], pos?: number) => {
			binding.settle();
			void insertImages(view, session, shellRef.current, files, places, pos);
		};
		const run = (step: "undo" | "redo") => () => {
			undoStep(session, step);
			return true;
		};
		/** Opens what the wikilink means, and writes it as a link by id where that can be edited. */
		const follow = (pos: number, node: RichNode) => {
			const find = holdWikilink(doc, binding.toSource(pos, 1));
			// The press has selected it. Nothing may float there beside the titles to choose from.
			if (view.state.selection instanceof NodeSelection)
				view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + node.nodeSize)));
			shellRef.current.links?.follow(node.attrs.target, rectOfNode(view, pos), (found) => {
				if (view.isDestroyed || shellRef.current.readOnly) return;
				binding.settle();
				const held = find();
				const tr = held && binding.current ? resolveWikilink(view.state.tr, binding.rich.toPos(held.at, 1), found) : undefined;
				if (tr) view.dispatch(tr);
			});
		};
		/** For the keyboard: the link that is selected, or that the caret is in. */
		const openLink = (state: EditorState): boolean => {
			const { links } = shellRef.current;
			const { selection } = state;
			if (!links) return false;
			if (selection instanceof NodeSelection && selection.node.type === schema.nodes.wikilink) {
				follow(selection.from, selection.node);
				return true;
			}
			const document = parseDocumentHref(linkAround(state)?.href ?? "");
			if (document) links.open(document.id);
			return document !== null;
		};
		const pressOnLink = (shown: EditorView, event: globalThis.MouseEvent) => {
			binding.settle();
			return pressLink(shown, event, shellRef.current.links, follow);
		};
		const writeOnBelow = (state: EditorState) =>
			atClosedEnd(state) && (state.selection instanceof NodeSelection || view.endOfTextblock("down")) && binding.writeOn();
		const writeOnAfterTable = (state: EditorState) => isInTable(state) && atClosedEnd(state) && binding.writeOn();
		const view: EditorView = new EditorView(place.current, {
			state: EditorState.create({
				doc: binding.rich.doc,
				plugins: [
					markdownRules(),
					keymap({ "Mod-z": run("undo"), "Mod-Shift-z": run("redo"), "Mod-y": run("redo") }),
					keymap({
						"Mod-k": () => {
							store.setState({ linkOpen: true });
							return true;
						},
						// With something selected, the shell has taken it for the bar at the selection.
						"Alt-F10": (state) => {
							store.setState(
								isInTable(state) ? { tableMenu: true } : { blockMenu: caretAnchor(view, state.selection.head).getBoundingClientRect() },
							);
							return true;
						},
					}),
					keymap({ "Mod-Enter": openLink }),
					keymap({ ArrowDown: writeOnBelow, Enter: writeOnAfterTable }),
					keymap({ Enter: enterInTable }),
					keymap(KEYS),
					keymap(baseKeymap),
					dropCursor({ color: "var(--color-accent)", width: 2 }),
					gapCursor(),
					tableEditing(),
					codePlugin(),
					focusPlugin(),
					cursorsPlugin(),
					marksPlugin((kind, id) => {
						if (kind === "thread") return shellRef.current.activateThread(id);
						shellRef.current.activateChange(id);
					}),
					besideOldWords(),
					new Plugin({
						props: {
							attributes: { class: "doc-prose", role: "textbox", "aria-multiline": "true", "aria-label": "Document text" },
							transformPastedHTML(html, from) {
								// What was copied here already fits.
								if (html.includes("data-pm-slice") || from.state.selection.$from.parent.type.spec.code) return html;
								const { html: clean, lost } = cleanHtml(html);
								if (lost.length > 0) shellRef.current.notify(`Not kept from the paste: ${lost.join("; ")}.`, "info");
								return clean;
							},
							clipboardTextParser(text) {
								const { content } = RichDocument.parse(text.replace(/\r\n?/g, "\n")).doc;
								return Slice.maxOpen(content);
							},
							clipboardTextSerializer(slice) {
								const { content } = slice;
								if (content.childCount === 1 && content.firstChild?.type.spec.code) return content.firstChild.textContent;
								const node = content.firstChild?.isInline ? schema.nodes.paragraph.create(null, content) : undefined;
								const whole = schema.nodes.doc.createAndFill(null, node ?? content);
								return whole ? toMarkdown(whole).trimEnd() : content.textBetween(0, content.size, "\n\n", " ");
							},
							handlePaste(_view, event) {
								const files = [...(event.clipboardData?.files ?? [])].filter(isImage);
								// Word and browsers add a picture of the text to copied text.
								if (files.length === 0 || event.clipboardData?.getData("text/plain").trim()) {
									if (event.clipboardData?.getData("text/html").includes("data:image/")) {
										setTimeout(
											() =>
												void storeDataImages(view, session, shellRef.current).catch((error: unknown) =>
													shellRef.current.notify(`A pasted image was not stored: ${String(error)}`, "error"),
												),
										);
									}
									return false;
								}
								addFiles(files);
								return true;
							},
							handleDrop(_view, event) {
								const files = [...(event.dataTransfer?.files ?? [])].filter(isImage);
								if (files.length === 0) return false;
								event.preventDefault();
								addFiles(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
								return true;
							},
							handleDOMEvents: { click: pressOnLink, auxclick: pressOnLink },
							handleClick(_view, _pos, event) {
								const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
								const href = link?.getAttribute("href") ?? "";
								if (!link || !(event.metaKey || event.ctrlKey || shellRef.current.readOnly) || !/^(?:https?|mailto):/i.test(href))
									return false;
								window.open(href, "_blank", "noopener,noreferrer");
								return true;
							},
						},
					}),
				],
			}),
			nodeViews: nodeViews(session),
			editable: () => !shellRef.current.readOnly || binding.occupied,
			dispatchTransaction(tr) {
				const { selection } = view.state;
				binding.dispatch(view, tr);
				// What was selected is being replaced: nothing floats beside the input method. `onSettled` reports it again.
				if (binding.composing) return shellRef.current.setSelection(null);
				const { slash, link } = store.getState();
				store.setState({ editorState: view.state, slash: slashAfter(tr, view, slash), link: linkAfter(tr, view, link, canLink()) });
				if (!view.state.selection.eq(selection) || (tr.docChanged && !tr.getMeta(FROM_SOURCE))) select();
			},
		});

		const rangeOf = (anchor: DocAnchor): { from: number; to: number } | null => {
			const range = resolveAnchorRange(doc, anchor);
			if (!range || !binding.current) return null;
			const from = binding.rich.toPos(range.from, 1);
			const to = binding.rich.toPos(range.to, -1);
			if (to > from) return { from, to };
			// Inside something shown as a whole, such as a formula or a piece of HTML.
			const $at = view.state.doc.resolve(from);
			const node = $at.nodeAfter ?? $at.nodeBefore;
			if (node && !node.isText) return $at.nodeAfter ? { from, to: from + node.nodeSize } : { from: from - node.nodeSize, to: from };
			return $at.depth > 0 ? { from: $at.before(), to: $at.after() } : null;
		};
		const rectOf = (anchor: DocAnchor): DOMRect | null => {
			const range = rangeOf(anchor);
			return range && rectOfRange(view, range);
		};
		let pressed = false;
		const press = (event: globalThis.MouseEvent) => {
			pressed = event.button === 0;
		};
		const release = () => {
			if (!pressed) return;
			pressed = false;
			// The editor reads the last move of the pointer first.
			setTimeout(() => !view.isDestroyed && select());
		};
		const select = () => {
			const { selection } = view.state;
			if (binding.current) writeCursor(session, places.toSource(selection.anchor), places.toSource(selection.head));
			// Nothing floats in the way of a pointer that is still selecting.
			if (selection.empty || pressed) return shellRef.current.setSelection(null);
			if (!binding.current) return;
			const from = binding.toSource(selection.from, 1);
			const to = binding.toSource(selection.to, -1);
			if (to <= from) return shellRef.current.setSelection(null);
			const anchor = createTextAnchor(doc, from, to);
			const words = view.state.doc.textBetween(selection.from, selection.to, "\n", shownWords);
			const quote = words.trim() ? words : anchor.quote;
			shellRef.current.setSelection({ anchor, quote, label: anchor.label, rect: () => rectOf(anchor) });
		};
		const goTo = (offset: number) => {
			binding.settle();
			const pos = binding.rich.toPos(offset, 1);
			view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))));
			view.focus();
			const top = view.coordsAtPos(pos).top;
			const box = scroller.current;
			if (box) box.scrollTo({ top: box.scrollTop + top - box.getBoundingClientRect().top - 48 });
		};

		view.dom.addEventListener("mousedown", press, true);
		window.addEventListener("mouseup", release, true);
		window.addEventListener("dragend", release, true);
		const detach = binding.attach(view);
		live.current = { view, binding, rangeOf };
		store.setState({
			editor: view,
			editorState: view.state,
			goTo,
			addImage: () => pickImages((files) => addFiles(files)),
			finish: () => binding.finish(),
		});
		const showCursors = () => {
			if (!binding.current) return;
			const cursors = readCursors(session).map((cursor) => ({
				...cursor,
				start: binding.rich.toPos(cursor.start, -1),
				end: binding.rich.toPos(cursor.end, -1),
			}));
			view.dispatch(view.state.tr.setMeta(cursorsKey, cursors));
		};
		session.awareness.on("change", showCursors);
		binding.onSettled = () => {
			// It became read-only during the composition.
			if (shellRef.current.readOnly) view.setProps({});
			store.setState({
				editorState: view.state,
				slash: slashAfter(view.state.tr.setSelection(view.state.selection), view, store.getState().slash),
				link: linkAfter(view.state.tr.setSelection(view.state.selection), view, store.getState().link, canLink()),
			});
			select();
			showCursors();
		};
		const unbind = shellRef.current.bind({
			reveal(anchor, focus = true) {
				binding.settle();
				const range = rangeOf(anchor);
				if (!range) return false;
				const { doc: shown, tr } = view.state;
				const node = shown.nodeAt(range.from);
				const whole = node && !node.isText && range.from + node.nodeSize === range.to && NodeSelection.isSelectable(node);
				view.dispatch(
					tr.setSelection(
						whole ? NodeSelection.create(shown, range.from) : TextSelection.between(shown.resolve(range.from), shown.resolve(range.to)),
					),
				);
				if (focus) view.focus();
				const rect = rectOfRange(view, range);
				const box = scroller.current;
				if (rect && box) {
					const frame = box.getBoundingClientRect();
					if (rect.top < frame.top + 24 || rect.bottom > frame.bottom - 24) box.scrollTop += rect.top - frame.top - frame.height / 3;
				}
				return true;
			},
			rectOf,
			focus: () => view.focus(),
			...(notes.current ? { notesHost: notes.current } : {}),
			wordsHost: view.dom,
			changePlaces: () => changePlaces.current,
			deletedChangeRect(id) {
				const place = changePlaces.current.get(id);
				if (!place || place.inline || place.order === Number.MAX_VALUE || binding.composing) return null;
				const top = topOf(view, binding.rich.toPos(place.order, 1));
				return top === undefined ? null : new DOMRect(0, top, 0, 22);
			},
			revealChange(id) {
				binding.settle();
				const found = changePlaces.current.get(id);
				if (!found || !found.inline) return false;
				const top = topOf(view, binding.rich.toPos(found.order, 1));
				const box = scroller.current;
				if (box && top !== undefined) {
					const frame = box.getBoundingClientRect();
					if (top < frame.top + 24 || top > frame.bottom - 72) box.scrollTop += top - frame.top - frame.height / 3;
				}
				return true;
			},
		});
		return () => {
			unbind();
			window.removeEventListener("mouseup", release, true);
			window.removeEventListener("dragend", release, true);
			shellRef.current.setSelection(null);
			detach();
			session.awareness.off("change", showCursors);
			session.awareness.setLocalStateField("cursor", null);
			live.current = undefined;
			if (store.getState().editor === view)
				store.setState({
					editor: undefined,
					editorState: undefined,
					goTo: undefined,
					addImage: undefined,
					slash: undefined,
					link: undefined,
					linkOpen: false,
					blockMenu: undefined,
					tableMenu: false,
					finish: undefined,
				});
			view.destroy();
		};
	}, [session]);

	// Leaving the document closes the session before the effects of its views are cleaned up, but after the layout effects.
	useLayoutEffect(
		() => () => {
			finishFields(session);
			live.current?.binding.settle();
		},
		[session],
	);
	/** Whether the pointer is in the empty space under the text. */
	const isBelow = ({ target, clientY }: MouseEvent<HTMLDivElement>) => {
		const dom = live.current?.view.dom;
		const last = dom?.lastElementChild;
		// The text itself or a box around it, not a note beside it.
		return (
			dom !== undefined &&
			last !== null &&
			last !== undefined &&
			(target as Node).contains(dom) &&
			clientY > last.getBoundingClientRect().bottom
		);
	};
	const pressedBelow = useRef(false);

	const { threads, pending: applied, readOnly } = shell;
	const groups = shell.review?.groups;
	const pending = useMemo<readonly InlineChange[]>(
		() => (groups?.length ? [...applied, ...inlineProposals(groups)] : applied),
		[applied, groups],
	);
	useEffect(() => {
		// Asks `editable` again, which lets a composition end first.
		live.current?.view.setProps({});
	}, [readOnly]);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const mark = () => {
			timer = undefined;
			const now = live.current;
			if (!now) return;
			if (now.binding.composing) return later();
			const { view, rangeOf } = now;
			const comments = threads.flatMap(({ id, anchor, active, waiting = false }): MarkRange[] => {
				const range = rangeOf(anchor);
				return range ? [{ id, active, waiting, ...range }] : [];
			});
			const plan = planChanges(view.state.doc, pending, rangeOf, (piece) => drawnWords(view.state, piece));
			const next = plan.filter((block) => block.kind !== "gone");
			const locations = new Map<string, { inline: boolean; look?: string; order: number }>();
			for (const block of plan) {
				const inline = block.kind !== "gone";
				for (const change of block.changes) {
					const first = block.marks.find((mark) => mark.id === change.id)?.from ?? block.olds.find((old) => old.id === change.id)?.at;
					const order = now.binding.toSource(first ?? block.units[0]?.from ?? block.end, 1);
					const previous = locations.get(change.id);
					if (!previous || (inline && !previous.inline))
						locations.set(change.id, { inline, order, ...(change.look && { look: change.look }) });
				}
			}
			// A missing key means this change is still waiting for the next plan.
			for (const { id } of pending) {
				if (!locations.has(id)) locations.set(id, { inline: false, order: Number.MAX_VALUE });
			}
			if (
				changePlaces.current.size !== locations.size ||
				[...locations].some(([id, at]) => {
					const was = changePlaces.current.get(id);
					return was?.inline !== at.inline || was.order !== at.order || was.look !== at.look;
				})
			) {
				changePlaces.current = locations;
				shellRef.current.layoutChanged();
			}
			const host = {
				opened: opened.current,
				onHistory: () => shellRef.current.showHistory(),
				onProposed: () => shellRef.current.review?.show(),
				onPress(id: string, pos: number | undefined) {
					if (pos !== undefined) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))));
					view.focus();
					shellRef.current.activateChange(id);
				},
			};
			const changes = changeDecorations(view.state.doc, next, host);
			view.dispatch(view.state.tr.setMeta(marksKey, { threads: comments, changes }));
			setHasNotes(comments.length > 0);
		};
		const later = () => {
			if (pending.length > 20) {
				clearTimeout(timer);
				timer = undefined;
			}
			timer ??= setTimeout(mark, 150);
		};
		mark();
		const text = sourceOf(session.doc);
		text.observe(later);
		return () => {
			clearTimeout(timer);
			text.unobserve(later);
		};
	}, [session, threads, pending, groups]);

	return (
		<div
			ref={scroller}
			className="relative min-h-0 min-w-0 flex-1 overflow-y-auto scroll-stable"
			data-text-view="rich"
			onMouseDown={(event) => {
				pressedBelow.current = isBelow(event);
			}}
			onClick={(event) => {
				// Not after a drag that selected text.
				const now = live.current;
				if (now && pressedBelow.current && isBelow(event) && now.binding.writeOn()) now.view.focus();
			}}
			onScroll={() => {
				const now = live.current;
				const box = scroller.current?.getBoundingClientRect();
				if (!now || !box || now.binding.composing) return;
				const at = now.view.posAtCoords({ left: box.left + box.width / 2, top: box.top + 72 });
				if (at) viewStore(session).setState({ reading: now.binding.toSource(at.pos, 1) });
			}}
		>
			<div className="doc-view">
				<div className="doc-page" data-notes={(shell.notesVisible ?? hasNotes) ? "" : undefined}>
					<div ref={place} />
					<div ref={notes} className="doc-notes" />
				</div>
			</div>

			<BlockHandle session={session} scroller={scroller} />
			<BlockMenu session={session} />
			{!shell.readOnly && <TableControl session={session} scroller={scroller} />}
			<SlashMenu session={session} shell={shell} onImage={() => viewStore(session).getState().addImage?.()} />
			<WikilinkMenu session={session} shell={shell} />
			<LinkField session={session} shell={shell} />
		</div>
	);
}

/** "/" typed at the start of a word opens the menu; it follows the word and closes when the caret leaves it. */
function slashAfter(tr: Transaction, view: EditorView, open: SlashQuery | undefined): SlashQuery | undefined {
	if (tr.getMeta(FROM_SOURCE) || !(tr.docChanged || tr.selectionSet)) return open;
	const { $from, empty } = view.state.selection;
	if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code || $from.parent.type.spec.tableRole) return undefined;
	const match = /(?:^|\s)\/([\p{L}\d]*)$/u.exec($from.parent.textBetween(0, $from.parentOffset, undefined, " "));
	if (!match || (!open && match[1] !== "") || (!open && !tr.docChanged)) return undefined;
	return { from: $from.pos - match[1].length - 1, to: $from.pos, query: match[1] };
}

/** The `[[` before the caret, and what is typed behind it. */
function typedLinkAt({ selection }: EditorState): { from: number; query: string } | undefined {
	const { $from, empty } = selection;
	if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code || schema.marks.code.isInSet($from.marks())) return undefined;
	const query = typedLink($from.parent.textBetween(0, $from.parentOffset, undefined, "\n"));
	return query === undefined ? undefined : { from: $from.pos - query.length - 2, query };
}

/** `[[` opens the menu of documents, which follows what is typed behind it and closes when the caret leaves that. */
function linkAfter(tr: Transaction, view: EditorView, open: LinkQuery | undefined, canLink: boolean): LinkQuery | undefined {
	if (!tr.docChanged && !tr.selectionSet) return open;
	const typed = canLink ? typedLinkAt(view.state) : undefined;
	// Only letters typed here open it. An open one also follows its brackets when others write.
	if (!typed || (!open && (typed.query !== "" || !tr.docChanged || tr.getMeta(FROM_SOURCE)))) return undefined;
	const put = (insert: (tr: Transaction, from: number, to: number) => Transaction | undefined) => {
		// Unfinished letters of an input method are at rest without the focus.
		if (view.composing) view.dom.blur();
		// Others can have written since the menu was drawn.
		const now = typedLinkAt(view.state);
		const { head } = view.state.selection;
		const next = now && insert(view.state.tr, now.from, head);
		if (next) view.dispatch(next.setSelection(TextSelection.near(next.doc.resolve(next.mapping.map(head)))).scrollIntoView());
		view.focus();
	};
	return {
		query: typed.query,
		keys: view.dom,
		rect: () => caretAnchor(view, typedLinkAt(view.state)?.from ?? view.state.selection.head).getBoundingClientRect(),
		insert: (target) => put((tr, start, end) => insertDocumentLink(tr, start, end, target)),
		insertTitle: (link) => put((tr, start, end) => insertWikilink(tr, start, end, link)),
	};
}

/** Marks the code block the caret is in: a formula or diagram shows its source only then. */
function focusPlugin(): Plugin {
	return new Plugin({
		props: {
			decorations(state) {
				const { $from } = state.selection;
				if (!$from.parent.type.spec.code) return null;
				return DecorationSet.create(state.doc, [Decoration.node($from.before(), $from.after(), { class: "doc-focus" })]);
			},
		},
	});
}

/** Where the block behind a position begins on the screen; behind the last one, where that ends. */
function topOf(view: EditorView, pos: number): number | undefined {
	const $pos = view.state.doc.resolve(Math.min(pos, view.state.doc.content.size));
	const at = $pos.parent.isTextblock ? $pos.before() : $pos.pos;
	const { nodeAfter, nodeBefore } = view.state.doc.resolve(at);
	const dom = nodeAfter ? view.nodeDOM(at) : nodeBefore && view.nodeDOM(at - nodeBefore.nodeSize);
	if (!(dom instanceof Element)) return undefined;
	const rect = dom.getBoundingClientRect();
	return nodeAfter ? rect.top : rect.bottom;
}

const rectOfNode = (view: EditorView, pos: number): DOMRect => {
	const dom = view.nodeDOM(pos);
	return dom instanceof Element ? dom.getBoundingClientRect() : caretAnchor(view, pos).getBoundingClientRect();
};

function rectOfRange(view: EditorView, { from, to }: { from: number; to: number }): DOMRect | null {
	const node = view.nodeDOM(from);
	const whole = view.state.doc.nodeAt(from);
	if (node instanceof Element && whole && !whole.isText && from + whole.nodeSize === to) return node.getBoundingClientRect();
	const range = document.createRange();
	const start = view.domAtPos(from, 1);
	const end = view.domAtPos(to, -1);
	range.setStart(start.node, start.offset);
	range.setEnd(end.node, end.offset);
	const rect = range.getBoundingClientRect();
	return rect.width === 0 && rect.height === 0 ? null : rect;
}
