/** Makes HTML from web pages, Word, and Google Docs fit what a text document can hold, and says what had to go. */

export interface Cleaned {
	html: string;
	lost: string[];
}

const BLOCKS = "p, div, ul, ol, li, h1, h2, h3, h4, h5, h6, blockquote, pre, table, hr";

export function cleanHtml(html: string): Cleaned {
	const page = new DOMParser().parseFromString(html, "text/html");
	const { body } = page;
	const lost = new Set<string>();
	const fromOffice = /mso-|urn:schemas-microsoft-com|docs-internal-guid/.test(html);
	if (fromOffice && /(?:^|[;"'\s])(?:color|background(?:-color)?|font-family)\s*:/i.test(body.innerHTML)) lost.add("fonts and colors");

	for (const node of body.querySelectorAll("style, script, meta, link, title, noscript, template")) node.remove();
	wordLists(body);
	for (const node of [...body.querySelectorAll("*")]) if (node.tagName.includes(":")) node.replaceWith(...node.childNodes);

	// Google Docs puts a nested list next to the item it belongs to.
	for (const list of body.querySelectorAll("ul > ul, ul > ol, ol > ul, ol > ol")) {
		const item = list.previousElementSibling;
		if (item?.tagName === "LI") item.append(list);
	}
	for (const box of body.querySelectorAll<HTMLInputElement>("li input[type=checkbox]")) {
		box.closest("li")?.setAttribute("data-checked", String(box.hasAttribute("checked")));
		box.remove();
	}
	for (const item of body.querySelectorAll('li[role="checkbox"]'))
		item.setAttribute("data-checked", item.getAttribute("aria-checked") === "true" ? "true" : "false");
	for (const table of body.querySelectorAll("table")) if (flattenTable(table)) lost.add("merged or nested table cells");
	for (const image of body.querySelectorAll("img")) {
		const src = image.getAttribute("src") ?? "";
		if (/^(?:https?:|data:image\/|asset:)/i.test(src) || image.hasAttribute("data-src")) continue;
		image.remove();
		lost.add("images that are files on your computer (paste them one by one)");
	}
	return { html: body.innerHTML, lost: [...lost] };
}

/** Word writes lists as paragraphs with the marker as text: `<p style="mso-list:l0 level2 lfo1">`. */
function wordLists(body: HTMLElement): void {
	let open: { list: HTMLElement; level: number }[] = [];
	let last: Element | null = null;
	for (const paragraph of [...body.querySelectorAll<HTMLElement>("p, h1, h2, h3, h4, h5, h6")]) {
		const level = Number(/mso-list:[^;"]*level(\d+)/i.exec(paragraph.getAttribute("style") ?? "")?.[1] ?? 0);
		if (level === 0 || /^H/.test(paragraph.tagName)) {
			for (const marker of paragraph.querySelectorAll('[style*="mso-list:Ignore" i]')) marker.remove();
			continue;
		}
		const marker = paragraph.querySelector('[style*="mso-list:Ignore" i]');
		const ordered = /^\s*\(?[\da-z]{1,4}[.)]/i.test(marker?.textContent ?? "");
		marker?.remove();
		if (paragraph.previousElementSibling !== last || last === null) open = [];
		while (open.length > 0 && open[open.length - 1].level > level) open.pop();
		let top = open[open.length - 1];
		if (!top || top.level < level) {
			const list = body.ownerDocument.createElement(ordered ? "ol" : "ul");
			const parent = top?.list.lastElementChild;
			if (parent) parent.append(list);
			else {
				paragraph.before(list);
				last = list;
			}
			top = { list, level };
			open.push(top);
		}
		const item = body.ownerDocument.createElement("li");
		item.append(...paragraph.childNodes);
		top.list.append(item);
		paragraph.remove();
	}
}

/** One line per cell, no merged cells, and a header row, as Markdown tables have. Returns whether something was lost. */
function flattenTable(table: HTMLTableElement): boolean {
	let lost = false;
	const page = table.ownerDocument;
	const rows = [...table.rows];
	// Cells of earlier rows that reach down into this one, by column.
	const reach: number[] = [];
	for (const [index, row] of rows.entries()) {
		const cells: HTMLElement[] = [];
		const skip = () => {
			while ((reach[cells.length] ?? 0) > 0) {
				reach[cells.length]--;
				cells.push(page.createElement("td"));
			}
		};
		for (const cell of [...row.cells]) {
			skip();
			const { colSpan, rowSpan } = cell;
			if (colSpan > 1 || rowSpan > 1) lost = true;
			const plain = page.createElement(index === 0 ? "th" : "td");
			const align = cell.style.textAlign || cell.getAttribute("align") || (cell.firstElementChild as HTMLElement | null)?.style?.textAlign;
			if (align) plain.style.textAlign = align;
			if (cell.querySelector("table")) lost = true;
			for (const block of cell.querySelectorAll(BLOCKS)) {
				if (block.previousSibling?.textContent?.trim()) block.before(page.createElement("br"));
			}
			for (const block of [...cell.querySelectorAll(`${BLOCKS}, tbody, tr, td, th`)].reverse()) block.replaceWith(...block.childNodes);
			plain.append(...cell.childNodes);
			for (let i = 0; i < Math.min(colSpan, 100); i++) {
				if (rowSpan > 1) reach[cells.length] = rowSpan - 1;
				cells.push(i === 0 ? plain : page.createElement("td"));
			}
		}
		skip();
		row.replaceChildren(...cells);
	}
	const width = Math.max(0, ...rows.map((row) => row.cells.length));
	for (const [index, row] of rows.entries()) {
		while (row.cells.length < width) row.append(page.createElement("td"));
		if (index === 0) for (const cell of [...row.cells]) if (cell.tagName === "TD") cell.replaceWith(page.createElement("th"));
	}
	return lost;
}
