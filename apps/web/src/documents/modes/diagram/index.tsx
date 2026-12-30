import { diagramModule } from "@pika/docs-diagram";
import { Redo2, Undo2 } from "lucide-react";
import { useStore as useZustand } from "zustand";
import { uiIcon } from "../../../components/icons";
import {
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
} from "../../../components/ui/dropdown-menu";
import { usePhoneViewport } from "../../../lib/phone";
import { nearestPage } from "../../canvas/nearestPage";
import type { DocumentMode, ModeProps } from "../../mode";
import { Canvas, zoomStep } from "./Canvas";
import { drawioFile, openDrawio, openMermaid, pdfFile, pngFile, svgFile } from "./files";
import { Strip } from "./Strip";
import { Toolbar } from "./Toolbar";
import { viewOf } from "./view";

function DiagramMenuItems({ session, shell, toCanvas }: ModeProps & { toCanvas: () => void }) {
	const phone = usePhoneViewport();
	const view = viewOf(session);
	const { canUndo, canRedo, port } = useZustand(view.store);
	if (!phone) return null;
	return (
		<>
			<DropdownMenuItem
				disabled={shell.readOnly || !canUndo}
				onClick={() => {
					view.undo.undo();
					toCanvas();
				}}
				data-diagram-undo=""
			>
				<DropdownMenuIcon>
					<Undo2 {...uiIcon(14)} />
				</DropdownMenuIcon>
				Undo
			</DropdownMenuItem>
			<DropdownMenuItem
				disabled={shell.readOnly || !canRedo}
				onClick={() => {
					view.undo.redo();
					toCanvas();
				}}
				data-diagram-redo=""
			>
				<DropdownMenuIcon>
					<Redo2 {...uiIcon(14)} />
				</DropdownMenuIcon>
				Redo
			</DropdownMenuItem>
			<DropdownMenuSeparator />
			<DropdownMenuGroup>
				<DropdownMenuLabel>Zoom ({Math.round(port.k * 100)}%)</DropdownMenuLabel>
				<DropdownMenuItem onClick={() => zoomStep(view, 1)}>
					<DropdownMenuIcon />
					Zoom in
				</DropdownMenuItem>
				<DropdownMenuItem onClick={() => zoomStep(view, -1)}>
					<DropdownMenuIcon />
					Zoom out
				</DropdownMenuItem>
				<DropdownMenuItem onClick={() => view.showAll()}>
					<DropdownMenuIcon />
					Fit page
				</DropdownMenuItem>
			</DropdownMenuGroup>
			<DropdownMenuSeparator />
		</>
	);
}

const diagramMode: DocumentMode = {
	module: diagramModule,
	followReview(from, to) {
		const { diagram, pageId } = viewOf(from).get();
		const view = viewOf(to);
		const pages = view.get().diagram?.pages;
		if (!diagram || !pageId || !pages) return;
		const id = nearestPage(diagram.pages, pageId, pages);
		if (id && id !== view.get().pageId) view.open(id);
	},
	Strip,
	Canvas,
	Toolbar,
	MenuItems: DiagramMenuItems,
	imports: [
		{ id: "drawio", label: "draw.io (.drawio)", accept: ".drawio,.dio,.xml,.drawio.svg", run: openDrawio },
		{ id: "mermaid", label: "Mermaid flow chart (.mmd)", accept: ".mmd,.mermaid", run: openMermaid },
	],
	exports: [
		{ id: "pdf", label: "PDF, the open page", run: pdfFile },
		{ id: "svg", label: "SVG, the open page", run: svgFile },
		{ id: "png", label: "PNG, the open page", run: pngFile },
		{ id: "drawio", label: "draw.io (.drawio)", run: drawioFile },
	],
};

export default diagramMode;
