/** Documents in the workspace: the list, or the open document in the mode of its type. */
import type { DocumentsClient } from "@pika/documents";
import { ChevronLeft } from "lucide-react";
import { type MutableRefObject, type ReactNode, useState } from "react";
import { uiIcon } from "../components/icons";
import { Button } from "../components/ui/button";
import { SegmentedControl } from "../components/ui/segmented-control";
import { usePhoneViewport } from "../lib/phone";
import { WorkspaceTopStrip } from "../nodes/chrome/Chrome";
import type { SidebarColumnState } from "../nodes/chrome/SidebarColumn";
import { tip } from "../nodes/chrome/Tooltips";
import { WorkspaceFrame } from "../pages/workspace/WorkspaceCanvas";
import { useCompanionOpen, useWorkspaceShellSelector } from "../pages/workspace/WorkspaceContext";
import { DocumentAccessHint, NodeUpdateHint } from "./DocumentAccessHint";
import { DocumentsList } from "./DocumentsList";
import { FolderTree } from "./FolderTree";
import { GraphView } from "./GraphView";
import type { DocumentAgents, DocumentKeys, DocumentMachines, MissingDocumentAccess, NodeUpdateRequired } from "./host";
import { type DocumentFilter, useFolders } from "./library";
import { type DocumentRegions, OpenDocument } from "./OpenDocument";
import { MODE_LOADERS, type ModeLoaders } from "./registry";

export interface DocumentsWorkspaceProps {
	client: DocumentsClient;
	loaders?: ModeLoaders;
	darwinDesktop: boolean;
	activityRail: ReactNode;
	column: SidebarColumnState;
	overlays?: ReactNode;
	documentId?: string;
	/** Undefined goes back to the list. */
	onOpenDocument: (id: string | undefined) => void;
	/** The chatroom the open document came from. */
	room?: { name: string; onBack: () => void };
	/** The list opens on Trash. */
	trash?: boolean;
	/** Leaves the address of Trash. */
	onLeaveTrash?: () => void;
	keysRef: MutableRefObject<DocumentKeys>;
	agents: DocumentAgents;
	machines?: DocumentMachines;
	/** The docked agent, with `notice` above its thread; absent while no node is connected. */
	dock?: (notice: ReactNode) => ReactNode;
	/** The node of the docked agent lacks document tools and must be updated. */
	dockUpdate?: NodeUpdateRequired;
	/** The node of the docked agent may not use documents. This holds for a thread not started yet, too. */
	dockAccess?: MissingDocumentAccess;
}

function DockUpdate({ update }: { update: NodeUpdateRequired }) {
	return (
		<div className="shrink-0 border-b border-line px-3 py-2" data-dock-update="">
			<NodeUpdateHint update={update} />
		</div>
	);
}

/** The composer below stays usable: the owner may talk to the agent about other things. */
function DockAccess({ missing }: { missing: MissingDocumentAccess }) {
	const [error, setError] = useState<string>();
	return (
		<div className="shrink-0 border-b border-line px-3 py-2" data-dock-access="">
			<DocumentAccessHint target={{ missingAccess: missing }} notify={setError} />
			{error && (
				<p role="alert" className="mt-1 text-meta break-words text-red">
					{error}
				</p>
			)}
		</div>
	);
}

export function DocumentsWorkspace({
	client,
	loaders = MODE_LOADERS,
	darwinDesktop,
	activityRail,
	column,
	overlays,
	documentId,
	onOpenDocument,
	room,
	trash = false,
	onLeaveTrash,
	keysRef,
	agents,
	machines,
	dock,
	dockUpdate,
	dockAccess,
}: DocumentsWorkspaceProps) {
	const companion = useCompanionOpen();
	const layout = useWorkspaceShellSelector((state) => state.layout);
	const phone = usePhoneViewport();

	/** Kept while a document is open: going back shows the same. */
	const [view, setView] = useState<"list" | "graph">("list");
	const [filter, setFilter] = useState<DocumentFilter>({});
	// A server that knows folders knows links, too.
	const folders = useFolders(client);
	const [lastOpen, setLastOpen] = useState(documentId);
	if (documentId && documentId !== lastOpen) setLastOpen(documentId);

	const frame = ({ sidebar, title, actions, canvas, showDock }: DocumentRegions) => {
		return (
			<WorkspaceFrame darwinDesktop={darwinDesktop} activityRail={activityRail} overlays={overlays} column={column} sidebar={sidebar}>
				{/* The bar belongs to the document and ends at the agent, whose header goes on with the same line. */}
				<div className="flex min-h-0 min-w-0 flex-1" data-workspace-subview="documents">
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						<WorkspaceTopStrip
							domain="documents"
							majorMode={layout.majorMode}
							showSidebarButton={!(phone && Boolean(documentId))}
							studioLeft={
								room && documentId ? (
									<>
										<Button
											type="button"
											variant="ghost"
											size="sm"
											className="-ml-1.5 max-w-40 px-1.5 max-sm:h-11 max-sm:max-w-28"
											aria-label={`Back to ${room.name}`}
											onClick={room.onBack}
											{...tip(`Back to ${room.name}`)}
											data-back-to-room=""
										>
											<ChevronLeft {...uiIcon(14)} className="shrink-0" />
											<span className="min-w-0 truncate">{room.name}</span>
										</Button>
										{title}
									</>
								) : (
									title
								)
							}
							studioActions={actions}
							{...(documentId && dock
								? {
										companion: {
											open: companion.open && !showDock,
											onToggle: () => {
												if (!showDock?.()) companion.toggle();
											},
										},
									}
								: {})}
						/>
						<section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Documents">
							{canvas}
						</section>
					</div>
					{/* Hidden, not unmounted: what is written in its composer stays. */}
					{documentId && dock && (
						<div className={showDock ? "hidden" : "contents"} data-document-dock={showDock ? "hidden" : "shown"}>
							{dock(
								dockUpdate ? (
									<DockUpdate key={dockUpdate.nodeId} update={dockUpdate} />
								) : dockAccess ? (
									<DockAccess key={dockAccess.nodeName} missing={dockAccess} />
								) : undefined,
							)}
						</div>
					)}
				</div>
			</WorkspaceFrame>
		);
	};

	if (!documentId) {
		const isGraph = view === "graph" && folders !== undefined && !trash;
		return frame({
			title: <h1 className="truncate text-ui font-medium text-ink">Documents</h1>,
			// A library without folders has nothing to lead through.
			...(folders && !trash && (folders.length > 0 || filter.folder !== undefined)
				? {
						sidebar: (
							<FolderTree
								client={client}
								folders={folders}
								folder={filter.folder}
								onFolder={(folder) => {
									const { folder: _, ...rest } = filter;
									setFilter(folder === undefined ? rest : { ...rest, folder });
									// There the sidebar lies over the documents.
									if (phone) column.onOpenChange(false);
								}}
							/>
						),
					}
				: {}),
			...(folders && !trash
				? {
						actions: (
							<SegmentedControl
								label="View of the documents"
								size="sm"
								variant="quiet"
								value={view}
								onChange={setView}
								options={[
									["list", "List"],
									["graph", "Graph"],
								]}
								data-documents-view={view}
							/>
						),
					}
				: {}),
			canvas: isGraph ? (
				<GraphView client={client} filter={filter} onFilter={setFilter} onOpen={onOpenDocument} />
			) : (
				<DocumentsList
					key={trash ? "trash" : "list"}
					client={client}
					loaders={loaders}
					onOpen={onOpenDocument}
					filter={filter}
					onFilter={setFilter}
					{...(lastOpen ? { cameFrom: lastOpen } : {})}
					{...(trash ? { startInTrash: true } : {})}
					{...(onLeaveTrash ? { onLeaveTrash } : {})}
				/>
			),
		});
	}
	return (
		<OpenDocument
			client={client}
			loaders={loaders}
			id={documentId}
			agents={agents}
			{...(machines ? { machines } : {})}
			keysRef={keysRef}
			docked={dock !== undefined}
			onClose={() => onOpenDocument(undefined)}
			onOpenDocument={onOpenDocument}
			onShowTag={(tag) => {
				setFilter({ tag });
				onOpenDocument(undefined);
			}}
		>
			{frame}
		</OpenDocument>
	);
}
