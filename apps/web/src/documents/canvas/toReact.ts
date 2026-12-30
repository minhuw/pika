import type { SvgNode } from "@pika/docs-canvas";
import { type CSSProperties, createElement, type ReactNode } from "react";

/** `font-family` to `fontFamily`; `data-` and `aria-` stay as they are. */
const PROP_NAMES = new Map<string, string>();
function propName(name: string): string {
	let found = PROP_NAMES.get(name);
	if (!found) {
		found = /^(data|aria)-/.test(name) ? name : name.replace(/[-:](\w)/g, (_, letter: string) => letter.toUpperCase());
		PROP_NAMES.set(name, found);
	}
	return found;
}

function styleOf(text: string): CSSProperties {
	return Object.fromEntries(
		text.split(";").map((rule) => {
			const at = rule.indexOf(":");
			return [propName(rule.slice(0, at).trim()), rule.slice(at + 1).trim()];
		}),
	);
}

export function toReact(node: SvgNode | string, index = 0): ReactNode {
	if (typeof node === "string") return node;
	const props: Record<string, unknown> = { key: node.key ?? index };
	for (const [name, value] of Object.entries(node.attrs))
		if (value !== undefined && name !== "xmlns") props[propName(name)] = name === "style" ? styleOf(String(value)) : value;
	return createElement(node.tag, props, ...node.children.map(toReact));
}
