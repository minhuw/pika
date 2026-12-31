/** The top bar controls of a typeset document: the icon-only view switch. Everything else lives in the status line. */
import { Check } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import {
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
} from "../../../components/ui/dropdown-menu";
import { usePhoneViewport } from "../../../lib/phone";
import { useStore } from "../../hooks";
import type { SourceController } from "./controller";
import type { SplitView } from "./Split";
import { ViewSwitch } from "./ViewSwitch";
import { stepZoom } from "./zoom";

const SOURCE_VIEWS: readonly { id: SplitView; label: string }[] = [
	{ id: "source", label: "Source" },
	{ id: "split", label: "Split" },
	{ id: "preview", label: "Preview" },
];

export function SourceToolbar({ controller }: { controller: SourceController }) {
	const state = useStore(controller.state);
	return (
		<div className="flex min-w-0 items-center gap-2" data-source-toolbar="">
			<ViewSwitch view={state.view} onChange={(view) => controller.patch({ view })} />
		</div>
	);
}

/** Views and zoom moved into "More" on phone viewports (< 640 px). */
export function SourceMenuItems({ controller }: { controller: SourceController }) {
	const phone = usePhoneViewport();
	const state = useStore(controller.state);
	if (!phone) return null;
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
						<DropdownMenuItem onClick={() => stepZoom(controller, 1)}>
							<DropdownMenuIcon />
							Zoom in
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => stepZoom(controller, -1)}>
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
