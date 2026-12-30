import { ARRANGEMENTS, type Arrangement, CHART_KINDS, leavesOf, type SlideElement } from "@pika/docs-slides";
import {
	AlignCenter,
	AlignCenterHorizontal,
	AlignCenterVertical,
	AlignEndHorizontal,
	AlignEndVertical,
	AlignHorizontalSpaceAround,
	AlignLeft,
	AlignRight,
	AlignStartHorizontal,
	AlignStartVertical,
	AlignVerticalSpaceAround,
	ArrowDownToLine,
	ArrowUpToLine,
	Bold,
	Check,
	ChevronDown,
	Copy,
	Group,
	Italic,
	Link,
	List,
	ListOrdered,
	MoreHorizontal,
	PaintBucket,
	Pencil,
	PenLine,
	Strikethrough,
	Table,
	Trash2,
	Underline,
	Ungroup,
} from "lucide-react";
import { useState } from "react";
import { useStore as useZustand } from "zustand";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
} from "../../../components/ui/dropdown-menu";
import { Input } from "../../../components/ui/input";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { useComposition } from "../../hooks";
import type { ModeProps } from "../../mode";
import { focusAfterChoice } from "../../returnFocus";
import { ColorTool, Divider, KEYS, Stepper, Tool } from "./controls";
import type { SlidesView } from "./view";

const SIZES = [10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32, 34, 38, 44, 54, 64, 80, 96];
const WIDTHS = [
	[1, "Thin"],
	[2, "Normal"],
	[4, "Thick"],
	[8, "Heavy"],
] as const;
const ALIGN_ITEMS: readonly [Arrangement, string, typeof AlignLeft][] = [
	["left", "Align left edges", AlignStartVertical],
	["center", "Align centres", AlignCenterVertical],
	["right", "Align right edges", AlignEndVertical],
	["top", "Align top edges", AlignStartHorizontal],
	["middle", "Align middles", AlignCenterHorizontal],
	["bottom", "Align bottom edges", AlignEndHorizontal],
	["row", "Space evenly across", AlignHorizontalSpaceAround],
	["column", "Space evenly down", AlignVerticalSpaceAround],
];

/** Three lines of different weight. */
const LineStyle = () => (
	<svg width="16" height="16" viewBox="0 0 16 16" className="fill-none stroke-current" aria-hidden="true">
		<path d="M2 3.5h12" strokeWidth="1" />
		<path d="M2 7.5h12" strokeWidth="2" />
		<path d="M2 12.5h12" strokeWidth="3" />
	</svg>
);

/** Controls for what is selected. It floats at the top of the canvas and is not there when nothing is selected. */
export function FormatBar({ view }: { view: SlidesView; shell: ModeProps["shell"] }) {
	const state = useZustand(view.store);
	const { deck, selected, editing } = state;
	const [more, setMore] = useState<HTMLElement | null>(null);
	const [border, setBorder] = useState<HTMLElement | null>(null);
	const [table, setTable] = useState<HTMLElement | null>(null);
	const [kind, setKind] = useState<HTMLElement | null>(null);
	const picked = view.elements(state);
	const slide = view.slide(state);
	if (picked.length === 0 || !slide || !deck) return null;
	const { theme } = deck;
	const leaves = leavesOf(slide, selected);
	const has = (...types: SlideElement["type"][]) => leaves.some((el) => types.includes(el.type));
	const only = leaves.length === 1 ? leaves[0]! : null;
	const format = view.textFormat(state);
	const first = leaves[0];
	const fill = first && (first.type === "text" || first.type === "shape") ? first.fill : undefined;
	const stroke = first && "stroke" in first ? first.stroke : undefined;
	const stroked = first && "dash" in first ? first : undefined;
	const act = (run: () => void) => () => {
		run();
		focusAfterChoice(view.focus);
	};
	return (
		<div
			role="toolbar"
			aria-label="Format"
			className="absolute top-2 left-1/2 z-10 flex w-max max-w-[calc(100%-16px)] -translate-x-1/2 flex-wrap items-center gap-0.5 surface-popover p-1"
			data-slide-format=""
		>
			{format && has("text", "shape", "table") && (
				<>
					<Stepper label="Font size" value={format.run.size} steps={SIZES} onChange={(size) => act(() => view.formatText({ size }))()} />
					<Tool
						label="Bold"
						icon={Bold}
						keys={editing ? KEYS.bold : undefined}
						active={format.run.bold === true}
						onClick={() => view.formatText({ bold: !format.run.bold })}
						data-format="bold"
					/>
					<Tool
						label="Italic"
						icon={Italic}
						keys={editing ? KEYS.italic : undefined}
						active={format.run.italic === true}
						onClick={() => view.formatText({ italic: !format.run.italic })}
						data-format="italic"
					/>
					<Tool
						label="Underline"
						icon={Underline}
						keys={editing ? KEYS.underline : undefined}
						active={format.run.underline === true}
						onClick={() => view.formatText({ underline: format.run.underline ? null : true })}
						data-format="underline"
					/>
					<Tool
						label="Strikethrough"
						icon={Strikethrough}
						active={format.run.strike === true}
						onClick={() => view.formatText({ strike: format.run.strike ? null : true })}
					/>
					<ColorTool label="Text colour" value={format.run.color} theme={theme} onPick={act2((color) => view.formatText({ color }), view)}>
						<span className="text-ui font-medium">A</span>
					</ColorTool>
					{editing && <LinkTool view={view} value={format.run.link} />}
					<Divider />
					<Tool
						label="Align left"
						icon={AlignLeft}
						active={format.para.align === "left"}
						onClick={() => view.formatParagraph({ align: "left" })}
					/>
					<Tool
						label="Align centre"
						icon={AlignCenter}
						active={format.para.align === "center"}
						onClick={() => view.formatParagraph({ align: "center" })}
						data-format="center"
					/>
					<Tool
						label="Align right"
						icon={AlignRight}
						active={format.para.align === "right"}
						onClick={() => view.formatParagraph({ align: "right" })}
					/>
					<Divider />
					<Tool
						label="Bullets"
						icon={List}
						active={format.para.list === "bullet"}
						onClick={() => view.formatParagraph({ list: format.para.list === "bullet" ? null : "bullet" })}
						data-format="bullets"
					/>
					<Tool
						label="Numbers"
						icon={ListOrdered}
						active={format.para.list === "number"}
						onClick={() => view.formatParagraph({ list: format.para.list === "number" ? null : "number" })}
					/>
				</>
			)}
			{!editing && has("text", "shape", "line") && (
				<>
					{format && <Divider />}
					{has("text", "shape") && (
						<ColorTool
							label="Fill"
							value={fill}
							theme={theme}
							none="No fill"
							onPick={act2((color) => view.setField("fill", color ?? "none", ["text", "shape"]), view)}
						>
							<PaintBucket {...uiIcon(14)} />
						</ColorTool>
					)}
					<ColorTool
						label={has("text", "shape") ? "Outline colour" : "Line colour"}
						value={stroke}
						theme={theme}
						none={has("line") ? undefined : "No outline"}
						onPick={act2((color) => view.setField("stroke", color ?? "none", ["text", "shape", "line"]), view)}
					>
						<PenLine {...uiIcon(14)} />
					</ColorTool>
					<Tool label="Line style" icon={LineStyle} onClick={(event) => setBorder(event.currentTarget)} />
				</>
			)}
			{only?.type === "chart" && (
				<>
					<Tool label="Edit the data" icon={Pencil} onClick={() => view.set({ dataOpen: !view.get().dataOpen })} data-chart-data="">
						Data
					</Tool>
					<Tool label={`Chart type: ${only.chart}`} onClick={(event) => setKind(event.currentTarget)} data-chart-kind={only.chart}>
						<span className="capitalize">{only.chart}</span>
						<ChevronDown {...uiIcon(14)} />
					</Tool>
					<Divider />
					{(only.chart === "bar" || only.chart === "area") && (
						<Tool label="Stacked" active={only.stacked} onClick={() => view.setField("stacked", !only.stacked, ["chart"])}>
							Stacked
						</Tool>
					)}
					{only.chart === "bar" && (
						<Tool label="Horizontal bars" active={only.horizontal} onClick={() => view.setField("horizontal", !only.horizontal, ["chart"])}>
							Horizontal
						</Tool>
					)}
					<Tool label="Show values" active={only.labels} onClick={() => view.setField("labels", !only.labels, ["chart"])}>
						Values
					</Tool>
				</>
			)}
			{only?.type === "image" && (
				<Tool
					label={only.fit === "cover" ? "Show the whole image" : "Fill the frame"}
					onClick={() => view.setField("fit", only.fit === "cover" ? "contain" : "cover", ["image"])}
				>
					{only.fit === "cover" ? "Whole image" : "Fill the frame"}
				</Tool>
			)}
			{only?.type === "table" && (
				<>
					<Divider />
					<Tool label="Rows and columns" icon={Table} onClick={(event) => setTable(event.currentTarget)} data-table-menu="" />
				</>
			)}
			<Divider />
			<Tool label="Arrange" icon={MoreHorizontal} onClick={(event) => setMore(event.currentTarget)} data-slide-arrange="" />

			<DropdownMenu open={more !== null} onOpenChange={(open) => !open && setMore(null)}>
				<DropdownMenuContent finalFocus={view.returnFocus} anchor={more} align="end">
					{ALIGN_ITEMS.filter(([how]) => ARRANGEMENTS.includes(how) && ((how !== "row" && how !== "column") || picked.length > 2)).map(
						([how, label, Icon]) => (
							<DropdownMenuItem key={how} onClick={act(() => view.arrange(how))}>
								<DropdownMenuIcon>
									<Icon {...uiIcon(14)} />
								</DropdownMenuIcon>
								{picked.length === 1
									? label
											.replace("edges", "on the slide")
											.replace("centres", "centre on the slide")
											.replace("middles", "middle on the slide")
									: label}
							</DropdownMenuItem>
						),
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={act(() => view.stack("front"))}>
						<DropdownMenuIcon>
							<ArrowUpToLine {...uiIcon(14)} />
						</DropdownMenuIcon>
						Bring to front
						<DropdownMenuShortcut>{KEYS.front}</DropdownMenuShortcut>
					</DropdownMenuItem>
					<DropdownMenuItem onClick={act(() => view.stack("back"))}>
						<DropdownMenuIcon>
							<ArrowDownToLine {...uiIcon(14)} />
						</DropdownMenuIcon>
						Send to back
						<DropdownMenuShortcut>{KEYS.back}</DropdownMenuShortcut>
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					{picked.length > 1 && (
						<DropdownMenuItem onClick={act(() => view.group())}>
							<DropdownMenuIcon>
								<Group {...uiIcon(14)} />
							</DropdownMenuIcon>
							Group
							<DropdownMenuShortcut>{KEYS.group}</DropdownMenuShortcut>
						</DropdownMenuItem>
					)}
					{picked.some((el) => el.type === "group") && (
						<DropdownMenuItem onClick={act(() => view.ungroup())}>
							<DropdownMenuIcon>
								<Ungroup {...uiIcon(14)} />
							</DropdownMenuIcon>
							Ungroup
							<DropdownMenuShortcut>{KEYS.ungroup}</DropdownMenuShortcut>
						</DropdownMenuItem>
					)}
					<DropdownMenuItem onClick={act(() => view.duplicateSelected())}>
						<DropdownMenuIcon>
							<Copy {...uiIcon(14)} />
						</DropdownMenuIcon>
						Duplicate
						<DropdownMenuShortcut>{KEYS.duplicate}</DropdownMenuShortcut>
					</DropdownMenuItem>
					<DropdownMenuItem variant="destructive" onClick={act(() => view.deleteSelected())}>
						<DropdownMenuIcon>
							<Trash2 {...uiIcon(14)} />
						</DropdownMenuIcon>
						Delete
						<DropdownMenuShortcut>{KEYS.remove}</DropdownMenuShortcut>
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu open={border !== null} onOpenChange={(open) => !open && setBorder(null)}>
				<DropdownMenuContent finalFocus={view.returnFocus} anchor={border}>
					{WIDTHS.map(([width, label]) => (
						<DropdownMenuItem key={width} onClick={act(() => view.setField("strokeWidth", width, ["text", "shape", "line"]))}>
							<DropdownMenuIcon>
								<span className="w-4 bg-current" style={{ height: Math.min(6, width) }} />
							</DropdownMenuIcon>
							{label}
							{stroked?.strokeWidth === width && <Check {...uiIcon(14)} className="ml-auto" />}
						</DropdownMenuItem>
					))}
					<DropdownMenuSeparator />
					{(["solid", "dash", "dot"] as const).map((dash) => (
						<DropdownMenuItem key={dash} onClick={act(() => view.setField("dash", dash, ["text", "shape", "line"]))}>
							<DropdownMenuIcon>{stroked?.dash === dash && <Check {...uiIcon(14)} />}</DropdownMenuIcon>
							{{ solid: "Solid", dash: "Dashed", dot: "Dotted" }[dash]}
						</DropdownMenuItem>
					))}
					{has("line") && (
						<>
							<DropdownMenuSeparator />
							{(["startArrow", "endArrow"] as const).map((key) => {
								const on = first?.type === "line" && first[key];
								return (
									<DropdownMenuItem key={key} onClick={act(() => view.setField(key, !on, ["line"]))}>
										<DropdownMenuIcon>{on && <Check {...uiIcon(14)} />}</DropdownMenuIcon>
										{key === "startArrow" ? "Arrow at the start" : "Arrow at the end"}
									</DropdownMenuItem>
								);
							})}
							<DropdownMenuItem
								onClick={act(() =>
									view.setField("route", first?.type === "line" && first.route === "elbow" ? "straight" : "elbow", ["line"]),
								)}
							>
								<DropdownMenuIcon>{first?.type === "line" && first.route === "elbow" && <Check {...uiIcon(14)} />}</DropdownMenuIcon>
								Right angles
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu open={kind !== null} onOpenChange={(open) => !open && setKind(null)}>
				<DropdownMenuContent finalFocus={view.returnFocus} anchor={kind}>
					{only?.type === "chart" &&
						CHART_KINDS.map((name) => (
							<DropdownMenuItem key={name} onClick={act(() => view.setField("chart", name, ["chart"]))} className="capitalize">
								<DropdownMenuIcon>{only.chart === name && <Check {...uiIcon(14)} />}</DropdownMenuIcon>
								{name}
							</DropdownMenuItem>
						))}
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu open={table !== null} onOpenChange={(open) => !open && setTable(null)}>
				<DropdownMenuContent finalFocus={view.returnFocus} anchor={table}>
					{only?.type === "table" && (
						<>
							<DropdownMenuItem onClick={act(() => view.addTableLine("rows", true))}>
								<DropdownMenuIcon />
								Insert row above
							</DropdownMenuItem>
							<DropdownMenuItem onClick={act(() => view.addTableLine("rows", false))}>
								<DropdownMenuIcon />
								Insert row below
							</DropdownMenuItem>
							<DropdownMenuItem onClick={act(() => view.addTableLine("cols", true))}>
								<DropdownMenuIcon />
								Insert column left
							</DropdownMenuItem>
							<DropdownMenuItem onClick={act(() => view.addTableLine("cols", false))}>
								<DropdownMenuIcon />
								Insert column right
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem onClick={act(() => view.setField("headerRow", !only.headerRow, ["table"]))}>
								<DropdownMenuIcon>{only.headerRow && <Check {...uiIcon(14)} />}</DropdownMenuIcon>
								Header row
							</DropdownMenuItem>
							<DropdownMenuItem onClick={act(() => view.setField("banded", !only.banded, ["table"]))}>
								<DropdownMenuIcon>{only.banded && <Check {...uiIcon(14)} />}</DropdownMenuIcon>
								Shade every other row
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem variant="destructive" disabled={only.rows.length === 1} onClick={act(() => view.deleteTableLine("rows"))}>
								<DropdownMenuIcon>
									<Trash2 {...uiIcon(14)} />
								</DropdownMenuIcon>
								Delete row
							</DropdownMenuItem>
							<DropdownMenuItem variant="destructive" disabled={only.cols.length === 1} onClick={act(() => view.deleteTableLine("cols"))}>
								<DropdownMenuIcon>
									<Trash2 {...uiIcon(14)} />
								</DropdownMenuIcon>
								Delete column
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

const act2 = (run: (color: string | null) => void, view: SlidesView) => (color: string | null) => {
	run(color);
	view.focus();
};

function LinkTool({ view, value }: { view: SlidesView; value: string | undefined }) {
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const [draft, setDraft] = useState("");
	const composition = useComposition();
	const [error, setError] = useState(false);
	const close = () => {
		setAnchor(null);
		view.focus();
	};
	return (
		<>
			<Tool
				label="Link"
				icon={Link}
				active={value !== undefined}
				onClick={(event) => {
					setDraft(value ?? "");
					setError(false);
					setAnchor(event.currentTarget);
				}}
			/>
			<Popover open={anchor !== null} onOpenChange={(open) => !open && close()}>
				<PopoverContent finalFocus={view.returnFocus} anchor={anchor} className="w-[300px] p-2" aria-label="Link">
					<form
						className="flex gap-1.5"
						onSubmit={(event) => {
							event.preventDefault();
							const text = draft.trim();
							const link = text === "" ? null : /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
							if (link !== null && !/^(https?|mailto):/i.test(link)) return setError(true);
							view.formatText({ link });
							close();
						}}
					>
						<Input
							autoFocus
							mono
							aria-label="Address"
							placeholder="https://"
							{...composition}
							value={draft}
							onChange={(event) => setDraft(event.target.value)}
							className="min-w-0 flex-1"
						/>
						<Button type="submit">{draft.trim() === "" && value ? "Remove" : "Set"}</Button>
					</form>
					{error && <p className="mt-1.5 text-meta text-red">Use an address that starts with https:, http: or mailto:.</p>}
				</PopoverContent>
			</Popover>
		</>
	);
}
