/** The Typst mode: source on the left, typeset pages on the right. */
import { decodeSource, replaceAll, typstMain, typstModule } from "@pika/docs-source";
import { isFolderSession } from "../../files/folder";
import type { DocumentMode, ModeProps } from "../../mode";
import { changedFiles } from "../source/changedFiles";
import { SavePdfMenuItem } from "../source/SavePdfMenuItem";
import { SourceMenuItems, SourceToolbar } from "../source/Toolbar";
import { SourceCanvas } from "./Canvas";
import { TypstController, typstControllerOf, useTypst } from "./controller";
import { SourceSidebar } from "./Sidebar";
import { TypstStatusLine } from "./StatusLine";

const TypstSidebar = (props: ModeProps) => <SourceSidebar {...props} controller={useTypst(props.session)} />;
export const TypstCanvas = (props: ModeProps) => <SourceCanvas {...props} controller={useTypst(props.session)} />;
const TypstToolbar = ({ session }: ModeProps) => <SourceToolbar controller={useTypst(session)} />;

function TypstMenuItems({ session, shell, toCanvas }: ModeProps & { toCanvas: () => void }) {
	const controller = useTypst(session);
	const folderController = isFolderSession(session) ? typstControllerOf(session) : undefined;
	return (
		<>
			<SourceMenuItems controller={controller} />
			{folderController && <SavePdfMenuItem session={session} shell={shell} toCanvas={toCanvas} controller={folderController} />}
		</>
	);
}

const fileName = ({ session }: ModeProps, extension: string) =>
	`${session.summary.get()?.title.replace(/[\\/:*?"<>|]/g, "-") || "document"}.${extension}`;

const typstMode: DocumentMode = {
	module: typstModule,
	changedPlaces: changedFiles,
	Sidebar: TypstSidebar,
	Canvas: TypstCanvas,
	Toolbar: TypstToolbar,
	StatusLine: TypstStatusLine,
	MenuItems: TypstMenuItems,
	smallToolbar: true,
	imports: [
		{
			id: "typ",
			label: "Typst file (.typ)",
			accept: ".typ",
			async run([file], doc, session) {
				const source = decodeSource(new Uint8Array(await file!.arrayBuffer()), file!.name);
				const text = typstMain(doc)?.text;
				if (!text) throw new Error("The new document has no main file.");
				doc.transact(() => replaceAll(text, source), session.localOrigin);
			},
		},
	],
	exports: [
		{
			id: "pdf",
			label: "PDF",
			async run(props) {
				// Its own engine and the source of now: never a PDF of an older state while the source has an error.
				const controller = new TypstController(props.session);
				const release = controller.use();
				try {
					await controller.typeset();
					const { problems, failure } = controller.state.get();
					const error = failure ?? problems.find((problem) => problem.severity === "error")?.message;
					if (error) throw new Error(`The document has an error, so there is no PDF: ${error}`);
					return { filename: fileName(props, "pdf"), blob: await controller.engine!.pdf() };
				} finally {
					release();
				}
			},
		},
		{
			id: "typ",
			label: "Typst source of the main file (.typ)",
			run: async (props) => ({
				filename: fileName(props, "typ"),
				blob: new Blob([typstMain(props.session.doc)?.text?.toString() ?? ""], { type: "text/plain" }),
			}),
		},
	],
};

export default typstMode;
