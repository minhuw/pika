import { type EdgeElement, HEADS, type NodeElement, ROUTES } from "@pika/docs-diagram";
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
	Baseline,
	Bold,
	Italic,
	MoreHorizontal,
	PaintBucket,
	Paintbrush,
	PenLine,
	Rows3,
	Scaling,
	Smile,
} from "lucide-react";
import { useState } from "react";
import { useStore as useZustand } from "zustand";
import { uiIcon } from "../../../components/icons";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "../../../components/ui/dropdown-menu";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { Pressable } from "../../../components/ui/pressable";
import { ColorTool, Divider, Stepper, Tool } from "../../canvas/controls";
import { IconPicker } from "./IconPicker";
import { DRAWN, HEAD_NAMES, ROUTE_NAMES, SHAPE_NAMES, ShapeIcon } from "./shapes";
import type { Align, DiagramView } from "./view";

const SIZES = [6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48];
const WIDTHS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const DASHES = { solid: "Solid", dash: "Dashed", dot: "Dotted" } as const;
const ALIGN: readonly [Align, string, typeof AlignLeft][] = [
	["left", "Align left edges", AlignStartVertical],
	["center", "Align centres", AlignCenterVertical],
	["right", "Align right edges", AlignEndVertical],
	["top", "Align top edges", AlignStartHorizontal],
	["middle", "Align middles", AlignCenterHorizontal],
	["bottom", "Align bottom edges", AlignEndHorizontal],
	["row", "Space evenly across", AlignHorizontalSpaceAround],
	["column", "Space evenly down", AlignVerticalSpaceAround],
	["same-size", "Make the same size", Scaling],
];
type Menu = "shape" | "icon" | "line" | "route" | "heads" | "align" | "more";

/** Controls for what is selected. It floats at the top of the canvas and is not there when nothing is selected. */
export function FormatBar({ view }: { view: DiagramView }) {
	const state = useZustand(view.store);
	const [menu, setMenu] = useState<{ name: Menu; anchor: HTMLElement } | null>(null);
	const picked = view.elements(state);
	if (picked.length === 0 || !state.diagram) return null;
	const { theme } = state.diagram;
	const { editing } = state;
	const nodes = picked.filter((el): el is NodeElement => el.type === "node");
	const edges = picked.filter((el): el is EdgeElement => el.type === "edge");
	const [node, edge] = [nodes[0], edges[0]];
	const offers = view.offers(state);
	const format = view.textFormat(state);
	const styled = node ?? edge;
	const act = (run: () => void) => () => {
		run();
		setMenu(null);
		view.focus();
	};
	const open = (name: Menu) => (event: React.MouseEvent<HTMLElement>) =>
		setMenu(menu?.name === name ? null : { name, anchor: event.currentTarget });
	const both = (key: string, value: unknown) =>
		act(() =>
			view.run(() => {
				if (nodes.length > 0) view.setField("node", key, value);
				if (edges.length > 0) view.setField("edge", key, value);
			}),
		);
	const props = (name: Menu) => ({ open: menu?.name === name, onOpenChange: (value: boolean) => !value && setMenu(null) });
	const item = (label: string, on: boolean, run: () => void) => (
		<DropdownMenuItem key={label} onClick={act(run)}>
			<DropdownMenuIcon>{on ? "✓" : ""}</DropdownMenuIcon>
			{label}
		</DropdownMenuItem>
	);
	return (
		<div
			role="toolbar"
			aria-label="Format"
			className="absolute top-2 left-1/2 z-10 flex w-max max-w-[calc(100%-16px)] -translate-x-1/2 cursor-default flex-wrap items-center gap-px surface-popover p-1"
			data-diagram-format=""
		>
			{!editing && node && DRAWN.includes(node.shape) && (
				<Tool label="Change the shape" onClick={open("shape")} data-format="shape">
					<ShapeIcon shape={node.shape} />
				</Tool>
			)}
			{!editing && node?.shape === "icon" && <Tool label="Change the icon" icon={Smile} onClick={open("icon")} data-format="icon" />}
			{!editing && edge && (
				<>
					<Tool label="Course of the line" onClick={open("route")} data-format="route">
						{ROUTE_NAMES[edge.route]}
					</Tool>
					<Tool label="Ends of the line" onClick={open("heads")} data-format="heads">
						Ends
					</Tool>
				</>
			)}
			{!editing && node && (
				<ColorTool
					label="Fill"
					value={node.fill}
					theme={theme}
					none="No fill"
					onPick={(color) => act(() => view.setField("node", "fill", color ?? "none"))()}
				>
					<PaintBucket {...uiIcon(16)} />
				</ColorTool>
			)}
			{!editing && styled && (
				<>
					<ColorTool
						label={node ? "Outline colour" : "Line colour"}
						value={styled.stroke}
						theme={theme}
						none={edge ? undefined : "No outline"}
						onPick={(color) => both("stroke", color ?? "none")()}
					>
						<PenLine {...uiIcon(16)} />
					</ColorTool>
					<Tool label="Line style" icon={Rows3} onClick={open("line")} data-format="line" />
					<Divider />
				</>
			)}
			{format && (
				<>
					<Stepper label="Font size" value={format.run.size} steps={SIZES} onChange={(size) => act(() => view.formatText({ size }))()} />
					<Tool
						label="Bold"
						icon={Bold}
						active={format.run.bold === true}
						onClick={() => view.formatText({ bold: !format.run.bold })}
						data-format="bold"
					/>
					<Tool
						label="Italic"
						icon={Italic}
						active={format.run.italic === true}
						onClick={() => view.formatText({ italic: !format.run.italic })}
					/>
					<ColorTool label="Text colour" value={format.run.color} theme={theme} onPick={(color) => act(() => view.formatText({ color }))()}>
						<Baseline {...uiIcon(16)} />
					</ColorTool>
					{node &&
						(
							[
								["left", AlignLeft],
								["center", AlignCenter],
								["right", AlignRight],
							] as const
						).map(([align, Icon]) => (
							<Tool
								key={align}
								label={`Align ${align === "center" ? "centre" : align}`}
								icon={Icon}
								active={format.para.align === align}
								onClick={() => view.formatParagraph({ align })}
							/>
						))}
				</>
			)}
			{!editing && (
				<>
					{format && <Divider />}
					{offers.align && <Tool label="Align and space" icon={AlignCenterVertical} onClick={open("align")} data-format="align" />}
					{picked.length === 1 && styled && (
						<Tool
							label="Copy the look to another element"
							icon={Paintbrush}
							active={state.painter !== null}
							onClick={act(() => (state.painter ? view.set({ painter: null }) : view.takeLook()))}
							data-format="painter"
						/>
					)}
					<Tool label="More" icon={MoreHorizontal} onClick={open("more")} data-format="more" />
				</>
			)}
			<Popover {...props("shape")}>
				<PopoverContent finalFocus={view.keyboard} anchor={menu?.anchor} className="grid grid-cols-4 gap-1 p-1.5" aria-label="Shapes">
					{DRAWN.map((shape) => (
						<Tool key={shape} label={SHAPE_NAMES[shape]!} active={node?.shape === shape} onClick={act(() => view.setShape(shape))}>
							<ShapeIcon shape={shape} />
						</Tool>
					))}
				</PopoverContent>
			</Popover>
			<Popover {...props("icon")}>
				<PopoverContent finalFocus={view.keyboard} anchor={menu?.anchor} className="p-2" aria-label="Icons">
					<IconPicker value={node?.icon} onPick={(icon) => act(() => view.setField("node", "icon", icon))()} />
				</PopoverContent>
			</Popover>
			<DropdownMenu {...props("route")}>
				<DropdownMenuContent finalFocus={view.keyboard} anchor={menu?.anchor}>
					{ROUTES.map((route) => item(ROUTE_NAMES[route], edge?.route === route, () => view.setField("edge", "route", route)))}
					<DropdownMenuSeparator />
					{item("Reset bends and label", false, () => view.resetLine())}
				</DropdownMenuContent>
			</DropdownMenu>
			<Popover {...props("heads")}>
				<PopoverContent
					finalFocus={view.keyboard}
					anchor={menu?.anchor}
					className="grid grid-cols-2 gap-x-4 p-2"
					aria-label="Ends of the line"
				>
					{(["startHead", "endHead"] as const).map((key) => (
						<div key={key} role="group" aria-label={key === "startHead" ? "Start" : "End"} className="flex flex-col items-stretch">
							<span className="px-1.5 pb-1 text-[12px] text-subtle">{key === "startHead" ? "Start" : "End"}</span>
							{HEADS.map((head) => (
								<Pressable
									key={head}
									type="button"
									aria-pressed={edge?.[key] === head}
									onClick={act(() => view.setField("edge", key, head))}
									className="h-7 rounded-[4px] px-1.5 text-left text-[13px] text-muted hover:bg-hover hover:text-ink aria-pressed:bg-hover aria-pressed:text-ink"
									data-head={`${key}:${head}`}
								>
									{HEAD_NAMES[head]}
								</Pressable>
							))}
						</div>
					))}
				</PopoverContent>
			</Popover>
			<DropdownMenu {...props("line")}>
				<DropdownMenuContent finalFocus={view.keyboard} anchor={menu?.anchor}>
					{(["solid", "dash", "dot"] as const).map((dash) => item(DASHES[dash], styled?.dash === dash, both("dash", dash)))}
					<DropdownMenuSeparator />
					{WIDTHS.map((width) => item(`${width} px`, styled?.strokeWidth === width, both("strokeWidth", width)))}
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu {...props("align")}>
				<DropdownMenuContent finalFocus={view.keyboard} anchor={menu?.anchor}>
					{ALIGN.filter(([how]) => (how === "same-size" ? offers.sameSize : offers.spread || (how !== "row" && how !== "column"))).map(
						([how, label, Icon]) => (
							<DropdownMenuItem key={how} onClick={act(() => view.align(how))} data-align={how}>
								<DropdownMenuIcon>
									<Icon {...uiIcon(16)} />
								</DropdownMenuIcon>
								{label}
							</DropdownMenuItem>
						),
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu {...props("more")}>
				<DropdownMenuContent finalFocus={view.keyboard} anchor={menu?.anchor} align="end">
					{offers.fit && <DropdownMenuItem onClick={act(() => view.fitText())}>Fit the size to the text</DropdownMenuItem>}
					{nodes.some((el) => el.pinned) && (
						<DropdownMenuItem onClick={act(() => view.setField("node", "pinned", null))}>Let automatic layout move it</DropdownMenuItem>
					)}
					{offers.stack && (
						<>
							<DropdownMenuItem onClick={act(() => view.stack("front"))}>Bring to front</DropdownMenuItem>
							<DropdownMenuItem onClick={act(() => view.stack("back"))}>Send to back</DropdownMenuItem>
							<DropdownMenuSeparator />
						</>
					)}
					{offers.group && <DropdownMenuItem onClick={act(() => view.group())}>Group</DropdownMenuItem>}
					{offers.wrap && <DropdownMenuItem onClick={act(() => view.wrap())}>Put into a new container</DropdownMenuItem>}
					{picked.some((el) => el.type === "group" || (el.type === "node" && el.container)) && (
						<DropdownMenuItem onClick={act(() => view.ungroup())}>Take the group or container away</DropdownMenuItem>
					)}
					<DropdownMenuItem onClick={act(() => view.duplicate(state.selected, { x: 20, y: 20 }))}>Duplicate</DropdownMenuItem>
					<DropdownMenuItem variant="destructive" onClick={act(() => view.deleteSelected())}>
						Delete
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}
