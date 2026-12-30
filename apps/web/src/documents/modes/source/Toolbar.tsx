/** The controls of a typeset document in the top bar: the view, the zoom, and what the engine is doing. */
import { Check, ChevronDown, Minus, Plus } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
import { Pressable } from "../../../components/ui/pressable";
import { usePhoneViewport } from "../../../lib/phone";
import { BAR_BUTTON } from "../../../nodes/chrome/Chrome";
import { tip } from "../../../nodes/chrome/Tooltips";
import { useStore } from "../../hooks";
import type { SourceController, SourceState } from "./controller";
import type { SplitView } from "./Split";
import { ViewSwitch } from "./ViewSwitch";

const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2];
const SOURCE_VIEWS: readonly { id: SplitView; label: string }[] = [
	{ id: "source", label: "Source" },
	{ id: "split", label: "Split" },
	{ id: "preview", label: "Preview" },
];

function status({ phase, problems, current, pages }: SourceState, loading: string): string {
	const errors = problems.filter((problem) => problem.severity === "error").length;
	if (phase === "loading") return loading;
	if (phase === "failed") return "Preview stopped";
	if (errors > 0) return `${errors} ${errors === 1 ? "error" : "errors"}${!current && pages.length > 0 ? " · last good preview" : ""}`;
	return `${pages.length} ${pages.length === 1 ? "page" : "pages"}`;
}

/** `doing` takes the place of the result while the engine has something to say about itself. */
export function SourceToolbar({ controller, doing }: { controller: SourceController; doing?: string }) {
	const state = useStore(controller.state);
	const step = (by: 1 | -1) => {
		const now = state.zoom === "fit" ? 1 : state.zoom;
		const next = by > 0 ? ZOOMS.find((zoom) => zoom > now) : ZOOMS.findLast((zoom) => zoom < now);
		if (next) controller.patch({ zoom: next });
	};
	const bad = !doing && (state.phase === "failed" || state.problems.some((problem) => problem.severity === "error"));
	const firstErrorPlace = state.problems.find((problem) => problem.severity === "error" && problem.place)?.place;
	/** Only the number of pages: in a narrower window it gives its room to what waits for the owner. */
	const calm = !doing && !bad && state.phase !== "loading";
	const label = doing ?? status(state, controller.mode.words.loading);
	return (
		<div className="flex min-w-0 items-center gap-2">
			<ViewSwitch view={state.view} onChange={(view) => controller.patch({ view })} />
			{state.view !== "source" && (
				<DropdownMenu>
					<DropdownMenuTrigger
						type="button"
						className={`${BAR_BUTTON} min-w-18 tnum`}
						aria-label={`Zoom: ${state.zoom === "fit" ? "Fit width" : `${Math.round(state.zoom * 100)}%`}`}
						data-zoom-menu-trigger=""
						{...tip("Zoom")}
					>
						<span>{state.zoom === "fit" ? "Fit width" : `${Math.round(state.zoom * 100)}%`}</span>
						<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[176px]" data-zoom-menu="">
						<DropdownMenuGroup>
							<DropdownMenuLabel>{`Zoom (${state.zoom === "fit" ? "Fit width" : `${Math.round(state.zoom * 100)}%`})`}</DropdownMenuLabel>
							<DropdownMenuItem onClick={() => step(-1)} data-zoom-out="">
								<DropdownMenuIcon>
									<Minus {...uiIcon(14)} />
								</DropdownMenuIcon>
								<span>Zoom out</span>
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => step(1)} data-zoom-in="">
								<DropdownMenuIcon>
									<Plus {...uiIcon(14)} />
								</DropdownMenuIcon>
								<span>Zoom in</span>
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem onClick={() => controller.patch({ zoom: "fit" })} data-zoom-fit="">
								<DropdownMenuIcon>{state.zoom === "fit" ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>
								<span>Fit width</span>
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => controller.patch({ zoom: 1 })} data-zoom-actual="">
								<DropdownMenuIcon>{state.zoom === 1 ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>
								<span>Actual size</span>
							</DropdownMenuItem>
						</DropdownMenuGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
			{!doing && firstErrorPlace ? (
				<Pressable
					className="inline-flex h-7 min-w-0 shrink items-center rounded-xs px-1.5 text-meta text-red tnum hover:bg-hover focus-visible:-outline-offset-2"
					onClick={() => controller.show({ ...firstErrorPlace, focus: true })}
					{...tip("Show first error")}
					data-typst-status={state.phase}
				>
					<span role="status" className="truncate">
						{label}
					</span>
				</Pressable>
			) : (
				<span
					role="status"
					className={cn("truncate text-meta tnum", bad ? "text-red" : "text-subtle", calm && "max-[1499px]:sr-only")}
					data-typst-status={state.phase}
				>
					{label}
				</span>
			)}
		</div>
	);
}

/** Views and zoom moved into "More" on phone viewports (< 640 px). */
export function SourceMenuItems({ controller }: { controller: SourceController }) {
	const phone = usePhoneViewport();
	const state = useStore(controller.state);
	if (!phone) return null;
	const step = (by: 1 | -1) => {
		const now = state.zoom === "fit" ? 1 : state.zoom;
		const next = by > 0 ? ZOOMS.find((zoom) => zoom > now) : ZOOMS.findLast((zoom) => zoom < now);
		if (next) controller.patch({ zoom: next });
	};
	return (
		<>
			<DropdownMenuGroup>
				<DropdownMenuLabel>View</DropdownMenuLabel>
				{SOURCE_VIEWS.map((item) => (
					<DropdownMenuItem key={item.id} onClick={() => controller.patch({ view: item.id })}>
						<DropdownMenuIcon />
						<span className="flex-1">{item.label}</span>
						{state.view === item.id && <Check {...uiIcon(14)} />}
					</DropdownMenuItem>
				))}
			</DropdownMenuGroup>
			{state.view !== "source" && (
				<>
					<DropdownMenuSeparator />
					<DropdownMenuGroup>
						<DropdownMenuLabel>Zoom ({state.zoom === "fit" ? "Fit width" : `${Math.round(state.zoom * 100)}%`})</DropdownMenuLabel>
						<DropdownMenuItem onClick={() => step(1)}>
							<DropdownMenuIcon />
							Zoom in
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => step(-1)}>
							<DropdownMenuIcon />
							Zoom out
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => controller.patch({ zoom: "fit" })}>
							<DropdownMenuIcon />
							<span className="flex-1">Fit width</span>
							{state.zoom === "fit" && <Check {...uiIcon(14)} />}
						</DropdownMenuItem>
					</DropdownMenuGroup>
				</>
			)}
			<DropdownMenuSeparator />
		</>
	);
}
