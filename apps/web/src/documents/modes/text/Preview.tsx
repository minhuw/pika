/** The document as it reads, beside the source: the rich view's drawing without its editing. It follows the source. */
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { useEffect, useRef } from "react";
import type { ModeProps } from "../../mode";
import { RichBinding } from "./binding";
import { codePlugin } from "./decorations";
import { holdWikilink, pressLink, writeResolved } from "./links";
import { nodeViews } from "./nodeViews";
import { viewStore } from "./state";

export function Preview({ session, shell }: ModeProps) {
	const scroller = useRef<HTMLDivElement>(null);
	const place = useRef<HTMLDivElement>(null);
	const shellRef = useRef(shell);
	shellRef.current = shell;
	useEffect(() => {
		if (!place.current) return;
		const store = viewStore(session);
		const binding = new RichBinding(session, (error) => console.error("pika: the preview failed", error));
		const view: EditorView = new EditorView(place.current, {
			state: EditorState.create({ doc: binding.rich.doc, plugins: [codePlugin()] }),
			nodeViews: nodeViews(session),
			editable: () => false,
			attributes: { class: "doc-prose", "aria-label": "Preview" },
			dispatchTransaction: (tr) => binding.dispatch(view, tr),
			// A click shows the same place in the source.
			handleClick(_view, pos, event) {
				const at = event.target instanceof Element ? event.target : null;
				if (shellRef.current.links && at?.closest("a[data-document], [data-wikilink]")) return true;
				const link = at?.closest("a[href]")?.getAttribute("href");
				if (link && /^(?:https?|mailto):/i.test(link)) window.open(link, "_blank", "noopener,noreferrer");
				else store.getState().goTo?.(binding.rich.toSource(pos, 1));
				return true;
			},
		});
		const press = (event: MouseEvent) =>
			pressLink(view, event, shellRef.current.links, (pos, node) => {
				const find = holdWikilink(session.doc, binding.toSource(pos, 1));
				const dom = view.nodeDOM(pos) as Element;
				shellRef.current.links?.follow(node.attrs.target, dom.getBoundingClientRect(), (found) => {
					const held = find();
					if (held && !view.isDestroyed && !shellRef.current.readOnly) writeResolved(session, held, found);
				});
			});
		view.dom.addEventListener("click", press);
		view.dom.addEventListener("auxclick", press);
		const detach = binding.attach(view);
		let top = store.getState().top;
		const follow = () => {
			const box = scroller.current;
			if (!box) return;
			const at = view.coordsAtPos(binding.rich.toPos(top, 1)).top;
			box.scrollTop = top === 0 ? 0 : box.scrollTop + at - box.getBoundingClientRect().top - 24;
		};
		follow();
		const unsubscribe = store.subscribe((state) => {
			if (state.top === top) return;
			top = state.top;
			follow();
		});
		return () => {
			unsubscribe();
			detach();
			view.destroy();
		};
	}, [session]);
	return (
		<div ref={scroller} className="min-h-0 min-w-0 flex-1 overflow-y-auto scroll-stable border-l border-line" data-text-view="preview">
			<div ref={place} className="mx-auto w-full max-w-[760px] px-8 pt-8 pb-[40vh]" />
		</div>
	);
}
