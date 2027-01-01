/** Linked documents in folders, with untidy names, for the development page. */
import { type DocumentsClient, newId } from "@pika/documents";
import type { MemoryDocuments } from "@pika/documents/memory";
import { withLibrary } from "./memoryLibrary";

const NOTES: readonly { title: string; folder: string; body: (link: (title: string) => string) => string }[] = [
	{
		title: "Knowledge graph",
		folder: "Research/Graphs",
		body: (link) =>
			`How notes lead to each other. Start with ${link("Force layout")} and ${link("链接与反向链接")}.\n\nStill to write: [[Graph queries]] and [[Weekly review|the review]].\n\n#graph #research`,
	},
	{
		title: "Force layout",
		folder: "Research/Graphs",
		body: (link) => `Barnes and Hut, as in ${link("Knowledge graph")}.\n\n#graph #algorithms`,
	},
	{
		title: "链接与反向链接",
		folder: "Research",
		body: (link) => `每个链接都按 id 保存，改名不会断开。参见 ${link("Knowledge graph")} 和 [[未来的想法]]。\n\n#graph #设计`,
	},
	{
		title: "A document with a rather long title that says everything about the release process in one line",
		folder: "Work/Releases/2026",
		body: (link) => `Steps are in ${link("Checklist")}. See [[Meeting notes]].\n\n#release`,
	},
	{
		title: "Checklist",
		folder: "Work/Releases",
		body: (link) => `- [ ] Read ${link("Force layout")}\n- [ ] Write [[Graph queries]]\n\n#release`,
	},
	{ title: "Meeting notes", folder: "Work", body: () => "Nothing was decided.\n" },
	{ title: "Meeting notes", folder: "", body: (link) => `About ${link("Checklist")}.` },
	{ title: "Shopping", folder: "", body: () => "Milk." },
];

export function seedLibrary(memory: MemoryDocuments, more = 0): DocumentsClient {
	const library = withLibrary(memory);
	const ids = new Map(NOTES.map(({ title }) => [title, newId("doc")]));
	const link = (title: string) => `[${title}](doc:cloud:${ids.get(title)})`;
	const used = new Set<string>();
	for (const { title, folder, body } of NOTES) {
		const id = used.has(title) ? newId("doc") : ids.get(title)!;
		used.add(title);
		memory.add({ id, type: "text", title, source: `# ${title}\n\n${body(link)}\n` });
		library.file(id, folder);
	}
	const extra = Array.from({ length: more }, () => newId("doc"));
	for (const [index, id] of extra.entries()) {
		const near = [Math.floor(index / 2), Math.floor(index / 7), (index * 37) % (index + 1)].filter((other) => other !== index);
		const words = near.map((other) => `[Note ${other}](doc:cloud:${extra[other]})`).join(" and ");
		memory.add({ id, type: "text", title: `Note ${index}`, source: `${words}\n\n#group${index % 9}\n` });
		library.file(id, `Archive/${index % 5}`);
	}
	return library.client;
}
