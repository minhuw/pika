/**
 * Fills a new, empty table from one CSV file, for the `imports` of the mode. Nothing can be asked here, so what needs an answer, and
 * a cell that cannot be read, refuses the file: the shell then deletes the document and shows why.
 */
import type { DocumentSession } from "@pika/documents";
import type { CsvColumnTarget, CsvPreview, TableOp, TableSchema } from "@pika/documents/table";
import { conventionsOf, newColumn, questionsOf } from "./columns";
import { openCsv, utf8Chunks } from "./encoding";
import { problemOf } from "./errors";

const ELSEWHERE = "Create an empty table and import the file there";

/** The first text column becomes the one that names the rows. */
function targetsFor({ columns }: CsvPreview, { primaryColumnId }: TableSchema): { targets: CsvColumnTarget[]; rename: TableOp[] } {
	const made = columns.map(({ suggested }, index) => newColumn(suggested, index));
	const primary = made.findIndex((column) => column.type === "text");
	return {
		targets: made.map((column, index) => (index === primary ? { to: "column", columnId: primaryColumnId } : { to: "new", column })),
		rename: primary < 0 ? [] : [{ op: "column.update", columnId: primaryColumnId, name: made[primary]!.name }],
	};
}

export async function importIntoNew(files: File[], { table }: Pick<DocumentSession, "table">): Promise<void> {
	const [file] = files;
	if (!file || files.length > 1) throw new Error("Choose one CSV file for a new table.");
	const schema = table?.schema.get();
	if (!table || !schema) throw new Error("This document is not a table.");
	try {
		const source = await openCsv(file);
		const preview = await table.previewCsv(source.head);
		const { targets, rename } = targetsFor(preview, schema);
		const [question] = questionsOf(preview, targets, schema);
		if (question) {
			const what = question.about === "dateOrder" ? "dates" : "numbers";
			throw new Error(
				`"${question.column}" has ${what} that can be read in two ways, such as ${question.example}. ${ELSEWHERE}: it asks how to read them.`,
			);
		}
		const job = table.importCsv({
			chunks: utf8Chunks(source),
			bytes: source.bytes,
			format: { ...preview.format, conventions: conventionsOf(preview, {}) },
			columns: targets,
			invalid: "refuse",
			createOptions: true,
		});
		await job.result;
		if (rename.length > 0) {
			const renamed = await table.edit(rename).result;
			if (!renamed.ok) throw renamed.error;
		}
	} catch (error) {
		const { message, cells } = problemOf(error);
		const [first] = cells;
		throw new Error(
			first ? `${message} Line ${first.line}, ${first.column}: ${first.refusal.message}. ${ELSEWHERE} to leave such cells empty.` : message,
			{ cause: error },
		);
	}
}
