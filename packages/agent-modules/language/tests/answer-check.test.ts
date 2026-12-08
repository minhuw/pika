// The answer-language check: its classifier, and real Pi sessions on the faux provider asserting on what the provider receives.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ANSWER_CHECK, checkAnswer, languageScripts, proseOf } from "../index.ts";
import { afterPrompt, capture, createLanguageSessionRuntime, createLanguageTestEnv, expectSamePrefix, switchMessage, textOf, type Captured, type Message } from "./support/harness.ts";

const correction = (lang: string) => `Your last answer was not in ${lang}. Write it again in ${lang}, in full; keep code, identifiers, commands, and paths unchanged.`;
const ENGLISH = "I updated the parser so that it handles empty input and input made only of whitespace, added three tests that cover the empty string, newlines, and tabs, and ran the whole suite again on every supported platform.";
const CHINESE = "我已经更新了解析器，现在它能够正确处理空输入和只包含空白字符的输入。为此我新增了三个测试用例，分别覆盖空字符串、换行符和制表符的情况。随后我在本地重新运行了完整的测试套件，所有测试都顺利通过。下面是修改后的核心函数，供你审阅。如果你希望保留旧的行为，我们也可以通过一个配置选项来切换。";
const CODE = "export function parseInput(source: string): Token[] {\n\tif (source.trim().length === 0) return [];\n\tconst tokens = tokenize(source);\n\treturn tokens.filter((token) => token.kind !== \"whitespace\");\n}\nexport function tokenize(source: string): Token[] {\n\treturn source.split(/\\s+/).map((text) => ({ kind: classify(text), text }));\n}\nfunction classify(text: string): TokenKind {\n\treturn text.length === 0 ? \"whitespace\" : /^[0-9]+$/.test(text) ? \"number\" : \"identifier\";\n}".repeat(2);
const CHINESE_WITH_CODE = `${CHINESE}\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\n修改位于 \`parseInput\` 和 extensions/parser/index.ts，参考 [文档](https://example.com/docs/parser/tokenize-and-classify)。`;
const SHORT_ENGLISH = "Done: all tests pass.";

describe("the classifier", () => {
	it("checks only languages with a distinctive script, by English or native name and ignoring case", () => {
		expect(["Chinese", "中文", "简体中文", "繁體中文", "japanese", "日本語", "KOREAN", "한국어", "Russian", "Ukrainian", "Bulgarian", "Serbian (Cyrillic)", "Русский", "Українська", "Greek", "ΕΛΛΗΝΙΚΆ", "Arabic", "العربية", "Persian", "فارسی", "Hebrew", "עברית", "Thai", "ไทย", "Hindi", "हिन्दी", "  chinese  "].map((n) => languageScripts(n) !== undefined)).not.toContain(false);
		expect([languageScripts("Japanese"), languageScripts("serbian (cyrillic)"), ANSWER_CHECK]).toEqual([["Han", "Hiragana", "Katakana"], ["Cyrillic"], { minLetters: 40, minShare: 0.3 }]);
		for (const name of ["English", "German", "Deutsch", "French", "Français", "Spanish", "Serbian", "Vietnamese", "Klingon", ""]) {
			expect([languageScripts(name), checkAnswer(ENGLISH, name)]).toEqual([undefined, undefined]);
		}
		expect([checkAnswer("Sure, I pushed the fix to master and the tests pass on CI now. Let me know if you want the release notes updated too.", "简体中文")?.violation, checkAnswer(SHORT_ENGLISH, "简体中文")?.violation]).toEqual([true, false]);
	});
	it.each<[string, string, string, boolean]>([
		["an English answer", "简体中文", ENGLISH, true], ["a Chinese answer", "简体中文", CHINESE, false],
		["a Chinese answer with code, inline code, a path, and a link", "Chinese", CHINESE_WITH_CODE, false],
		["the same code outside a fence", "Chinese", `${CHINESE}\n${CODE}`, true], ["a short English answer", "Chinese", SHORT_ENGLISH, false],
		["a Japanese answer", "Japanese", "パーサーを更新して、空の入力と空白だけの入力を正しく処理できるようにしました。空文字列、改行、タブを確かめるテストを三つ追加し、対応するすべての環境でテスト全体をもう一度実行して、すべて成功することを確認しました。古い動作を残したい場合は、設定で切り替えられるようにもできます。", false],
		["an English answer under Japanese", "日本語", ENGLISH, true],
		["a Korean answer", "Korean", "파서를 업데이트해서 빈 입력과 공백만 있는 입력을 올바르게 처리하도록 했습니다. 빈 문자열, 줄바꿈, 탭을 확인하는 테스트 세 개를 추가했고, 지원하는 모든 플랫폼에서 전체 테스트를 다시 실행해 모두 통과하는 것을 확인했습니다. 이전 동작이 필요하면 설정으로 바꿀 수 있습니다.", false],
		["a Russian answer", "русский", "Я обновил парсер, чтобы он правильно обрабатывал пустой ввод и ввод только из пробелов, добавил три теста для пустой строки, переводов строки и табуляции и снова запустил весь набор тестов на всех поддерживаемых платформах.", false],
		["a Greek answer", "Greek", "Ενημέρωσα τον αναλυτή ώστε να χειρίζεται σωστά την κενή είσοδο και την είσοδο μόνο με κενά, πρόσθεσα τρία τεστ για την κενή συμβολοσειρά, τις αλλαγές γραμμής και τα tabs, και έτρεξα ξανά όλα τα τεστ.", false],
		["an Arabic answer", "Arabic", "قمت بتحديث المحلل حتى يتعامل بشكل صحيح مع الإدخال الفارغ والإدخال الذي يحتوي على مسافات فقط، وأضفت ثلاثة اختبارات للسلسلة الفارغة والأسطر الجديدة وعلامات الجدولة، ثم شغلت مجموعة الاختبارات كاملة مرة أخرى.", false],
		["an English answer under Hebrew", "Hebrew", ENGLISH, true], ["an English answer under Thai", "Thai", ENGLISH, true], ["an English answer under Hindi", "हिन्दी", ENGLISH, true],
	])("judges %s under %s", (_name, language, text, violation) => { expect(checkAnswer(text, language)?.violation).toBe(violation); });
	it("counts the prose of an answer only", () => {
		const check = checkAnswer(CHINESE_WITH_CODE, "Chinese")!;
		expect(check.letters).toBeGreaterThanOrEqual(ANSWER_CHECK.minLetters);
		expect(check.inScript).toBe(check.letters);
		expect(proseOf("中文 `inline code` 和 ``a ` b`` 结束")).not.toMatch(/[a-z]/);
		expect([
			proseOf('see [the docs](https://example.com/a/b "title") now'),
			proseOf("visit https://example.com/path?q=1 或 www.example.org/x 吧").replace(/\s+/g, " "),
			proseOf("编辑src/index.ts和C:\\work\\file.txt以及 ./scripts/build.mjs 和 package.json").replace(/\s+/g, ""),
			proseOf("before\n~~~\nhidden\n```\nstill hidden\n~~~\nafter\n```js\nunclosed"),
		]).toEqual(["see [the docs] now", "visit 或 吧", "编辑和以及和", "before\nafter"]);
	});
	it("applies thresholds given to it", () => {
		expect([checkAnswer(SHORT_ENGLISH, "Chinese", { minLetters: 5, minShare: 0.3 })?.violation, checkAnswer(ENGLISH, "Chinese", { minLetters: 1000, minShare: 0.3 })?.violation]).toEqual([true, false]);
	});
});

type Step = string | AssistantMessage | (() => AssistantMessage | Promise<AssistantMessage>);
const env = createLanguageTestEnv("pi-language-check-");
beforeEach(() => env.setup());
afterEach(() => env.teardown());

async function start(options: { defaultLang?: string; mode?: ExtensionContext["mode"] } = {}) {
	if (options.defaultLang) await env.writeConfig({ default: options.defaultLang });
	const requests: Captured[] = [];
	const { runtime, faux, errors, dispose } = await createLanguageSessionRuntime(env, { api: "language-check-test-api", provider: "language-check-test", mode: options.mode });
	const h = {
		runtime, requests, errors, dispose, get session() { return runtime.session; },
		reply(...steps: Step[]) {
			faux.setResponses([...steps, ...Array.from({ length: 10 }, () => "ok")].map((step): FauxResponseFactory => async ({ messages }) => {
				requests.push(capture(messages));
				return typeof step === "string" ? fauxAssistantMessage(step) : typeof step === "function" ? step() : step;
			}));
		},
		async run(prompt: string, ...steps: Step[]) { h.reply(...steps); const before = requests.length; await runtime.session.prompt(prompt); return requests.slice(before); },
		command: (text: string) => runtime.session.prompt(text),
		corrections: () => runtime.session.sessionManager.getBranch().flatMap((e) => e.type === "custom_message" && e.customType === "language" && String(e.content).startsWith("Your last answer") ? [e] : []),
		lastAnswer() { const e = runtime.session.sessionManager.getBranch().findLast((c) => c.type === "message" && c.message.role === "assistant"); return e?.type === "message" ? textOf(e.message as Message) : undefined; },
	};
	return h;
}

describe("in a session", () => {
	it("corrects an English answer under a 简体中文 default once, with a hidden message, and keeps the rewrite", async () => {
		const h = await start({ defaultLang: "简体中文" });
		const [first, second, ...rest] = await h.run("总结一下", ENGLISH, CHINESE);
		expect([rest, afterPrompt(first!, "总结一下"), afterPrompt(second!, "总结一下"), h.lastAnswer(), h.errors]).toEqual([[], [], [ENGLISH, correction("简体中文")], CHINESE, []]);
		expectSamePrefix(second!, first!);
		expect(h.corrections().map(({ content, display }) => ({ content, display }))).toEqual([{ content: correction("简体中文"), display: false }]);
	});
	it("checks against a mid-session switch", async () => {
		const h = await start();
		await h.run("one", ENGLISH); await h.command("/language 简体中文");
		const reqs = await h.run("two", ENGLISH, CHINESE);
		expect([reqs.length, afterPrompt(reqs[1]!, "two"), h.corrections().length]).toEqual([2, [switchMessage("简体中文"), ENGLISH, correction("简体中文")], 1]);
	});
	it("checks the language the run started with, not a switch made during it", async () => {
		const h = await start({ defaultLang: "English" });
		await h.run("one", "ok");
		expect(await h.run("two", async () => { await h.command("/language Japanese"); return fauxAssistantMessage(ENGLISH); })).toHaveLength(1);
		const next = await h.run("three", ENGLISH, "ok");
		expect([next.length, afterPrompt(next[1]!, "three")]).toEqual([2, [switchMessage("Japanese"), ENGLISH, correction("Japanese")]]);
	});
	it.each([["a Chinese answer with code blocks", "写代码", CHINESE_WITH_CODE], ["a short answer", "好了吗", SHORT_ENGLISH]])("passes %s without correction", async (_label, prompt, answer) => {
		const h = await start({ defaultLang: "简体中文" });
		expect([(await h.run(prompt, answer)).length, h.corrections()]).toEqual([1, []]);
	});
	it.each(["English", "German", "French"])("never checks a %s target", async (language) => {
		const h = await start({ defaultLang: language });
		expect(await h.run("one", CHINESE)).toHaveLength(1);
		await h.command("/language 简体中文"); await h.command(`/language ${language}`);
		expect([(await h.run("two", CHINESE)).length, h.corrections()]).toEqual([1, []]);
	});
	it("corrects at most once per run and again in the next run", async () => {
		const h = await start({ defaultLang: "Russian" });
		const first = await h.run("one", ENGLISH, ENGLISH);
		expect([first.length, h.lastAnswer(), h.corrections().length]).toEqual([2, ENGLISH, 1]);
		const second = await h.run("two", ENGLISH, ENGLISH);
		expect([second.length, afterPrompt(second[1]!, "two"), h.corrections().length]).toEqual([2, [ENGLISH, correction("Russian")], 2]);
	});
	it("skips an aborted run", async () => {
		const h = await start({ defaultLang: "简体中文" });
		const reqs = await h.run("one", () => { void h.session.abort(); return fauxAssistantMessage(ENGLISH); });
		expect([reqs.length, h.corrections(), (await h.run("two", ENGLISH, CHINESE)).length]).toEqual([1, [], 2]);
	});
	it.each(["aborted", "error", "length"] as const)("skips a final answer that stopped with %s", async (stopReason) => {
		const h = await start({ defaultLang: "简体中文" });
		expect([(await h.run("one", fauxAssistantMessage(ENGLISH, { stopReason }))).length, h.corrections()]).toEqual([1, []]);
	});
	it.each(["print", "json"] as const)("leaves %s mode alone", async (mode) => {
		const h = await start({ defaultLang: "简体中文", mode });
		expect([(await h.run("one", ENGLISH)).length, h.corrections()]).toEqual([1, []]);
	});
});
