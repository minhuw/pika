/** An edit of an earlier visit that the server refused: what was typed is only on this device, to be copied. */
import type { RefusedEdit, TableSchema } from "@pika/documents/table";
import { sanitize } from "../../../../nodes/contract";
import { RefusedNotice } from "../../../OnlyHere";
import { shorten } from "../edit/value";
import { asLines, pastedWords, TEXT_TOO_LARGE, writtenIn } from "./KeptText";

export function RefusedEditNotice({
	edit,
	schema,
	onDiscard,
}: {
	edit: RefusedEdit;
	schema: TableSchema | undefined;
	onDiscard: (() => void) | undefined;
}) {
	const { paste, page } = edit;
	const why = sanitize(edit.message).replace(/\.$/, "");
	if (page) {
		const name = page.title ? `“${shorten(sanitize(page.title))}”` : "a row";
		const text = sanitize(page.text);
		return (
			<RefusedNotice
				id={edit.changeId}
				text={text || undefined}
				folded={text && shorten(text) !== text ? text : undefined}
				onDiscard={onDiscard}
			>
				Page of {name} was not saved: {why}.
			</RefusedNotice>
		);
	}
	if (paste) {
		return (
			<RefusedNotice id={edit.changeId} text={paste.text} onDiscard={onDiscard}>
				{pastedWords(paste)} {paste.rows * paste.columns === 1 ? "was" : "were"} not saved: {why}.
				{paste.text === undefined && ` ${TEXT_TOO_LARGE}`}
			</RefusedNotice>
		);
	}
	const lines = writtenIn(edit, schema);
	const [first, ...more] = lines.flat();
	const what = !first
		? "An edit"
		: more.length > 0
			? `“${shorten(sanitize(first.text))}” and ${more.length} more ${more.length === 1 ? "cell" : "cells"}`
			: `“${shorten(sanitize(first.text))}”${first.column ? ` in ${sanitize(first.column)}` : ""}`;
	const isCut = first !== undefined && (more.length > 0 || shorten(first.text) !== first.text);
	return (
		<RefusedNotice
			id={edit.changeId}
			text={first && asLines(lines)}
			folded={isCut ? sanitize(asLines(lines)) : undefined}
			onDiscard={onDiscard}
		>
			{what} {more.length > 0 ? "were" : "was"} not saved: {why}.
		</RefusedNotice>
	);
}
