import type { Model, Provider, StreamOptions } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { isRecord } from "./http-stream.ts";

export type MagpieApi = "openai-completions" | "openai-responses" | "anthropic-messages";

function mapChanged(list: unknown, fn: (item: unknown) => unknown): unknown {
	if (!Array.isArray(list)) return list;
	let changed = false;
	const next = list.map((x) => {
		const y = fn(x);
		if (y !== x) changed = true;
		return y;
	});
	return changed ? next : list;
}

function defaultToolStrict(tools: unknown): unknown {
	return mapChanged(tools, (t) => {
		if (!isRecord(t)) return t;
		if (t.type === "function" && t.strict === undefined) return { ...t, strict: false };
		if (t.type === "namespace") {
			const next = defaultToolStrict(t.tools);
			if (next !== t.tools) return { ...t, tools: next };
		}
		return t;
	});
}

/** Explicit `strict: false` keeps omitted Responses function-tool arguments optional without rewriting schemas. */
export function withResponsesToolStrict(payload: unknown): unknown {
	if (!isRecord(payload)) return payload;
	const tools = defaultToolStrict(payload.tools);
	const input = mapChanged(payload.input, (item) => {
		if (!isRecord(item) || item.type !== "additional_tools") return item;
		const next = defaultToolStrict(item.tools);
		return next !== item.tools ? { ...item, tools: next } : item;
	});
	if (tools === payload.tools && input === payload.input) return payload;
	return { ...payload, ...(tools !== payload.tools ? { tools } : {}), ...(input !== payload.input ? { input } : {}) };
}

function wrapResponsesOptions<T extends StreamOptions | undefined>(options: T): NonNullable<T> {
	const onPayload = options?.onPayload;
	const wrapped = async (payload: unknown, model: Model<any>) => {
		const norm = withResponsesToolStrict(payload);
		return (await onPayload?.(norm, model)) ?? norm;
	};
	return { ...options, onPayload: wrapped } as NonNullable<T>;
}

export function createMagpieStreams(): Record<MagpieApi, Pick<Provider, "stream" | "streamSimple">> {
	const providers = builtinProviders();
	const get = (id: string) => {
		const p = providers.find((x) => x.id === id);
		if (!p) throw new Error(`Magpie requires Pi's built-in ${id} provider.`);
		return p;
	};
	const responses = get("openai");
	return {
		"openai-completions": get("groq"),
		"openai-responses": {
			stream: (m, c, o) => responses.stream(m, c, wrapResponsesOptions(o)),
			streamSimple: (m, c, o) => responses.streamSimple(m, c, wrapResponsesOptions(o)),
		},
		"anthropic-messages": get("anthropic"),
	};
}
