/** The documents that fit what is typed behind `[[`, and the title itself for one that is still to be written. */
import { type DocumentSummary, normalizeTitle } from "@pika/documents";
import { FilePlus2, FileQuestion } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import { DOCUMENT_ID } from "../../../lib/documentRefs";
import { sanitize } from "../../../nodes/contract";
import { titleOf } from "../../library";
import type { ModeProps } from "../../mode";
import { useTitleSearch } from "../../titleSearch";
import { typeInfo } from "../../typeInfo";
import { CaretMenu } from "./CaretMenu";
import { linkOf } from "./links";
import { useView, viewStore } from "./state";

type Item = { document: DocumentSummary } | { title: string };

export function WikilinkMenu({ session, shell }: ModeProps) {
	const open = useView(session, (state) => state.link);
	const link = open && linkOf(open.query);
	// A heading or other words behind the title are not searched for.
	const words = link?.target ?? (open && /^[^#|]*/.exec(open.query)![0].trim());
	const { items: found, isPending, error } = useTitleSearch(shell.links?.search, words);
	if (!open || !shell.links) return null;
	const close = () => viewStore(session).setState({ link: undefined });
	// While searches fail, it stays as steady as the message below it.
	const isNew =
		link && (!isPending || error !== undefined) && !found.some((item) => normalizeTitle(item.title) === normalizeTitle(link.target));
	const items: Item[] = [...found.map((document) => ({ document })), ...(isNew ? [{ title: link.target }] : [])];
	const note = error
		? `Documents could not be searched: ${error}`
		: items.length > 0
			? undefined
			: isPending
				? "Searching…"
				: "No documents yet";
	return (
		<CaretMenu
			label="Link to a document"
			name="wikilink"
			keys={open.keys}
			rect={open.rect}
			query={open.query}
			items={items}
			width={320}
			note={note}
			keyOf={(item) => ("document" in item ? item.document.id : "new")}
			row={(item) => {
				if (!("document" in item))
					return (
						<>
							<FilePlus2 {...uiIcon(14)} className="shrink-0 text-muted" />
							<span className="min-w-0 truncate">{`Create [[${item.title}]]`}</span>
						</>
					);
				const { id, type, folder } = item.document;
				const Icon = typeInfo(type)?.icon ?? FileQuestion;
				return (
					<>
						<Icon {...uiIcon(14)} className="shrink-0 text-muted" />
						<span className="min-w-0 shrink-0 max-w-[70%] truncate" data-wikilink-choice={id}>
							{sanitize(titleOf(item.document))}
						</span>
						{folder && <span className="min-w-0 truncate text-meta text-subtle">{sanitize(folder)}</span>}
					</>
				);
			}}
			onChoose={(item) => {
				close();
				if (!("document" in item)) return link && open.insertTitle(link);
				const { id } = item.document;
				// An address can hold only such an id; the brackets stay as they were typed.
				if (!DOCUMENT_ID.test(id))
					return shell.notify(`"${sanitize(titleOf(item.document))}" cannot be linked: its id is not valid.`, "error");
				open.insert({ id, title: link?.alias ?? titleOf(item.document), ...(link?.heading && { heading: link.heading }) });
			}}
			onClose={close}
		/>
	);
}
