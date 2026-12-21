import type { DocCommand, DocHeading, DocPage, DocsData } from "./types";

export interface DocSearchResult {
	title: string;
	href: string;
	description: string;
	kind: "command" | "page" | "heading";
	context?: string;
}

interface PreparedCommand {
	command: DocCommand;
	extensionTitle: string;
	titleNorm: string;
	haystack: string;
}

interface PreparedHeading {
	heading: DocHeading;
	titleNorm: string;
	haystack: string;
}

interface PreparedPage {
	page: DocPage;
	titleNorm: string;
	titleDescNorm: string;
	fullNorm: string;
	headings: PreparedHeading[];
	bodyClean?: string;
	bodyLower?: string;
}

interface PreparedDocsIndex {
	commands: PreparedCommand[];
	pages: PreparedPage[];
}

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
const preparedIndexCache = new WeakMap<DocsData, PreparedDocsIndex>();

function prepareDocsIndex(data: DocsData): PreparedDocsIndex {
	const cached = preparedIndexCache.get(data);
	if (cached) return cached;

	const titleBySlug = new Map<string, string>();
	for (const page of data.pages) titleBySlug.set(page.slug, page.title);

	const commands: PreparedCommand[] = data.commands.map((command) => {
		const extensionSlug = command.slug.split("#")[0] ?? "";
		const extensionTitle = titleBySlug.get(extensionSlug) ?? command.extension;
		const titleNorm = normalize(command.command);
		const haystack = normalize(`${command.command} ${command.extension} ${extensionTitle} ${command.description}`);
		return { command, extensionTitle, titleNorm, haystack };
	});

	const pages: PreparedPage[] = data.pages.map((page) => {
		const titleNorm = normalize(page.title);
		const titleDescNorm = normalize(`${page.title} ${page.description}`);
		const fullNorm = page.normalizedSearchText ?? normalize(`${page.title} ${page.description} ${page.searchText}`);
		const headings: PreparedHeading[] = page.headings.map((heading) => {
			const headingTitleNorm = normalize(heading.title);
			return {
				heading,
				titleNorm: headingTitleNorm,
				haystack: titleNorm ? `${titleNorm} ${headingTitleNorm}` : headingTitleNorm,
			};
		});
		return { page, titleNorm, titleDescNorm, fullNorm, headings };
	});

	const prepared: PreparedDocsIndex = { commands, pages };
	preparedIndexCache.set(data, prepared);
	return prepared;
}

function pageExcerpt(entry: PreparedPage, terms: string[]): string {
	if (entry.bodyClean === undefined || entry.bodyLower === undefined) {
		const { searchText } = entry.page;
		const bodyText = searchText.includes("\n") ? searchText.split("\n").slice(2).join(" ") : searchText;
		const clean = (bodyText || searchText).replace(/\s+/g, " ").trim();
		entry.bodyClean = clean;
		entry.bodyLower = clean.toLowerCase();
	}
	const clean = entry.bodyClean;
	if (!clean) return "";
	const lower = entry.bodyLower;
	let minPos = Number.POSITIVE_INFINITY;
	for (const term of terms) {
		const position = lower.indexOf(term);
		if (position >= 0 && position < minPos) minPos = position;
	}
	let start = Math.max(0, (Number.isFinite(minPos) ? minPos : 0) - 55);
	if (start > 0) {
		const nextSpace = clean.indexOf(" ", start);
		if (nextSpace >= 0 && nextSpace - start < 24) start = nextSpace + 1;
	}
	let end = Math.min(clean.length, start + 190);
	if (end < clean.length) {
		const lastSpace = clean.lastIndexOf(" ", end);
		if (lastSpace > start + 80) end = lastSpace;
	}
	return `${start > 0 ? "…" : ""}${clean.slice(start, end).trim()}${end < clean.length ? "…" : ""}`;
}

/** Deterministic, entirely local search. Every query term must occur in a result's indexed text. */
export function searchDocs(data: DocsData, query: string): DocSearchResult[] {
	const normalized = normalize(query.slice(0, 256));
	if (!normalized) return [];
	const terms = normalized.split(" ");
	const matchesNorm = (haystack: string) => terms.every((term) => haystack.includes(term));
	const prepared = prepareDocsIndex(data);
	const ranked: { result: DocSearchResult; score: number }[] = [];

	for (const entry of prepared.commands) {
		if (!matchesNorm(entry.haystack)) continue;
		const { command, extensionTitle, titleNorm } = entry;
		ranked.push({
			score: titleNorm === normalized ? 120 : titleNorm.startsWith(normalized) ? 100 : matchesNorm(titleNorm) ? 85 : 55,
			result: {
				title: command.command,
				href: `/docs/${command.slug}`,
				description: command.description,
				kind: "command",
				context: extensionTitle,
			},
		});
	}

	for (const entry of prepared.pages) {
		const { page, titleNorm, titleDescNorm, fullNorm, headings } = entry;
		if (matchesNorm(fullNorm)) {
			ranked.push({
				score: titleNorm === normalized ? 115 : titleNorm.startsWith(normalized) ? 95 : matchesNorm(titleNorm) ? 80 : 20,
				result: {
					title: page.title,
					href: `/docs/${page.slug}`,
					description: matchesNorm(titleDescNorm) ? page.description : pageExcerpt(entry, terms),
					kind: "page",
					context: page.section,
				},
			});
		}
		for (const headingEntry of headings) {
			const { heading, titleNorm: headingTitle, haystack } = headingEntry;
			if (!terms.some((term) => headingTitle.includes(term)) || !matchesNorm(haystack)) continue;
			ranked.push({
				score: headingTitle === normalized ? 90 : headingTitle.startsWith(normalized) ? 75 : 65,
				result: {
					title: heading.title,
					href: `/docs/${page.slug}#${encodeURIComponent(heading.id)}`,
					description: page.description,
					kind: "heading",
					context: page.title,
				},
			});
		}
	}

	return ranked.sort((a, b) => b.score - a.score || a.result.title.localeCompare(b.result.title)).map(({ result }) => result);
}
