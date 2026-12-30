import { type Guide, moveBy, type Transform } from "@pika/docs-canvas/editor";
import {
	type Arrangement,
	addSlide,
	arrange,
	attrsAt,
	bounds,
	type ChartKind,
	type Clip,
	cellStyle,
	cellText,
	chartInit,
	commonAttrs,
	contentOf,
	copyElements,
	copySlide,
	type Deck,
	DeckReader,
	deleteElements,
	deleteEntry,
	deleteSlides,
	duplicateSlide,
	type ElementInit,
	findElement,
	findSlide,
	formatParagraphs,
	formatRuns,
	groupElements,
	imageSize,
	insertElement,
	insertEntry,
	insertRich,
	insertSlideClip,
	leavesOf,
	linePoints,
	moveSlides,
	type ParaAttrs,
	pasteElements,
	plainText,
	type Restack,
	type RichText,
	type RunAttrs,
	readRich,
	restack,
	richFromPlain,
	type ShapeKind,
	type Slide,
	type SlideClip,
	type SlideElement,
	setBox,
	setField,
	setLayout,
	setTheme,
	settle,
	sliceRich,
	type TextStyle,
	tableInit,
	themeById,
	ungroupElement,
} from "@pika/docs-slides";
import { anchorsOf, type DocumentSession } from "@pika/documents";
import * as Y from "yjs";
import { createStore, type StoreApi } from "zustand/vanilla";
import { type Changed, changedPaths, changedPlace, NOWHERE, type Place, type Step } from "../../canvas/changedPlace";
import { alongPoints, freeSpot } from "../../canvas/freeSpot";
import { returnFocusTo } from "../../returnFocus";
import { rangeEnd, rangeStart, type TextRange, type TextSession, type TextState } from "./text-session";

/** What a drag does to an element, before it is written. */
export type Change =
	| { x: number; y: number; w: number; h: number; rot: number }
	/** Column widths of a table. */
	| { cols: number[] }
	| { p1?: [number, number]; p2?: [number, number]; from?: { el: string; side: string } | null; to?: { el: string; side: string } | null };

export interface Editing {
	id: string;
	/** "row:col" in a table. */
	cell?: string;
}

export interface ViewState {
	/** Null until the content of the document has arrived. */
	deck: Deck | null;
	slideId: string | null;
	/** Slides chosen in the strip. Always holds the open one. */
	slides: string[];
	/** Whether the owner picked slides rather than what is on them. */
	slidesPicked: boolean;
	selected: string[];
	editing: Editing | null;
	/** Selection when editing starts; "all" selects the whole text. */
	startRange: TextRange | "all";
	text: TextState | null;
	preview: Map<string, Change> | null;
	guides: Guide[];
	zoom: number | "fit";
	scale: number;
	/** The free room left and right of the slide, in pixels. */
	margin: number;
	notes: boolean;
	presenting: boolean | { view: SlidesView; temporary?: DocumentSession };
	dataOpen: boolean;
	assets: Readonly<Record<string, string | null>>;
	canUndo: boolean;
	canRedo: boolean;
}

const CLIP_TYPE = "application/x-pika-slides";
interface ClipFile {
	document: string;
	clip: Clip | SlideClip;
	assets: string[];
}
const TEXT_TYPE = "application/x-pika-slides-text";
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml"];
const STEP = 24;

/** The style of a text before formats of its own. A cell in the header, or with a fill, has another one than its table. */
export function editedStyle(el: Extract<SlideElement, { style: TextStyle }>, cell: string | undefined): TextStyle {
	if (el.type !== "table" || cell === undefined) return el.style;
	const row = el.rows.findIndex((entry) => entry.id === cell.split(":")[0]);
	return row === -1 ? el.style : cellStyle(el, row, cell);
}

/** The state of one open deck, shared by the strip, the canvas, and the toolbar, and every command of the owner. */
export class SlidesView {
	readonly session: DocumentSession;
	readonly store: StoreApi<ViewState>;
	readonly undo: Y.UndoManager;
	/** Set while text is edited. */
	textSession: TextSession | null = null;
	/** The speaker notes of the open slide, while they are shown. */
	notesSession: TextSession | null = null;
	standby: HTMLElement | null = null;
	/** The range that a click has set. What was clicked is in view, so the canvas must not scroll for it. */
	clicked: TextRange | null = null;
	/** What takes the keyboard on the slide: the text that is edited, or the slide itself. Set by the canvas. */
	keyboard: () => HTMLElement | null = () => null;
	/** Returns the keyboard to the slide. */
	focus = (): void => this.keyboard()?.focus({ preventScroll: true });
	/** For `finalFocus` of the menus. */
	returnFocus = returnFocusTo(this.focus);
	#pastes = 0;
	/** Where the owner was when the running command started: a deletion has already emptied the selection when it ends. */
	#before: Place | null = null;
	/** The slides before the last change of the deck. */
	#was: readonly Slide[] = [];

	constructor(session: DocumentSession) {
		this.session = session;
		this.store = createStore<ViewState>(() => ({
			deck: null,
			slideId: null,
			slides: [],
			slidesPicked: false,
			selected: [],
			editing: null,
			startRange: "all",
			text: null,
			preview: null,
			guides: [],
			zoom: "fit",
			scale: 0.5,
			margin: 48,
			notes: true,
			presenting: false,
			dataOpen: false,
			assets: {},
			canUndo: false,
			canRedo: false,
		}));
		this.undo = new Y.UndoManager([contentOf(session.doc), anchorsOf(session.doc)] as Y.AbstractType<unknown>[], {
			trackedOrigins: new Set([session.localOrigin]),
			captureTimeout: 500,
		});
		const steps = () => this.set({ canUndo: this.undo.undoStack.length > 0, canRedo: this.undo.redoStack.length > 0 });
		this.undo.on("stack-item-added", ({ stackItem }: Step) => {
			const { slideId, selected } = this.get();
			// What undo leaves for redo belongs to the place of the step, wherever the owner is by now.
			const place: Place = this.undo.currStackItem?.meta.get("place") ?? this.#before ?? { sheet: slideId, selected };
			if (!stackItem.meta.has("place")) stackItem.meta.set("place", place);
			steps();
		});
		this.undo.on("stack-item-popped", (step: Step) => {
			this.#showStep(changedPaths(step.changedParentTypes, this.#content()), step.stackItem.meta.get("place") as Place, this.#was);
			steps();
		});
		this.undo.on("stack-cleared", steps);
		if (!this.#start()) {
			const wait = () => {
				if (this.#start()) session.doc.off("afterTransaction", wait);
			};
			session.doc.on("afterTransaction", wait);
		}
	}

	/** Shows what a step of undo or redo changed. A text that is open stays open when the step was in it, or in no element. */
	#showStep(paths: string[][], place: Place, was: Changed["was"]): void {
		// To leave a text would end the composition, and write it.
		if (this.textSession?.composing || this.notesSession?.composing) return;
		const now = this.get();
		const change = changedPlace(paths, place, was, now.deck?.slides ?? [], now.slideId);
		if (!change) return;
		const { sheet, elements } = change;
		const notes = now.notes || change.paths.some(([field]) => field === "notes");
		const same = sheet === now.slideId;
		if (now.editing && same && (elements.length === 0 || elements.includes(now.editing.id))) {
			this.set({ notes });
			this.#followCell(now.editing, change.paths);
			return;
		}
		const selected = elements.length > 0 ? change.selected : same ? now.selected : [];
		const { activeElement, body } = document;
		this.set({
			slideId: sheet,
			slides: [sheet],
			slidesPicked: now.slidesPicked && selected.length === 0,
			selected,
			editing: null,
			text: null,
			notes,
			dataOpen: now.dataOpen && same && selected.join() === now.selected.join(),
			...(same ? {} : { preview: null, guides: [] }),
		});
		// The notes, or the numbers of a chart, can have had the keyboard and be gone.
		if (activeElement !== body) queueMicrotask(() => document.activeElement === body && this.focus());
	}
	/** For the undo of a decision, which the server makes: call it before the next change. In a comparison, the document is another one. */
	readChange = ({ changedParentTypes, doc }: Y.Transaction): Changed => ({
		paths: changedPaths(changedParentTypes, contentOf(doc)),
		was: this.#was,
	});
	showChange = (changes: readonly Changed[]): void =>
		this.#showStep(
			changes.flatMap(({ paths }) => paths),
			NOWHERE,
			changes[0]?.was ?? [],
		);
	/** In an open table, the caret goes along to the one other cell whose text a step changed. */
	#followCell({ id, cell }: Editing, paths: string[][]): void {
		const [other, ...more] = new Set(paths.flatMap(([, , field, key]) => (field === "cells" && key ? [key] : [])));
		const table = this.elements().find((el) => el.id === id);
		const rich = table?.type === "table" && other ? table.cells[other] : undefined;
		if (!rich || !cell || other === cell || more.length > 0) return;
		const { length } = plainText(rich);
		this.edit({ id, cell: other! }, { anchor: length, head: length });
	}

	#start(): boolean {
		if (!contentOf(this.session.doc).has("slides")) return false;
		const reader = new DeckReader(this.session.doc);
		const update = (): void => {
			const text = [this.textSession, this.notesSession].find((session) => session?.composing && session.gone);
			// The browser drops what an input method commits once its field has left the page: a deletion by others is shown after that.
			if (text) return text.field.addEventListener("compositionend", update, { once: true });
			this.#update(reader.deck);
		};
		reader.subscribe(update);
		update();
		return true;
	}

	get = (): ViewState => this.store.getState();
	set = (patch: Partial<ViewState>): void => this.store.setState(patch);

	#update(deck: Deck): void {
		const before = this.get();
		this.#was = before.deck?.slides ?? [];
		const patch: Partial<ViewState> = { deck };
		let slide = deck.slides.find((entry) => entry.id === before.slideId);
		if (!slide) {
			// Somebody deleted the open slide: stay near its place.
			const index = before.deck?.slides.findIndex((entry) => entry.id === before.slideId) ?? 0;
			slide = deck.slides[Math.min(Math.max(0, index), deck.slides.length - 1)];
			Object.assign(patch, { slideId: slide?.id ?? null, selected: [], editing: null, text: null, preview: null });
		} else {
			const ids = new Set(slide.elements.map((el) => el.id));
			if (before.selected.some((id) => !ids.has(id))) patch.selected = before.selected.filter((id) => ids.has(id));
			const { editing } = before;
			if (editing) {
				const el = slide.elements.find((entry) => entry.id === editing.id);
				const [row, col] = editing.cell?.split(":") ?? [];
				const there =
					el &&
					(!editing.cell ||
						(el.type === "table" && el.rows.some((entry) => entry.id === row) && el.cols.some((entry) => entry.id === col)));
				if (!there) Object.assign(patch, { editing: null, text: null });
			}
		}
		const chosen = before.slides.filter((id) => deck.slides.some((entry) => entry.id === id));
		patch.slides = slide && !chosen.includes(slide.id) ? [slide.id] : chosen;
		this.set(patch);
		for (const entry of deck.slides)
			for (const el of entry.elements) if (el.type === "image" && el.asset !== null) this.#loadAsset(el.asset);
	}

	#loadAsset(id: string): void {
		if (id in this.get().assets) return;
		this.set({ assets: { ...this.get().assets, [id]: null } });
		this.session.assets.url(id).then(
			(url) => this.set({ assets: { ...this.get().assets, [id]: url } }),
			(error: unknown) => {
				// The slide shows "Image not available" in its place. The next change of the deck tries again.
				console.error(`pika: image ${id} did not load`, error);
				const { [id]: _failed, ...rest } = this.get().assets;
				this.set({ assets: rest });
			},
		);
	}

	// What is there ----------------------------------------------------------------------------------------------

	// A component passes the state it was drawn with to these. Without it React Compiler sees a call that depends on
	// nothing but the view, which never changes, and keeps its first answer.

	slide(state = this.get()): Slide | undefined {
		const { deck, slideId } = state;
		return deck?.slides.find((entry) => entry.id === slideId);
	}
	elements(state = this.get()): SlideElement[] {
		const { selected } = state;
		return this.slide(state)?.elements.filter((el) => selected.includes(el.id)) ?? [];
	}
	#content() {
		return contentOf(this.session.doc);
	}
	#el(id: string) {
		return findElement(this.#content(), id).el;
	}

	/** Runs a command as one step of undo. `join` lets it continue the step before, such as repeated arrow keys. */
	run<T>(edit: () => T, join = false): T {
		if (!join) this.undo.stopCapturing();
		const { slideId, selected } = this.get();
		this.#before = { sheet: slideId, selected };
		try {
			return this.session.doc.transact(edit, this.session.localOrigin);
		} finally {
			this.#before = null;
			if (!join) this.undo.stopCapturing();
		}
	}

	// Selection --------------------------------------------------------------------------------------------------

	open(slideId: string): void {
		this.set({
			slideId,
			slides: [slideId],
			slidesPicked: false,
			selected: [],
			editing: null,
			text: null,
			preview: null,
			guides: [],
			dataOpen: false,
		});
	}
	pickSlides(slides: string[], open: string): void {
		const other = open !== this.get().slideId;
		this.set({
			slides,
			slidesPicked: true,
			slideId: open,
			selected: [],
			editing: null,
			text: null,
			...(other ? { preview: null, dataOpen: false } : {}),
		});
	}
	step(by: number): void {
		const { deck, slideId } = this.get();
		const next = deck?.slides[deck.slides.findIndex((slide) => slide.id === slideId) + by];
		if (next) this.open(next.id);
	}
	select(selected: string[]): void {
		this.set({ selected, editing: null, text: null, slidesPicked: false, dataOpen: false });
	}
	edit(editing: Editing, startRange: TextRange | "all"): void {
		this.clicked = null;
		const { editing: now } = this.get();
		if (now?.id === editing.id && now.cell === editing.cell && this.textSession) {
			// The field is there already and keeps its session.
			const { length } = this.textSession.state.text;
			if (!this.textSession.composing) this.textSession.select(startRange === "all" ? { anchor: 0, head: length } : startRange);
			return;
		}
		this.set({ selected: [editing.id], editing, startRange, text: null, slidesPicked: false, dataOpen: false });
	}
	endEditing(): void {
		this.set({ editing: null, text: null });
	}

	// Slides -----------------------------------------------------------------------------------------------------

	/** Adds a slide after the current one, with its layout if none is given. After a title slide comes one with content. */
	addSlide(layout?: string): string {
		const like = this.slide()?.layout ?? "title";
		layout ??= like === "title" ? "content" : like;
		const after = this.get().slideId ?? undefined;
		const id = this.run(() => addSlide(this.#content(), { layout, after }));
		this.open(id);
		return id;
	}
	duplicateSlides(): void {
		const ids = this.#chosen();
		let after = ids.at(-1)!;
		const made = this.run(() =>
			ids.map((id) => {
				after = insertSlideClip(this.#content(), copySlide(this.#content(), id), after);
				return after;
			}),
		);
		this.pickSlides(made, made[0]!);
	}
	duplicateSlide(id: string): void {
		this.open(this.run(() => duplicateSlide(this.#content(), id)));
	}
	deleteSlides(): void {
		this.run(() => deleteSlides(this.#content(), this.#chosen()));
	}
	/** `after` null puts them first. */
	moveSlides(after: string | null): void {
		const ids = this.#chosen();
		if (after !== null && ids.includes(after)) return;
		this.run(() => moveSlides(this.#content(), ids, after));
	}
	/** The chosen slides in the order of the deck. */
	#chosen(): string[] {
		const { deck, slides } = this.get();
		return deck!.slides.filter((slide) => slides.includes(slide.id)).map((slide) => slide.id);
	}
	setLayout(layout: string): void {
		this.set({ selected: [], editing: null, text: null });
		this.run(() => this.#chosen().forEach((id) => setLayout(this.#content(), id, layout)));
	}
	setTheme(id: string): void {
		this.run(() => setTheme(this.#content(), themeById(id)));
	}
	setBackground(color: string | null): void {
		this.run(() => this.#chosen().forEach((id) => setField(findSlide(this.#content(), id), "bg", color)));
	}
	notesText(slideId: string): Y.Text {
		return findSlide(this.#content(), slideId).get("notes");
	}

	// Elements ---------------------------------------------------------------------------------------------------

	/** Prefer free space, then empty placeholders. Large inserts protect
	 * the title even on a new slide where it has no words yet. */
	#place(w: number, h: number, large?: "chart" | "table" | "image"): { pos: [number, number]; size: [number, number] } {
		const { deck } = this.get();
		const { w: sw, h: sh } = deck!.size;
		const taken = (withEmpty: boolean) =>
			this.slide()!.elements.flatMap((el) => {
				if (
					el.type === "group" ||
					(!withEmpty && el.type === "text" && el.ph && !(large && el.ph === "title") && plainText(el.text) === "")
				)
					return [];
				return el.type === "line" ? alongPoints(linePoints(el).map(([x, y]) => ({ x, y }))) : [bounds(el)];
			});
		const area = { x: STEP, y: STEP, w: sw - 2 * STEP, h: sh - 2 * STEP };
		const free = freeSpot({ w, h }, area, taken(true)) ?? freeSpot({ w, h }, area, taken(false));
		if (free) return { pos: [Math.round(free.x), Math.round(free.y)], size: [w, h] };
		if (large) {
			const title = this.slide()!.elements.find((el) => el.type === "text" && el.ph === "title");
			if (title) {
				const box = bounds(title);
				const y = Math.ceil(box.y + box.h + STEP);
				const height = sh - STEP - y;
				if (height > 0) {
					// Fit the new object below the title without moving existing
					// elements. Only a picture needs to preserve its aspect ratio.
					const fit = Math.min(1, height / h);
					const size: [number, number] = [large === "image" ? Math.max(1, Math.round(w * fit)) : w, Math.min(h, height)];
					const spot = freeSpot({ w: size[0], h: size[1] }, { ...area, y, h: height }, taken(false));
					return { pos: [Math.round(spot?.x ?? (sw - size[0]) / 2), Math.round(spot?.y ?? y)], size };
				}
			}
		}
		let x = Math.round((sw - w) / 2);
		let y = Math.round((sh - h) / 2);
		// Not exactly on top of what was inserted before.
		while (this.slide()!.elements.some((el) => Math.abs(el.x - x) < 4 && Math.abs(el.y - y) < 4) && y + h + STEP < sh) {
			x += STEP;
			y += STEP;
		}
		return { pos: [x, y], size: [w, h] };
	}
	#insert(init: ElementInit): string {
		const id = this.run(() => insertElement(this.#content(), this.get().slideId!, init));
		this.select([id]);
		return id;
	}
	insertText(text?: string): void {
		const id = this.#insert({ type: "text", ...this.#place(420, 56), text: richFromPlain(text ?? "") });
		if (text === undefined) this.edit({ id }, "all");
	}
	insertShape(shape: ShapeKind): void {
		this.#insert({ type: "shape", shape, fill: "accent", ...this.#place(220, shape === "ellipse" || shape === "diamond" ? 160 : 120) });
	}
	insertLine(kind: "line" | "arrow" | "elbow"): void {
		const h = kind === "elbow" ? 120 : 0;
		const [x, y] = this.#place(240, h).pos;
		this.#insert({
			type: "line",
			p1: [x, y + h],
			p2: [x + 240, y],
			endArrow: kind !== "line",
			route: kind === "elbow" ? "elbow" : "straight",
		});
	}
	insertTable(rows: number, cols: number): void {
		const { w } = this.get().deck!.size;
		const id = this.#insert({
			type: "table",
			...this.#place(Math.min(w - 160, cols * 220), rows * 48, "table"),
			...tableInit(Array.from({ length: rows }, () => Array.from({ length: cols }, () => []))),
		});
		const table = this.slide()!.elements.find((el) => el.id === id);
		if (table?.type === "table") this.edit({ id, cell: `${table.rows[0]!.id}:${table.cols[0]!.id}` }, "all");
	}
	insertChart(chart: ChartKind): void {
		const data =
			chart === "scatter"
				? { categories: ["1", "2", "3", "4", "5"], series: [{ name: "Series 1", values: [2, 4, 3, 6, 5] }] }
				: {
						categories: ["A", "B", "C", "D"],
						series:
							chart === "pie"
								? [{ name: "Series 1", values: [4, 3, 2, 1] }]
								: [
										{ name: "Series 1", values: [4, 3, 5, 6] },
										{ name: "Series 2", values: [2, 4, 3, 5] },
									],
					};
		this.#insert({ type: "chart", chart, ...this.#place(640, 380, "chart"), ...chartInit(data) });
		this.set({ dataOpen: true });
	}
	/** Fills the selected empty image, or adds one. */
	async insertImage(file: Blob): Promise<void> {
		if (!IMAGE_TYPES.includes(file.type))
			throw new Error(`"${file.type || "This file"}" is not an image type a slide can show. Use PNG, JPEG, GIF, WebP, AVIF or SVG.`);
		const bytes = new Uint8Array(await file.arrayBuffer());
		const size = imageSize(bytes) ?? (await decodedSize(file));
		const { slideId } = this.get();
		const { id: asset } = await this.session.assets.upload(bytes, file.type);
		if (this.get().slideId !== slideId) throw new Error("The slide was left before the image arrived. Insert it again.");
		const [target] = this.elements();
		if (target?.type === "image" && target.asset === null) {
			this.run(() => {
				setField(this.#el(target.id), "asset", asset);
				setField(this.#el(target.id), "natural", size);
			});
			return;
		}
		const k = Math.min(1, 640 / size[0], 420 / size[1]);
		this.#insert({ type: "image", asset, natural: size, ...this.#place(Math.round(size[0] * k), Math.round(size[1] * k), "image") });
	}

	deleteSelected(): void {
		const { selected, slideId } = this.get();
		if (selected.length > 0) this.run(() => deleteElements(this.#content(), slideId!, selected));
	}
	duplicateSelected(): void {
		const { selected, slideId } = this.get();
		if (selected.length === 0) return;
		this.select(this.run(() => pasteElements(this.#content(), slideId!, copyElements(this.#content(), slideId!, selected), [STEP, STEP])));
	}
	duplicateAt(ids: string[], dx: number, dy: number): void {
		this.select(
			this.run(() =>
				pasteElements(this.#content(), this.get().slideId!, copyElements(this.#content(), this.get().slideId!, ids), [dx, dy]),
			),
		);
	}
	stack(how: Restack): void {
		const { selected, slideId } = this.get();
		if (selected.length > 0) this.run(() => restack(this.#content(), slideId!, selected, how));
	}
	arrange(how: Arrangement): void {
		const { selected, slideId } = this.get();
		if (selected.length > 0) this.run(() => arrange(this.#content(), slideId!, selected, how));
	}
	group(): void {
		const { selected, slideId } = this.get();
		if (selected.length > 1) this.select([this.run(() => groupElements(this.#content(), slideId!, selected))]);
	}
	ungroup(): void {
		const groups = this.elements().filter((el) => el.type === "group");
		if (groups.length > 0) this.select(this.run(() => groups.flatMap((el) => ungroupElement(this.#content(), this.get().slideId!, el.id))));
	}
	nudge(dx: number, dy: number): void {
		const slide = this.slide();
		if (!slide) return;
		this.commit(moveChanges(slide, this.get().selected, dx, dy), true);
	}
	/** Writes what a drag did. */
	commit(changes: Map<string, Change>, join = false): void {
		if (changes.size > 0)
			this.run(() => {
				for (const [id, change] of changes) {
					if ("x" in change) setBox(this.#content(), id, change);
					else if ("cols" in change) {
						const cols = this.#el(id).get("cols") as Y.Map<{ order: string; w: number }>;
						const table = this.slide()!.elements.find((el) => el.id === id);
						if (table?.type === "table")
							table.cols.forEach((col, i) => cols.set(col.id, { ...cols.get(col.id)!, w: Math.round(change.cols[i]! * 100) / 100 }));
					} else
						for (const [key, value] of Object.entries(change))
							setField(this.#el(id), key, Array.isArray(value) ? value.map((v: number) => Math.round(v * 100) / 100) : value);
				}
			}, join);
		this.set({ preview: null, guides: [] });
	}
	/** Sets a field of every selected element that has it. */
	setField(key: string, value: unknown, types: readonly SlideElement["type"][]): void {
		const slide = this.slide();
		if (!slide) return;
		const targets = leavesOf(slide, this.get().selected).filter((el) => types.includes(el.type));
		this.run(() => targets.forEach((el) => setField(this.#el(el.id), key, value)));
	}

	// Text -------------------------------------------------------------------------------------------------------

	textOf(editing: Editing): Y.Text {
		const el = this.#el(editing.id);
		if (editing.cell === undefined) return el.get("text");
		const cells = el.get("cells") as Y.Map<Y.Text>;
		return cells.get(editing.cell) ?? this.session.doc.transact(() => cellText(el, editing.cell!), this.session.localOrigin);
	}
	/** Formats the selected text. Without a selection it applies to the next typed character; without a caret to all text. */
	formatText(attrs: { [K in keyof RunAttrs]: RunAttrs[K] | null }): void {
		const { editing, text } = this.get();
		if (editing && text && this.textSession) {
			const from = rangeStart(text.range);
			const to = rangeEnd(text.range);
			const base = this.#baseStyle();
			for (const key of ["bold", "italic"] as const)
				if (attrs[key] !== undefined && base) attrs = { ...attrs, [key]: attrs[key] === base[key] ? null : attrs[key] };
			if (from === to) {
				const next: Record<string, unknown> = { ...(this.textSession.pending ?? attrsAt(text.rich, from)), ...attrs };
				for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
				this.textSession.pending = next as RunAttrs;
				this.set({ text: { ...text } });
			} else this.run(() => formatRuns(this.textSession!.text, from, to, attrs));
			return;
		}
		// The whole element: its own field, with the same format taken off its runs, which would hide it.
		const slide = this.slide()!;
		const field = { bold: "bold", italic: "italic", color: "color", size: "fontSize", font: "font" } as const;
		this.run(() => {
			for (const el of leavesOf(slide, this.get().selected)) {
				if (el.type !== "text" && el.type !== "shape" && el.type !== "table") continue;
				const map = this.#el(el.id);
				const texts = el.type === "table" ? [...(map.get("cells") as Y.Map<Y.Text>).values()] : [map.get("text") as Y.Text];
				for (const [key, value] of Object.entries(attrs)) {
					const own = field[key as keyof typeof field] as string | undefined;
					if (own) setField(map, own, value);
					for (const entry of texts) formatRuns(entry, 0, entry.length, { [key]: own ? null : value });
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
		const slide = this.slide()!;
		this.run(() => {
			for (const el of leavesOf(slide, this.get().selected)) {
				if (el.type !== "text" && el.type !== "shape" && el.type !== "table") continue;
				const map = this.#el(el.id);
				const texts = el.type === "table" ? [...(map.get("cells") as Y.Map<Y.Text>).values()] : [map.get("text") as Y.Text];
				if (attrs.align !== undefined) setField(map, "align", attrs.align);
				for (const entry of texts)
					formatParagraphs(entry, 0, plainText(readRich(entry)).length, attrs.align === undefined ? attrs : { ...attrs, align: null });
			}
		});
	}
	/** What the text of the first selected element, or of the edited cell, looks like without formats of its own. */
	#baseStyle(state = this.get()): TextStyle | null {
		const el = this.elements(state)[0];
		if (!el || (el.type !== "text" && el.type !== "shape" && el.type !== "table")) return null;
		return editedStyle(el, state.editing?.cell);
	}
	/** Format shown in the toolbar: what all of the selected text has in common. */
	textFormat(state = this.get()): { run: RunAttrs; para: ParaAttrs } | null {
		const { editing, text } = state;
		const el = this.elements(state)[0];
		if (!el || (el.type !== "text" && el.type !== "shape" && el.type !== "table")) return null;
		const { font, size, color, bold, italic, align, list } = this.#baseStyle(state)!;
		const base = {
			run: { font, size, color, ...(bold ? { bold } : {}), ...(italic ? { italic } : {}) },
			para: { align, ...(list ? { list } : {}) },
		};
		const rich = text?.rich ?? (el.type === "table" ? null : el.text);
		if (!rich) return base;
		const common =
			editing && text ? commonAttrs(rich, rangeStart(text.range), rangeEnd(text.range)) : commonAttrs(rich, 0, plainText(rich).length);
		return { run: { ...base.run, ...(this.textSession?.pending ?? common.run) }, para: { ...base.para, ...common.para } };
	}

	// Tables and charts ------------------------------------------------------------------------------------------

	addTableLine(kind: "rows" | "cols", before: boolean): void {
		const el = this.elements()[0];
		if (el?.type !== "table") return;
		const list = el[kind];
		const at = this.get().editing?.cell?.split(":")[kind === "rows" ? 0 : 1];
		const index = at ? list.findIndex((entry) => entry.id === at) : list.length - 1;
		const after = before ? (list[index - 1]?.id ?? null) : list[index]!.id;
		const { id: _id, order: _order, ...size } = list[index]!;
		this.run(() => {
			const map = this.#el(el.id);
			const id = insertEntry(map.get(kind), kind === "rows" ? "r_" : "c_", after, size);
			// The texts belong to this step of undo, and two people who start typing in one new cell share its text.
			for (const other of el[kind === "rows" ? "cols" : "rows"]) cellText(map, kind === "rows" ? `${id}:${other.id}` : `${other.id}:${id}`);
			if (kind === "rows") setField(map, "size", [el.w, Math.round((el.h * (list.length + 1)) / list.length)]);
		});
	}
	deleteTableLine(kind: "rows" | "cols"): void {
		const el = this.elements()[0];
		if (el?.type !== "table" || el[kind].length === 1) return;
		const list = el[kind];
		const at = this.get().editing?.cell?.split(":")[kind === "rows" ? 0 : 1] ?? list.at(-1)!.id;
		this.set({ editing: null, text: null });
		this.run(() => {
			const map = this.#el(el.id);
			deleteEntry(map, kind, at);
			if (kind === "rows") setField(map, "size", [el.w, Math.round((el.h * (list.length - 1)) / list.length)]);
		});
	}
	/** Edits the maps behind a chart. */
	editChart(id: string, edit: (maps: { cats: Y.Map<any>; series: Y.Map<any>; vals: Y.Map<number> }, el: Y.Map<any>) => void): void {
		const el = this.#el(id);
		this.run(() => edit({ cats: el.get("cats"), series: el.get("series"), vals: el.get("vals") }, el));
	}

	// Clipboard --------------------------------------------------------------------------------------------------

	copy(data: DataTransfer): boolean {
		const { editing, text, selected, slideId, slidesPicked, slides } = this.get();
		if (editing && text) {
			const [from, to] = [rangeStart(text.range), rangeEnd(text.range)];
			if (from === to) return false;
			data.setData("text/plain", text.text.slice(from, to));
			data.setData(TEXT_TYPE, JSON.stringify(sliceRich(text.rich, from, to)));
			return true;
		}
		const content = this.#content();
		let clip: Clip | SlideClip;
		if (selected.length > 0) clip = copyElements(content, slideId!, selected);
		else if (slidesPicked && slides.length > 0) clip = copySlide(content, this.#chosen()[0]!);
		else return false;
		const assets = clip.elements.flatMap((entry) => (typeof entry.fields.asset === "string" ? [entry.fields.asset] : []));
		data.setData(CLIP_TYPE, JSON.stringify({ document: this.session.id, clip, assets } satisfies ClipFile));
		data.setData(
			"text/plain",
			clip.elements.flatMap((entry) => (Array.isArray(entry.fields.text) ? [plainText(entry.fields.text as RichText)] : [])).join("\n\n"),
		);
		this.#pastes = 0;
		return true;
	}
	/** True when something was, or is about to be, pasted. */
	async paste(data: DataTransfer): Promise<boolean> {
		const { editing, slideId } = this.get();
		const text = data.getData("text/plain").replace(/\r\n?/g, "\n");
		if (editing && this.textSession) {
			const rich = data.getData(TEXT_TYPE);
			const { range } = this.textSession.state;
			if (rich) {
				const session = this.textSession;
				const from = rangeStart(range);
				const end = this.run(() => insertRich(session.text, from, rangeEnd(range), JSON.parse(rich) as RichText));
				session.select({ anchor: end, head: end });
			} else if (text) this.textSession.insert(text);
			else return false;
			return true;
		}
		// Read everything now: the clipboard is empty after the event.
		const file = data.getData(CLIP_TYPE);
		const image = [...data.files].find((entry) => entry.type.startsWith("image/"));
		if (file) {
			const { document, clip, assets } = JSON.parse(file) as ClipFile;
			if (document !== this.session.id && assets.length > 0) await this.session.assets.copyFrom(document, [...new Set(assets)]);
			if (clip.kind === "pika-slides-slide") {
				const id = this.run(() => insertSlideClip(this.#content(), clip, this.get().slideId));
				if (this.get().slidesPicked) this.pickSlides([id], id);
				else this.open(id);
				return true;
			}
			// In its own place on another slide, and a little aside on the same one.
			const ids = new Set(clip.elements.map((entry) => entry.id));
			this.#pastes = this.slide()!.elements.some((el) => ids.has(el.id)) ? this.#pastes + 1 : 0;
			const shift = this.#pastes * STEP;
			this.select(this.run(() => pasteElements(this.#content(), slideId!, clip, [shift, shift])));
			return true;
		}
		if (image) {
			await this.insertImage(image);
			return true;
		}
		if (text.trim()) {
			this.insertText(text);
			return true;
		}
		return false;
	}
}

async function decodedSize(file: Blob): Promise<[number, number]> {
	const url = URL.createObjectURL(file);
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		return [image.naturalWidth || 640, image.naturalHeight || 360];
	} catch {
		throw new Error("The image cannot be read. The file may be damaged.");
	} finally {
		URL.revokeObjectURL(url);
	}
}

/** What a gesture does to elements. The attached ends of a line follow what they are attached to instead. */
export function changesOf(leaves: readonly SlideElement[], made: Transform): Map<string, Change> {
	const out = new Map<string, Change>();
	const end = ([x, y]: [number, number]): [number, number] => {
		const to = made.point({ x, y });
		return [to.x, to.y];
	};
	for (const el of leaves) {
		if (el.type !== "line") out.set(el.id, made.box(el));
		else if (!el.from || !el.to) out.set(el.id, { ...(el.from ? {} : { p1: end(el.p1) }), ...(el.to ? {} : { p2: end(el.p2) }) });
	}
	return out;
}

export const moveChanges = (slide: Slide, ids: readonly string[], dx: number, dy: number): Map<string, Change> =>
	changesOf(leavesOf(slide, ids), moveBy(dx, dy));

/** The slide as the owner sees it now: with what is being dragged, and what an input method is composing. */
export function shownSlide(slide: Slide, state: Pick<ViewState, "preview" | "editing" | "text">): Slide {
	const { preview, editing, text } = state;
	const composing = editing && text?.composing ? editing : null;
	if (!preview && !composing) return slide;
	const elements = slide.elements.map((el): SlideElement => {
		const change = preview?.get(el.id);
		const { cols, ...rest } = (change ?? {}) as { cols?: number[] };
		const copy = { ...el, ...rest } as SlideElement;
		if (cols && copy.type === "table") copy.cols = copy.cols.map((col, i) => ({ ...col, w: cols[i]! }));
		if (composing?.id === el.id) {
			if (copy.type === "table") copy.cells = { ...copy.cells, [composing.cell!]: text!.rich };
			else if (copy.type === "text" || copy.type === "shape") copy.text = text!.rich;
		}
		return copy;
	});
	settle(elements);
	return { ...slide, elements };
}

const views = new WeakMap<DocumentSession, SlidesView>();
export function viewOf(session: DocumentSession): SlidesView {
	let view = views.get(session);
	if (!view) {
		view = new SlidesView(session);
		views.set(session, view);
	}
	return view;
}
