import { readFileSync } from "node:fs";
import { Engine, type GraphemeWidthMethod, type HeadlessTerminal } from "@gkoreli/ghostty-vt-js/headless";
import type { Snapshot } from "@pika/protocol/protocol";
import { serializeScreen, SNAPSHOT_HISTORY } from "./snapshot.ts";
import { GRAPHEME_WIDTH_METHOD } from "./widths.ts";

let engine: Engine | undefined;

/** The daemon starts synchronously. Each PTY gets its own instance of the same compiled module. */
export function createScreen(
	cols: number,
	rows: number,
	graphemeWidthMethod: GraphemeWidthMethod = GRAPHEME_WIDTH_METHOD,
): HeadlessTerminal {
	engine ??= new Engine(readFileSync(new URL(import.meta.resolve("@gkoreli/ghostty-vt-js/wasm"))));
	return engine.createTerminal({ columns: cols, rows, scrollback: SNAPSHOT_HISTORY, graphemeWidthMethod });
}

interface Effects {
	reply(bytes: Uint8Array): void;
	title(title: string): void;
}

/** Keep Pika's sequence with the exact screen it describes. An attach during a reply already sees the parsed chunk. */
export class PtyScreen {
	#terminal: HeadlessTerminal | undefined;
	#applied = 0;
	readonly #effects: Effects;
	readonly #replies: Uint8Array[] = [];
	readonly #titles: string[] = [];

	constructor(cols: number, rows: number, effects: Effects) {
		this.#effects = effects;
		this.#terminal = createScreen(cols, rows);
		this.#terminal.onReply((bytes) => this.#replies.push(bytes));
		this.#terminal.onEvent((event) => {
			if (event.type === "title") this.#titles.push(event.title);
		});
	}

	get applied(): number {
		return this.#applied;
	}

	get disposed(): boolean {
		return !this.#terminal;
	}

	snapshot(): Snapshot {
		const t = this.#terminal;
		if (!t) throw new Error("terminal screen disposed");
		return { data: serializeScreen(t), cols: t.columns, rows: t.rows, outputSequence: this.#applied };
	}

	write(seq: number, data: string): void {
		this.#apply((t) => {
			t.write(data);
			this.#applied = seq;
		});
	}

	resize(cols: number, rows: number): void {
		this.#apply((t) => t.resize(cols, rows));
	}

	/** VT.js reports effects in stream order. Pika delivers replies first and titles last, once parsing has committed. */
	#apply(change: (terminal: HeadlessTerminal) => void): void {
		if (!this.#terminal) return;
		try {
			change(this.#terminal);
		} catch (error) {
			this.#replies.length = this.#titles.length = 0;
			throw error;
		}
		if (!this.#replies.length && !this.#titles.length) return;
		const replies = this.#replies.splice(0);
		const titles = this.#titles.splice(0);
		for (const bytes of replies) if (!this.disposed) this.#effects.reply(bytes);
		for (const title of titles) if (!this.disposed) this.#effects.title(title);
	}

	dispose(): void {
		const terminal = this.#terminal;
		this.#terminal = undefined;
		terminal?.dispose();
	}
}
