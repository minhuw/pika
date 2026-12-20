import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Markdown } from "../src/components/Markdown";
import { StreamingMarkdown } from "../src/components/StreamingMarkdown";

const SAMPLE_TABLE_MD = [
	"| Step | File | Duration |",
	"| --- | --- | ---: |",
	"| Parse | `schema.rs` | 1.2s |",
	"| Index | `ingest.rs` | 910ms |",
	"| Build | `bash.tsx` | 6.0s |",
].join("\n");

describe("InteractiveMarkdownTable", () => {
	it("sorts smart numeric/duration columns, filters rows locally, preserves inline file chips, and copies CSV/Markdown", () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});

		const { container } = render(<Markdown text={SAMPLE_TABLE_MD} />);
		const tableWrap = container.querySelector<HTMLElement>("[data-markdown-table-interactive='true']")!;
		expect(tableWrap).not.toBeNull();

		// Preserves rich FileTypeIcon code chips inside table cells.
		expect(tableWrap.querySelectorAll("[data-file-chip]").length).toBe(3);

		// Smart duration sort ascending: 910ms -> 1.2s -> 6.0s.
		const durationSortBtn = tableWrap.querySelector<HTMLButtonElement>("[data-md-table-sort='2']")!;
		fireEvent.click(durationSortBtn);
		const ascSteps = [...tableWrap.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent);
		expect(ascSteps).toEqual(["Index", "Parse", "Build"]);

		// Descending: 6.0s -> 1.2s -> 910ms.
		fireEvent.click(durationSortBtn);
		const descSteps = [...tableWrap.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent);
		expect(descSteps).toEqual(["Build", "Parse", "Index"]);

		// Filter rows locally.
		fireEvent.click(tableWrap.querySelector("[data-md-table-filter-toggle]")!);
		fireEvent.change(tableWrap.querySelector("[data-md-table-filter-input]")!, { target: { value: "schema" } });
		expect(tableWrap.querySelector("[data-md-table-filter-count]")?.textContent).toBe("1/3");
		expect(tableWrap.querySelectorAll("tbody tr")).toHaveLength(1);

		// Copy filtered CSV and Markdown.
		fireEvent.click(tableWrap.querySelector("[data-md-table-copy-csv]")!);
		expect(writeText).toHaveBeenLastCalledWith("Step,File,Duration\nParse,schema.rs,1.2s");
		fireEvent.click(tableWrap.querySelector("[data-md-table-copy-md]")!);
		expect(writeText).toHaveBeenLastCalledWith("| Step | File | Duration |\n| --- | --- | --- |\n| Parse | schema.rs | 1.2s |");
	});

	it("keeps plain non-interactive table during active streaming to avoid extra work per frame", () => {
		const { container } = render(<StreamingMarkdown text={SAMPLE_TABLE_MD} streaming reducedMotion />);
		expect(container.querySelector("table")).not.toBeNull();
		expect(container.querySelector("[data-markdown-table-interactive='true']")).toBeNull();
	});
});
