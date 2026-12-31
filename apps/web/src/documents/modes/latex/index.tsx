/** The LaTeX mode: the panes of the Typst mode, with an engine that compiles on one of the owner's machines. */

import { latexMain, latexModule } from "@pika/docs-source";
import { createStore } from "@pika/documents";
import { useEffect } from "react";
import { isFolderSession } from "../../files/folder";
import { useStore } from "../../hooks";
import type { DocumentMode, ModeProps } from "../../mode";
import { changedFiles } from "../source/changedFiles";
import { SavePdfMenuItem } from "../source/SavePdfMenuItem";
import { SourceMenuItems, SourceToolbar } from "../source/Toolbar";
import { SourceCanvas } from "../typst/Canvas";
import { SourceSidebar } from "../typst/Sidebar";
import { latexControllerOf, rememberLeftOut, useLatex } from "./controller";
import type { LatexStatus } from "./engine/latex";
import { fillLatexDocument, readLatexFiles, zipSources } from "./files";
import { LatexStatusLine } from "./StatusLine";
import { isBusy } from "./status";

const LatexSidebar = (props: ModeProps) => <SourceSidebar {...props} controller={useLatex(props.session)} />;

function LatexCanvas(props: ModeProps) {
	const controller = useLatex(props.session);
	const { machines } = props.shell;
	useEffect(() => controller.setMachines(machines), [controller, machines]);
	const offline = useStore(controller.status).phase === "offline";
	return (
		<SourceCanvas
			{...props}
			controller={controller}
			{...(offline && { emptyPreviewMessage: "No online LaTeX compiler machine is connected. You can still edit and comment." })}
		/>
	);
}

function LatexToolbar({ session }: ModeProps) {
	return <SourceToolbar controller={useLatex(session)} />;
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
	StatusLine: LatexStatusLine,
	MenuItems: LatexMenuItems,
	smallToolbar: true,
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
