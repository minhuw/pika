/** Markdown has two sizes, and the class that sets the size of the text chooses the headings and the code with it. */
import { readFileSync } from "node:fs";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AssistantMessageSurface } from "../src/nodes/workspace/AgentThreadView";

const css = readFileSync("src/styles.css", "utf8");

/** The body of the first rule with this selector, its tokens replaced by their values. */
function rule(selector: string): Record<string, string> {
	const body = css.split(`\n\t${selector} {\n`)[1]!.split("\n\t}")[0]!;
	return Object.fromEntries(
		[...body.matchAll(/^\t\t([\w-]+): (.+);$/gm)].map(([, name, value]) => [
			name!,
			value!.replace(/var\((--text-[\w-]+)\)/g, (_, token: string) => css.match(new RegExp(`\n\t${token}: (.+);`))![1]!),
		]),
	);
}
const scale = (selector: string) => {
	const set = rule(selector);
	return [
		...[1, 2, 3].map((n) => [set[`--prose-h${n}`], set[`--prose-h${n}-line`], set[`--prose-h${n}-above`]].join(" ")),
		set["--prose-code"],
	];
};

describe("the two sizes of Markdown", () => {
	it("sets the headings and the code of 15 px and of 13 px text on the closed scale", () => {
		expect(scale(".text-read .prose-pika,\n\t.prose-pika.text-read")).toEqual([
			"24px 32px 28px",
			"18px 26px 24px",
			"15px 26px 16px",
			"13px",
		]);
		expect(scale(".prose-pika")).toEqual(["18px 26px 24px", "15px 24px 20px", "13px 22px 12px", "12px"]);
	});

	it.each([true, false])("chooses 15 px in a conversation and 13 px in a docked one, streaming: %s", (streaming) => {
		const sizeOf = (compact: boolean) => {
			const { container, unmount } = render(
				<AssistantMessageSurface surfaceId="a" text={"# 结论\n\n正文"} streaming={streaming} connected compact={compact} />,
			);
			const large = container.querySelector(".text-read .prose-pika > h1, .prose-pika.text-read > h1") !== null;
			expect(container.querySelector(".prose-pika > h1")?.textContent).toBe("结论");
			unmount();
			return large ? 15 : 13;
		};
		expect([sizeOf(false), sizeOf(true)]).toEqual([15, 13]);
	});
});
