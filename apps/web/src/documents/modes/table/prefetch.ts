/** Which lines to load around the visible ones: a few on both sides at rest, and up to a whole window ahead of a fast scroll. */
import { TABLE_LIMITS } from "@pika/documents/table";
import type { Span } from "./geometry";

/** Loaded on both sides in any case. */
const MARGIN = 60;
/** How long a scroll can go on at its speed within what was asked for. An answer takes a round trip and the reading of the rows. */
const LEAD_MS = 400;
/** With less than this part of the lead left, the next window is asked for. */
const KEPT = 0.6;
const STEP = 20;

/** `asked` is the window now, `speed` in lines per millisecond, negative upwards. The same window as long as it is enough. */
export function linesToLoad(visible: Span, total: number, asked: Span | undefined, speed: number): Span {
	const seen = visible.to - visible.from;
	const behind = speed === 0 ? MARGIN : STEP;
	const most = Math.max(0, TABLE_LIMITS.windowRows - seen - behind - 2 * STEP);
	const lead = Math.min(most, Math.max(MARGIN, Math.abs(speed) * LEAD_MS));
	const [before, after] = speed < 0 ? [lead, behind] : speed > 0 ? [behind, lead] : [MARGIN, MARGIN];
	const covers = (part: number) =>
		asked !== undefined &&
		asked.from <= Math.max(0, visible.from - before * part) &&
		asked.to >= Math.min(total, visible.to + after * part);
	if (asked && asked.to <= total && covers(speed === 0 ? 0.5 : KEPT)) return asked;
	return {
		from: Math.max(0, Math.floor((visible.from - before) / STEP) * STEP),
		to: Math.min(total, Math.ceil((visible.to + after) / STEP) * STEP),
	};
}

/** A step longer than this is a jump, such as by the scroll bar: it says nothing about where it goes on. */
const JUMP = 300;
const PAUSE_MS = 150;

/** The speed of a scroll from its last positions, in lines per millisecond. */
export class Speed {
	private last: { line: number; at: number } | undefined;
	private speed = 0;
	moved(line: number, at: number): number {
		const { last } = this;
		this.last = { line, at };
		if (!last || at - last.at > PAUSE_MS || Math.abs(line - last.line) > JUMP) this.speed = 0;
		else if (at > last.at) {
			const now = (line - last.line) / (at - last.at);
			// A turn counts at once; otherwise single events are too uneven.
			this.speed = now * this.speed < 0 ? now : this.speed * 0.6 + now * 0.4;
		}
		return this.speed;
	}
}
