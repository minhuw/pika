/** Table documents: rows and columns with views, on `session.table`. Nothing of them is in the `Y.Doc`. */
import { tableType } from "@pika/docs-table";
import { Callout } from "../../../components/ui";
import type { DocumentMode } from "../../mode";
import { Canvas } from "./Canvas";
import { importIntoNew } from "./csv";
import { MenuItems } from "./MenuItems";
import { DeletedNotice, isDeleted } from "./page";
import { Sidebar } from "./Sidebar";

const tableMode: DocumentMode = {
	module: tableType,
	Sidebar,
	Canvas,
	MenuItems,
	rejected(session) {
		const connection = session.connection.get();
		if (isDeleted(connection)) return <DeletedNotice session={session} table={session.table!} />;
		// The canvas says where the rows and the waiting edits are.
		return connection.error?.code === "unauthorized" ? (
			<Callout tone="yellow" title="You are signed out">
				Sign in again to go on with this table.
			</Callout>
		) : null;
	},
	imports: [
		{ id: "csv", label: "CSV file (.csv)", accept: ".csv,.tsv,.txt", run: (files, _doc, session) => importIntoNew(files, session) },
	],
};
export default tableMode;
