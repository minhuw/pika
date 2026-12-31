/**
 * The one canonical bare-model maker matcher.
 *
 * A model id is reduced to its bare name first (`bareModel`: after the last `/`, before `@`, trimmed, lowercased).
 * Provider and gateway route prefixes are never inspected: `codex/muse-ember-1.1` is Muse, not OpenAI, and
 * `google-vertex/llama-4-maverick` is Meta, not Gemini. The first rule that matches wins.
 */
import { bareModel } from "./model";

export type ModelMaker =
	| "claude"
	| "gemini"
	| "gemma"
	| "grok"
	| "deepseek"
	| "kimi"
	| "zai"
	| "qwen"
	| "minimax"
	| "mistral"
	| "muse"
	| "meta"
	| "doubao"
	| "hunyuan"
	| "wenxin"
	| "mimo"
	| "stepfun"
	| "longcat"
	| "nova"
	| "cohere"
	| "nvidia"
	| "microsoft"
	| "ibm"
	| "perplexity"
	| "openai"
	| "cursor"
	| "copilot"
	| "fireworks"
	| "openrouter"
	| "groq"
	| "ollama"
	| "bedrock"
	| "vertexai"
	| "vllm";

/**
 * Ordered rules across the 25 model families, followed by the extra official-logo makers that model ids can name.
 * First match wins.
 */
const MAKER_RULES: readonly [ModelMaker, RegExp][] = [
	["claude", /claude/],
	["gemini", /gemini/],
	["gemma", /gemma/],
	["grok", /grok/],
	["deepseek", /deepseek/],
	["kimi", /kimi|moonshot|^k\d+(\.\d+)?(-|$)/],
	["zai", /(^|[-_.])(chat)?glm|(^|[-_.])zai([-_.\d]|$)/],
	["qwen", /qwen|qwq/],
	["minimax", /minimax|^abab/],
	["mistral", /mistral|mixtral|(code|dev|magi|mini|pix)stral/],
	["muse", /^muse/],
	["meta", /llama/],
	["doubao", /doubao|^seed-/],
	["hunyuan", /hunyuan/],
	["wenxin", /ernie/],
	["mimo", /mimo/],
	["stepfun", /^step-/],
	["longcat", /longcat/],
	["nova", /^nova-/],
	["cohere", /^command|^aya/],
	["nvidia", /nemotron/],
	["microsoft", /^phi-/],
	["ibm", /granite/],
	["perplexity", /^sonar/],
	["openai", /^(gpt|chatgpt|codex)|^o\d+(-|$)/],
	// Official-logo makers whose model families are not among the 25 above; kept after the list so first match wins.
	["cursor", /cursor/],
	["copilot", /copilot/],
	["fireworks", /fireworks/],
	["openrouter", /^openrouter/],
	["groq", /^groq/],
	["ollama", /^ollama/],
	["bedrock", /^bedrock/],
	["vertexai", /^vertex/],
	["vllm", /^vllm/],
];

export const MODEL_MAKERS: readonly ModelMaker[] = [
	"claude", "gemini", "gemma", "grok", "deepseek", "kimi", "zai", "qwen", "minimax", "mistral", "muse", "meta",
	"doubao", "hunyuan", "wenxin", "mimo", "stepfun", "longcat", "nova", "cohere", "nvidia", "microsoft", "ibm",
	"perplexity", "openai", "cursor", "copilot", "fireworks", "openrouter", "groq", "ollama", "bedrock", "vertexai",
	"vllm",
];

export const isModelMaker = (value: string | undefined): value is ModelMaker =>
	Boolean(value && (MODEL_MAKERS as readonly string[]).includes(value));

/** The bare model name, lowercased. */
export function bareModelName(model: string): string {
	return bareModel(model).toLowerCase();
}

/** Which maker's model a model id names, from its bare name only. */
export function modelMaker(model: string): ModelMaker | undefined {
	const name = bareModelName(model);
	if (!name) return undefined;
	for (const [maker, pattern] of MAKER_RULES) if (pattern.test(name)) return maker;
	return undefined;
}

/** Makers that have a genuine official Lobe SVG mark. */
export type ModelLogoMaker =
	| "claude"
	| "openai"
	| "gemini"
	| "grok"
	| "deepseek"
	| "qwen"
	| "kimi"
	| "zai"
	| "minimax"
	| "doubao"
	| "meta"
	| "mistral"
	| "cursor"
	| "copilot"
	| "perplexity"
	| "cohere"
	| "fireworks"
	| "openrouter"
	| "groq"
	| "ollama"
	| "bedrock"
	| "vertexai"
	| "vllm"
	| "hunyuan"
	| "stepfun";

const LOGO_MAKERS: ReadonlySet<string> = new Set<ModelLogoMaker>([
	"claude",
	"openai",
	"gemini",
	"grok",
	"deepseek",
	"qwen",
	"kimi",
	"zai",
	"minimax",
	"doubao",
	"meta",
	"mistral",
	"cursor",
	"copilot",
	"perplexity",
	"cohere",
	"fireworks",
	"openrouter",
	"groq",
	"ollama",
	"bedrock",
	"vertexai",
	"vllm",
	"hunyuan",
	"stepfun",
]);

export const isModelLogoMaker = (maker: string | undefined): maker is ModelLogoMaker => Boolean(maker && LOGO_MAKERS.has(maker));

/** The owner label for hover titles ("Claude Opus 5.6, by Anthropic"). */
const MAKER_OWNERS: Readonly<Record<ModelMaker, string>> = {
	claude: "Anthropic",
	openai: "OpenAI",
	gemini: "Google",
	gemma: "Google",
	grok: "xAI",
	deepseek: "DeepSeek",
	qwen: "Alibaba",
	kimi: "Moonshot AI",
	zai: "Z.ai",
	minimax: "MiniMax",
	doubao: "ByteDance",
	meta: "Meta",
	mistral: "Mistral AI",
	cursor: "Anysphere",
	copilot: "GitHub",
	perplexity: "Perplexity",
	cohere: "Cohere",
	fireworks: "Fireworks AI",
	openrouter: "OpenRouter",
	groq: "Groq",
	ollama: "Ollama",
	bedrock: "Amazon",
	vertexai: "Google Cloud",
	vllm: "vLLM",
	hunyuan: "Tencent",
	stepfun: "StepFun",
	muse: "Muse",
	wenxin: "Baidu",
	mimo: "MiMo",
	longcat: "LongCat",
	nova: "Amazon",
	nvidia: "NVIDIA",
	microsoft: "Microsoft",
	ibm: "IBM",
};

export const modelMakerOwner = (maker: ModelMaker): string => MAKER_OWNERS[maker];
