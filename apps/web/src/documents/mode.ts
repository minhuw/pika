/**
 * The interface between a document mode and the shared shell. A mode draws its sidebar, its canvas, and its controls;
 * comments, history, agent changes, presence, the title, and the docked agent belong to the shell.
 */
import type { tableType } from "@pika/docs-table";
import type {
	AgentChange,
	Author,
	DocAnchor,
	DocumentSession,
	DocumentTypeModule,
	KnownDocumentType,
	Proposal,
	ProposalPart,
} from "@pika/documents";
import type { ComponentType, ReactNode } from "react";
import type * as Y from "yjs";
import type { Changed } from "./canvas/changedPlace";
import type { DocumentMachines } from "./host";
import type { DocumentLinking } from "./library";
import type { ProposalActions } from "./ProposalCard";

/** The content of a table is not in the `Y.Doc`, so it has no `DocumentTypeModule`: `session.anchors` says where its places are. */
export type ModeModule = (DocumentTypeModule & { readonly type: Exclude<KnownDocumentType, typeof tableType.type> }) | typeof tableType;

export interface DocumentMode {
	/** Keep the same place across Current, Proposed and refreshed comparisons. */
	followReview?(from: DocumentSession, to: DocumentSession): void;
	/** Where a transaction that just ended changed the text: one place in each text. The shell shows the first after an undo in Review. */
	changedPlaces?(transaction: Y.Transaction): DocAnchor[];
	/** The headless half of the type; the shell resolves anchors with the same function as the agents. */
	module: ModeModule;
	/** The body of the left sidebar: words that lead through the document. The shell draws its frame and header. */
	Sidebar?: ComponentType<ModeProps>;
	/** Something beside the canvas, such as the pages of the document as pictures. It draws its own frame and width. */
	Strip?: ComponentType<ModeProps>;
	/** The whole main area. */
	Canvas: ComponentType<ModeProps>;
	/** Controls such as a view switch or formatting, in the top bar, or in a row below it where the window is narrow. */
	Toolbar?: ComponentType<ModeProps>;
	/** The status line at the bottom of the center workspace, under every view. */
	StatusLine?: ComponentType<ModeProps>;
	/** The toolbar is small: it leaves the bar only where the title would be cut, not below a fixed width. */
	smallToolbar?: boolean;
	/** The narrowest bar that has room for the toolbar, where it is not 900px. */
	toolbarMinPx?: number;
	/** Controls for what is selected, in the one bar that floats at the selection, before the actions of the shell. */
	SelectionTools?: ComponentType<ModeProps>;
	/** First items of the menu "More". An item that calls `toCanvas` gives the focus to the canvas at once, and it stays there when the menu has closed. */
	MenuItems?: ComponentType<ModeProps & { toCanvas: () => void }>;
	/** What stands over the canvas once the server takes no more edits, where the words of the shell do not fit the type. Null: they do. */
	rejected?(session: DocumentSession): ReactNode;
	imports?: readonly ModeImport[];
	exports?: readonly ModeExport[];
}

export interface ModeImport {
	id: string;
	/** "Markdown file" */
	label: string;
	/** As in an accept attribute: ".md,.markdown". */
	accept: string;
	/**
	 * Fills a new document. If it rejects, the shell deletes the document and shows the message.
	 * A table ignores `doc` and writes through `session.table`.
	 */
	run(files: File[], doc: Y.Doc, session: DocumentSession): Promise<void>;
}

export interface ModeExport {
	id: string;
	/** "PowerPoint (.pptx)" */
	label: string;
	/** Made from what the mounted view has, so only the open document offers it. */
	needsOpen?: true;
	/** Nothing returned means that the mode handled the output itself, such as with the print dialog. */
	run(props: ModeProps & { displayed?: DocumentSession }): Promise<{ filename: string; blob: Blob } | void>;
}

/** Sidebar, canvas, and toolbar are mounted as siblings; share view state through a store kept per session. */
export interface ModeProps {
	/** The comparison includes ghosts of removed elements. Only these two
	 * versions are suitable for output. Close the proposed session after use. */
	output?: { current: DocumentSession; count: number; openProposed(): DocumentSession };
	session: DocumentSession;
	shell: ModeShell;
	/** When set, the status line draws its items into the Code bar's slots instead of a footer of its own. */
	statusSlots?: { left: HTMLElement; right: HTMLElement };
	/** The focused split pane owns the shared Code status bar and diagnostics; others stay silent. */
	activePane?: boolean;
}

export interface ModeShell {
	/** An old version, or a document the server no longer accepts edits for. */
	readOnly: boolean;
	/** On every change of the selection; null when nothing is selected. */
	setSelection(selection: ModeSelection | null): void;
	/** Open threads to mark. One whose place is gone may be among them. */
	threads: readonly ThreadMark[];
	/** The places of agent changes that were neither kept nor reverted. One change can have several. */
	changes: readonly ChangeMark[];
	/** The same changes whole, and those that left no place, for a view that draws them itself (`ModeHandle.revealChange`). */
	pending: readonly AgentChange[];
	/** Only provided while the temporary changed-rows filter is on. */
	showAllRows?(): void;
	highlightPlace?(key?: string): void;
	/** Optional in a live view. Never part of the document's content. */
	review?: { groups: readonly Proposal[]; actions: ProposalActions; show: () => void };
	/** The change that the owner looks at. */
	activeChange: string | null;
	/** Reserve space only for visible notes, including the ones that share a stack. */
	notesVisible?: boolean;
	/** Keep the editor at full width when the first mark arrives. */
	notesOverlay?: boolean;
	/** Width in px of folded marks floating on the right edge, so scrollable content can end to their left. */
	notesEdge?: number;
	/** The owner clicked a mark. */
	activateThread(id: string | null): void;
	activateChange(id: string | null): void;
	showHistory(): void;
	/** Called once per mounted view; the last one bound is the live one. Returns the unbind function. */
	bind(handle: ModeHandle): () => void;
	/** The function that comes back takes the message away again, if it is still there. */
	notify(message: string, tone: "info" | "error"): (() => void) | void;
	/** Fills the docked agent's composer, with a chip for the place when there is one. Sends nothing. */
	askAgent(request: { prompt: string; anchor?: DocAnchor; quote?: string }): void;
	/** Places moved without a scroll event on the page, as inside a frame: `rect` and `rectOf` are read again. */
	layoutChanged(): void;
	/** While on, the shell takes no keys and shows nothing over the canvas. Ends when the canvas unmounts. */
	setPresenting(on: boolean): void;
	/** The two actions on the selection, for a mode that shows them itself (`ModeSelection.ownActions`). Absent where the viewer may not. */
	startComment?(): void;
	askAboutSelection?(): void;
	/** Links to other documents. Absent for the files of a checkout, which are no documents of the library. */
	links?: DocumentLinking;
	/** Absent where the shell has no nodes to offer; its list is empty while none is connected. */
	machines?: DocumentMachines;
}

export interface ThreadMark {
	id: string;
	anchor: DocAnchor;
	active: boolean;
	/** An agent wrote last, so the thread waits for the owner; otherwise it waits for somebody else. */
	waiting?: boolean;
}

export interface ChangeMark {
	proposed?: string;
	part?: ProposalPart;
	id: string;
	anchor: DocAnchor;
	author: Author;
	active: boolean;
}

export interface ModeSelection {
	/** Where a comment attaches. */
	anchor: DocAnchor;
	/** Further selected things, for the agent. */
	more?: readonly DocAnchor[];
	quote: string;
	/** "Slide 3 · Title" */
	label: string;
	/** For an agent that is asked at once: what label and quote leave out, before the quote. A comment does not keep it. */
	about?: string;
	/** The union of what is selected, in viewport coordinates; null while it is off screen. */
	rect(): DOMRect | null;
	/** Not made to act on it, such as by a search: it can be commented on, but no actions are shown at it. */
	quiet?: boolean;
	/** What else can be edited there, in viewport coordinates: the bar at the selection stays off it as long as any place is free. */
	avoid?(): DOMRect[];
	/** The mode shows the actions on this selection itself, so the shell floats none at it. */
	ownActions?: true;
	/** A picture of the selection for the agent, where its text says too little. */
	image?: { mimeType: string; data: string };
}

export interface ModeHandle {
	/**
	 * Scrolls to the place and selects it; false when it no longer exists. A promise where the place must be asked for first:
	 * a later call supersedes it, and the shell then ignores its answer. Pass false to leave focus on a review card,
	 * including when the view has to load another row or file before scrolling.
	 */
	reveal(anchor: DocAnchor, focus?: boolean): boolean | Promise<boolean>;
	rectOf(anchor: DocAnchor): DOMRect | null;
	/** What a transaction that just ended changed, for `showChange`. For a view that shows it as it does a step of undo, with rules of its own. */
	readChange?(transaction: Y.Transaction): Changed;
	/** Shows where changes were undone in Review, unless it is in view. */
	showChange?(changes: readonly Changed[]): void;
	focus(): void;
	/**
	 * An empty element inside the scroller of the view, beside the editable element and as tall as the content, in which
	 * the shell draws comments at the height of their marks. Wide enough for notes, or a strip for marks that
	 * open them. The view may show it only while there is something to draw. Without it the shell supplies a scrolling margin.
	 */
	notesHost?: HTMLElement;
	/** The marked words of the rich text view, outside the margin. */
	wordsHost?: HTMLElement;
	/**
	 * Where a comment stands in `notesHost`, for a view that `rectOf` does not tell: the first line of the place in viewport
	 * coordinates, also while it is out of view. "elsewhere" when the view shows another file, so there is nothing to draw;
	 * null when it cannot be told now, as during a composition, and the comment stays where it was. "elsewhere" may change
	 * only with a new handle.
	 */
	notePlace?(anchor: DocAnchor): DOMRect | "elsewhere" | null;
	/** In a split view, open the card over the preview and keep the source lines accessible. */
	noteSide?: "right";
	/**
	 * A source editor with no margin rail: marks are drawn inline in the text, and a chosen note opens as a popover
	 * beside its words (`rectOf`). The shell draws no strip or column for such a view.
	 */
	anchoredNotes?: true;
	/** The place of an anchor along the view's content, stable while scrolling, for stacking notes without a rail. */
	noteOffset?(anchor: DocAnchor): number | null;
	/** Scrolls a place in the shown source into view without taking focus, for an anchored note popover. */
	scrollTo?(anchor: DocAnchor): void;
	/** Calls `listener` when what is visible of the text moves (scroll, layout, content size), for an anchored note popover. */
	watchViewport?(listener: () => void): () => void;
	/** A live area for compact cards, excluding e.g. the open page beside the rows. */
	noteArea?: HTMLElement;
	/** The least width of the canvas beside a side panel, where the view needs more than usual: with less, the docked agent gives way. */
	canvasMinPx?: number;
	/**
	 * Scroll to changed words when the view draws them. The shell focuses the matching card.
	 * Return false if the place is gone or the view does not draw the change.
	 */
	revealChange?(id: string): boolean;
	/** The text view publishes its actual plan after layout, including the
	 * former place of a deleted paragraph. A missing id still awaits layout. */
	changePlaces?(): ReadonlyMap<string, { inline: boolean; look?: string; order: number }>;
	deletedChangeRect?(id: string): DOMRect | null;
}
