import { CHART_KINDS, SHAPES, type ShapeKind, shapePath, THEMES } from "@pika/docs-slides";
import { ChartColumn, Image as ImageIcon, MoveUpRight, Palette, Play, Plus, Redo2, Shapes, Table, Type, Undo2 } from "lucide-react";
import { useRef, useState } from "react";
import { useStore as useZustand } from "zustand";
import { cn } from "../../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "../../../components/ui/dropdown-menu";
import { FileInput } from "../../../components/ui/file-input";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { Pressable } from "../../../components/ui/pressable";
import { tip } from "../../../nodes/chrome/Tooltips";
import { errorText } from "../../hooks";
import type { ModeProps } from "../../mode";
import { focusAfterChoice } from "../../returnFocus";
import { CHOSEN, ColorTool, Divider, KEYS, Tool } from "./controls";
import { type SlidesView, viewOf } from "./view";

const SHAPE_NAMES: Record<ShapeKind, string> = {
	rect: "Rectangle",
	roundRect: "Rounded rectangle",
	ellipse: "Ellipse",
	triangle: "Triangle",
	diamond: "Diamond",
	parallelogram: "Parallelogram",
	hexagon: "Hexagon",
	chevron: "Chevron",
	rightArrow: "Block arrow",
};
const TABLES = [2, 3, 4, 5, 6];

export function Toolbar({ session, shell, output }: ModeProps) {
	const view = viewOf(session);
	const { deck, slideId, canUndo, canRedo } = useZustand(view.store);
	const [menu, setMenu] = useState<{ name: "present" | "shape" | "line" | "table" | "chart" | "design"; anchor: HTMLElement } | null>(null);
	const file = useRef<HTMLInputElement>(null);
	const open = (name: NonNullable<typeof menu>["name"]) => (event: React.MouseEvent<HTMLElement>) =>
		setMenu(menu?.name === name ? null : { name, anchor: event.currentTarget });
	const close = () => setMenu(null);
	const act = (run: () => void) => () => {
		run();
		close();
		focusAfterChoice(view.focus);
	};
	if (!deck) return null;
	const nothing = !slideId;
	const present = (proposed: boolean) => {
		close();
		view.endEditing();
		if (!output) return view.set({ presenting: true });
		let temporary: ModeProps["session"] | undefined;
		try {
			if (proposed) temporary = output.openProposed();
			const show = viewOf(temporary ?? output.current);
			if (!show.get().deck?.slides.length) throw new Error("This version has no slides.");
			if (show !== view && slideId && show.get().deck?.slides.some((slide) => slide.id === slideId)) show.open(slideId);
			view.set({ presenting: { view: show, ...(temporary && { temporary }) } });
		} catch (error) {
			temporary?.close();
			shell.notify(errorText(error), "error");
		}
	};
	return (
		<div className="flex items-center gap-px" data-slides-toolbar="">
			{!shell.readOnly && (
				<>
					<Tool label="Undo" icon={Undo2} keys={KEYS.undo} disabled={!canUndo} onClick={() => view.undo.undo()} data-slides-undo="" />
					<Tool label="Redo" icon={Redo2} keys={KEYS.redo} disabled={!canRedo} onClick={() => view.undo.redo()} />
					<Divider />
					<Tool label="Add slide" icon={Plus} onClick={act(() => view.addSlide())} data-slides-add="" />
					<Tool label="Theme and layout" icon={Palette} onClick={open("design")} data-slides-design="" />
					<Divider />
					<Tool label="Text box" icon={Type} disabled={nothing} onClick={() => view.insertText()} data-insert="text" />
					<Tool label="Shape" icon={Shapes} disabled={nothing} onClick={open("shape")} data-insert="shape" />
					<Tool label="Line" icon={MoveUpRight} disabled={nothing} onClick={open("line")} data-insert="line" />
					<Tool label="Image" icon={ImageIcon} disabled={nothing} onClick={() => file.current!.click()} data-insert="image" />
					<Tool label="Table" icon={Table} disabled={nothing} onClick={open("table")} data-insert="table" />
					<Tool label="Chart" icon={ChartColumn} disabled={nothing} onClick={open("chart")} data-insert="chart" />
					<Divider />
				</>
			)}
			<Tool
				label="Present"
				icon={Play}
				outlined
				disabled={nothing}
				onClick={output ? open("present") : () => present(false)}
				data-slides-present=""
			>
				Present
			</Tool>
			{output && (
				<DropdownMenu open={menu?.name === "present"} onOpenChange={(value) => !value && close()}>
					<DropdownMenuContent finalFocus={false} anchor={menu?.anchor}>
						<DropdownMenuItem onClick={() => present(false)} data-present-current="">
							Current version, without {output.count} {output.count === 1 ? "proposal" : "proposals"}
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => present(true)} data-present-proposed="">
							Present as proposed
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
			<FileInput
				ref={file}
				accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml"
				hidden
				onChange={(event) => {
					const picked = event.target.files?.[0];
					event.target.value = "";
					if (picked)
						view
							.insertImage(picked)
							.then(view.focus, (error: unknown) =>
								shell.notify(`The image was not added: ${error instanceof Error ? error.message : String(error)}`, "error"),
							);
				}}
			/>
			<Popover open={menu?.name === "shape"} onOpenChange={(value) => !value && close()}>
				<PopoverContent finalFocus={view.returnFocus} anchor={menu?.anchor} className="grid grid-cols-5 gap-1 p-1.5" aria-label="Shapes">
					{SHAPES.map((shape) => (
						<Tool key={shape} label={SHAPE_NAMES[shape]} onClick={act(() => view.insertShape(shape))} data-shape={shape}>
							<svg width="18" height="14" viewBox="-1 -1 20 16" aria-hidden="true">
								<path d={shapePath(shape, 18, 14, 4)} className="fill-none stroke-current" strokeWidth="1.5" />
							</svg>
						</Tool>
					))}
				</PopoverContent>
			</Popover>
			<DropdownMenu open={menu?.name === "line"} onOpenChange={(value) => !value && close()}>
				<DropdownMenuContent finalFocus={view.returnFocus} anchor={menu?.anchor}>
					<DropdownMenuItem onClick={act(() => view.insertLine("line"))}>Line</DropdownMenuItem>
					<DropdownMenuItem onClick={act(() => view.insertLine("arrow"))}>Arrow</DropdownMenuItem>
					<DropdownMenuItem onClick={act(() => view.insertLine("elbow"))}>Arrow with right angles</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu open={menu?.name === "chart"} onOpenChange={(value) => !value && close()}>
				<DropdownMenuContent finalFocus={view.returnFocus} anchor={menu?.anchor}>
					{CHART_KINDS.map((kind) => (
						<DropdownMenuItem key={kind} onClick={act(() => view.insertChart(kind))} className="capitalize">
							{kind}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<Popover open={menu?.name === "table"} onOpenChange={(value) => !value && close()}>
				<PopoverContent finalFocus={view.returnFocus} anchor={menu?.anchor} className="p-2" aria-label="Table size">
					<TableSize onPick={(rows, cols) => act(() => view.insertTable(rows, cols))()} />
				</PopoverContent>
			</Popover>
			<Popover open={menu?.name === "design"} onOpenChange={(value) => !value && close()}>
				<PopoverContent finalFocus={view.returnFocus} anchor={menu?.anchor} className="w-[300px] p-3" aria-label="Theme and layout">
					<Design view={view} />
				</PopoverContent>
			</Popover>
		</div>
	);
}

function TableSize({ onPick }: { onPick: (rows: number, cols: number) => void }) {
	const [over, setOver] = useState<[number, number]>([3, 3]);
	return (
		<>
			<div className="grid grid-cols-5 gap-1">
				{TABLES.flatMap((rows) =>
					TABLES.map((cols) => (
						<Pressable
							key={`${rows}x${cols}`}
							type="button"
							aria-label={`${rows} rows, ${cols} columns`}
							onMouseEnter={() => setOver([rows, cols])}
							onFocus={() => setOver([rows, cols])}
							onClick={() => onPick(rows, cols)}
							className={cn(
								"size-5 rounded-xs border",
								rows <= over[0] && cols <= over[1] ? "border-blue-glyph bg-blue-soft" : "border-line-strong",
							)}
							data-table-size={`${rows}x${cols}`}
						/>
					)),
				)}
			</div>
			<p className="mt-1.5 text-center text-meta text-muted tnum">
				{over[0]} × {over[1]}
			</p>
		</>
	);
}

function Design({ view }: { view: SlidesView }) {
	const state = useZustand(view.store);
	const { deck, slides } = state;
	const slide = view.slide(state);
	if (!deck) return null;
	return (
		<div className="flex flex-col gap-3">
			<section>
				<h3 className="mb-1.5 text-meta text-subtle">Theme</h3>
				<div className="grid grid-cols-2 gap-2">
					{THEMES.map((theme) => (
						<Pressable
							key={theme.id}
							type="button"
							aria-pressed={deck.theme.id === theme.id}
							onClick={() => view.setTheme(theme.id)}
							className={cn(
								"flex h-12 items-end justify-between rounded-sm border px-2 py-1.5 text-ui",
								deck.theme.id === theme.id ? CHOSEN : "border-line-strong",
							)}
							style={{ background: theme.colors.bg, color: theme.colors.text }}
							data-theme-choice={theme.id}
						>
							{theme.name}
							<span className="flex gap-0.5 pb-1">
								{(["accent", "accent2", "accent3"] as const).map((token) => (
									<span key={token} className="size-2.5 rounded-full" style={{ background: theme.colors[token] }} />
								))}
							</span>
						</Pressable>
					))}
				</div>
			</section>
			{slide && (
				<section>
					<h3 className="mb-1.5 text-meta text-subtle">
						{slides.length > 1 ? `Layout of ${slides.length} slides` : "Layout of this slide"}
					</h3>
					<div className="grid grid-cols-4 gap-1.5">
						{Object.values(deck.layouts).map((layout) => (
							<Pressable
								key={layout.id}
								type="button"
								aria-label={layout.name}
								aria-pressed={slide.layout === layout.id}
								{...tip(layout.name)}
								onClick={() => view.setLayout(layout.id)}
								className={cn("overflow-hidden rounded-xs border bg-raised", slide.layout === layout.id ? CHOSEN : "border-line-strong")}
								data-layout-choice={layout.id}
							>
								<svg viewBox={`0 0 ${deck.size.w} ${deck.size.h}`} aria-hidden="true">
									{layout.placeholders.map((ph) => (
										<rect
											key={ph.id}
											x={ph.x}
											y={ph.y}
											width={ph.w}
											height={ph.h}
											rx={16}
											className={ph.id === "title" ? "fill-muted/60" : "fill-muted/25"}
										/>
									))}
								</svg>
							</Pressable>
						))}
					</div>
					<div className="mt-2 flex items-center justify-between text-ui text-ink">
						Background
						<ColorTool
							label="Background"
							value={slide.bg ?? "bg"}
							theme={deck.theme}
							none="From the layout"
							onPick={(color) => view.setBackground(color)}
						/>
					</div>
				</section>
			)}
		</div>
	);
}
