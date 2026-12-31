import type { Mark, Node } from "prosemirror-model";

/** Attributes that say how something is written, not what it is. */
const FORM = new Set(["tight", "marker", "form", "raw"]);

/**
 * Whether two rich documents say the same. They then also have the same positions. Three differences are allowed,
 * because the source cannot hold them or adds them: emphasis on spaces, the link of a bare URL, and how a list or a
 * line break is written.
 */
export function sameContent(a: Node, b: Node): boolean {
	if (a === b) return true;
	if (a.type !== b.type || a.nodeSize !== b.nodeSize || a.childCount === 0 !== (b.childCount === 0)) return false;
	if (!sameAttrs(a, b)) return false;
	if (a.isTextblock) return sameInline(a, b);
	if (a.childCount !== b.childCount) return false;
	for (let i = 0; i < a.childCount; i++) if (!sameContent(a.child(i), b.child(i))) return false;
	return true;
}

export function sameAttrs(a: Node, b: Node): boolean {
	for (const name in a.attrs) {
		if (!FORM.has(name) && JSON.stringify(a.attrs[name]) !== JSON.stringify(b.attrs[name])) return false;
	}
	return true;
}

function sameInline(a: Node, b: Node): boolean {
	const left = units(a);
	const right = units(b);
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		const x = left[i];
		const y = right[i];
		if (x.char !== y.char) return false;
		if (x.char === undefined && (x.node.type !== y.node.type || !sameAttrs(x.node, y.node))) return false;
		if (x.node !== y.node && markKey(x) !== markKey(y)) return false;
	}
	return true;
}

function units(node: Node): { node: Node; char?: string }[] {
	const result: { node: Node; char?: string }[] = [];
	node.forEach((child) => {
		if (child.isText) for (let i = 0; i < child.nodeSize; i++) result.push({ node: child, char: child.text?.[i] });
		else result.push({ node: child });
	});
	return result;
}

function markKey({ node, char }: { node: Node; char?: string }): string {
	const space = char === undefined ? node.type.name === "hard_break" : /\s/.test(char);
	return node.marks
		.filter((mark: Mark) => {
			if (mark.type.name === "link") return !mark.attrs.auto;
			return !space || mark.type.name === "code";
		})
		.map((mark) => (mark.type.name === "link" ? `link ${mark.attrs.href} ${mark.attrs.title}` : mark.type.name))
		.sort()
		.join("\n");
}
