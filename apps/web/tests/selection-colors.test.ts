/** Selected text is blue in the code editor and the terminal as on the page, and every word on it stays legible. */
import { readFileSync } from "node:fs";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices";
import { IStandaloneThemeService } from "monaco-editor/editor/standalone/common/standaloneTheme";
import { vs, vs_dark } from "monaco-editor/editor/standalone/common/themes";
import { describe, expect, it } from "vitest";
import { blend, searchGround, selectionGround, WORKSPACE_TOKENS } from "../src/nodes/chrome/tokens";
import { monaco, themeName } from "../src/nodes/monaco/setup";

interface Color {
	toString(): string;
}
interface TokenTheme {
	match(languageId: number, token: string): number;
	getColorMap(): Color[];
}
interface ThemeService {
	getColorTheme(): { getColor(id: string): Color | undefined; tokenTheme: TokenTheme };
}

const luminance = (hex: string): number => {
	const [r, g, b] = [1, 3, 5]
		.map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
		.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string): number => {
	const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
	return (light! + 0.05) / (dark! + 0.05);
};

describe.each(["light", "dark"] as const)("selected text in %s", (theme) => {
	const { focus, ground, ink } = WORKSPACE_TOKENS[theme];

	it("has the ground that styles.css gives the page", () => {
		const css = readFileSync("src/styles.css", "utf8");
		const block = theme === "dark" ? ':root[data-theme="dark"]' : ":root";
		const share = css.split(`\n\t${block} {\n\t\t--selection: color-mix(in srgb, var(--color-blue-glyph) `)[1]!.match(/^\d+/)![0];
		expect(selectionGround(theme)).toBe(blend(focus, ground, Number(share) / 100));
		expect(contrast(ink, selectionGround(theme))).toBeGreaterThanOrEqual(4.5);
	});

	it("leaves the other search hits a softer blue, as styles.css has it", () => {
		const css = readFileSync("src/styles.css", "utf8");
		const shares = [...css.matchAll(/--color-blue-soft: rgb\([\d ]+ \/ ([\d.]+)\)/g)].map((match) => Number(match[1]));
		expect(shares).toHaveLength(2);
		expect(searchGround(theme)).toBe(blend(focus, ground, shares[theme === "dark" ? 1 : 0]!));
		expect(searchGround(theme)).not.toBe(selectionGround(theme));
		expect(contrast(ink, searchGround(theme))).toBeGreaterThanOrEqual(4.5);
	});

	it("is blue in the code editor, grey without the focus, and legible in every colour of a word", () => {
		monaco.editor.setTheme(themeName(theme));
		const active = StandaloneServices.get<ThemeService>(IStandaloneThemeService).getColorTheme();
		const color = (id: string) => active.getColor(id)!.toString();
		const grounds = [ground, color("editor.selectionBackground"), color("editor.inactiveSelectionBackground")];
		expect(grounds).toEqual([ground, selectionGround(theme), blend(ink, ground, 0.12)]);

		const map = active.tokenTheme.getColorMap();
		// Bits 15 to 23 of what a token gets are its foreground.
		const words = (theme === "dark" ? vs_dark : vs).rules.map(
			({ token }) => [token, map[(active.tokenTheme.match(0, token) >>> 15) & 0x1ff]!.toString()] as const,
		);
		const brackets = [1, 2, 3]
			.map((depth) => `editorBracketHighlight.foreground${depth}`)
			.concat("editorBracketHighlight.unexpectedBracket.foreground");
		const faint = [...words, ...brackets.map((id) => [id, color(id)] as const)].filter(([, hex]) =>
			grounds.some((under) => contrast(hex, under) < 4.5),
		);
		expect(words.length).toBeGreaterThan(40);
		expect(faint).toEqual([]);
	});
});
