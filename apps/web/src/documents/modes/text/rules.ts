/** Markdown typed in the rich view: "# ", "- ", "[ ] ", "```", "**bold**", and the like. */
import { parseWikilink } from "@pika/docs-text";
import { insertWikilink, schema } from "@pika/docs-text/rich";
import { InputRule, inputRules, textblockTypeInputRule, wrappingInputRule } from "prosemirror-inputrules";
import type { MarkType } from "prosemirror-model";
import type { Plugin } from "prosemirror-state";

const { nodes, marks } = schema;

/** The last group is the text that stays; what is around it in the match goes. */
function markRule(pattern: RegExp, type: MarkType): InputRule {
	return new InputRule(pattern, (state, match, start, end) => {
		const text = match[match.length - 1];
		const lead = match[1] ?? "";
		const from = start + lead.length;
		if (state.doc.rangeHasMark(from, end, marks.code)) return null;
		const { tr } = state;
		const textFrom = from + match[0].slice(lead.length).indexOf(text);
		tr.delete(Math.min(textFrom + text.length, end), end).delete(from, textFrom);
		return tr.addMark(from, from + text.length, type.create()).removeStoredMark(type);
	});
}

export function markdownRules(): Plugin {
	const plugin = inputRules({
		rules: [
			textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading, (match) => ({ level: match[1].length })),
			textblockTypeInputRule(/^```([\w+#-]*)\s$/, nodes.code_block, (match) => ({ info: match[1] })),
			textblockTypeInputRule(/^\$\$\s$/, nodes.math_block),
			wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
			wrappingInputRule(/^\s*([-*+])\s$/, nodes.bullet_list, (match) => ({ marker: match[1] })),
			wrappingInputRule(
				/^(\d{1,9})([.)])\s$/,
				nodes.ordered_list,
				(match) => ({ start: Number(match[1]), marker: match[2] }),
				(match, node) => node.childCount + node.attrs.start === Number(match[1]),
			),
			new InputRule(/^\[([ xX]?)\]\s$/, (state, match, start, end) => {
				const { $from } = state.selection;
				if ($from.depth < 2 || $from.node(-1).type !== nodes.list_item || $from.index(-1) !== 0) return null;
				return state.tr.delete(start, end).setNodeMarkup($from.before(-1), undefined, { checked: match[1].toLowerCase() === "x" });
			}),
			new InputRule(/^(?:---|\*\*\*|___)$/, (state, _match, start, end) => {
				const { $from } = state.selection;
				if ($from.parent.type !== nodes.paragraph || $from.parentOffset !== $from.parent.content.size) return null;
				const tr = state.tr.delete(start, end);
				return tr.insert($from.before(), nodes.divider.create());
			}),
			new InputRule(/(^|[^\\$])\$([^\s$](?:[^$]*[^\s$\\])?)\$$/, (state, match, start, end) => {
				return state.tr.replaceWith(start + match[1].length, end, nodes.math_inline.create({ tex: match[2] }));
			}),
			// Without this, brackets that were typed stay text, and are escaped in the source.
			new InputRule(/\[\[[^[\]]+\]\]$/, (state, match, start, end) => {
				const link = parseWikilink(match[0]);
				if (
					!link ||
					state.doc.rangeHasMark(start, end, marks.code) ||
					state.doc.textBetween(Math.max(0, start - 1), start, "\n", " ") === "!"
				)
					return null;
				return insertWikilink(state.tr, start, end, link) ?? null;
			}),
			new InputRule(/\[([^[\]]+)\]\(([^\s()]+)\)$/, (state, match, start, end) => {
				if (start > 0 && state.doc.textBetween(start - 1, start, "\n", " ") === "!") return null;
				return state.tr.replaceWith(start, end, schema.text(match[1], [marks.link.create({ href: match[2] })]));
			}),
			markRule(/(^|[^*\\])\*\*([^\s*](?:[^*]*[^\s*])?)\*\*$/, marks.strong),
			markRule(/(^|[^\w_\\])__([^\s_](?:[^_]*[^\s_])?)__$/, marks.strong),
			markRule(/(^|[^*\\])\*([^\s*](?:[^*]*[^\s*])?)\*$/, marks.em),
			markRule(/(^|[^\w_\\])_([^\s_](?:[^_]*[^\s_])?)_$/, marks.em),
			markRule(/(^|[^~\\])~~([^\s~](?:[^~]*[^\s~])?)~~$/, marks.strike),
			markRule(/(^|[^`\\])`([^`]+)`$/, marks.code),
		],
	});
	// The plugin looks for a rule after every composition; one without a result wrote nothing that could complete it.
	const onEnd = plugin.props.handleDOMEvents?.compositionend;
	plugin.props.handleDOMEvents = { compositionend: (view, event) => event.data !== "" && onEnd?.call(plugin, view, event) };
	return plugin;
}
