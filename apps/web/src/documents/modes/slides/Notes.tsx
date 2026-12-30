import type { ProposalPart } from "@pika/documents";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useStore as useZustand } from "zustand";
import { uiIcon } from "../../../components/icons";
import { Pressable } from "../../../components/ui/pressable";
import { Textarea } from "../../../components/ui/textarea";
import { compareTexts } from "../../compareTexts";
import type { ChangeMark } from "../../mode";
import { TextSession } from "./text-session";
import type { SlidesView } from "./view";

/** Speaker notes of the open slide, below the canvas. */
export function NotesStrip({ view, readOnly, changes }: { view: SlidesView; readOnly: boolean; changes: readonly ChangeMark[] }) {
	const open = useZustand(view.store, (state) => state.notes);
	const slideId = useZustand(view.store, (state) => state.slideId);
	if (!slideId) return null;
	const notes = changes.find((mark) => mark.part?.notes && (mark.anchor.data as { slide: string }).slide === slideId)?.part?.notes;
	return (
		<>
			{/* Room for the numbers of a chart, which take it when nothing is free beside the chart (`ChartData`). */}
			<div className="shrink-0" data-chart-dock="" />
			<section
				aria-label="Speaker notes"
				className="shrink-0 border-t border-line bg-page has-[textarea:focus-visible]:border-blue-glyph"
				data-slide-notes=""
			>
				<Pressable
					type="button"
					aria-expanded={open}
					onClick={() => view.set({ notes: !open })}
					className="flex h-7 w-full items-center gap-1 px-4 text-meta text-subtle outline-none hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph focus-visible:outline-solid"
				>
					Speaker notes
					{open ? <ChevronDown {...uiIcon(14)} /> : <ChevronUp {...uiIcon(14)} />}
				</Pressable>
				{open && <NotesField key={slideId} view={view} slideId={slideId} readOnly={readOnly} notes={notes} />}
			</section>
		</>
	);
}

function NotesField({
	view,
	slideId,
	readOnly,
	notes,
}: {
	view: SlidesView;
	slideId: string;
	readOnly: boolean;
	notes: ProposalPart["notes"];
}) {
	const mirror = useRef<HTMLDivElement>(null);
	const shown = useZustand(view.store, (state) => state.deck?.slides.find((slide) => slide.id === slideId)?.notes);
	const text = readOnly ? notes?.after : notes?.before;
	// A textarea cannot style a range. Paint the changed background in a
	// matching, non-selectable layer behind the actual editable text.
	const pieces = notes && shown === text && text !== undefined ? compareTexts(readOnly ? notes.before : notes.after, text) : [];
	const field = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		const session = new TextSession({
			text: view.notesText(slideId),
			field: field.current!,
			write: (edit, composed) => view.run(edit, !composed),
			isLocal: (origin) => origin === view.session.localOrigin || origin === view.undo,
			changed: () => {},
			range: { anchor: 0, head: 0 },
		});
		view.notesSession = session;
		return () => {
			view.notesSession = null;
			session.destroy();
		};
	}, [view, slideId]);
	useLayoutEffect(() => {
		const layer = mirror.current;
		const mark = layer?.querySelector("mark");
		if (!mark || !layer || !field.current || document.activeElement === field.current) return;
		field.current.scrollTop = layer.scrollTop = Math.max(0, mark.offsetTop - 18);
	}, [notes?.before, notes?.after, readOnly]);
	return (
		<div className="relative">
			{pieces.length > 0 && text !== undefined && (
				<div
					aria-hidden="true"
					ref={mirror}
					className="pointer-events-none absolute inset-0 overflow-hidden px-4 pb-3 text-ui whitespace-pre-wrap text-transparent select-none [overflow-wrap:break-word]"
					data-notes-review=""
				>
					{pieces.map(({ from, to }, i) => (
						<span key={from}>
							{text.slice(pieces[i - 1]?.to ?? 0, from)}
							<mark className={readOnly ? "bg-green-soft text-transparent" : "bg-del text-transparent"}>{text.slice(from, to)}</mark>
						</span>
					))}
					{text.slice(pieces.at(-1)!.to)}
				</div>
			)}
			<Textarea
				onScroll={(event) => {
					if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
				}}
				ref={field}
				aria-label="Speaker notes"
				placeholder="What to say on this slide"
				readOnly={readOnly}
				onKeyDownCapture={(event) => {
					// The notes undo is the document undo below; claiming the key in capture keeps the
					// field-history undo of the shared Textarea primitive from swallowing it first.
					if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
						event.preventDefault();
						event.stopPropagation();
						if (event.shiftKey) view.undo.redo();
						else view.undo.undo();
					}
				}}
				className="relative block h-[72px] w-full resize-none bg-transparent px-4 pb-3 text-ui text-ink outline-none placeholder:text-subtle"
			/>
		</div>
	);
}
