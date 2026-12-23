// The `@token` rule of room messages, the same as the server's: highlighting and the composer both read it from here.

/** An `@` that starts a mention, and the characters a token may have after it. */
const MENTION = /(?<![A-Za-z0-9._\-+/@=`])@([A-Za-z0-9._-]{0,128})/g;

export interface Mention {
	/** Where its `@` is. */
	index: number;
	token: string;
}

/** The mentions in `text`. `before` is the character in front of it, when `text` was cut out of a longer one. */
export function findMentions(text: string, before = ""): Mention[] {
	return [...(before + text).matchAll(MENTION)]
		.map((match) => ({ index: match.index - before.length, token: match[1]!.replace(/[._-]+$/, "") }))
		.filter((mention) => mention.index >= 0 && mention.token !== "");
}

/** The mention being typed at the end of `text`, with what follows its `@` so far. */
export function openMention(text: string): { index: number; query: string } | null {
	const match = [...text.matchAll(MENTION)].at(-1);
	if (!match || match.index + match[0].length !== text.length) return null;
	return { index: match.index, query: match[1]! };
}
