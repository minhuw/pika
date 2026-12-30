/** The field above the page in which the text of one element is edited directly. */
import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { useCopyFeedback } from "../../../lib/clipboard";
import type { OutboxField } from "../../../lib/useField";
import { isComposing, useComposition } from "../../hooks";
import type { FrameRect } from "./frame";

const MIN_WIDTH = 180;
const MIN_HEIGHT = 56;
/** With the reason below the words. */
const REFUSED_WIDTH = 280;
const REFUSED_HEIGHT = 160;

/** Over the element, and at the edge of the view when the element is outside: a field that has words never leaves the screen. */
export function fieldStyle(place: FrameRect, scale: number, view: { width: number; height: number }, refused: boolean): CSSProperties {
	const [minWidth, minHeight] = refused ? [REFUSED_WIDTH, REFUSED_HEIGHT] : [MIN_WIDTH, MIN_HEIGHT];
	const within = (at: number, end: number) => Math.max(0, Math.min(at, end));
	const top = within(place.y * scale, view.height - minHeight);
	return {
		left: within(place.x * scale, view.width - minWidth),
		top,
		width: Math.max(minWidth, place.width * scale),
		minHeight: Math.max(MIN_HEIGHT, Math.min(place.height * scale, view.height - top)),
		maxHeight: Math.max(minHeight, view.height - top),
	};
}

interface Props {
	/** Has the words that the field begins with, and takes every change. */
	kept: OutboxField;
	style: CSSProperties;
	/** Why the words were not written. They stay until they can be, or the owner discards them. */
	refused: string | undefined;
	/** Null when the owner gave up. */
	onDone(value: string | null): void;
}

export function TextField({ kept, style, refused, onDone }: Props) {
	const [first] = useState(kept.words);
	const composition = useComposition();
	const { copied, failed, copy } = useCopyFeedback();
	const input = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		const field = input.current!;
		kept.open();
		// React sends no blur for a field that it removes.
		return () => void kept.leave(field.value);
	}, [kept]);
	return (
		<div className="absolute flex flex-col gap-1" style={style} data-web-field="">
			<Textarea
				ref={input}
				autoFocus
				aria-label="Text of the element"
				defaultValue={first}
				className="field-sizing-content min-h-0 grow resize-none rounded-xs border-2 border-blue-glyph bg-float px-1.5 py-1 font-reading text-read text-ink outline-none"
				{...composition}
				onChange={(event) => kept.typed(event.target.value)}
				onBlur={({ currentTarget }) => {
					// The way to the buttons below, or to what replaced the text in the page.
					if (refused === undefined) onDone(currentTarget.value);
				}}
				onKeyDown={(event) => {
					if (isComposing(event)) return;
					if (event.key === "Escape") onDone(null);
					else if (event.key === "Enter" && !event.shiftKey) onDone(event.currentTarget.value);
					else return;
					event.preventDefault();
				}}
				data-web-edit=""
			/>
			{refused !== undefined && (
				<div className="surface-popover shrink-0 py-1.5 pr-1.5 pl-3 text-ui" data-web-refused="">
					<p role="alert" className="text-red">
						Not saved: {refused}.{failed && " The text could not be copied."}
					</p>
					<div className="mt-1 flex justify-end gap-1">
						<Button type="button" size="sm" variant="ghost" onClick={() => onDone(null)} data-web-discard="">
							Discard
						</Button>
						<Button type="button" size="sm" variant="outline" onClick={() => void copy(input.current!.value)} data-web-copy="">
							{copied ? "Copied" : "Copy text"}
						</Button>
					</div>
				</div>
			)}
		</div>
	);
}
