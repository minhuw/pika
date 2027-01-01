/** A document beside a chatroom. The editor loads with the first one; its bar, with the way to close it, does not wait. */
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, X } from "lucide-react";
import { type MutableRefObject, type ReactNode, Suspense, useEffect, useState } from "react";
import type { DocumentAgents, DocumentKeys, DocumentMachines } from "../documents/host";
import { useApi } from "../lib/api";
import { refreshDocumentFacts } from "../lib/documentFacts";
import { latePart } from "../lib/onDemand";
import { sanitize } from "../nodes/contract";
import type { DocumentPlaces } from "./DocumentEmbed";
import { ErrorBoundary } from "./ErrorBoundary";
import { uiIcon } from "./icons";
import { LateFailure } from "./LateFailure";
import { Button, Callout, IconButton } from "./ui";

export interface DocumentBesideParts {
	agents: DocumentAgents;
	machines?: DocumentMachines;
	keysRef?: MutableRefObject<DocumentKeys>;
}
export interface RoomDocumentsSetup {
	places: DocumentPlaces;
	/** Absent outside the workspace: a document then opens in Documents. */
	beside?: DocumentBesideParts;
}
export interface RoomDocumentPaneProps {
	id: string;
	beside: DocumentBesideParts;
	onClose: () => void;
	onOpenFull: () => void;
}

/** The last two buttons of the bar. */
export function PaneActions({ onClose, onOpenFull }: Pick<RoomDocumentPaneProps, "onClose" | "onOpenFull">) {
	return (
		<>
			<IconButton
				type="button"
				label="Open in Documents"
				title="Open in Documents"
				className="max-sm:size-11"
				onClick={onOpenFull}
				data-room-document-full=""
			>
				<ArrowUpRight {...uiIcon()} />
			</IconButton>
			<IconButton
				type="button"
				label="Close document"
				title="Close document"
				className="max-sm:size-11"
				onClick={onClose}
				data-room-document-close=""
			>
				<X {...uiIcon()} />
			</IconButton>
		</>
	);
}

export function PaneFrame({ title, actions, children }: { title?: ReactNode; actions: ReactNode; children?: ReactNode }) {
	return (
		<>
			<header
				className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line bg-page pr-3 pl-4 max-sm:px-1.5"
				data-room-document-bar=""
			>
				<div className="flex min-w-0 flex-1 items-center gap-1.5" data-workspace-identity="">
					{title}
				</div>
				<div className="flex shrink-0 items-center gap-1">{actions}</div>
			</header>
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
		</>
	);
}

/** Before the editor is there, and when it does not come. */
const EmptyPane = ({ children, onClose, onOpenFull }: Pick<RoomDocumentPaneProps, "onClose" | "onOpenFull"> & { children: ReactNode }) => (
	<PaneFrame actions={<PaneActions onClose={onClose} onOpenFull={onOpenFull} />}>{children}</PaneFrame>
);

const DocumentBeside = latePart<RoomDocumentPaneProps>(
	() => import("../documents/DocumentBeside").then((module) => module.DocumentBeside),
	{
		failure: ({ onClose, onOpenFull }, { reason, loading, retry }) => (
			<EmptyPane onClose={onClose} onOpenFull={onOpenFull}>
				<LateFailure name="The document" reason={reason} loading={loading} onRetry={retry} />
			</EmptyPane>
		),
	},
);

export function RoomDocumentPane(props: RoomDocumentPaneProps): ReactNode {
	const { id, onClose, onOpenFull } = props;
	const api = useApi();
	const queries = useQueryClient();
	// The card shows what was done here, as soon as it is seen again.
	useEffect(() => () => void refreshDocumentFacts(queries, api, id), [queries, api, id]);
	const waiting = (
		<EmptyPane onClose={onClose} onOpenFull={onOpenFull}>
			<p role="status" className="p-8 text-ui text-muted">
				Opening…
			</p>
		</EmptyPane>
	);
	return (
		<section className="flex h-full min-h-0 w-full min-w-0 flex-col bg-page" aria-label="Document" data-room-document-pane={id}>
			<ErrorBoundary
				label="the document beside the room"
				resetKey={id}
				fallback={({ error, reset }) => (
					<EmptyPane onClose={onClose} onOpenFull={onOpenFull}>
						<div className="p-5" role="alert">
							<Callout tone="red" title="The document could not be shown">
								{error instanceof Error ? error.message : String(error)}
								<Button type="button" size="sm" variant="outline" className="ml-2" onClick={reset}>
									Try again
								</Button>
							</Callout>
						</div>
					</EmptyPane>
				)}
			>
				<Suspense fallback={waiting}>
					<DocumentBeside key={id} {...props} />
				</Suspense>
			</ErrorBoundary>
		</section>
	);
}

type MissingAccess = NonNullable<DocumentAgents["targets"][number]["missingAccess"]>;

interface AccessHintProps {
	missing: MissingAccess;
	notify: (message: string) => void;
}

const AccessHint = latePart<AccessHintProps>(
	() =>
		import("../documents/DocumentAccessHint").then(({ DocumentAccessHint }) => ({ missing, notify }) => (
			<DocumentAccessHint target={{ missingAccess: missing }} notify={notify} />
		)),
	{ failure: ({ missing }) => <p className="text-meta text-muted">Agents on {sanitize(missing.nodeName)} cannot use documents yet.</p> },
);

function NodeAccess({ missing }: { missing: MissingAccess }) {
	const [error, setError] = useState<string>();
	return (
		<div data-room-document-access={missing.nodeName}>
			<AccessHint missing={missing} notify={setError} />
			{error && (
				<p role="alert" className="mt-1 text-meta break-words text-red">
					{error}
				</p>
			)}
		</div>
	);
}

/** For each machine whose agents are named but may not use documents: a line that says so, and `Allow`. */
export function RoomDocumentAccess({ beside, sessionIds }: { beside: DocumentBesideParts; sessionIds: readonly string[] }): ReactNode {
	const machines = new Map<string, MissingAccess>();
	for (const { ref, missingAccess } of beside.agents.targets) {
		if (missingAccess && sessionIds.includes(ref.sessionId)) machines.set(ref.nodeId ?? missingAccess.nodeName, missingAccess);
	}
	if (machines.size === 0) return null;
	return (
		<Suspense fallback={null}>
			{[...machines].map(([node, missing]) => (
				<NodeAccess key={node} missing={missing} />
			))}
		</Suspense>
	);
}
