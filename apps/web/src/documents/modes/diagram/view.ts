import {
	attrsAt,
	type Box,
	bounds,
	commonAttrs,
	findMaths,
	formatParagraphs,
	formatRuns,
	insertRich,
	isEmptyRich,
	ordersBetween,
	type ParaAttrs,
	type Point,
	plainText,
	type RichText,
	type RunAttrs,
	readRich,
	richFromPlain,
	setField,
	sliceRich,
	unionBounds,
} from "@pika/docs-canvas";
import { type Guide, rangeEnd, rangeStart, type TextRange, type TextSession, type TextState } from "@pika/docs-canvas/editor";
import {
	addPage,
	applyBoxes,
	arrangePage,
	type Bend,
	contentOf,
	courseOf,
	type Diagram,
	type DiagramElement,
	DiagramReader,
	deleteElements,
	dissolve,
	type EdgeElement,
	type EdgeEnd,
	elsOf,
	extentOf,
	type Flow,
	findElement,
	findPage,
	type GroupElement,
	groupElements,
	growLabels,
	hintsOf,
	insertEdge,
	insertNode,
	labelGrowth,
	layoutLabel,
	layoutNode,
	moveElements,
	type NodeElement,
	outermost,
	type Page,
	pagesOf,
	pinEnds,
	placeLabels,
	readElement,
	type ShapeKind,
	setBox,
	setParent,
	settle,
	sizeFor,
	themeById,
	touchedLines,
	withInside,
} from "@pika/docs-diagram";
import { anchorsOf, type DocumentSession } from "@pika/documents";
import * as Y from "yjs";
import { createStore, type StoreApi } from "zustand/vanilla";
import { type Changed, changedPaths, changedPlace, NOWHERE, type Place, type Step } from "../../canvas/changedPlace";
import { alongPoints, freeSpot } from "../../canvas/freeSpot";
import { nearestPage } from "../../canvas/nearestPage";
import { type Clip, copyPart, pastePart } from "./clip";

/** What a drag does to an element, before it is written. */
export interface Change {
	box?: Box & { rot: number };
	p1?: Point;
	p2?: Point;
	from?: EdgeEnd | null;
	to?: EdgeEnd | null;
	bends?: Point[];
	labelAt?: number;
	labelOff?: number;
}
export interface Viewport {
	/** Where the origin of the page is in the canvas, in pixels. */
	x: number;
	y: number;
	k: number;
}
export interface ViewState {
	/** Null until the content of the document has arrived. */
	diagram: Diagram | null;
	pageId: string | null;
	selected: string[];
	editing: { id: string } | null;
	/** The same width limit applies throughout an edit, including composition previews. */
	editWidth?: number | undefined;
	startRange: TextRange | "all";
	text: TextState | null;
	preview: Map<string, Change> | null;
	guides: Guide[];
	/** Container that would take what is dragged. */
	target: string | null;
	port: Viewport;
	grid: boolean;
	/** Look that a click gives to other shapes. */
	/** The next drag on the canvas draws a line. */
	drawing: boolean;
	/** A line that is being drawn. */
	draft: { from: EdgeEnd | null; to: EdgeEnd | null; p1: Point; p2: Point } | null;
	/** Light colours also in the dark theme, as on paper. */
	paper: boolean;
	painter: { node?: Record<string, unknown>; edge?: Record<string, unknown> } | null;
	assets: Readonly<Record<string, string | null>>;
	canUndo: boolean;
	canRedo: boolean;
}

const CLIP_TYPE = "application/x-pika-diagram";
const TEXT_TYPE = "application/x-pika-slides-text";
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml"];
export const GRID = 10;
/** Height at the top of the canvas that the format bar covers. */
const BAR = 48;
const NODE_LOOK = ["fill", "stroke", "strokeWidth", "dash", "opacity", "font", "fontSize", "color", "bold", "italic", "align", "vAlign"];
const EDGE_LOOK = ["stroke", "strokeWidth", "dash", "route", "startHead", "endHead", "font", "fontSize", "color", "bold", "italic"];

/** Origin of a change that undo does not know. */
const UNTRACKED = "pika-diagram-untracked";
/** The ids of the elements that a step of undo changed. "" stands for anything else, such as a page or the theme. */
const TOUCHED = "touched";

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The state of one open diagram, shared by the strip, the canvas, and the toolbar, and every command of the owner. */
export class DiagramView {
	readonly session: DocumentSession;
	readonly store: StoreApi<ViewState>;
	readonly undo: Y.UndoManager;
	textSession: TextSession | null = null;
	standby: HTMLElement | null = null;
	clicked: TextRange | null = null;
	/** What takes the keyboard on the canvas. Set by the canvas. */
	keyboard: () => HTMLElement | null = () => null;
	focus = (): void => this.keyboard()?.focus({ preventScroll: true });
	/** Size of the canvas in pixels. Set with `resize`. */
	size = { w: 0, h: 0 };
	/** Whether the view is where `fit` put it, and nobody has moved or zoomed it since. */
	#fitted = false;
	/** Whether the owner has done nothing yet on the page since it was opened. Until then it stays fitted, also when its content comes later. */
	#untouched = true;
	#pastes = 0;
	/** A text that was just made and is still edited for the first time, with the line to it. */
	#fresh: ReadonlySet<string> | null = null;
	#before: Place | null = null;
	/** The pages before the last change of the diagram. */
	#was: readonly Page[] = [];

	constructor(session: DocumentSession) {
		this.session = session;
		this.store = createStore<ViewState>(() => ({
			diagram: null,
			pageId: null,
			selected: [],
			editing: null,
			startRange: "all",
			text: null,
			preview: null,
			guides: [],
			target: null,
			port: { x: 0, y: 0, k: 1 },
			grid: true,
			drawing: false,
			draft: null,
			paper: false,
			painter: null,
			assets: {},
			canUndo: false,
			canRedo: false,
		}));
		this.undo = new Y.UndoManager([contentOf(session.doc), anchorsOf(session.doc)] as Y.AbstractType<unknown>[], {
			trackedOrigins: new Set([session.localOrigin]),
			captureTimeout: 500,
		});
		const note = ({ stackItem, changedParentTypes }: Step) => {
			const before = (stackItem.meta.get(TOUCHED) as Set<string> | undefined) ?? [];
			stackItem.meta.set(TOUCHED, new Set([...before, ...touchedBy(changedParentTypes, this.content())]));
		};
		this.undo.on("stack-item-updated", note);
		this.undo.on("stack-item-added", (step: Step) => {
			note(step);
			const { stackItem } = step;
			const { pageId, selected } = this.get();
			// What undo leaves for redo belongs to the place of the step, wherever the owner is by now.
			const place: Place = this.undo.currStackItem?.meta.get("place") ?? this.#before ?? { sheet: pageId, selected };
			if (!stackItem.meta.has("place")) stackItem.meta.set("place", place);
			this.#steps();
		});
		this.undo.on("stack-item-popped", (step: Step) => {
			const fresh = this.#fresh;
			if (fresh && step.type === "undo" && ![...fresh].some((id) => this.element(id))) {
				this.#fresh = null;
				// Undo took the new text away. Without a word that was written and undone before, redo has nothing to bring back.
				if (this.undo.redoStack.filter((step) => isOnly(step, fresh)).length === 1) this.#forget(fresh);
			}
			this.#showStep(changedPaths(step.changedParentTypes, this.content()), step.stackItem.meta.get("place") as Place, this.#was);
			this.#steps();
		});
		this.undo.on("stack-cleared", () => this.#steps());
		if (!this.#start()) {
			const wait = () => {
				if (this.#start()) session.doc.off("afterTransaction", wait);
			};
			session.doc.on("afterTransaction", wait);
		}
	}

	/** Shows what a step of undo or redo changed. A text that is open stays open when the step was in it, or in no element. */
	#showStep(paths: string[][], place: Place, was: readonly Page[]): void {
		// To leave a text would end the composition, and write it.
		if (this.textSession?.composing) return;
		const { diagram, pageId, editing } = this.get();
		const change = changedPlace(paths, place, was, diagram?.pages ?? [], pageId);
		if (!change) return;
		const { sheet, elements, selected } = change;
		if (editing && sheet === pageId && (elements.length === 0 || elements.includes(editing.id))) return;
		if (this.#fresh) this.endEditing();
		// Not `endEditing`: a text that the steps emptied has its words in one of the next, and removing it would drop redo.
		else this.set({ editing: null, text: null });
		this.open(sheet);
		// It is fitted now, and then stays as it is during the next steps.
		this.#untouched = false;
		if (elements.length === 0) return;
		this.set({ selected });
		// Of what the step took away, the place where it was.
		const shown = this.elements();
		const gone = was.find((page) => page.id === sheet)?.elements.filter((el) => elements.includes(el.id)) ?? [];
		const boxes = (elements.some((id) => this.element(id)) ? shown : gone).map((el) => this.#inkBox(el));
		if (this.size.w === 0 || boxes.length === 0 || boxes.some((box) => this.#seen(box))) return;
		this.#fitted = false;
		this.reveal(boxes[0]!);
	}
	/** For the undo of a decision, which the server makes: call it before the next change. In a comparison, the document is another one. */
	readChange = ({ changedParentTypes, doc }: Y.Transaction): Changed => ({
		paths: changedPaths(changedParentTypes, contentOf(doc)),
		was: this.#was,
	});
	/** Of what `readChange` gave. */
	showChange = (changes: readonly Changed[]): void =>
		this.#showStep(
			changes.flatMap(({ paths }) => paths),
			NOWHERE,
			(changes[0]?.was ?? []) as readonly Page[],
		);
	#inkBox(el: DiagramElement): Box {
		return el.type === "group" ? el : extentOf({ ...this.page()!, elements: [el] }, this.get().diagram!.theme);
	}
	/** Whether at least half of a box is in view, or as much of it as fills half of the view. */
	#seen(box: Box): boolean {
		const { port } = this.get();
		const half = (at: number, length: number, from: number, to: number): boolean =>
			Math.min(at + length, to) - Math.max(at, from) >= Math.min(length, to - from) / 2;
		return half(port.x + box.x * port.k, box.w * port.k, 0, this.size.w) && half(port.y + box.y * port.k, box.h * port.k, BAR, this.size.h);
	}

	#start(): boolean {
		if (!contentOf(this.session.doc).has("pages")) return false;
		const reader = new DiagramReader(this.session.doc);
		const update = (): void => {
			const text = this.textSession;
			// The browser drops what an input method commits once its field has left the page: a deletion by others is shown after that.
			if (text?.composing && text.gone) return text.field.addEventListener("compositionend", update, { once: true });
			this.#update(reader.diagram);
		};
		reader.subscribe(update);
		update();
		return true;
	}

	#steps(): void {
		this.set({ canUndo: this.undo.undoStack.length > 0, canRedo: this.undo.redoStack.length > 0 });
	}
	/** Takes the steps out of the history that changed nothing but these elements. */
	#forget(ids: ReadonlySet<string>): void {
		this.undo.undoStack = this.undo.undoStack.filter((step) => !isOnly(step, ids));
		this.undo.redoStack = this.undo.redoStack.filter((step) => !isOnly(step, ids));
		this.undo.stopCapturing();
		this.#steps();
	}

	get = (): ViewState => this.store.getState();
	set = (patch: Partial<ViewState>): void => this.store.setState(patch);

	#update(diagram: Diagram): void {
		const before = this.get();
		this.#was = before.diagram?.pages ?? [];
		// Undo leaves a view alone in which its change can be seen.
		if (this.undo.undoing || this.undo.redoing) this.#untouched = false;
		const patch: Partial<ViewState> = { diagram };
		let page = diagram.pages.find((entry) => entry.id === before.pageId);
		if (!page) {
			const id = before.diagram && before.pageId ? nearestPage(before.diagram.pages, before.pageId, diagram.pages) : diagram.pages[0]?.id;
			page = diagram.pages.find((entry) => entry.id === id);
			Object.assign(patch, { pageId: page?.id ?? null, selected: [], editing: null, text: null, preview: null });
		} else {
			const ids = new Set(page.elements.map((el) => el.id));
			if (before.selected.some((id) => !ids.has(id))) patch.selected = before.selected.filter((id) => ids.has(id));
			if (before.editing && !ids.has(before.editing.id)) Object.assign(patch, { editing: null, text: null });
		}
		this.set(patch);
		// The view was that of the page that is gone.
		if (before.pageId && page && page.id !== before.pageId) this.fit();
		if (this.#untouched && page) {
			const old = before.diagram?.pages.find((entry) => entry.id === page.id);
			if (page.elements.length > 0 && (!old || old.elements.length === 0 || !this.#inPlace())) this.fit();
		}
		for (const entry of diagram.pages)
			for (const el of entry.elements) if (el.type === "node" && el.asset !== null) this.#loadAsset(el.asset);
	}

	#loadAsset(id: string): void {
		if (id in this.get().assets) return;
		this.set({ assets: { ...this.get().assets, [id]: null } });
		this.session.assets.url(id).then(
			(url) => this.set({ assets: { ...this.get().assets, [id]: url } }),
			(error: unknown) => {
				// The figure shows a dashed frame in its place. The next change of the document tries again.
				console.error(`pika: image ${id} did not load`, error);
				const { [id]: _failed, ...rest } = this.get().assets;
				this.set({ assets: rest });
			},
		);
	}

	// What is there. A component passes the state it was drawn with, or React Compiler keeps the first answer. -------

	page(state = this.get()): Page | undefined {
		return state.diagram?.pages.find((entry) => entry.id === state.pageId);
	}
	elements(state = this.get()): DiagramElement[] {
		return this.page(state)?.elements.filter((el) => state.selected.includes(el.id)) ?? [];
	}
	element(id: string): DiagramElement | undefined {
		return this.page()?.elements.find((el) => el.id === id);
	}
	content = () => contentOf(this.session.doc);
	#el(id: string) {
		return findElement(this.content(), id).el;
	}

	/** Runs a command as one step of undo. `join` lets it continue the step before, such as repeated arrow keys. */
	run<T>(edit: () => T, join = false): T {
		if (!join) this.undo.stopCapturing();
		const { pageId, selected } = this.get();
		this.#before = { sheet: pageId, selected };
		this.#untouched = false;
		try {
			return this.session.doc.transact(edit, this.session.localOrigin);
		} finally {
			this.#before = null;
			if (!join) this.undo.stopCapturing();
		}
	}

	// Pages and selection ----------------------------------------------------------------------------------------

	open(pageId: string): void {
		if (pageId === this.get().pageId) return;
		this.endEditing();
		this.set({ pageId, selected: [], editing: null, text: null, preview: null, guides: [], target: null });
		this.fit();
		this.#untouched = true;
	}
	addPage(): void {
		this.endEditing();
		const { diagram, pageId } = this.get();
		this.open(this.run(() => addPage(this.content(), { name: `Page ${diagram!.pages.length + 1}`, after: pageId ?? undefined })));
	}
	renamePage(id: string, name: string): void {
		this.run(() => setField(findPage(this.content(), id), "name", name));
	}
	deletePage(id: string): void {
		if (pagesOf(this.content()).size > 1) this.run(() => pagesOf(this.content()).delete(id));
	}
	select(selected: string[]): void {
		if (selected.length > 0) this.#untouched = false;
		this.endEditing();
		this.set({ selected });
	}
	edit({ id }: { id: string }, startRange: TextRange | "all"): void {
		const el = this.element(id);
		if (!el || el.type === "group") return;
		this.clicked = null;
		const { editing } = this.get();
		if (editing?.id === id && this.textSession) {
			// The field is there already and keeps its session.
			const { length } = this.textSession.state.text;
			if (!this.textSession.composing) this.textSession.select(startRange === "all" ? { anchor: 0, head: length } : startRange);
			return;
		}
		this.endEditing();
		this.set({ selected: [id], editing: { id }, editWidth: el.type === "node" ? el.w : undefined, startRange, text: null });
	}
	endEditing(): void {
		const { editing, text } = this.get();
		if (!editing) return;
		const fresh = this.#fresh;
		this.#fresh = null;
		this.set({ editing: null, text: null });
		// A text without words cannot be seen or found again. Words that are still composed are written when the field goes.
		const el = this.element(editing.id);
		if (el?.type === "node" && el.shape === "text" && plainText(el.text).trim() === "" && !text?.text.trim()) {
			const remove = () => deleteElements(this.content(), this.get().pageId!, [el.id]);
			if (fresh?.has(el.id)) {
				// It was never there, as far as undo is concerned.
				this.session.doc.transact(remove, UNTRACKED);
				this.#forget(fresh);
			} else this.run(remove, true);
		}
	}

	// The part of the page that is seen --------------------------------------------------------------------------

	/** The canvas has another size: a column or the strip opened beside it. What was fitted stays in view, and a view that the owner chose stays as it is. */
	resize(size: { w: number; h: number }): void {
		// Without a size it is only hidden.
		if (size.w === 0 || (size.w === this.size.w && size.h === this.size.h)) return;
		const first = this.size.w === 0;
		this.size = size;
		if (first || (this.#fitted && !this.#inPlace())) this.fit();
	}
	/** Whether the whole figure is in view and as large as it can be. Then it does not move, though it may not be in the middle. */
	#inPlace(): boolean {
		const seen = this.#whole();
		if (!seen) return true;
		const { box, k } = seen;
		const { port } = this.get();
		const [left, top] = [port.x + box.x * port.k, port.y + box.y * port.k];
		const inside =
			left >= -0.5 && top >= BAR - 0.5 && left + box.w * port.k <= this.size.w + 0.5 && top + box.h * port.k <= this.size.h + 0.5;
		return inside && Math.abs(port.k - k) < 0.0005;
	}
	pan(dx: number, dy: number): void {
		this.#fitted = this.#untouched = false;
		const { port } = this.get();
		this.set({ port: { ...port, x: port.x + dx, y: port.y + dy } });
	}
	/** Zooms, and keeps what is at `at` (pixels in the canvas) in its place. */
	zoom(k: number, at: Point = { x: this.size.w / 2, y: this.size.h / 2 }): void {
		const { port } = this.get();
		this.#fitted = this.#untouched = false;
		const next = Math.max(0.1, Math.min(8, k));
		const f = next / port.k;
		this.set({ port: { k: next, x: at.x - (at.x - port.x) * f, y: at.y - (at.y - port.y) * f } });
	}
	/** Shows the whole figure, never larger than it is. */
	fit(): void {
		const seen = this.#whole();
		if (!seen) return;
		const { box, k } = seen;
		this.#fitted = true;
		this.set({ port: { k, x: (this.size.w - box.w * k) / 2 - box.x * k, y: BAR + (this.size.h - BAR - box.h * k) / 2 - box.y * k } });
	}
	/** `fit` for a press of its button: a figure that is all in view at that scale already does not move. */
	showAll(): void {
		if (this.#inPlace()) this.#fitted = true;
		else this.fit();
	}
	/** The box of the whole figure, and the scale at which it fits. */
	#whole(): { box: Box; k: number } | null {
		const state = this.get();
		const page = this.page(state);
		if (!page || this.size.w === 0) return null;
		const box = page.elements.length === 0 ? { x: -200, y: -120, w: 400, h: 240 } : extentOf(page, state.diagram!.theme, 32);
		return { box, k: Math.max(0.1, Math.min(1, this.size.w / box.w, (this.size.h - BAR) / box.h)) };
	}
	/** Moves the view just as far as needed to see a box of the page. */
	reveal(box: Box): void {
		const { port } = this.get();
		// A fitted figure is all in view, and nearer to the edge than this.
		const edge = this.#fitted ? 0 : 48;
		const by = (from: number, length: number, room: number): number =>
			from < edge ? edge - from : from + length > room - edge ? Math.max(edge - from, room - edge - from - length) : 0;
		const [dx, dy] = [by(port.x + box.x * port.k, box.w * port.k, this.size.w), by(port.y + box.y * port.k, box.h * port.k, this.size.h)];
		if (dx !== 0 || dy !== 0) this.pan(dx, dy);
	}
	#middle(): Point {
		const { port } = this.get();
		return { x: (this.size.w / 2 - port.x) / port.k, y: (this.size.h / 2 - port.y) / port.k };
	}

	// Making things ----------------------------------------------------------------------------------------------

	/** The free place in view that is nearest to its middle, or else one right beside the view. A shape may lie in a container, a new container goes beside everything. */
	#free(size: { w: number; h: number }, container: boolean): Point | null {
		const { port, diagram } = this.get();
		const edge = 16;
		const area = {
			x: (edge - port.x) / port.k,
			y: (BAR + edge - port.y) / port.k,
			w: (this.size.w - 2 * edge) / port.k,
			// The zoom control is at the bottom.
			h: (this.size.h - 2 * BAR - edge) / port.k,
		};
		const taken: Box[] = [];
		const frames: Box[] = [];
		for (const el of this.page()!.elements) {
			if (el.type === "edge") {
				taken.push(...alongPoints(courseOf(el)));
				const label = layoutLabel(el, diagram!.theme);
				if (label) taken.push(label.box);
			} else if (el.type === "node") {
				const box = bounds(el);
				if (!el.container || container) taken.push(box);
				else {
					frames.push(box);
					// Its title.
					taken.push({ ...box, h: Math.min(box.h, 24) });
				}
			}
		}
		const beside = {
			x: area.x - size.w - 32,
			y: area.y - size.h - 32,
			w: area.w + 2 * (size.w + 32),
			h: area.h + 2 * (size.h + 32),
		};
		return freeSpot(size, area, taken, frames) ?? freeSpot(size, beside, taken, frames);
	}
	#snap = (value: number): number => (this.get().grid ? Math.round(value / GRID) * GRID : Math.round(value));

	/** Adds a shape with its middle at `at`, or in the middle of the view, a little aside from others there. */
	insertShape(shape: ShapeKind, at?: Point, more: Record<string, unknown> = {}): string {
		this.endEditing();
		const { pageId } = this.get();
		const size: { w: number; h: number } = more.container
			? { w: 320, h: 200 }
			: ({
					actor: { w: 60, h: 88 },
					icon: { w: 40, h: 40 },
					text: { w: 120, h: 28 },
					bracket: { w: 120, h: 80 },
					cylinder: { w: 120, h: 80 },
				}[shape as string] ?? {
					w: 120,
					h: 60,
				});
		const { w, h } = { ...size, ...(more.size as object | undefined) };
		let middle = at ?? this.#middle();
		const nodes = this.page()!.elements.filter((el) => el.type === "node");
		const free = at ? null : this.#free({ w, h }, more.container === true);
		if (free) middle = { x: free.x + w / 2, y: free.y + h / 2 };
		while (!at && !free && nodes.some((el) => Math.abs(el.x + el.w / 2 - middle.x) < 12 && Math.abs(el.y + el.h / 2 - middle.y) < 12))
			middle = { x: middle.x + 20, y: middle.y + 20 };
		const box = { x: this.#snap(middle.x - w / 2), y: this.#snap(middle.y - h / 2), w, h };
		const parent = this.containerAt(middle, new Set());
		const { size: _size, ...look } = more;
		const id = this.run(() => insertNode(this.content(), pageId!, { shape, ...look, ...box, pinned: true, ...(parent ? { parent } : {}) }));
		this.select([id]);
		if (free) {
			// It can be beside what is in view.
			this.#fitted = false;
			this.reveal(box);
		}
		return id;
	}
	insertText(text?: string, at?: Point): void {
		const id = this.insertShape("text", at, text === undefined ? {} : { text: richFromPlain(text) });
		if (text === undefined) {
			this.edit({ id }, "all");
			this.#fresh = new Set([id]);
		} else this.fitText([id]);
	}
	async insertImage(file: Blob, at?: Point): Promise<void> {
		if (!IMAGE_TYPES.includes(file.type))
			throw new Error(`"${file.type || "This file"}" is not an image type a figure can show. Use PNG, JPEG, GIF, WebP, AVIF or SVG.`);
		const url = URL.createObjectURL(file);
		let size: { w: number; h: number };
		try {
			const image = new Image();
			image.src = url;
			await image.decode();
			size = { w: image.naturalWidth || 320, h: image.naturalHeight || 200 };
		} catch {
			throw new Error("The image cannot be read. The file may be damaged.");
		} finally {
			URL.revokeObjectURL(url);
		}
		const { pageId } = this.get();
		const { id: asset } = await this.session.assets.upload(new Uint8Array(await file.arrayBuffer()), file.type);
		if (this.get().pageId !== pageId) throw new Error("The page was left before the image arrived. Insert it again.");
		const k = Math.min(1, 400 / size.w, 300 / size.h);
		this.insertShape("image", at, { asset, size: { w: Math.round(size.w * k), h: Math.round(size.h * k) } });
	}
	/** Connects two ends. An end that is null lies at the given point. */
	connect(from: EdgeEnd | null, to: EdgeEnd | null, p1: Point, p2: Point): string {
		const { pageId } = this.get();
		const id = this.run(() => {
			const made = insertEdge(this.content(), pageId!, { from, to, p1: [p1.x, p1.y], p2: [p2.x, p2.y] });
			pinEnds(this.content(), pageId!, [made]);
			return made;
		});
		this.select([id]);
		return id;
	}
	/** Draws a line from a shape to an empty place, and puts a shape of the same kind there. */
	extend(from: NodeElement, at: Point): void {
		const { pageId } = this.get();
		const box = { x: this.#snap(at.x - from.w / 2), y: this.#snap(at.y - from.h / 2), w: from.w, h: from.h };
		const parent = this.containerAt(at, new Set());
		const look = Object.fromEntries(
			[...NODE_LOOK, "icon", "asset"].flatMap((key) => (this.#el(from.id).has(key) ? [[key, this.#el(from.id).get(key)]] : [])),
		);
		const [id, line] = this.run(() => {
			const made = insertNode(this.content(), pageId!, {
				...look,
				shape: from.container ? "rect" : from.shape,
				...box,
				pinned: true,
				...(parent ? { parent } : {}),
			});
			const line = insertEdge(this.content(), pageId!, { from: { el: from.id, port: null }, to: { el: made, port: null } });
			pinEnds(this.content(), pageId!, [line]);
			return [made, line] as const;
		});
		this.edit({ id }, "all");
		// Any other shape can be seen without words, and stays.
		if (from.shape === "text" && !from.container) this.#fresh = new Set([id, line]);
	}

	/** The innermost container under a point that is not itself being moved. */
	containerAt(at: Point, moving: ReadonlySet<string>): string | null {
		const found = this.page()?.elements.findLast(
			(el) =>
				el.type === "node" && el.container && !moving.has(el.id) && at.x > el.x && at.y > el.y && at.x < el.x + el.w && at.y < el.y + el.h,
		);
		return found?.id ?? null;
	}

	// Changing things --------------------------------------------------------------------------------------------

	/** Writes what a drag did. `into` puts the moved elements into a container, or out of all with null. */
	commit(changes: Map<string, Change>, options: { join?: boolean; into?: string | null; moved?: { ids: string[]; by: Point } } = {}): void {
		const { pageId } = this.get();
		const content = this.content();
		if (changes.size > 0)
			this.run(() => {
				if (options.moved) moveElements(content, pageId!, options.moved.ids, options.moved.by, { pin: true });
				else
					for (const [id, change] of changes) {
						if (change.box) setBox(content, id, change.box, { pin: true });
						const el = this.#el(id);
						if (change.p1) setField(el, "p1", [change.p1.x, change.p1.y]);
						if (change.p2) setField(el, "p2", [change.p2.x, change.p2.y]);
						if (change.from !== undefined) setField(el, "from", change.from);
						if (change.to !== undefined) setField(el, "to", change.to);
						if (change.bends) writeBends(el, change.bends);
						if (change.labelAt !== undefined) setField(el, "labelAt", Math.round(change.labelAt * 1000) / 1000);
						if (change.labelOff !== undefined) setField(el, "labelOff", Math.round(change.labelOff));
					}
				if (options.into !== undefined && options.moved) {
					const page = this.page()!;
					const loose = outermost(page, options.moved.ids).filter((id) => {
						const el = page.elements.find((entry) => entry.id === id)!;
						// A member of a group stays in it, wherever it goes.
						const inGroup = page.elements.some((entry) => entry.id === el.parent && entry.type === "group");
						return el.type !== "edge" && !inGroup && el.parent !== options.into;
					});
					if (loose.length > 0) setParent(content, pageId!, loose, options.into);
				}
				pinEnds(content, pageId!);
			}, options.join);
		this.set({ preview: null, guides: [], target: null });
	}
	nudge(dx: number, dy: number): void {
		const { selected } = this.get();
		if (selected.length > 0) this.commit(new Map([["", {}]]), { join: true, moved: { ids: selected, by: { x: dx, y: dy } } });
	}
	deleteSelected(): void {
		const { selected, pageId } = this.get();
		if (selected.length > 0) this.run(() => deleteElements(this.content(), pageId!, selected));
	}
	duplicate(ids: readonly string[], by: Point): void {
		const { pageId } = this.get();
		const clip = copyPart(this.content(), this.page()!, ids);
		if (clip.elements.length > 0) this.select(this.run(() => pastePart(this.content(), pageId!, clip, by)));
	}
	stack(how: "front" | "back"): void {
		const { selected, pageId } = this.get();
		const page = this.page();
		if (!page || selected.length === 0) return;
		const els = elsOf(findPage(this.content(), pageId!));
		const moving = page.elements.filter((el) => selected.includes(el.id));
		const rest = page.elements
			.filter((el) => !selected.includes(el.id))
			.map((el) => el.order)
			.sort();
		if (rest.length === 0) return;
		const keys = how === "front" ? ordersBetween(rest.at(-1)!, null, moving.length) : ordersBetween(null, rest[0]!, moving.length);
		this.run(() => {
			moving.forEach((el, i) => {
				els.get(el.id)!.set("order", keys[i]!);
			});
		});
	}
	align(how: Align): void {
		const things = how === "same-size" ? this.#nodes() : this.#tops();
		if (things.length < 2) return;
		const boxes = new Map(things.map((el) => [el.id, frameOfShape(el)]));
		const frame = unionBounds([...boxes.values()]);
		const { pageId } = this.get();
		const shift = (el: Shape, x: number | null, y: number | null): void => {
			const box = boxes.get(el.id)!;
			moveElements(this.content(), pageId!, [el.id], { x: x === null ? 0 : x - box.x, y: y === null ? 0 : y - box.y }, { pin: true });
		};
		this.run(() => {
			if (how === "row" || how === "column") {
				const [axis, size] = how === "row" ? (["x", "w"] as const) : (["y", "h"] as const);
				const list = [...things].sort((a, b) => boxes.get(a.id)![axis] - boxes.get(b.id)![axis]);
				const space = (frame[size] - list.reduce((sum, el) => sum + boxes.get(el.id)![size], 0)) / (list.length - 1);
				let at = frame[axis];
				for (const el of list) {
					shift(el, how === "row" ? at : null, how === "column" ? at : null);
					at += boxes.get(el.id)![size] + space;
				}
			} else if (how === "same-size") {
				const nodes = this.#nodes();
				const [w, h] = [Math.max(...nodes.map((el) => el.w)), Math.max(...nodes.map((el) => el.h))];
				for (const el of nodes) setBox(this.content(), el.id, { x: el.x + (el.w - w) / 2, y: el.y + (el.h - h) / 2, w, h }, { pin: true });
			} else
				for (const el of things) {
					const box = boxes.get(el.id)!;
					if (how === "left") shift(el, frame.x, null);
					else if (how === "center") shift(el, frame.x + (frame.w - box.w) / 2, null);
					else if (how === "right") shift(el, frame.x + frame.w - box.w, null);
					else if (how === "top") shift(el, null, frame.y);
					else if (how === "middle") shift(el, null, frame.y + (frame.h - box.h) / 2);
					else shift(el, null, frame.y + frame.h - box.h);
				}
			pinEnds(this.content(), pageId!);
		});
	}
	/** Selected shapes and groups that are not inside of other selected ones. */
	#tops(state = this.get()): Shape[] {
		const page = this.page(state);
		if (!page) return [];
		const tops = new Set(outermost(page, state.selected));
		// Somebody else can have emptied a group. Then it is nowhere.
		return page.elements.filter((el): el is Shape => tops.has(el.id) && (el.type === "node" || (el.type === "group" && el.w > 0)));
	}
	#nodes(state = this.get()): NodeElement[] {
		return this.#tops(state).filter((el) => el.type === "node");
	}
	/** Which commands can do something with the selection. */
	offers(state: ViewState) {
		const [tops, nodes] = [this.#tops(state), this.#nodes(state)];
		const parents = new Set(this.elements(state).map((el) => el.parent));
		return {
			group: tops.length > 1 && inOnePlace(tops),
			align: tops.length > 1,
			spread: tops.length > 2,
			sameSize: nodes.length > 1,
			wrap: tops.length > 0,
			fit: nodes.some(hasFit),
			// Only things in the same place lie above or below each other.
			stack: this.page(state)?.elements.some((el) => !state.selected.includes(el.id) && parents.has(el.parent)) ?? false,
		};
	}
	/** Lays out the selection, or the whole page when fewer than two shapes are selected. */
	layout(flow: Flow, tree = false): void {
		const { pageId, diagram } = this.get();
		const page = this.page();
		if (!page) return;
		const chosen = this.#nodes().map((el) => el.id);
		const only = chosen.length > 1 || page.elements.some((el) => el.id === chosen[0] && el.type === "node" && el.container);
		const map = findPage(this.content(), pageId!);
		this.run(() => {
			if (!only) map.set("flow", flow);
			applyBoxes(
				this.content(),
				pageId!,
				arrangePage(page, diagram!.theme, { flow, tree, hints: hintsOf(map), pinned: true, ...(only ? { ids: chosen } : {}) }),
			);
			pinEnds(this.content(), pageId!);
		});
		if (!only) this.fit();
	}
	/** Answers why the selected shapes cannot be grouped, when there is something to say. */
	group(): string | null {
		const { pageId } = this.get();
		const tops = this.#tops();
		if (tops.length < 2) return null;
		if (!inOnePlace(tops)) return "Only shapes in the same container can be grouped.";
		const ids = tops.map((el) => el.id);
		this.select([this.run(() => groupElements(this.content(), pageId!, ids))]);
		return null;
	}
	/** Puts a container around the selected shapes. */
	wrap(): void {
		const tops = this.#tops();
		if (tops.length === 0) return;
		const { pageId } = this.get();
		const box = unionBounds(tops.map(frameOfShape));
		const parent = inOnePlace(tops) ? tops[0]!.parent : null;
		const id = this.run(() => {
			const made = insertNode(this.content(), pageId!, {
				container: true,
				x: box.x - 20,
				y: box.y - 44,
				w: box.w + 40,
				h: box.h + 64,
				pinned: true,
				...(parent ? { parent } : {}),
			});
			setParent(
				this.content(),
				pageId!,
				tops.map((el) => el.id),
				made,
			);
			return made;
		});
		this.edit({ id }, "all");
	}
	ungroup(): void {
		const holders = this.elements().filter((el) => el.type === "group" || (el.type === "node" && el.container));
		const { pageId } = this.get();
		if (holders.length > 0) this.select(this.run(() => holders.flatMap((el) => dissolve(this.content(), pageId!, el.id))));
	}
	setField(type: "node" | "edge", key: string, value: unknown): void {
		const ids = this.elements().flatMap((el) => (el.type === type ? [el.id] : []));
		if (ids.length > 0) this.run(() => ids.forEach((id) => setField(this.#el(id), key, value)));
	}
	/** Swaps the shape and keeps everything else. */
	setShape(shape: ShapeKind): void {
		this.setField("node", "shape", shape);
	}
	resetLine(): void {
		const ids = this.elements().flatMap((el) => (el.type === "edge" ? [el.id] : []));
		this.run(() => {
			for (const id of ids) for (const key of ["bends", "labelAt", "labelOff"]) this.#el(id).delete(key);
		});
	}
	fitText(ids = this.#nodes().map((el) => el.id)): void {
		const { diagram } = this.get();
		this.run(() => {
			for (const id of ids) {
				const el = this.element(id);
				if (el?.type === "node" && hasFit(el)) {
					const size = sizeFor(el, diagram!.theme);
					setBox(this.content(), id, { x: el.x + (el.w - size.w) / 2, y: el.y + (el.h - size.h) / 2, ...size });
				}
			}
			pinEnds(this.content(), this.get().pageId!);
		});
	}
	setTheme(id: string): void {
		this.run(() => this.content().set("theme", themeById(id).id));
	}

	// Copying a look ---------------------------------------------------------------------------------------------

	takeLook(): void {
		const el = this.elements()[0];
		if (!el || el.type === "group") return;
		const map = this.#el(el.id);
		const look = Object.fromEntries((el.type === "node" ? NODE_LOOK : EDGE_LOOK).map((key) => [key, map.get(key) ?? null]));
		this.set({ painter: el.type === "node" ? { node: { ...look } } : { edge: look } });
	}
	paint(ids: readonly string[]): void {
		const { painter } = this.get();
		if (!painter) return;
		this.run(() => {
			for (const id of ids) {
				const el = this.element(id);
				const look = el?.type === "node" ? painter.node : el?.type === "edge" ? painter.edge : undefined;
				for (const [key, value] of Object.entries(look ?? {})) setField(this.#el(id), key, value);
			}
		});
	}

	// Text -------------------------------------------------------------------------------------------------------

	textOf(id: string): Y.Text {
		return this.#el(id).get("text");
	}
	/** Grow inside the same transaction as the words. The page reader will
	 * route the lines once. The width limit is for this whole edit, not per key. */
	textWritten(id: string, text: Y.Text): void {
		const map = text.parent;
		const theme = this.get().diagram?.theme;
		if (!theme || !(map instanceof Y.Map) || map.get("text") !== text || map.get("type") !== "node") return;
		const node = readElement(id, map, theme);
		if (node.type !== "node" || isEmptyRich(node.text)) return;
		const layout = layoutNode(node, theme);
		if (!layout.overflowX && !layout.overflowY) return;
		const page = this.page();
		if (!page) return;
		// Only the words have changed since the last frame. Keep absolute
		// positions from the page, including the origin of a parent container.
		const elements = page.elements.map((el) => (el.id === id && el.type === "node" ? { ...el, text: node.text } : el));
		growLabels(this.content(), { ...page, elements }, theme, new Set([id]), 2 * (this.get().editWidth ?? node.w));
	}
	/** Formats the selected text. Without a selection it applies to the next typed character; without a caret to all text. */
	formatText(attrs: { [K in keyof RunAttrs]: RunAttrs[K] | null }): void {
		const { editing, text } = this.get();
		if (editing && text && this.textSession) {
			const [from, to] = [rangeStart(text.range), rangeEnd(text.range)];
			const el = this.element(editing.id);
			const base = el && el.type !== "group" ? el.style : null;
			const wanted: Record<string, unknown> = { ...attrs };
			for (const key of ["bold", "italic"] as const)
				if (wanted[key] !== undefined && base) wanted[key] = wanted[key] === base[key] ? null : wanted[key];
			if (from === to) {
				const next: Record<string, unknown> = { ...(this.textSession.pending ?? attrsAt(text.rich, from)), ...wanted };
				for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
				this.textSession.pending = next as RunAttrs;
				this.set({ text: { ...text } });
			} else this.run(() => formatRuns(this.textSession!.text, from, to, wanted));
			return;
		}
		// The whole element: its own field, with the same format taken off its runs, which would hide it.
		const field = { bold: "bold", italic: "italic", color: "color", size: "fontSize", font: "font" } as const;
		const targets = this.elements().filter((el) => el.type !== "group");
		this.run(() => {
			for (const el of targets) {
				const map = this.#el(el.id);
				const words = map.get("text") as Y.Text;
				for (const [key, value] of Object.entries(attrs)) {
					const own = field[key as keyof typeof field] as string | undefined;
					if (own) setField(map, own, value);
					formatRuns(words, 0, plainText(readRich(words)).length, { [key]: own ? null : value });
				}
			}
		});
	}
	formatParagraph(attrs: { [K in keyof ParaAttrs]: ParaAttrs[K] | null }): void {
		const { editing, text } = this.get();
		if (editing && text && this.textSession) {
			this.run(() => formatParagraphs(this.textSession!.text, rangeStart(text.range), rangeEnd(text.range), attrs));
			return;
		}
		const targets = this.elements().filter((el) => el.type !== "group");
		this.run(() => {
			for (const el of targets) {
				const words = this.#el(el.id).get("text") as Y.Text;
				if (attrs.align !== undefined) setField(this.#el(el.id), "align", attrs.align);
				formatParagraphs(words, 0, plainText(readRich(words)).length, attrs.align === undefined ? attrs : { ...attrs, align: null });
			}
		});
	}
	textFormat(state = this.get()): { run: RunAttrs; para: ParaAttrs } | null {
		const el = this.elements(state).find((entry): entry is Exclude<DiagramElement, { type: "group" }> => entry.type !== "group");
		if (!el) return null;
		const { editing, text } = state;
		const { font, size, color, bold, italic, align, list } = el.style;
		const rich = text?.rich ?? el.text;
		const common =
			editing && text ? commonAttrs(rich, rangeStart(text.range), rangeEnd(text.range)) : commonAttrs(rich, 0, plainText(rich).length);
		return {
			run: { font, size, color, ...(bold ? { bold } : {}), ...(italic ? { italic } : {}), ...(this.textSession?.pending ?? common.run) },
			para: { align, ...(list ? { list } : {}), ...common.para },
		};
	}

	// Clipboard --------------------------------------------------------------------------------------------------

	copy(data: DataTransfer): boolean {
		const { editing, text, selected } = this.get();
		if (editing && text) {
			const [from, to] = [rangeStart(text.range), rangeEnd(text.range)];
			if (from === to) return false;
			data.setData("text/plain", text.text.slice(from, to));
			data.setData(TEXT_TYPE, JSON.stringify(sliceRich(text.rich, from, to)));
			return true;
		}
		if (selected.length === 0) return false;
		const clip = copyPart(this.content(), this.page()!, selected);
		data.setData(CLIP_TYPE, JSON.stringify({ document: this.session.id, clip }));
		data.setData(
			"text/plain",
			clip.elements
				.flatMap(({ fields }) => (Array.isArray(fields.text) ? [plainText(fields.text as RichText)] : []))
				.filter(Boolean)
				.join("\n"),
		);
		this.#pastes = 0;
		return true;
	}
	/** True when something was, or is about to be, pasted. */
	async paste(data: DataTransfer): Promise<boolean> {
		const words = data.getData("text/plain").replace(/\r\n?/g, "\n");
		if (this.get().editing && this.textSession) {
			const rich = data.getData(TEXT_TYPE);
			const session = this.textSession;
			const { range } = session.state;
			if (rich) {
				const id = this.get().editing!.id;
				const end = this.run(() => {
					const at = insertRich(session.text, rangeStart(range), rangeEnd(range), JSON.parse(rich) as RichText);
					this.textWritten(id, session.text);
					return at;
				});
				session.select({ anchor: end, head: end });
			} else if (words) this.run(() => session.insert(words));
			else return false;
			return true;
		}
		// Read everything now: the clipboard is empty after the event.
		const file = data.getData(CLIP_TYPE);
		const image = [...data.files].find((entry) => entry.type.startsWith("image/"));
		if (file) {
			const { document, clip } = JSON.parse(file) as { document: string; clip: Clip };
			const assets = [...new Set(clip.elements.flatMap(({ fields }) => (typeof fields.asset === "string" ? [fields.asset] : [])))];
			if (document !== this.session.id && assets.length > 0) await this.session.assets.copyFrom(document, assets);
			const ids = new Set(clip.elements.map((entry) => entry.id));
			this.#pastes = this.page()!.elements.some((el) => ids.has(el.id)) ? this.#pastes + 1 : 0;
			const by = this.#pastes * 20;
			this.select(this.run(() => pastePart(this.content(), this.get().pageId!, clip, { x: by, y: by })));
			return true;
		}
		if (image) {
			await this.insertImage(image);
			return true;
		}
		if (!words.trim()) return false;
		this.insertText(words);
		return true;
	}
}

type Shape = NodeElement | GroupElement;
const frameOfShape = (el: Shape): Box => (el.type === "node" ? bounds(el) : el);
const inOnePlace = (els: readonly Shape[]): boolean => new Set(els.map((el) => el.parent)).size === 1;
/** Whether the size of a shape can follow its text. */
const hasFit = (el: NodeElement): boolean => !el.container && el.shape !== "image";

/** What a transaction changed, as in `TOUCHED`. An element is at pages / page / els / element. */
const touchedBy = (changed: Step["changedParentTypes"], content: Y.AbstractType<any>): Set<string> =>
	new Set(changedPaths(changed, content).map((path) => path[3] ?? ""));
const isOnly = (step: { meta: Map<unknown, unknown> }, ids: ReadonlySet<string>): boolean => {
	const touched = step.meta.get(TOUCHED) as ReadonlySet<string>;
	return touched.size > 0 && [...touched].every((id) => ids.has(id));
};

export type Align = "left" | "center" | "right" | "top" | "middle" | "bottom" | "row" | "column" | "same-size";

function writeBends(el: Y.Map<unknown>, bends: readonly Point[]): void {
	if (bends.length === 0) {
		el.delete("bends");
		return;
	}
	el.set(
		"bends",
		new Y.Map(
			bends.map((p, i) => [
				`b_${i}`,
				{ order: String(i).padStart(4, "0"), x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 },
			]),
		),
	);
}

export const DRAFT = "draft";
/** With more lines than this, a drag leads only those anew that it touches. The rest follows when it ends. */
const MANY_LINES = 40;

/** The page as the owner sees it now: with what is being dragged, and what an input method is composing. */
export function shownPage(page: Page, state: Pick<ViewState, "preview" | "editing" | "editWidth" | "text" | "diagram" | "draft">): Page {
	const { editing, text, diagram, draft } = state;
	let { preview } = state;
	const composing = editing && text?.composing ? editing.id : null;
	if (editing && !composing && !preview && !draft) {
		// Maths takes another room as it is written. Without any, the labels are where they are on the page.
		const own = page.elements.find((el) => el.id === editing.id);
		const maths = own !== undefined && own.type !== "group" && findMaths(plainText(own.text)).length > 0;
		const elements = page.elements.map((el): DiagramElement => {
			if (el.id === editing.id && el.type !== "group") return { ...el, raw: true };
			return maths && el.type === "edge" ? { ...el } : el;
		});
		if (maths) placeLabels(elements, diagram!.theme);
		return { ...page, elements };
	}
	if (!preview && !composing && !draft) return page;
	// Composition is another transient preview, like a drag. Reuse the
	// same movement of descendants, bends and attached ends as a drag.
	if (composing) {
		const edited = page.elements.find((el) => el.id === composing);
		if (edited?.type === "node") {
			const elements = page.elements.map((el) => (el === edited ? { ...edited, text: text!.rich, raw: true as const } : el));
			const limit = state.editWidth && 2 * state.editWidth;
			const { boxes, moves } = labelGrowth({ ...page, elements }, diagram!.theme, new Set([composing]), limit);
			const box = boxes.get(composing);
			if (box) {
				preview = new Map(preview);
				preview.set(composing, { box: { ...box, rot: edited.rot } });
				for (const [dy, ids] of moves) {
					for (const [id, change] of moveChanges(page, ids, { x: 0, y: dy })) preview.set(id, change);
				}
			}
		}
	}
	const elements = page.elements.map((el): DiagramElement => {
		const change = preview?.get(el.id);
		if (el.type === "group") return { ...el };
		const words = { ...(composing === el.id ? { text: text!.rich } : {}), ...(editing?.id === el.id ? { raw: true as const } : {}) };
		if (el.type === "node") return { ...el, ...change?.box, ...words };
		const { box: _box, bends, ...rest } = change ?? {};
		const copy: EdgeElement = { ...el, ...rest, ...words };
		if (bends) copy.bends = bends.map((p, i): Bend => ({ ...p, id: `b_${i}`, order: String(i) }));
		return copy;
	});
	if (draft) {
		const { stroke, strokeWidth } = diagram!.theme.edge;
		// A line without a label needs no text style.
		const style = {} as EdgeElement["style"];
		elements.push({
			id: DRAFT,
			order: "",
			parent: null,
			type: "edge",
			...draft,
			route: "elbow",
			bends: [],
			stroke,
			strokeWidth,
			dash: "solid",
			startHead: "none",
			endHead: "arrow",
			labelAt: 0.5,
			labelOff: 0,
			style,
			text: richFromPlain(""),
			points: [],
			blocked: false,
		});
	}
	const lines = elements.filter((el) => el.type === "edge").length;
	const only = lines > MANY_LINES ? touchedLines(elements, new Set(draft ? [...(preview?.keys() ?? []), DRAFT] : preview?.keys())) : true;
	settle(elements, diagram!.theme, only);
	return { ...page, elements };
}

/** What moving elements does to everything that goes along: contents of containers, members of groups, free ends, bends. */
export function moveChanges(page: Page, ids: readonly string[], by: Point): Map<string, Change> {
	const out = new Map<string, Change>();
	const inside = withInside(page, ids);
	const shift = (p: Point): Point => ({ x: p.x + by.x, y: p.y + by.y });
	for (const el of page.elements) {
		if (el.type === "node" && inside.has(el.id)) out.set(el.id, { box: { ...shift(el), w: el.w, h: el.h, rot: el.rot } });
		if (el.type !== "edge") continue;
		const own = inside.has(el.id);
		const both = el.from !== null && el.to !== null && inside.has(el.from.el) && inside.has(el.to.el);
		if (!own && !both) continue;
		out.set(el.id, {
			...(el.from ? {} : { p1: shift(el.p1) }),
			...(el.to ? {} : { p2: shift(el.p2) }),
			...(el.bends.length > 0 ? { bends: el.bends.map(shift) } : {}),
		});
	}
	return out;
}

const views = new WeakMap<DocumentSession, DiagramView>();
export function viewOf(session: DocumentSession): DiagramView {
	let view = views.get(session);
	if (!view) {
		view = new DiagramView(session);
		views.set(session, view);
	}
	return view;
}
