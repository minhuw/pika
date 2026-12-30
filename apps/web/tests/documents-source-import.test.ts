import { typstFiles, typstMain, typstModule, webModule, webSource } from "@pika/docs-source";
import { type DocumentSession, type DocumentTypeModule, type KnownDocumentType, toBase64 } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { describe, expect, it, vi } from "vitest";
import type { DocumentMode, ModeShell } from "../src/documents/mode";
import { importDocument } from "../src/documents/transfer";

vi.mock("../src/documents/modes/typst/Canvas", () => ({ TypstCanvas: () => null }));
vi.mock("../src/documents/modes/web/Canvas", () => ({ WebCanvas: () => null }));
const { default: typst } = await import("../src/documents/modes/typst");
const { default: web } = await import("../src/documents/modes/web");

const HTML = '<!doctype html>\n<html lang="zh"><head><title>计数 😀</title></head>\n<body>\n\t<h1>Fish &amp; chips</h1>\n</body>\n</html>';
const TYPST = "= 标题 😀\n\nText with $x^2$.\n\n\n";
const cases: [KnownDocumentType, DocumentMode, DocumentTypeModule, string, string][] = [
	["web", web, webModule, "page.html", HTML],
	["typst", typst, typstModule, "brief.typ", TYPST],
];
const live = async (session: DocumentSession) => {
	await vi.waitFor(() => expect(session.connection.get().state).toBe("live"));
	return session;
};

describe.each(cases)("importing a %s document", (type, mode, module, name, content) => {
	const setUp = () => createMemoryDocuments({ modules: [module] });
	const format = mode.imports![0]!;
	const textOf = (doc: DocumentSession["doc"]) => (type === "web" ? webSource(doc) : typstMain(doc)!.text!).toString();
	const contents = {
		plain: [new TextEncoder().encode(content), content],
		"a byte order mark and Windows line ends": [new TextEncoder().encode(`\ufeff${content.replaceAll("\n", "\r\n")}`), content],
	} as const;

	it.each(Object.entries(contents))("holds exactly the file, for the server and a second window: %s", async (_name, [bytes, expected]) => {
		const docs = setUp();
		const created = await importDocument(docs.client, type, format, [new File([bytes], name)]);
		const server = docs.authority(created.id).doc;
		expect(textOf(server)).toBe(expected);
		if (type === "typst") expect(typstFiles(server).map((file) => file.path)).toEqual(["main.typ"]);
		const second = await live(docs.addClient().client.open(created.id));
		expect(textOf(second.doc)).toBe(expected);
		// Exported and imported again, the bytes are the same.
		const written = await mode
			.exports!.find((item) => item.id === (type === "web" ? "html" : "typ"))!
			.run({ session: second, shell: {} as ModeShell });
		const exported = new Uint8Array(await written!.blob.arrayBuffer());
		expect(toBase64(exported)).toBe(toBase64(new TextEncoder().encode(expected)));
		const again = await importDocument(docs.client, type, format, [new File([exported], name)]);
		expect(textOf(docs.authority(again.id).doc)).toBe(expected);
		second.close();
	});

	it("refuses a file in another encoding and leaves no document behind", async () => {
		const docs = setUp();
		const gbk = new Uint8Array([...new TextEncoder().encode("<p>"), 0xd6, 0xd0, 0xce, 0xc4]);
		await expect(importDocument(docs.client, type, format, [new File([gbk], name)])).rejects.toThrow(`${name} is not a UTF-8 text file`);
		expect((await docs.client.list()).items).toEqual([]);
	});
});
