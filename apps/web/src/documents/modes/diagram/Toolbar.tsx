import { type Flow, THEMES } from "@pika/docs-diagram";
import { Grid3x3, Image as ImageIcon, Network, Palette, Redo2, Shapes, Smile, Spline, SquareDashed, Sun, Type, Undo2 } from "lucide-react";
import { useRef, useState } from "react";
import { useStore as useZustand } from "zustand";
import { cn } from "../../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "../../../components/ui/dropdown-menu";
import { FileInput } from "../../../components/ui/file-input";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { Pressable } from "../../../components/ui/pressable";
import { useAppliedTheme } from "../../../lib/theme";
import { CHOSEN, Divider, Tool } from "../../canvas/controls";
import type { ModeProps } from "../../mode";
import { IconPicker } from "./IconPicker";
import { DRAWN, SHAPE_NAMES, ShapeIcon } from "./shapes";
import { IMAGE_TYPES, messageOf, viewOf } from "./view";

const LAYOUTS: readonly [Flow, boolean, string][] = [
	["down", false, "From top to bottom"],
	["right", false, "From left to right"],
	["down", true, "Tree, from top to bottom"],
	["right", true, "Tree, from left to right"],
];

export function Toolbar({ session, shell }: ModeProps) {
	const view = viewOf(session);
	const { diagram, pageId, canUndo, canRedo, grid, drawing, paper } = useZustand(view.store);
	const dark = useAppliedTheme() === "dark";
	const [menu, setMenu] = useState<{ name: "shape" | "icon" | "layout" | "theme"; anchor: HTMLElement } | null>(null);
	const file = useRef<HTMLInputElement>(null);
	const open = (name: NonNullable<typeof menu>["name"]) => (event: React.MouseEvent<HTMLElement>) =>
		setMenu(menu?.name === name ? null : { name, anchor: event.currentTarget });
	const close = () => setMenu(null);
	const act = (run: () => void) => () => {
		run();
		close();
		view.focus();
	};
	if (!diagram) return null;
	const nothing = !pageId;
	return (
		<div className="flex items-center gap-px" data-diagram-toolbar="">
			{!shell.readOnly && (
				<>
					<Tool label="Undo" icon={Undo2} disabled={!canUndo} onClick={() => view.undo.undo()} />
					<Tool label="Redo" icon={Redo2} disabled={!canRedo} onClick={() => view.undo.redo()} />
					<Divider />
					<Tool label="Shape" icon={Shapes} disabled={nothing} onClick={open("shape")} data-insert="shape" />
					<Tool
						label="Line"
						icon={Spline}
						active={drawing}
						disabled={nothing}
						onClick={act(() => view.set({ drawing: !drawing, painter: null }))}
						data-insert="line"
					/>
					<Tool label="Text" icon={Type} disabled={nothing} onClick={() => view.insertText()} data-insert="text" />
					<Tool
						label="Container"
						icon={SquareDashed}
						disabled={nothing}
						onClick={act(() => view.edit({ id: view.insertShape("rect", undefined, { container: true }) }, "all"))}
						data-insert="container"
					/>
					<Tool label="Icon" icon={Smile} disabled={nothing} onClick={open("icon")} data-insert="icon" />
					<Tool label="Image" icon={ImageIcon} disabled={nothing} onClick={() => file.current!.click()} data-insert="image" />
					<Divider />
					<Tool label="Arrange automatically" icon={Network} disabled={nothing} onClick={open("layout")} data-diagram-layout="" />
					<Tool label="Theme" icon={Palette} onClick={open("theme")} data-diagram-theme="" />
				</>
			)}
			<Tool label="Grid" icon={Grid3x3} active={grid} onClick={() => view.set({ grid: !grid })} data-diagram-grid="" />
			{dark && (
				<Tool
					label="Show the figure as on paper"
					icon={Sun}
					active={paper}
					onClick={() => view.set({ paper: !paper })}
					data-diagram-paper=""
				/>
			)}
			<FileInput
				ref={file}
				accept={IMAGE_TYPES.join(",")}
				hidden
				onChange={(event) => {
					const picked = event.target.files?.[0];
					event.target.value = "";
					if (picked)
						view
							.insertImage(picked)
							.then(view.focus, (error: unknown) => shell.notify(`The image was not added: ${messageOf(error)}`, "error"));
				}}
			/>
			<Popover open={menu?.name === "shape"} onOpenChange={(value) => !value && close()}>
				<PopoverContent finalFocus={view.keyboard} anchor={menu?.anchor} className="grid grid-cols-4 gap-1 p-1.5" aria-label="Shapes">
					{DRAWN.map((shape) => (
						<Tool key={shape} label={SHAPE_NAMES[shape]!} onClick={act(() => view.insertShape(shape))} data-shape={shape}>
							<ShapeIcon shape={shape} />
						</Tool>
					))}
				</PopoverContent>
			</Popover>
			<Popover open={menu?.name === "icon"} onOpenChange={(value) => !value && close()}>
				<PopoverContent finalFocus={view.keyboard} anchor={menu?.anchor} className="p-2" aria-label="Icons">
					<IconPicker onPick={(icon) => act(() => view.insertShape("icon", undefined, { icon }))()} />
				</PopoverContent>
			</Popover>
			<DropdownMenu open={menu?.name === "layout"} onOpenChange={(value) => !value && close()}>
				<DropdownMenuContent finalFocus={view.keyboard} anchor={menu?.anchor}>
					{LAYOUTS.map(([flow, tree, label]) => (
						<DropdownMenuItem key={label} onClick={act(() => view.layout(flow, tree))}>
							{label}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<Popover open={menu?.name === "theme"} onOpenChange={(value) => !value && close()}>
				<PopoverContent
					finalFocus={view.keyboard}
					anchor={menu?.anchor}
					align="end"
					className="grid w-[240px] gap-2 p-2"
					aria-label="Theme"
				>
					{THEMES.map((theme) => (
						<Pressable
							key={theme.id}
							type="button"
							aria-pressed={diagram.theme.id === theme.id}
							onClick={act(() => view.setTheme(theme.id))}
							className={cn(
								"flex h-11 items-center justify-between rounded-[4px] border px-3 text-[13px]",
								diagram.theme.id === theme.id ? CHOSEN : "border-line-strong",
							)}
							style={{ background: theme.colors.bg, color: theme.colors.text }}
							data-theme-choice={theme.id}
						>
							{theme.name}
							<span className="flex gap-1">
								{(["accent", "accent2", "accent3"] as const).map((token) => (
									<span key={token} className="size-3 rounded-full" style={{ background: theme.colors[token] }} />
								))}
							</span>
						</Pressable>
					))}
				</PopoverContent>
			</Popover>
		</div>
	);
}
