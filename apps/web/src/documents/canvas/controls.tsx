import { COLOR_TOKENS, resolveColor, type Theme } from "@pika/docs-canvas";
import { Check, Minus, Plus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn } from "../../components/ui";
import { Input } from "../../components/ui/input";
import { Popover, PopoverContent } from "../../components/ui/popover";
import { tip } from "../../nodes/chrome/Tooltips";
import { IS_MAC } from "../../nodes/keys";
import { isComposing, useComposition } from "../hooks";

type IconType = React.ComponentType<{ size?: number; strokeWidth?: number; absoluteStrokeWidth?: boolean }>;

const shown = (mac: string, other: string) => (IS_MAC ? mac : other);
/** The shortcuts as they are shown. What they do is in the canvas and in the text layer. */
export const KEYS = {
	undo: shown("⌘Z", "Ctrl+Z"),
	redo: shown("⇧⌘Z", "Ctrl+Shift+Z"),
	bold: shown("⌘B", "Ctrl+B"),
	italic: shown("⌘I", "Ctrl+I"),
	underline: shown("⌘U", "Ctrl+U"),
	zoomIn: shown("⌘+", "Ctrl++"),
	zoomOut: shown("⌘-", "Ctrl+-"),
	fit: shown("⌘0", "Ctrl+0"),
	front: shown("⇧⌘]", "Ctrl+Shift+]"),
	back: shown("⇧⌘[", "Ctrl+Shift+["),
	group: shown("⌘G", "Ctrl+G"),
	ungroup: shown("⇧⌘G", "Ctrl+Shift+G"),
	duplicate: shown("⌘D", "Ctrl+D"),
	remove: shown("⌫", "Del"),
} as const;

const RING = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-glyph focus-visible:outline-solid";
/** The current one of several choices: ink, as the current slide in the strip, and off the edge, so that it shows on a black one too. Blue is the focus. */
export const CHOSEN = "border-line-strong ring-2 ring-ink ring-offset-1 ring-offset-float";

/** Buttons never take the keyboard from the canvas, so that a text selection survives a click on them. */
export const keepFocus = (event: React.MouseEvent): void => event.preventDefault();

export function Tool({
	label,
	icon: Icon,
	active,
	disabled,
	keys,
	outlined,
	onClick,
	children,
	...rest
}: {
	label: string;
	icon?: IconType;
	active?: boolean;
	disabled?: boolean;
	/** Its shortcut, for the tip. */
	keys?: string | undefined;
	/** Framed, for the one button of a bar that stands out. */
	outlined?: boolean;
	onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
	children?: ReactNode;
} & Record<`data-${string}`, string>) {
	return (
		<button
			type="button"
			aria-label={label}
			aria-pressed={active}
			disabled={disabled}
			onMouseDown={keepFocus}
			onClick={onClick}
			className={cn(
				"flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-sm text-ui outline-none hover:bg-hover hover:text-ink disabled:opacity-50 disabled:hover:bg-transparent",
				RING,
				outlined ? "border border-line-strong bg-raised px-2 font-medium text-ink" : "px-1.5",
				!outlined && (active ? "bg-hover text-ink" : "text-muted"),
			)}
			{...tip(label)}
			{...(keys ? { "data-tip-keys": keys } : {})}
			{...rest}
		>
			{Icon && <Icon {...uiIcon(outlined ? 14 : 16)} />}
			{children}
		</button>
	);
}

export const Divider = () => <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-line" />;

const TOKEN_NAMES: Record<(typeof COLOR_TOKENS)[number], string> = {
	bg: "Background",
	text: "Text",
	muted: "Muted text",
	surface: "Surface",
	line: "Line",
	accent: "Accent 1",
	accent2: "Accent 2",
	accent3: "Accent 3",
	accent4: "Accent 4",
	accent5: "Accent 5",
	onAccent: "Text on accent",
};

/** Black or white, whichever is seen better on a colour. */
const inkOn = (hex: string): string => {
	const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
	return 0.299 * r! + 0.587 * g! + 0.114 * b! > 150 ? "#181816" : "#ffffff";
};

/** Theme colours first: they follow the theme. A free colour does not. */
export function ColorTool({
	label,
	value,
	theme,
	none,
	onPick,
	children,
}: {
	label: string;
	value: string | null | undefined;
	theme: Theme;
	none?: string;
	onPick: (color: string | null) => void;
	/** What the colour is for, over a bar in that colour. Without it the button is a field of the colour. */
	children?: ReactNode;
}) {
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const [custom, setCustom] = useState("");
	const composition = useComposition();
	const pick = (color: string | null) => {
		onPick(color);
		setAnchor(null);
	};
	const free = /^#?[0-9a-f]{6}$/i.test(custom.trim()) ? `#${custom.trim().replace("#", "").toLowerCase()}` : null;
	return (
		<>
			<Tool label={label} onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}>
				{children ? (
					<span className="flex flex-col items-center gap-0.5">
						<span className="flex h-3.5 items-center">{children}</span>
						<span
							className="h-1 w-4 border border-line-strong"
							style={{ background: value ? resolveColor(value, theme) : "transparent" }}
						/>
					</span>
				) : (
					<span
						className="size-4 rounded-xs border border-line-strong"
						style={{ background: value ? resolveColor(value, theme) : "transparent" }}
					/>
				)}
			</Tool>
			<Popover open={anchor !== null} onOpenChange={(open) => !open && setAnchor(null)}>
				<PopoverContent anchor={anchor} className="w-[208px] p-2" aria-label={label}>
					<div className="grid grid-cols-6 gap-1.5">
						{COLOR_TOKENS.map((token) => (
							<button
								key={token}
								type="button"
								aria-label={TOKEN_NAMES[token]}
								aria-pressed={value === token}
								onClick={() => pick(token)}
								className={cn(
									"flex size-6 items-center justify-center rounded-xs border outline-none",
									RING,
									value === token ? CHOSEN : "border-line-strong",
								)}
								style={{ background: theme.colors[token] }}
								{...tip(TOKEN_NAMES[token])}
							>
								{value === token && <Check {...uiIcon(14)} color={inkOn(theme.colors[token])} />}
							</button>
						))}
					</div>
					<form
						className="mt-2 flex items-center gap-1.5"
						onSubmit={(event) => {
							event.preventDefault();
							if (free) pick(free);
						}}
					>
						<span className="size-6 shrink-0 rounded-xs border border-line-strong" style={{ background: free ?? "transparent" }} />
						<Input
							mono
							aria-label="Colour as #rrggbb"
							placeholder="#rrggbb"
							{...composition}
							value={custom}
							onChange={(event) => setCustom(event.target.value)}
							className="min-w-0 flex-1"
						/>
					</form>
					{none && (
						<button
							type="button"
							onClick={() => pick(null)}
							className={cn("mt-2 h-7 w-full rounded-sm text-ui text-muted outline-none hover:bg-hover hover:text-ink", RING)}
						>
							{none}
						</button>
					)}
				</PopoverContent>
			</Popover>
		</>
	);
}

/** A number with − and +. The field takes the keyboard only when it is clicked. */
export function Stepper({
	label,
	value,
	steps,
	onChange,
}: {
	label: string;
	value: number | undefined;
	steps: readonly number[];
	onChange: (value: number) => void;
}) {
	const shown = value === undefined ? "" : String(value);
	/** `began` is the number at the first change: somebody else may set it meanwhile. */
	const [draft, setDraft] = useState<{ text: string; began: string } | null>(null);
	/** After a composition without a result nothing is written here, and what somebody else wrote meanwhile is shown. */
	const composition = useComposition(() => setDraft((now) => (now?.text === now?.began ? null : now)));
	const commit = () => {
		const next = Number(draft?.text);
		if (draft && next !== Number(draft.began) && next >= 4 && next <= 400) onChange(Math.round(next * 10) / 10);
		setDraft(null);
	};
	return (
		<span className="flex items-center" role="group" aria-label={label}>
			<Tool
				label={`${label}: smaller`}
				icon={Minus}
				onClick={() => value !== undefined && onChange(steps.findLast((step) => step < value) ?? value)}
			/>
			<input
				aria-label={label}
				inputMode="decimal"
				{...composition}
				// Before its first letter: another value put into the field then would end the composition.
				onCompositionStart={(event) => {
					composition.onCompositionStart(event);
					setDraft(draft ?? { began: shown, text: shown });
				}}
				value={draft?.text ?? shown}
				placeholder="—"
				onChange={(event) => setDraft({ text: event.target.value, began: draft?.began ?? shown })}
				onBlur={commit}
				onKeyDown={(event) => {
					if (isComposing(event)) return;
					if (event.key === "Enter") {
						// The focus moves to the text on the canvas, and the key would go on into it as a line break.
						event.preventDefault();
						// Leaving the field writes the number, once.
						event.currentTarget.blur();
					}
					if (event.key === "Escape") setDraft(null);
				}}
				className="h-7 w-8 rounded-sm bg-transparent text-center text-ui text-ink outline-none tnum hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph focus-visible:outline-solid"
			/>
			<Tool
				label={`${label}: larger`}
				icon={Plus}
				onClick={() => value !== undefined && onChange(steps.find((step) => step > value) ?? value)}
			/>
		</span>
	);
}
