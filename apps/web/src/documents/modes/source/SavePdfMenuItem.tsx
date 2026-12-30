/** "Save PDF…" entry in the More menu of a local LaTeX or Typst repository folder. */
import { Download } from "lucide-react";
import { useState } from "react";
import { uiIcon } from "../../../components/icons";
import {
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "../../../components/ui/dropdown-menu";
import { baseName } from "../../../nodes/files";
import { isFolderSession } from "../../files/folder";
import { errorText, useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { downloadBlob } from "../../transfer";
import type { SourceController } from "./controller";

const sanitizeFileName = (name: string) => name.replace(/[\\/:*?"<>|]/g, "-");

export function SavePdfMenuItem({
	session,
	shell,
	toCanvas,
	controller,
	stale = false,
	busy = false,
}: ModeProps & {
	toCanvas: () => void;
	controller: SourceController;
	stale?: boolean;
	busy?: boolean;
}) {
	const state = useStore(controller.state);
	const [saving, setSaving] = useState(false);
	if (!isFolderSession(session)) return null;

	const hasPdf = Boolean(controller.engine && state.pages.length > 0);
	const errorCount = state.problems.filter((problem) => problem.severity === "error").length;
	const hasError = state.phase === "failed" || errorCount > 0;
	const isWorking = busy || state.phase === "loading" || state.phase === "working";
	const isStale = !state.current || stale;

	let hint: string | undefined;
	if (!hasPdf) {
		if (hasError) hint = errorCount > 1 ? "Has errors" : "Has error";
		else if (isWorking) hint = "Compiling…";
		else hint = "No PDF yet";
	} else if (hasError) {
		hint = errorCount > 1 ? "Last good · has errors" : "Last good · has error";
	} else if (isStale || isWorking) {
		hint = "Last good · out of date";
	}

	const main = state.files.find((file) => file.id === state.mainId);
	const stem = main ? baseName(main.path).replace(/\.[^.]+$/, "") : "";
	const filename = `${sanitizeFileName(stem || session.summary.get()?.title || "document")}.pdf`;

	const save = async () => {
		const engine = controller.engine;
		if (!hasPdf || saving || !engine) return;
		toCanvas();
		setSaving(true);
		try {
			const blob = await engine.pdf();
			downloadBlob(blob, filename);
		} catch (error) {
			shell.notify(`The PDF could not be saved: ${errorText(error)}`, "error");
		} finally {
			setSaving(false);
		}
	};

	return (
		<>
			<DropdownMenuItem disabled={!hasPdf || saving} onClick={() => void save()} data-save-pdf="">
				<DropdownMenuIcon>
					<Download {...uiIcon()} />
				</DropdownMenuIcon>
				Save PDF…
				{hint && <DropdownMenuHint className="ml-auto pl-3">{hint}</DropdownMenuHint>}
			</DropdownMenuItem>
			<DropdownMenuSeparator />
		</>
	);
}
