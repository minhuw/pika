/** An open document in a narrow pane beside a chatroom: its bar and its canvas, without a sidebar and without a docked agent. */
import { FileQuestion } from "lucide-react";
import { useContext, useMemo, useRef } from "react";
import { DocumentPlacesContext } from "../components/DocumentEmbed";
import { uiIcon } from "../components/icons";
import { PaneActions, PaneFrame, type RoomDocumentPaneProps } from "../components/RoomDocumentPane";
import { useApi } from "../lib/api";
import { useDocumentFacts } from "../lib/documentFacts";
import { documentsClientFor } from "./client";
import type { DocumentAgents, DocumentKeys } from "./host";
import { OpenDocument } from "./OpenDocument";
import { MODE_LOADERS } from "./registry";
import { typeInfo } from "./typeInfo";

const nothing = () => {};

export function DocumentBeside({ id, beside, onClose, onOpenFull }: RoomDocumentPaneProps) {
	const facts = useDocumentFacts(id);
	// A link opens beside the room as well, as a document in a message does.
	const places = useContext(DocumentPlacesContext);
	const ownKeys = useRef<DocumentKeys>({});
	// There is no docked agent here: to read a document in a room must not dock one elsewhere.
	const agents = useMemo<DocumentAgents>(() => ({ ...beside.agents, select: nothing, track: nothing }), [beside.agents]);
	const Glyph = facts.state === "ready" ? (typeInfo(facts.summary.type)?.icon ?? FileQuestion) : undefined;
	return (
		<OpenDocument
			client={documentsClientFor(useApi())}
			loaders={MODE_LOADERS}
			id={id}
			agents={agents}
			{...(beside.machines ? { machines: beside.machines } : {})}
			keysRef={beside.keysRef ?? ownKeys}
			docked={false}
			onClose={onClose}
			{...(places ? { onOpenDocument: (next: string) => next !== id && places.open(next) } : {})}
			besideActions={(close) => <PaneActions onClose={close} onOpenFull={onOpenFull} />}
		>
			{({ title, actions, canvas }) => (
				<PaneFrame
					title={
						<>
							{Glyph && <Glyph {...uiIcon()} className="shrink-0 text-muted" />}
							{title}
						</>
					}
					actions={actions}
				>
					{canvas}
				</PaneFrame>
			)}
		</OpenDocument>
	);
}
