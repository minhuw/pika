import type { Literal } from "mdast";
import type { Extension as FromMarkdownExtension } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import type { Code, Construct, Effects, Extension, State, TokenizeContext, Tokenizer } from "micromark-util-types";
import { MAX_LABEL_CHARS, MAX_WIKILINK_CHARS, parseWikilink } from "./wikilink.ts";

/** `[[Target#Heading|Alias]]`; `value` is its source. */
export interface WikilinkNode extends Literal {
	type: "wikilink";
}
declare module "mdast" {
	interface PhrasingContentMap {
		wikilink: WikilinkNode;
	}
	interface RootContentMap {
		wikilink: WikilinkNode;
	}
}
declare module "micromark-util-types" {
	interface TokenTypeMap {
		wikilink: "wikilink";
	}
}

const BACKSLASH = 92;
const BANG = 33;
const OPEN = 91;
const CLOSE = 93;
const PAREN = 40;
const PIPE = 124;
const LETTER = 97;

/** The same rule as `wikilinkAt`. `onEnd` gets the offset behind the link. */
function wikilink(onEnd?: (offset: number) => void): Construct {
	function tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
		const from = this.now();
		const open: State = (code) => {
			effects.enter("wikilink");
			effects.consume(code);
			return second;
		};
		const second: State = (code) => {
			if (code !== OPEN) return nok(code);
			effects.consume(code);
			return inside;
		};
		const inside: State = (code) => {
			if (code === null || code === OPEN || (code < 0 && code !== -1 && code !== -2)) return nok(code);
			if (this.now().offset - from.offset > MAX_WIKILINK_CHARS + 2) return nok(code);
			effects.consume(code);
			return code === CLOSE ? close : inside;
		};
		const close: State = (code) => {
			if (code !== CLOSE) return nok(code);
			effects.consume(code);
			const token = effects.exit("wikilink");
			return parseWikilink(this.sliceSerialize(token)) ? after : nok;
		};
		const after: State = (code) => {
			if (code === PAREN) return nok(code);
			return code === OPEN ? effects.check(reference, nok, end)(code) : end(code);
		};
		const end: State = (code) => {
			onEnd?.(this.now().offset);
			return ok(code);
		};
		return open;
	}
	return { name: "wikilink", tokenize };
}

/** The same rule as `isReferenceAt`. */
const reference: Construct = {
	partial: true,
	tokenize(effects, ok, nok) {
		const from = this.now();
		let isEmpty = true;
		const isEnding = (code: Code) => code === null || code === -5 || code === -4 || code === -3;
		const open: State = (code) => {
			effects.enter("wikilink");
			effects.consume(code);
			return inside;
		};
		const inside: State = (code) => {
			if (isEnding(code) || code === OPEN || this.now().offset - from.offset > MAX_LABEL_CHARS + 1) return nok(code);
			effects.consume(code);
			if (code === CLOSE) return isEmpty ? nok : after;
			if (code !== -2 && code !== -1 && code !== 32) isEmpty = false;
			return code === BACKSLASH ? escaped : inside;
		};
		const escaped: State = (code) => {
			if (code !== OPEN && code !== CLOSE && code !== BACKSLASH) return inside(code);
			effects.consume(code);
			return inside;
		};
		const after: State = (code) => {
			if (code === PAREN) return nok(code);
			if (code !== OPEN) return end(code);
			effects.consume(code);
			return next;
		};
		const next: State = (code) => (code === OPEN ? end(code) : nok(code));
		const end: State = (code) => {
			effects.exit("wikilink");
			return ok(code);
		};
		return open;
	},
};

/** Tried before every other bracket, so a definition of `[Target]` does not turn the inner brackets into a web link. */
export const wikilinkExtension: Extension = { text: { [OPEN]: wikilink() } };

/** GFM tables, except that the pipe of `[[Target|Alias]]` does not end its cell. */
export function tableExtension(): Extension {
	const table = gfmTable().flow?.null as Construct;
	const tokenizeTable: Tokenizer = table.tokenize;
	function tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
		let isDone = false;
		/** The wikilink that the row is in ends here. */
		let end = 0;
		let checked = -1;
		let escaped = -1;
		/** The table sees a letter where the pipe of a link is. */
		let isHidden = false;
		const link = { ...wikilink((offset) => (end = offset)), partial: true };
		const leave =
			(state: State): State =>
			(code) => {
				isDone = true;
				return state(code);
			};
		const within =
			(state: State): State =>
			(code: Code) => {
				const at = this.now().offset;
				if (code === OPEN && checked !== at && at >= end && escaped !== at && this.previous !== BANG) {
					checked = at;
					return effects.check(link, within(state), within(state))(code);
				}
				if (code === BACKSLASH && escaped !== at) escaped = at + 1;
				isHidden = code === PIPE && at < end;
				const next = state(isHidden ? LETTER : code);
				return isDone || !next ? next : within(next);
			};
		const consume: Effects["consume"] = (code) => effects.consume(isHidden ? PIPE : code);
		return within(tokenizeTable.call(this, { ...effects, consume }, leave(ok), leave(nok)));
	}
	return { flow: { null: { ...table, tokenize } } };
}

export const wikilinkFromMarkdown: FromMarkdownExtension = {
	enter: {
		wikilink(token) {
			this.enter({ type: "wikilink", value: this.sliceSerialize(token) }, token);
		},
	},
	exit: {
		wikilink(token) {
			this.exit(token);
		},
	},
};
