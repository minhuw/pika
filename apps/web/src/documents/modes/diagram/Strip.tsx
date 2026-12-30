import { extentOf } from "@pika/docs-diagram";
import type { DocumentSession } from "@pika/documents";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useStore as useZustand } from "zustand";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { Pressable } from "../../../components/ui/pressable";
import { useAppliedTheme } from "../../../lib/theme";
import { useField } from "../../../lib/useField";
import { Tool } from "../../canvas/controls";
import { darkInk } from "../../canvas/darkInk";
import { markWords, pictureClass, StripDot, StripFrame } from "../../canvas/Strip";
import { isComposing, useComposition } from "../../hooks";
import type { ModeProps } from "../../mode";
import { sessionHolderOf, sessionPlaceOf } from "../../sessionHolder";
import { Figure } from "./Figure";
import { viewOf } from "./view";

/** The pages as pictures, beside the canvas. */
export function Strip({ session, shell }: ModeProps) {
	const view = viewOf(session);
	const { diagram, pageId, assets, paper } = useZustand(view.store);
	const dark = useAppliedTheme() === "dark" && !paper;
	const [renaming, setRenaming] = useState<string | null>(null);
	if (!diagram) return null;
	const { pages, theme } = diagram;
	const { readOnly } = shell;
	const step = (way: "undo" | "redo") => {
		view.undo[way]();
		// The page whose button had the focus can go with it.
		requestAnimationFrame(() => document.activeElement === document.body && view.focus());
	};
	return (
		<StripFrame
			type="diagram"
			label="Pages"
			place={{ at: pages.findIndex((page) => page.id === pageId) + 1, of: pages.length }}
			{...(readOnly
				? {}
				: {
						history: { undo: () => step("undo"), redo: () => step("redo") },
						foot: (
							<Button type="button" variant="ghost" className="min-w-0 flex-1" onClick={() => view.addPage()} data-add-page="">
								<Plus {...uiIcon()} />
								Add page
							</Button>
						),
					})}
		>
			<ul aria-label="Pages" className="min-h-0 flex-1 overflow-y-auto px-0.5 pb-2">
				{pages.map((page) => {
					const box = extentOf(page, theme, 12);
					const name = page.name || "Page";
					const marks = shell.changes.filter((c) => c.part && (c.anchor.data as { page?: string }).page === page.id);
					const removed = marks.some((c) => c.part?.kind === "deleted" && c.part.anchor?.kind === "page");
					return (
						<li
							key={page.id}
							data-diagram-page={page.id}
							className="relative rounded-xs data-review-selected:bg-yellow-soft"
							data-review-selected={marks.some((m) => m.active) || undefined}
							onPointerEnter={() => shell.highlightPlace?.(marks[0]?.part?.key)}
							onPointerLeave={() => shell.highlightPlace?.()}
						>
							{removed && (
								<span aria-hidden="true" className="pointer-events-none absolute inset-x-2 top-1/2 z-10 h-px -rotate-[24deg] bg-red" />
							)}
							<Pressable
								type="button"
								aria-current={page.id === pageId}
								aria-label={`Open ${name}` + (removed ? ", Proposed deletion" : "")}
								onClick={() => (view.open(page.id), view.focus())}
								className="block w-full rounded-sm p-1.5 focus-visible:-outline-offset-2"
							>
								<span
									className={`block ${pictureClass({ current: page.id === pageId })}`}
									style={{ aspectRatio: "8 / 5", background: dark ? darkInk(theme.colors.bg) : theme.colors.bg }}
								>
									<svg viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} className="size-full" aria-hidden="true">
										<Figure elements={page.elements} theme={theme} assets={assets} dark={dark} />
									</svg>
								</span>
							</Pressable>
							<div className="flex h-7 items-center gap-1 pr-1 pl-2">
								{renaming === page.id ? (
									<PageName session={session} page={page} onEnd={() => setRenaming(null)} />
								) : (
									<span className="min-w-0 flex-1 truncate text-ui text-ink" onDoubleClick={() => !readOnly && setRenaming(page.id)}>
										{name}
									</span>
								)}
								<StripDot words={markWords(shell, "page", page.id)} />
								{!readOnly && pages.length > 1 && page.id === pageId && !renaming && (
									<Tool label="Delete the page" icon={Trash2} onClick={() => (view.deletePage(page.id), view.focus())} />
								)}
							</div>
						</li>
					);
				})}
			</ul>
		</StripFrame>
	);
}

function PageName({
	session,
	page: { id, name },
	onEnd,
}: {
	session: DocumentSession;
	page: { id: string; name: string };
	onEnd: () => void;
}) {
	const view = viewOf(session);
	/** Somebody else may rename the page meanwhile. */
	const [began] = useState(name);
	const where = sessionPlaceOf(session);
	const field = useField(sessionHolderOf(session), {
		key: `page:${id}`,
		label: `Name of the page ${began}`,
		value: began,
		owner: session,
		...(where !== undefined && { where }),
		write(words) {
			// Old names can have spaces at the ends, so the text as it is counts too.
			if (!words.trim() || words.trim() === began) return undefined;
			try {
				view.renamePage(id, words.trim());
			} catch {
				return "the page was deleted";
			}
			return undefined;
		},
		onEnd,
	});
	const composition = useComposition();
	return (
		<Input
			autoFocus
			aria-label="Name of the page"
			{...composition}
			value={field.words}
			onChange={(event) => field.type(event.target.value)}
			onBlur={field.commit}
			onKeyDown={(event) => {
				if (isComposing(event)) return;
				if (event.key === "Enter") field.commit();
				else if (event.key === "Escape") field.discard();
				else return;
				// Only when the field is gone: leaving it writes the name, which Escape must not.
				requestAnimationFrame(view.focus);
			}}
			className="h-6 min-w-0 flex-1"
		/>
	);
}
