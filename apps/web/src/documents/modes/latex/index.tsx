/** The LaTeX mode: the panes of the Typst mode, with an engine that compiles on one of the owner's machines. */

import { latexMain, latexModule } from "@pika/docs-source";
import { createStore } from "@pika/documents";
import { Check, ChevronDown, Monitor } from "lucide-react";
import { useEffect } from "react";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu";
import { WorkingRing } from "../../../nodes/workspace/status";
import { isFolderSession } from "../../files/folder";
import { useStore } from "../../hooks";
import type { DocumentMachines } from "../../host";
import type { DocumentMode, ModeProps } from "../../mode";
import { changedFiles } from "../source/changedFiles";
import { SavePdfMenuItem } from "../source/SavePdfMenuItem";
import { SourceMenuItems, SourceToolbar } from "../source/Toolbar";
import { SourceCanvas } from "../typst/Canvas";
import { SourceSidebar } from "../typst/Sidebar";
import { type LatexController, latexControllerOf, rememberLeftOut, useLatex } from "./controller";
import type { LatexStatus } from "./engine/latex";
import { fillLatexDocument, readLatexFiles, zipSources } from "./files";
import { describeStatus, isBusy, shortStatus } from "./status";

function MachineBar({
	controller,
	machines,
	isFolder,
}: {
	controller: LatexController;
	machines: DocumentMachines | undefined;
	isFolder: boolean;
}) {
	const status = useStore(controller.status);
	const state = useStore(controller.state);
	const { pages, problems, current } = state;
	const hasPages = pages.length > 0;
	const hasErrors = problems.some((problem) => problem.severity === "error");
	const able = machines?.list.filter((machine) => machine.canCompileLatex && (!isFolder || machine.canCompileLatexFolder === true)) ?? [];
	const chosen = able.find((machine) => machine.id === controller.machineId);
	const needsUpgrade = isFolder
		? machines?.list.find((machine) => machine.canCompileLatex && machine.canCompileLatexFolder !== true)
		: undefined;
	// When the toolbar already reports compile errors, do not repeat "Out of date" in a second bar.
	const suppressOutOfDate = hasErrors && status.phase === "idle" && status.stale && !status.unsavedPreview;
	const text = needsUpgrade
		? `Update Pika on ${needsUpgrade.name} to compile LaTeX folders.`
		: suppressOutOfDate
			? undefined
			: describeStatus(status, hasPages, chosen !== undefined);
	const upToDate =
		!suppressOutOfDate && hasPages && current && !hasErrors && state.phase !== "failed" && !status.stale && chosen !== undefined;
	const busy = !needsUpgrade && isBusy(status);
	const showDropdown = !isFolder && chosen !== undefined;
	if (!busy && !text && !showDropdown) return null;
	return (
		<div
			className="pointer-events-auto flex min-h-7 shrink-0 items-center gap-2 border-b border-line bg-page px-3 text-[12px] text-muted"
			data-latex-status={needsUpgrade ? "upgrade" : status.phase}
		>
			{busy && <WorkingRing size={16} />}
			<span role="status" className="min-w-0 flex-1 py-1 tnum">
				{text ?? (upToDate ? "Up to date" : "")}
			</span>
			{showDropdown && (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={<Button variant="ghost" size="sm" className="max-w-[60%]" />}
						aria-label={`Compiles on ${chosen.name}. Choose another machine`}
						data-latex-machine={chosen.id}
					>
						<Monitor {...uiIcon()} className="shrink-0" />
						<span className="truncate">{chosen.name}</span>
						<ChevronDown {...uiIcon(14)} className="shrink-0" />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						{able.map((machine) => (
							<DropdownMenuItem key={machine.id} onClick={() => controller.choose(machine.id)}>
								<Check {...uiIcon()} className={machine.id === chosen.id ? "" : "invisible"} />
								{machine.name}
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</div>
	);
}

const LatexSidebar = (props: ModeProps) => <SourceSidebar {...props} controller={useLatex(props.session)} />;

function LatexCanvas(props: ModeProps) {
	const controller = useLatex(props.session);
	const { machines } = props.shell;
	useEffect(() => controller.setMachines(machines), [controller, machines]);
	return (
		<SourceCanvas
			{...props}
			controller={controller}
			notice={<MachineBar controller={controller} machines={machines} isFolder={isFolderSession(props.session)} />}
		/>
	);
}

function LatexToolbar({ session }: ModeProps) {
	const controller = useLatex(session);
	const hasPages = useStore(controller.state).pages.length > 0;
	const text = shortStatus(useStore(controller.status), hasPages);
	return <SourceToolbar controller={controller} {...(text ? { doing: text } : {})} />;
}

const IDLE_STATUS = createStore<LatexStatus>({ phase: "idle", stale: false });

function LatexMenuItems({ session, shell, toCanvas }: ModeProps & { toCanvas: () => void }) {
	const controller = useLatex(session);
	const folderController = isFolderSession(session) ? latexControllerOf(session) : undefined;
	const status = useStore(folderController?.status ?? IDLE_STATUS);
	return (
		<>
			<SourceMenuItems controller={controller} />
			{folderController && (
				<SavePdfMenuItem
					session={session}
					shell={shell}
					toCanvas={toCanvas}
					controller={folderController}
					stale={status.stale}
					busy={isBusy(status)}
				/>
			)}
		</>
	);
}

const fileName = ({ session }: ModeProps, extension: string) =>
	`${session.summary.get()?.title.replace(/[\\/:*?"<>|]/g, "-") || "document"}.${extension}`;

const latexMode: DocumentMode = {
	module: latexModule,
	changedPlaces: changedFiles,
	Sidebar: LatexSidebar,
	Canvas: LatexCanvas,
	Toolbar: LatexToolbar,
	MenuItems: LatexMenuItems,
	toolbarMinPx: 800,
	imports: [
		{
			id: "latex",
			label: "LaTeX project (.zip) or file (.tex)",
			accept: ".zip,.tex",
			async run(files, doc, session) {
				const read = await readLatexFiles(files);
				await fillLatexDocument(doc, session, read);
				rememberLeftOut(session.id, read.skipped);
			},
		},
	],
	exports: [
		{
			id: "pdf",
			label: "PDF",
			needsOpen: true,
			async run(props) {
				const controller = latexControllerOf(props.session);
				if (!controller) throw new Error("The document is not open.");
				return { filename: fileName(props, "pdf"), blob: await controller.currentPdf() };
			},
		},
		{
			id: "zip",
			label: "LaTeX sources (.zip)",
			run: async (props) => ({ filename: fileName(props, "zip"), blob: await zipSources(props.session) }),
		},
		{
			id: "tex",
			label: "Main file (.tex)",
			run: async (props) => ({
				filename: fileName(props, "tex"),
				blob: new Blob([latexMain(props.session.doc)?.text?.toString() ?? ""], { type: "text/plain" }),
			}),
		},
	],
};

export default latexMode;
