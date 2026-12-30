/**
 * The app's side of the locked frame (`doc-frame.html`). Everything that comes out of the frame may be written by the
 * page itself, so each message is checked for shape and holds only numbers and short texts; it never decides more than
 * where something is drawn.
 */
import bridge from "./bridge.js?raw";
import { pageHead } from "./policy";

/** Runs before the page's own code. */
export const frameHead = (still: boolean): string => pageHead(bridge, still);
export const PAGE_HEAD_LINES = bridge.split("\n").length - 1;

export interface FrameRect {
	x: number;
	y: number;
	width: number;
	height: number;
}
export interface FrameHit {
	id: number | null;
	/** A place in the text of element `id`: which of its direct texts, and where in it. */
	caret: { id: number; text: number; offset: number } | null;
}
export type FrameEvent =
	| { type: "shown"; version: number }
	| { type: "layout"; x: number; y: number }
	| { type: "link" }
	| { type: "error"; message: string; line: number }
	| { type: "blocked"; directive: string; address: string };

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields | null => (typeof value === "object" && value !== null ? (value as Fields) : null);
const number = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e7 ? value : null;
const index = (value: unknown): number | null => (Number.isInteger(value) && (value as number) >= 0 ? (value as number) : null);
/** One line without control characters, since it ends up in front of the owner and of agents. */
const text = (value: unknown, limit: number): string =>
	typeof value === "string" ? value.slice(0, limit).replace(/[\p{Cc}\p{Cf}]+/gu, " ") : "";

export function readRect(value: unknown): FrameRect | null {
	const rect = object(value);
	const [x, y, width, height] = [number(rect?.x), number(rect?.y), number(rect?.width), number(rect?.height)];
	return x === null || y === null || width === null || height === null || width < 0 || height < 0 ? null : { x, y, width, height };
}
export function readHit(value: unknown): FrameHit {
	const hit = object(value);
	const caret = object(hit?.caret);
	const [id, part, offset] = [index(caret?.id), index(caret?.text), index(caret?.offset)];
	return { id: index(hit?.id), caret: id === null || part === null || offset === null ? null : { id, text: part, offset } };
}
export function readEvent(value: unknown): FrameEvent | null {
	const message = object(value);
	if (message?.pika === "doc-frame" && message.type === "shown") {
		const version = index(message.version);
		return version === null ? null : { type: "shown", version };
	}
	if (message?.pika !== "doc-page") return null;
	switch (message.type) {
		case "layout":
			return { type: "layout", x: number(message.x) ?? 0, y: number(message.y) ?? 0 };
		case "link":
			return { type: "link" };
		case "error":
			return { type: "error", message: text(message.message, 300) || "Script error", line: index(message.line) ?? 0 };
		case "blocked":
			return { type: "blocked", directive: text(message.directive, 60), address: text(message.address, 200) };
		default:
			return null;
	}
}

const ANSWER_MS = 3_000;

export class PageFrame {
	readonly #frame: HTMLIFrameElement;
	readonly #onEvent: (event: FrameEvent) => void;
	/** Resolves as soon as the outer frame can receive a still render, before the network probe finishes. */
	readonly ready: Promise<void>;
	#ready: (() => void) | undefined;
	/** Whether the browser keeps this frame off the network. Only the frame's first word counts: it comes before any page. */
	readonly enclosed: Promise<boolean>;
	#started: ((enclosed: boolean) => void) | undefined;
	#enclosedValue: boolean | undefined;
	/** The probe's settled result, or undefined while it is still running. */
	get enclosedState(): boolean | undefined {
		return this.#enclosedValue;
	}
	/** False while nothing came from the frame: it still loads, or the browser shows an error page in it. */
	get started(): boolean {
		return this.#ready === undefined || this.#started === undefined;
	}
	#counter = 0;
	#waiting = new Map<number, { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
	readonly #receive = ({ source, origin, data }: MessageEvent) => {
		// Every frame of the page's own has the origin "null" too; only the outer frame is this window.
		if (source !== this.#frame.contentWindow || origin !== "null") return;
		const message = object(data);
		if (message?.pika === "doc-frame" && message.type === "ready") {
			this.#ready?.();
			this.#ready = undefined;
			return;
		}
		if (message?.pika === "doc-frame" && message.type === "shell") {
			this.#ready?.();
			this.#ready = undefined;
			if (this.#started) {
				this.#enclosedValue = message.enclosed === true;
				this.#started(this.#enclosedValue);
				this.#started = undefined;
			}
			return;
		}
		if (message?.pika === "doc-page" && message.type === "answer") {
			const entry = this.#waiting.get(index(message.request) ?? -1);
			if (!entry) return;
			this.#waiting.delete(message.request as number);
			clearTimeout(entry.timer);
			entry.resolve(message.answer);
			return;
		}
		const event = readEvent(data);
		if (event) this.#onEvent(event);
	};

	constructor(frame: HTMLIFrameElement, onEvent: (event: FrameEvent) => void) {
		this.#frame = frame;
		this.#onEvent = onEvent;
		this.ready = new Promise((resolve) => {
			this.#ready = resolve;
		});
		this.enclosed = new Promise((resolve) => {
			this.#started = resolve;
		});
		window.addEventListener("message", this.#receive);
	}

	#post(message: Fields): void {
		this.#frame.contentWindow?.postMessage({ pika: "doc-frame", ...message }, "*");
	}

	/** Call it after `ready` has resolved; `still` must be true until `enclosed` has resolved true. */
	render(page: { html: string; still: boolean; version: number; x: number; y: number }): void {
		this.#post({ type: "render", ...page });
	}

	/** Undefined when the page does not answer in time, as while it runs a long script. */
	ask(type: "hit" | "rects" | "text" | "reveal" | "ping", fields: Fields = {}): Promise<unknown> {
		const request = ++this.#counter;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.#waiting.delete(request);
				resolve(undefined);
			}, ANSWER_MS);
			this.#waiting.set(request, { resolve, timer });
			this.#post({ type, request, ...fields });
		});
	}
	tell(type: "wheel", fields: Fields): void {
		this.#post({ type, request: 0, ...fields });
	}

	dispose(): void {
		window.removeEventListener("message", this.#receive);
		for (const { resolve, timer } of this.#waiting.values()) {
			clearTimeout(timer);
			resolve(undefined);
		}
		this.#waiting.clear();
	}
}
