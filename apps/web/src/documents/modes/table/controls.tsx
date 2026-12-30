/** Small controls the views, the filters, and the column menus share. */
import { type ComponentProps, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { isComposing, useComposition } from "../../hooks";
import type { PanelRequest } from "./state";

/**
 * Text that counts when it is finished: with Enter or when the field is left, never in the middle of a composition.
 *
 * `live`: every letter and the end of a composition are told as well, and Escape gives back the text from before the writing.
 * `finished` is false then, so half a number is no mistake yet, and the owner can let it wait. The field shows what was typed until
 * it is finished.
 */
export function CommitInput({
	value,
	onCommit,
	live = false,
	className,
	...props
}: { value: string; onCommit: (text: string, finished: boolean) => void; live?: boolean } & Omit<
	ComponentProps<typeof Input>,
	"value" | "onChange"
>) {
	/** `began`: the value when the writing began. Somebody else can change it meanwhile; what is written here stays all the same. */
	const [draft, setDraft] = useState<{ began: string; text: string }>();
	/** After a composition without a result nothing is written here, and what somebody else wrote meanwhile is shown. */
	const composition = useComposition(() => setDraft((now) => (now?.text === now?.began ? undefined : now)));
	const composing = useRef(false);
	const text = draft?.text ?? value;
	const write = (next: string) => {
		setDraft({ began: draft?.began ?? value, text: next });
		// Also when it is the present value again: another one can be waiting.
		if (live && !composing.current) onCommit(next, false);
	};
	const commit = () => {
		if (draft && text !== draft.began && (live || text !== value)) onCommit(text, true);
		setDraft(undefined);
	};
	return (
		<Input
			{...props}
			{...composition}
			value={text}
			onChange={(event) => write(event.target.value)}
			// Before its first letter: another value put into the field then would end the composition.
			onCompositionStart={(event) => {
				composition.onCompositionStart(event);
				composing.current = true;
				setDraft(draft ?? { began: value, text: value });
			}}
			onCompositionEnd={(event) => {
				composition.onCompositionEnd(event);
				composing.current = false;
				// Where the result is not in the field yet, its input event comes after this one. Without a result nothing has changed.
				if (live && draft && event.data && event.currentTarget.value.includes(event.data)) write(event.currentTarget.value);
			}}
			onBlur={commit}
			onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
				if (isComposing(event)) return;
				if (event.key === "Enter") commit();
				if (event.key === "Escape" && text !== (live ? (draft?.began ?? value) : value)) {
					event.stopPropagation();
					if (live && draft) onCommit(draft.began, true);
					setDraft(undefined);
				}
			}}
			className={cn("rounded-sm font-sans text-ui", className)}
		/>
	);
}

/** A button with a word that opens a panel below it. `active` tells that the view has such a setting. `asked` opens it from elsewhere, with the focus on `[data-panel-column]` of that column. */
export function PanelButton({
	label,
	detail,
	active = false,
	children,
	name,
	asked,
	onTaken,
}: {
	label: string;
	detail?: string | undefined;
	active?: boolean;
	children: ReactNode;
	name: string;
	asked?: PanelRequest | undefined;
	onTaken?: () => void;
}) {
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	/** Kept while the panel closes, which is when it says where the focus goes. */
	const [request, setRequest] = useState<PanelRequest>();
	const button = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!asked) return;
		setRequest(asked);
		setAnchor(button.current);
		onTaken?.();
	}, [asked, onTaken]);
	return (
		<>
			<Button
				ref={button}
				variant="ghost"
				className={cn("rounded-sm px-2 text-ui", (active || anchor) && "bg-hover text-ink")}
				aria-haspopup="dialog"
				aria-expanded={anchor !== null}
				onClick={(event) => {
					if (!anchor) setRequest(undefined);
					setAnchor(anchor ? null : event.currentTarget);
				}}
				data-table-control={name}
			>
				{label}
				{detail && <span className="font-normal text-muted tnum">{detail}</span>}
			</Button>
			<Popover open={anchor !== null} onOpenChange={(open) => !open && setAnchor(null)}>
				<PopoverContent
					ref={panel}
					anchor={anchor}
					aria-label={label}
					className="rounded-md p-3 text-ui tracking-normal"
					data-table-panel={name}
					{...(request && {
						initialFocus: () => panel.current?.querySelector<HTMLElement>(`[data-panel-column="${CSS.escape(request.columnId)}"]`) ?? true,
						finalFocus: () => request.returnTo() ?? button.current,
					})}
				>
					{children}
				</PopoverContent>
			</Popover>
		</>
	);
}
