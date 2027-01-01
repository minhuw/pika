import { type DiagramElement, type DiagramTheme, renderElement } from "@pika/docs-diagram";
import { memo } from "react";
import { darkened } from "../../canvas/darkInk";
import { toReact } from "../../canvas/toReact";
import { DRAFT } from "./view";

/** Whether two plain values say the same. A change of the document makes all elements of a page anew. */
function same(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every((key) => same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
	);
}

interface ElementProps {
	el: DiagramElement;
	theme: DiagramTheme;
	/** Address of its image, when it has one that has arrived. */
	image: string | null;
	dark: boolean;
}

const ElementView = memo(
	function ElementView({ el, theme, image, dark }: ElementProps) {
		const node = renderElement(el, theme, { asset: () => image });
		return node && toReact(dark ? darkened(node) : node);
	},
	(a, b) => a.theme === b.theme && a.image === b.image && a.dark === b.dark && same(a.el, b.el),
);

/** The elements of a page, each drawn again only when it changes. */
export function Figure({
	elements,
	theme,
	assets,
	dark,
}: {
	elements: readonly DiagramElement[];
	theme: DiagramTheme;
	assets: Readonly<Record<string, string | null>>;
	dark: boolean;
}) {
	return (
		// As the layout measures: without what a browser, or a rule for the whole page, puts between letters.
		<g style={{ fontKerning: "none", fontVariantLigatures: "none", textAutospace: "no-autospace" }}>
			{elements.map((el) => (
				<g key={el.id} style={el.id === DRAFT ? { opacity: "var(--opacity-outgoing)" } : undefined}>
					<ElementView
						el={el}
						theme={theme}
						dark={dark}
						image={el.type === "node" && el.asset !== null ? (assets[el.asset] ?? null) : null}
					/>
				</g>
			))}
		</g>
	);
}
