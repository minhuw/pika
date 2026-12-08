import type { AssistantMessage, AssistantMessageEventStream, Model, ModelCost, Provider, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { markMagpieAliasMessage } from "./model-aliases.ts";
import { magpieModelName, magpiePricingNames } from "./model-identity.ts";

export type MagpiePricing = "estimate" | "unavailable";
export type MagpieCost = ModelCost & { magpiePricing: MagpiePricing };
export const UNAVAILABLE_COST: MagpieCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, magpiePricing: "unavailable" };

const UPSTREAM = new Set(["anthropic", "openai", "deepseek", "xai"]);
const KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: ZERO_COST };
const nonNeg = (n: number) => Number.isFinite(n) && n >= 0;
const validRates = (c: ModelCost) =>
	KEYS.every((k) => nonNeg(c[k])) && (c.tiers ?? []).every((t) => nonNeg(t.inputTokensAbove) && KEYS.every((k) => nonNeg(t[k])));
const equalRates = (a: ModelCost, b: ModelCost) => KEYS.every((k) => a[k] === b[k]);
const equalCosts = (a: ModelCost, b: ModelCost) =>
	equalRates(a, b) &&
	(a.tiers?.length ?? 0) === (b.tiers?.length ?? 0) &&
	(a.tiers ?? []).every((t, i) => b.tiers?.[i] && t.inputTokensAbove === b.tiers[i].inputTokensAbove && equalRates(t, b.tiers[i]));

/** Canonical prices by exact final segment, then the base before one `@` parameter. Conflicting prices stay unavailable. */
export function createMagpiePricingResolver(providers: readonly Pick<Provider, "id" | "getModels">[] = builtinProviders()) {
	const prices = new Map<string, ModelCost>();
	const ambiguous = new Set<string>();
	for (const provider of providers) {
		if (!UPSTREAM.has(provider.id)) continue;
		for (const model of provider.getModels()) {
			const name = magpieModelName(model.id);
			if (!name || !validRates(model.cost) || ambiguous.has(name)) continue;
			const prev = prices.get(name);
			if (prev && !equalCosts(prev, model.cost)) {
				prices.delete(name);
				ambiguous.add(name);
			} else if (!prev) prices.set(name, model.cost);
		}
	}
	return (id: string): MagpieCost => {
		for (const name of magpiePricingNames(id)) {
			const cost = prices.get(name);
			if (cost) return { ...structuredClone(cost), magpiePricing: "estimate" };
			if (ambiguous.has(name)) return { ...UNAVAILABLE_COST };
		}
		return { ...UNAVAILABLE_COST };
	};
}

/** Keep pricing provenance with recorded usage; zero rates alone cannot mean free. */
export const markMagpieUsage = (usage: Usage, pricing: MagpiePricing): Usage =>
	({ ...usage, cost: { ...usage.cost, magpiePricing: pricing } }) as Usage;

/** Attach provenance at the stream boundary, including calls made by Pi's summary generators. */
export function withMagpiePricing(
	source: AssistantMessageEventStream,
	model: Model<any>,
	recordPricing?: (pricing: MagpiePricing) => void,
): AssistantMessageEventStream {
	const pricing = (model.cost as Partial<MagpieCost>).magpiePricing ?? (KEYS.some((k) => model.cost[k] > 0) ? "estimate" : "unavailable");
	const mark = (msg: AssistantMessage): AssistantMessage => ({
		...markMagpieAliasMessage(msg, model),
		usage: markMagpieUsage(msg.usage, pricing),
	});
	const record = ({ usage }: AssistantMessage) => {
		if (!(usage.input || usage.output || usage.cacheRead || usage.cacheWrite)) return;
		try {
			recordPricing?.(pricing);
		} catch {
			/* Shared model runtime can outlive the registering session. */
		}
	};
	const stream = createAssistantMessageEventStream();
	void (async () => {
		try {
			for await (const e of source) {
				if (e.type === "done") {
					record(e.message);
					stream.push({ ...e, message: mark(e.message) });
				} else if (e.type === "error") {
					record(e.error);
					stream.push({ ...e, error: mark(e.error) });
				} else stream.push(e.partial ? { ...e, partial: mark(e.partial) } : e);
			}
		} catch {
			const base = { role: "assistant" as const, provider: "magpie", model: model.id, api: model.api, content: [] };
			const error = mark({
				...base,
				stopReason: "error",
				errorMessage: "Magpie response stream failed.",
				timestamp: Date.now(),
				usage: structuredClone(ZERO_USAGE),
			});
			stream.push({ type: "error", reason: "error", error });
		} finally {
			stream.end();
		}
	})();
	return stream;
}
