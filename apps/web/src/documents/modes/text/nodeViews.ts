/** Nodes of the rich view that are more than their DOM: tasks, code, formulas, diagrams, images, and Markdown source. */
import { type DocumentSession, newId } from "@pika/documents";
import type { Node } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import type { EditorView, NodeView, NodeViewConstructor } from "prosemirror-view";
import { keepLoading, LateError, onConnectionBack } from "../../../lib/late";
import { followField } from "../../../lib/plainField";
import { OutboxField } from "../../../lib/useField";
import { sessionHolderOf, sessionPlaceOf } from "../../sessionHolder";
import { wikilinkWords } from "./links";
import { localImagesOf } from "./localImages";
import { ASSET_SCHEME, isDark, renderDiagram, renderMath, showImage } from "./render";

type GetPos = () => number | undefined;
const GONE = "its place was changed or deleted while you were writing";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function setAttrs(view: EditorView, getPos: GetPos, attrs: Record<string, unknown>): void {
	const pos = getPos();
	const node = pos === undefined ? null : view.state.doc.nodeAt(pos);
	if (pos !== undefined && node) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs }, node.marks));
}

class ItemView implements NodeView {
	readonly dom = document.createElement("li");
	readonly contentDOM: HTMLElement;
	private readonly box: HTMLInputElement;
	constructor(
		private node: Node,
		view: EditorView,
		getPos: GetPos,
	) {
		this.box = element("input", "doc-task");
		this.box.type = "checkbox";
		this.box.contentEditable = "false";
		this.box.setAttribute("aria-label", "Done");
		this.box.addEventListener("mousedown", (event) => event.preventDefault());
		this.box.addEventListener("click", (event) => {
			event.preventDefault();
			// The state follows the document, not the click.
			if (view.editable) setTimeout(() => setAttrs(view, getPos, { checked: !this.node.attrs.checked }));
		});
		this.contentDOM = element("div", "doc-item");
		this.dom.append(this.box, this.contentDOM);
		this.show();
	}
	private show(): void {
		const { checked } = this.node.attrs;
		this.box.hidden = checked === null;
		this.box.checked = checked === true;
		this.dom.classList.toggle("doc-task-item", checked !== null);
		this.dom.toggleAttribute("data-done", checked === true);
	}
	update(node: Node): boolean {
		if (node.type !== this.node.type) return false;
		this.node = node;
		this.show();
		return true;
	}
	stopEvent(event: Event): boolean {
		return event.target === this.box;
	}
	ignoreMutation(record: { type: string; target: globalThis.Node }): boolean {
		return record.type !== "selection" && !this.contentDOM.contains(record.target);
	}
}

export const CODE_LANGUAGES = [
	"",
	"bash",
	"c",
	"cpp",
	"css",
	"diff",
	"go",
	"html",
	"java",
	"javascript",
	"json",
	"markdown",
	"mermaid",
	"python",
	"ruby",
	"rust",
	"sql",
	"toml",
	"typescript",
	"yaml",
];

const PLAIN = "Plain text";

const languageOf = (node: Node): string => /^\S*/.exec(node.attrs.info ?? "")?.[0] ?? "";

/** Code, formula, or diagram: the text stays editable, and what it stands for is drawn below it. */
class CodeView implements NodeView {
	readonly dom: HTMLElement;
	readonly contentDOM: HTMLElement;
	private readonly select: HTMLSelectElement | undefined;
	private readonly preview: HTMLElement;
	private drawn: string | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly themes: MutationObserver;
	private gone = false;
	/** Stops waiting for the connection. */
	private waiting: (() => void) | undefined;
	constructor(
		private node: Node,
		view: EditorView,
		getPos: GetPos,
	) {
		this.dom = element("div", "doc-code");
		const pre = element("pre", "");
		this.contentDOM = pre.appendChild(document.createElement("code"));
		this.contentDOM.spellcheck = false;
		this.preview = element("div", "doc-code-preview");
		this.preview.contentEditable = "false";
		this.preview.addEventListener("mousedown", (event) => {
			event.preventDefault();
			const pos = getPos();
			if (pos === undefined) return;
			const { state } = view;
			const $end = state.doc.resolve(pos + 1 + this.node.content.size);
			view.dispatch(state.tr.setSelection(TextSelection.near($end, -1)));
			view.focus();
		});
		if (node.type.name === "code_block") {
			this.select = element("select", "doc-code-language");
			this.select.setAttribute("aria-label", "Language of the code");
			this.select.contentEditable = "false";
			this.select.addEventListener("change", () => {
				const rest = String(this.node.attrs.info).replace(/^\S*/, "");
				setAttrs(view, getPos, { info: `${this.select?.value ?? ""}${rest}`.trim() });
			});
			this.dom.append(this.select);
		}
		this.dom.append(pre, this.preview);
		this.themes = new MutationObserver(() => {
			if (languageOf(this.node) !== "mermaid") return;
			this.drawn = undefined;
			this.draw(0);
		});
		this.themes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
		this.show(view.editable);
		this.draw(0);
	}
	private get kind(): "math" | "diagram" | "code" {
		return this.node.type.name === "math_block" ? "math" : languageOf(this.node) === "mermaid" ? "diagram" : "code";
	}
	private show(editable?: boolean): void {
		this.dom.dataset.kind = this.kind;
		if (!this.select) return;
		const language = languageOf(this.node);
		if (editable !== undefined) this.select.disabled = !editable;
		// A native select is as wide as its longest option; the arrow belongs beside the name.
		this.select.style.setProperty("--chars", String((language || PLAIN).length));
		this.select.replaceChildren(
			...[...new Set([...CODE_LANGUAGES, language])].map((name) => new Option(name || PLAIN, name, name === language, name === language)),
		);
	}
	private draw(delay = 300): void {
		const { kind } = this;
		const text = this.node.textContent;
		if (kind === "code" || !text.trim()) {
			this.preview.replaceChildren();
			this.drawn = undefined;
			return;
		}
		if (this.drawn === `${kind} ${text}`) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(async () => {
			this.drawn = `${kind} ${text}`;
			const current = () => !this.gone && this.drawn === `${kind} ${text}`;
			try {
				if (kind === "math") return await renderMath(this.preview, text, true);
				const svg = await renderDiagram(text, isDark());
				// Mermaid sanitizes the SVG itself (securityLevel "strict").
				if (current()) this.preview.innerHTML = svg;
			} catch (error) {
				if (!current()) return;
				this.preview.replaceChildren(element("p", "doc-problem", error instanceof Error ? error.message : String(error)));
				if (error instanceof LateError) this.waitForConnection();
			}
		}, delay);
	}
	/** Draws it again when what draws it can be loaded. */
	private waitForConnection(): void {
		this.waiting?.();
		this.waiting = onConnectionBack(() => {
			this.waiting?.();
			this.waiting = undefined;
			this.drawn = undefined;
			this.draw(0);
		});
	}
	update(node: Node): boolean {
		if (node.type !== this.node.type) return false;
		const relabel = node.attrs.info !== this.node.attrs.info;
		this.node = node;
		if (relabel) this.show();
		this.draw();
		return true;
	}
	stopEvent(event: Event): boolean {
		return event.target === this.select;
	}
	ignoreMutation(record: { type: string; target: globalThis.Node }): boolean {
		return record.type !== "selection" && !this.contentDOM.contains(record.target);
	}
	destroy(): void {
		this.gone = true;
		this.waiting?.();
		clearTimeout(this.timer);
		this.themes.disconnect();
	}
}

/** A leaf that is edited as text: clicked, or entered with the keyboard, it becomes a field with its source. */
class SourceView implements NodeView {
	readonly dom: HTMLElement;
	private field: HTMLTextAreaElement | undefined;
	private kept: OutboxField | undefined;
	/** Stops loading what draws a formula. */
	private stop: (() => void) | undefined;
	/** The text the field opened with. */
	private began = "";
	constructor(
		private node: Node,
		private readonly view: EditorView,
		private readonly getPos: GetPos,
		private readonly attr: "tex" | "source",
		private readonly session: DocumentSession,
	) {
		this.dom = element(node.isInline ? "span" : "div", node.isInline ? "doc-inline-source" : "doc-block-source");
		this.dom.contentEditable = "false";
		this.dom.addEventListener("dblclick", () => this.open());
		this.show();
	}
	private show(): void {
		const text = String(this.node.attrs[this.attr]);
		this.dom.dataset.kind = this.node.type.name;
		this.stop?.();
		this.stop = undefined;
		if (this.attr === "tex")
			this.stop = keepLoading(
				() => renderMath(this.dom, text, this.node.attrs.display),
				() => this.dom.replaceChildren(text),
			);
		else this.dom.replaceChildren(this.node.isInline ? text : element("pre", "", text));
	}
	open(): void {
		if (this.field || !this.view.editable) return;
		const field = element("textarea", "doc-source-field");
		this.began = String(this.node.attrs[this.attr]);
		field.value = this.began;
		field.rows = this.node.isInline ? 1 : Math.min(20, field.value.split("\n").length);
		field.setAttribute("aria-label", this.attr === "tex" ? "Formula" : "Markdown source");
		followField(field);
		field.addEventListener("keydown", (event) => {
			if (event.isComposing || event.keyCode === 229) return;
			if (event.key === "Escape" || (event.key === "Enter" && (this.node.isInline || event.metaKey || event.ctrlKey))) {
				event.preventDefault();
				event.stopPropagation();
				this.close(event.key !== "Escape");
				this.view.focus();
			}
		});
		field.addEventListener("blur", () => this.close(true));
		const label = this.attr === "tex" ? "Formula" : "Markdown source";
		const place = { key: `source:${newId("src")}`, label, write: (words: string) => this.write(words) };
		const where = sessionPlaceOf(this.session);
		const kept = new OutboxField(
			sessionHolderOf(this.session),
			() => place,
			this.began,
			() => this.close(true),
			{
				owner: this.session,
				...(where !== undefined && { where }),
			},
		);
		field.addEventListener("input", () => kept.typed(field.value));
		kept.open();
		this.kept = kept;
		this.field = field;
		// A formula that comes only now would be drawn over the field.
		this.stop?.();
		this.dom.replaceChildren(field);
		field.focus();
		field.select();
	}
	private close(save: boolean): void {
		const { field, kept, node } = this;
		if (!field) return;
		this.field = undefined;
		if (save) kept!.leave(field.value);
		else kept!.discard();
		if (this.node === node) this.show();
	}
	private write(words: string): string | undefined {
		const value = words.trim();
		// Not with the present text: somebody else may have written that meanwhile, and it stays.
		if (!value || value === this.began) return undefined;
		const pos = this.getPos();
		if (pos === undefined || this.view.state.doc.nodeAt(pos)?.type !== this.node.type) return GONE;
		setAttrs(this.view, this.getPos, { [this.attr]: value });
		return undefined;
	}
	/** Others deleted it, or wrote what is around it anew. A view that goes as a whole has closed its fields before (`finishFields`). */
	destroy(): void {
		this.stop?.();
		if (!this.field) return;
		this.kept!.words = this.field.value;
		this.field = undefined;
		this.kept!.lost(GONE);
	}
	selectNode(): void {
		this.dom.classList.add("ProseMirror-selectednode");
	}
	deselectNode(): void {
		this.dom.classList.remove("ProseMirror-selectednode");
	}
	update(node: Node): boolean {
		if (node.type !== this.node.type) return false;
		const same = node.sameMarkup(this.node);
		this.node = node;
		if (!same && !this.field) this.show();
		return true;
	}
	stopEvent(event: Event): boolean {
		return this.field !== undefined && this.field === event.target;
	}
	ignoreMutation(): boolean {
		return true;
	}
}

class ImageView implements NodeView {
	readonly dom: HTMLElement;
	private readonly image = document.createElement("img");
	private readonly note = element("span", "doc-image-note");
	private stop?: () => void;
	constructor(
		private node: Node,
		private readonly session: DocumentSession,
	) {
		this.dom = element("span", "doc-image");
		this.dom.append(this.image, this.note);
		this.show();
	}
	private show(): void {
		this.stop?.();
		this.stop = undefined;
		const { src, alt, title } = this.node.attrs;
		this.image.alt = alt;
		this.image.title = title ?? "";
		this.image.hidden = false;
		this.note.textContent = "";
		let active = true;
		const fail = (reason: string) => {
			if (!active || this.node.attrs.src !== src) return;
			this.image.hidden = true;
			this.note.textContent = alt ? `${alt} (${reason})` : reason;
		};
		const clearFail = () => {
			if (!active || this.node.attrs.src !== src) return;
			this.image.hidden = false;
			this.note.textContent = "";
		};
		this.image.onerror = () => fail("The image could not be shown");
		const local = localImagesOf(this.session);
		if (local && !src.startsWith(ASSET_SCHEME)) {
			const handled = local.bind(this.image, src, { onError: fail, onShow: clearFail });
			if (handled) {
				this.stop = () => {
					active = false;
					handled();
				};
				return;
			}
		}
		this.stop = () => {
			active = false;
		};
		void showImage(this.image, this.session, src).then((problem) => problem && fail(problem));
	}
	update(node: Node): boolean {
		if (node.type !== this.node.type) return false;
		const same = node.sameMarkup(this.node);
		this.node = node;
		if (!same) this.show();
		return true;
	}
	destroy(): void {
		this.stop?.();
		this.stop = undefined;
	}
	ignoreMutation(): boolean {
		return true;
	}
}

/** `[[Title]]` reads as a link. What a click on it does is a matter of the view around it (`links.ts`). */
class WikilinkView implements NodeView {
	readonly dom = element("span", "doc-wikilink");
	constructor(private node: Node) {
		this.dom.contentEditable = "false";
		this.dom.setAttribute("role", "link");
		this.show();
	}
	private show(): void {
		const { raw } = this.node.attrs;
		this.dom.dataset.wikilink = raw;
		this.dom.title = raw;
		this.dom.textContent = wikilinkWords(this.node);
	}
	update(node: Node): boolean {
		if (node.type !== this.node.type) return false;
		this.node = node;
		this.show();
		return true;
	}
	ignoreMutation(): boolean {
		return true;
	}
}

export function nodeViews(session: DocumentSession): Record<string, NodeViewConstructor> {
	const code: NodeViewConstructor = (node, view, getPos) => new CodeView(node, view, getPos);
	const source =
		(attr: "tex" | "source"): NodeViewConstructor =>
		(node, view, getPos) =>
			new SourceView(node, view, getPos, attr, session);
	return {
		list_item: (node, view, getPos) => new ItemView(node, view, getPos),
		code_block: code,
		math_block: code,
		math_inline: source("tex"),
		raw_inline: source("source"),
		raw_block: source("source"),
		image: (node) => new ImageView(node, session),
		wikilink: (node) => new WikilinkView(node),
	};
}
