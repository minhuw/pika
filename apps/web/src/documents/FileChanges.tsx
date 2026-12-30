/** What others changed in a file on the disk and the owner has not decided on yet: each change can be kept or reverted alone. */
import type { AgentChange } from "@pika/documents";
import { Check } from "lucide-react";
import { uiIcon } from "../components/icons";
import { Button } from "../components/ui/button";
import { DECISION } from "./ChangeBlock";
import { ChangeNote } from "./ChangeNote";
import type { FileSession } from "./files/session";
import { useStore } from "./hooks";
import { PanelEmpty } from "./parts";

export function FileChangesList({
	session,
	activeId,
	readOnly,
	showPlace,
	onActivate,
	onHistory,
	notify,
}: {
	session: FileSession;
	activeId: string | null;
	readOnly: boolean;
	showPlace?: boolean;
	onActivate: (change: AgentChange) => void;
	onHistory: () => void;
	notify: (message: string, tone: "info" | "error") => void;
}) {
	const pending = useStore(session.changes).filter((change) => change.status === "pending");
	const primary = pending.find((change) => change.id === activeId);
	return (
		<>
			<div className="min-h-0 flex-1 overflow-y-auto" data-document-changes="">
				{pending.length === 0 && <PanelEmpty>Changes on the disk appear here. You can keep or revert each one.</PanelEmpty>}
				<ul className="flex flex-col gap-2 p-2">
					{pending.map((change) => (
						<li key={change.id}>
							<ChangeNote
								change={change}
								active={change.id === activeId}
								primary={change === primary}
								primaryAll={change === primary}
								readOnly={readOnly}
								{...(showPlace ? { visiblePlace: false } : {})}
								session={session}
								onReveal={() => onActivate(change)}
								onHistory={onHistory}
								notify={notify}
							/>
						</li>
					))}
				</ul>
			</div>
			{pending.length > 1 && !readOnly && (
				<div className="flex shrink-0 items-center justify-between border-t border-line p-2 pl-4">
					<span className="text-meta text-subtle tnum">{pending.length} changes</span>
					<Button
						type="button"
						variant="outline"
						className={DECISION}
						onClick={() => session.keepMarks()}
						data-keep-all-changes=""
					>
						<Check {...uiIcon(14)} />
						Keep all
					</Button>
				</div>
			)}
		</>
	);
}
