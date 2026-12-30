import type { DocumentSession } from "@pika/documents";
import { Check, Play, Printer, Redo2, Undo2 } from "lucide-react";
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
import { errorText } from "../../hooks";
import type { ModeProps } from "../../mode";
import { ZOOM_STEPS } from "./Canvas";
import { printDeck } from "./export";
import { viewOf } from "./view";

export function MenuItems({ session, shell, output, toCanvas }: ModeProps & { toCanvas: () => void }) {
	const phone = usePhoneViewport();
	const view = viewOf(session);
	const { zoom, scale, canUndo, canRedo } = useZustand(view.store);
	const print = async (proposed: boolean) => {
		let copy: DocumentSession | undefined;
		try {
			if (proposed) copy = output!.openProposed();
			await printDeck(copy ?? output?.current ?? session);
		} catch (error) {
			shell.notify("The slides were not printed: " + errorText(error), "error");
		} finally {
			copy?.close();
		}
	};
	return (
		<>
			{phone && (
				<>
					<DropdownMenuItem
						disabled={shell.readOnly || !canUndo}
						onClick={() => {
							view.undo.undo();
							toCanvas();
						}}
						data-slides-undo=""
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
						data-slides-redo=""
					>
						<DropdownMenuIcon>
							<Redo2 {...uiIcon(14)} />
						</DropdownMenuIcon>
						Redo
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={() => view.set({ presenting: true })} data-present-current="">
						<DropdownMenuIcon>
							<Play {...uiIcon(14)} />
						</DropdownMenuIcon>
						Present
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuGroup>
						<DropdownMenuLabel>Zoom ({Math.round(scale * 100)}%)</DropdownMenuLabel>
						<DropdownMenuItem onClick={() => view.set({ zoom: ZOOM_STEPS.find((step) => step > scale + 0.001) ?? scale })}>
							<DropdownMenuIcon />
							Zoom in
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => view.set({ zoom: ZOOM_STEPS.findLast((step) => step < scale - 0.001) ?? scale })}>
							<DropdownMenuIcon />
							Zoom out
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => view.set({ zoom: "fit" })}>
							<DropdownMenuIcon />
							<span className="flex-1">Fit slide</span>
							{zoom === "fit" && <Check {...uiIcon(14)} />}
						</DropdownMenuItem>
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
				</>
			)}
			<DropdownMenuItem onClick={() => void print(false)} data-print-slides="">
				<DropdownMenuIcon>
					<Printer {...uiIcon(14)} />
				</DropdownMenuIcon>
				{output ? "Print current version…" : "Print…"}
			</DropdownMenuItem>
			{output && (
				<DropdownMenuItem onClick={() => void print(true)} data-print-proposed="">
					<DropdownMenuIcon />
					Print as proposed…
				</DropdownMenuItem>
			)}
		</>
	);
}
