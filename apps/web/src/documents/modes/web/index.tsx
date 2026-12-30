/** The web page mode: the running page in a locked frame, and its source. */
import { decodeSource, replaceAll, sourceAnchor, standalonePage, webModule, webSource } from "@pika/docs-source";
import { Check, Monitor, MousePointer2, Smartphone, SquareDashedMousePointer, Tablet } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import {
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
} from "../../../components/ui/dropdown-menu";
import { SegmentedControl, SegmentedControlItem } from "../../../components/ui/segmented-control";
import { usePhoneViewport } from "../../../lib/phone";
import { tip } from "../../../nodes/chrome/Tooltips";
import { changedRange } from "../../changedText";
import { useStore } from "../../hooks";
import type { DocumentMode, ModeProps } from "../../mode";
import type { Device } from "../source/layout";
import { ViewSwitch } from "../source/ViewSwitch";
import { WebCanvas } from "./Canvas";
import { useWeb, type WebState } from "./controller";
import { WebSidebar } from "./Sidebar";

const DEVICE_ITEMS = [
	{ id: "desktop", label: "Desktop", Icon: Monitor },
	{ id: "tablet", label: "Tablet", Icon: Tablet },
	{ id: "phone", label: "Phone", Icon: Smartphone },
] as const;
const POINTER_ITEMS = [
	{ id: "select", label: "Select elements and text", Icon: SquareDashedMousePointer },
	{ id: "interact", label: "Use the page", Icon: MousePointer2 },
] as const;

function WebToolbar({ session }: ModeProps) {
	const controller = useWeb(session);
	const { view, device, pointer, enclosed } = useStore(controller.state);
	return (
		<div className="flex min-w-0 items-center gap-2">
			<ViewSwitch view={view} onChange={(next) => controller.patch({ view: next })} />
			{view !== "source" && (
				<>
					{enclosed === true && (
						<SegmentedControl
							label="Pointer"
							value={pointer}
							onChange={(next: WebState["pointer"]) => controller.patch({ pointer: next })}
							size="sm"
							variant="quiet"
						>
							{POINTER_ITEMS.map(({ id, label, Icon }) => (
								<SegmentedControlItem key={id} icon value={id} aria-label={label} {...tip(label)}>
									<Icon {...uiIcon(14)} />
								</SegmentedControlItem>
							))}
						</SegmentedControl>
					)}
					<SegmentedControl
						label="Width of the page"
						value={device}
						onChange={(next: Device) => controller.patch({ device: next })}
						size="sm"
						variant="quiet"
					>
						{DEVICE_ITEMS.map(({ id, label, Icon }) => (
							<SegmentedControlItem key={id} icon value={id} aria-label={label} {...tip(label)}>
								<Icon {...uiIcon(14)} />
							</SegmentedControlItem>
						))}
					</SegmentedControl>
				</>
			)}
		</div>
	);
}

const WEB_VIEWS = [
	{ id: "source", label: "Source" },
	{ id: "split", label: "Split" },
	{ id: "preview", label: "Preview" },
] as const;

function WebMenuItems({ session }: ModeProps) {
	const phone = usePhoneViewport();
	const controller = useWeb(session);
	const { view, device, pointer, enclosed } = useStore(controller.state);
	if (!phone) return null;
	return (
		<>
			<DropdownMenuGroup>
				<DropdownMenuLabel>View</DropdownMenuLabel>
				{WEB_VIEWS.map((item) => (
					<DropdownMenuItem key={item.id} onClick={() => controller.patch({ view: item.id })}>
						<DropdownMenuIcon />
						<span className="flex-1">{item.label}</span>
						{view === item.id && <Check {...uiIcon(14)} />}
					</DropdownMenuItem>
				))}
			</DropdownMenuGroup>
			{view !== "source" && (
				<>
					{view !== "preview" && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuGroup>
								<DropdownMenuLabel>Width of the page</DropdownMenuLabel>
								{DEVICE_ITEMS.map(({ id, label }) => (
									<DropdownMenuItem key={id} onClick={() => controller.patch({ device: id })}>
										<DropdownMenuIcon />
										<span className="flex-1">{label}</span>
										{device === id && <Check {...uiIcon(14)} />}
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
						</>
					)}
					{enclosed === true && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem onClick={() => controller.patch({ pointer: pointer === "interact" ? "select" : "interact" })}>
								<DropdownMenuIcon />
								<span className="flex-1">Use the page</span>
								{pointer === "interact" && <Check {...uiIcon(14)} />}
							</DropdownMenuItem>
						</>
					)}
				</>
			)}
			<DropdownMenuSeparator />
		</>
	);
}

const webMode: DocumentMode = {
	module: webModule,
	changedPlaces(transaction) {
		const range = changedRange(transaction, webSource(transaction.doc));
		return range ? [sourceAnchor(transaction.doc, range.from, range.to)] : [];
	},
	Sidebar: WebSidebar,
	Canvas: WebCanvas,
	Toolbar: WebToolbar,
	MenuItems: WebMenuItems,
	toolbarMinPx: 800,
	imports: [
		{
			id: "html",
			label: "HTML file (.html)",
			accept: ".html,.htm",
			async run([file], doc, session) {
				const source = decodeSource(new Uint8Array(await file!.arrayBuffer()), file!.name);
				if (!source.trim()) throw new Error("The file is empty.");
				doc.transact(() => replaceAll(webSource(doc), source), session.localOrigin);
			},
		},
	],
	exports: [
		{
			id: "html",
			label: "Web page, one file (.html)",
			async run({ session, shell }) {
				const { html, missing } = await standalonePage(session.doc, (id) => session.assets.get(id));
				if (missing.length > 0) shell.notify(`Exported without missing images: ${missing.join(", ")}`, "error");
				const title = session.summary.get()?.title.replace(/[\\/:*?"<>|]/g, "-") || "page";
				return { filename: `${title}.html`, blob: new Blob([html], { type: "text/html" }) };
			},
		},
	],
};

export default webMode;
