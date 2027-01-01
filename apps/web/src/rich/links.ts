/**
 * Links in a Cloud or Bot answer: Agents (`[title](agent:ID)`) and Cloud documents (`[title](doc_ID)`).
 * Pure and without React, so the Markdown renderer and its tests read a link the same way.
 */
import { DOCUMENT_ID } from "../lib/documentRefs";

export const REFERENCE_MAX_TITLE = 160;

export interface Reference {
	kind: "agent" | "document";
	id: string;
}

export function referenceOf(href: string | undefined): Reference | undefined {
	if (!href) return undefined;
	const agent = /^agent:([\w-]{4,80})$/.exec(href)?.[1];
	if (agent) return { kind: "agent", id: agent };
	return DOCUMENT_ID.test(href) ? { kind: "document", id: href } : undefined;
}

function halfReferenceTarget(target: string): boolean {
	if (target === "") return true;
	const lower = target.toLowerCase();
	return ["agent:", "doc_"].some((scheme) => scheme.startsWith(lower) || lower.startsWith(scheme));
}

/**
 * A stopped or streaming answer can end in the middle of `[title](agent:…` or `[title](doc_…`: the words stay and
 * the cut address goes, so no half link and no raw id is shown. A complete link is left as written; linear in the text.
 */
export function hideHalfReference(text: string): string {
	let end = text.length;
	while (end > 0 && /\s/.test(text[end - 1]!)) end--;
	if (end === 0) return text;
	const open = text.lastIndexOf("](", end - 2);
	if (open < 0) return text;
	const targetLength = end - open - 2;
	if (targetLength > 128) return text;
	const target = text.slice(open + 2, end);
	if (/[\s)]/.test(target) || !halfReferenceTarget(target)) return text;
	const bracket = text.lastIndexOf("[", open);
	if (bracket < 0) return text;
	const labelLength = open - bracket - 1;
	if (labelLength < 1 || labelLength > REFERENCE_MAX_TITLE) return text;
	const label = text.slice(bracket + 1, open);
	if (/[\]\n]/.test(label)) return text;
	return `${text.slice(0, bracket)}${label}${text.slice(end)}`;
}

interface MdastTextLike {
	type?: string;
	value?: string;
	children?: MdastTextLike[];
}

/**
 * Remark plugin: hides a half-written Agent or document link at the end of the last prose text node.
 * Code nodes are their own leaves, so code blocks and inline code stay as written; lists and quotes are just text.
 */
export function remarkHideHalfReference() {
	return (tree: MdastTextLike): void => {
		const path: { parent: MdastTextLike; index: number }[] = [];
		const findLast = (node: MdastTextLike): MdastTextLike | undefined => {
			if (!node.children || node.children.length === 0) return node;
			for (let i = node.children.length - 1; i >= 0; i--) {
				path.push({ parent: node, index: i });
				const found = findLast(node.children[i]!);
				if (found) return found;
				path.pop();
			}
			return undefined;
		};
		const last = findLast(tree);
		if (last?.type !== "text" || typeof last.value !== "string") return;
		const plain = hideHalfReference(last.value);
		if (plain !== last.value) {
			last.value = plain;
			return;
		}
		// A formatted label (`[**Fix**](agent:01…`) is split around its inline nodes: the opening bracket is in an
		// earlier text sibling and the cut target is this last text node.
		const target = /^([\s\S]*)\]\(([^\s)]*)(\s*)$/.exec(last.value);
		if (!target || !halfReferenceTarget(target[2]!)) return;
		const leaf = path.at(-1);
		const parent = leaf?.parent;
		const index = leaf?.index;
		if (!parent || index === undefined) return;
		for (let i = index - 1; i >= 0; i--) {
			const sibling = parent.children?.[i];
			if (sibling?.type !== "text" || typeof sibling.value !== "string") continue;
			const open = sibling.value.lastIndexOf("[");
			if (open < 0) continue;
			sibling.value = `${sibling.value.slice(0, open)}${sibling.value.slice(open + 1)}`;
			last.value = `${target[1]}${target[3] ?? ""}`;
			if (last.value === "") parent.children?.splice(index, 1);
			return;
		}
	};
}
