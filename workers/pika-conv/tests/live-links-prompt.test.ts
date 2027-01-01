import { describe, expect, it } from "vitest";
import { estimatePromptTokens } from "../src/admission.ts";
import { utf8ByteLength } from "../src/auth.ts";
import { LIVE_LINKS_PROMPT, LIVE_LINKS_SECTION_KEY } from "../src/live-links.ts";
import {
	buildBotFirstTurnPersonaPrompt,
	estimatePiSystemBaselineTokens,
	measureBotFirstTurnPersonaBytes,
	PIKA_CLOUD_SECTION_KEYS,
} from "../src/tools.ts";

describe("live links prompt section", () => {
	it("is fixed text of at most 80 tokens that asks for Agent and document links", () => {
		expect(estimatePromptTokens(utf8ByteLength(LIVE_LINKS_PROMPT))).toBeLessThanOrEqual(80);
		// The format test measured 2.6 chars/token on Claude, the densest model.
		expect(Math.ceil(LIVE_LINKS_PROMPT.length / 2.6)).toBeLessThanOrEqual(80);
		expect(LIVE_LINKS_PROMPT).toBe(LIVE_LINKS_PROMPT.trim());
		expect(LIVE_LINKS_PROMPT).toContain("`[title](agent:ID)`");
		expect(LIVE_LINKS_PROMPT).toContain("`[title](doc_ID)`");
		expect(LIVE_LINKS_PROMPT).toContain("sent with a tool");
		expect(LIVE_LINKS_PROMPT).toMatch(/ids given or read with a tool/);
		expect(LIVE_LINKS_PROMPT).not.toMatch(/chart|steps|claude|gpt|deepseek/i);
	});

	it("sits after base, SOUL and language, and every measure counts it", () => {
		expect(PIKA_CLOUD_SECTION_KEYS.liveLinks).toBe(LIVE_LINKS_SECTION_KEY);
		const soul = "Careful reviewer persona.";
		const persona = buildBotFirstTurnPersonaPrompt({ pinnedLanguage: "English", soulMd: soul });
		expect(persona.liveLinksText).toBe(LIVE_LINKS_PROMPT);
		expect(persona.liveLinksTagged).toBe(`<${LIVE_LINKS_SECTION_KEY}>\n${LIVE_LINKS_PROMPT}\n</${LIVE_LINKS_SECTION_KEY}>`);
		const text = persona.combinedSystemText;
		expect(text.indexOf("<pika_cloud>")).toBe(0);
		expect(text.indexOf("<soul>")).toBeLessThan(text.indexOf("<language>"));
		expect(text.indexOf("<language>")).toBeLessThan(text.indexOf(`<${LIVE_LINKS_SECTION_KEY}>`));
		expect(text.endsWith(`</${LIVE_LINKS_SECTION_KEY}>`)).toBe(true);

		const measured = measureBotFirstTurnPersonaBytes({ pinnedLanguage: "English", soulMd: soul });
		const withoutLinks = utf8ByteLength(
			`<pika_cloud>\n${persona.basePromptText}\n</pika_cloud>\n\n<soul>\n${soul}\n</soul>\n\n<language>\n${persona.languageText}\n</language>`,
		);
		expect(measured.totalFixedBytes).toBe(utf8ByteLength(text));
		expect(measured.baseSystemBytes + measured.soulMdBytes).toBe(measured.totalFixedBytes);
		expect(measured.totalFixedBytes - withoutLinks).toBe(utf8ByteLength(`\n\n${persona.liveLinksTagged}`));

		const tools = [{ name: "read", description: "Read a file.", parameters: { type: "object" } }];
		expect(estimatePiSystemBaselineTokens({ pinnedLanguage: "English", soulMd: soul, tools })).toBeGreaterThan(
			estimatePiSystemBaselineTokens({ pinnedLanguage: "English", soulMd: null, tools }),
		);
	});
});
