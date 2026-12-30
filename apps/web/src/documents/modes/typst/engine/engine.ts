/**
 * What the Typst and the LaTeX mode need from a typesetting engine. Types only: the shared canvas and sidebar know
 * no more of an engine than this.
 * Offsets are UTF-16 code units, page coordinates are points from the top left, and pages count from 0.
 */
export interface EngineFile {
	path: string;
	content: { text: string } | { id: string; bytes: Uint8Array };
}
export interface EngineInput {
	main: string;
	files: readonly EngineFile[];
	/** The source changed while the input before this one was compiled. Its new pages are drawn first, or steady typing would never show one. */
	follows?: boolean;
}

export interface EnginePlace {
	path: string;
	start: number;
	end: number;
}
export interface EngineProblem {
	severity: "error" | "warning";
	message: string;
	hints: readonly string[];
	place?: EnginePlace;
}
export interface EnginePage {
	width: number;
	height: number;
	/** Changes when the page may look different. */
	hash: string;
}
export interface EngineResult {
	/** On false, `pages` is empty and the engine keeps the last good layout for every other call. */
	ok: boolean;
	pages: readonly EnginePage[];
	diagnostics: readonly EngineProblem[];
	milliseconds: number;
}
export interface EngineRect {
	page: number;
	x: number;
	y: number;
	width: number;
	height: number;
}
export type EngineHit =
	| { kind: "source"; place: EnginePlace }
	| { kind: "page"; page: number; x: number; y: number }
	| { kind: "url"; url: string };
export interface EngineHeading {
	level: number;
	title: string;
	start: number;
	end: number;
}

export interface TypesetEngine {
	/** Null when newer input replaced this one before it was typeset. Rejects when the engine itself failed. */
	compile(input: EngineInput): Promise<EngineResult | null>;
	/**
	 * Optional: stops an in-flight compilation/transfer.
	 * - `"abort"` (default): ends any running pass (e.g. main file, branch, or transport changed, or document closed).
	 * - `"references"`: ends only a follow-up reference pass while keeping an in-flight first pass running; returns whether it ended.
	 */
	cancel?(reason?: "abort" | "references"): boolean | void;
	/**
	 * Null when `signal` fired before it was drawn, or when there is no layout to draw because the engine stopped.
	 * An engine that makes bitmaps draws `pixelsPerPoint` device pixels per point; one that makes vectors ignores it.
	 */
	pageImage(page: number, signal: AbortSignal, pixelsPerPoint?: number): Promise<Blob | null>;
	/** What is at a point of a page. */
	hit(page: number, x: number, y: number): Promise<EngineHit | null>;
	/** Where a source range is on the pages. */
	locate(place: EnginePlace, limit: number): Promise<readonly EngineRect[]>;
	outline(path: string): Promise<readonly EngineHeading[]>;
	pdf(): Promise<Blob>;
	dispose(): void;
}
