/** Read an exact model name without interpreting gateway routing prefixes. */
export function magpieModelName(id: string): string | undefined {
	if (!id || /[\s\p{Cc}*?[\]{}]/u.test(id)) return undefined;
	const segments = id.split("/");
	return segments.every((s) => s.length > 0) ? segments.at(-1) : undefined;
}

/** Whether an exact model name is an OpenAI chat model's; a naming heuristic, not proof of its vendor. */
export function isOpenAiModelName(name: string): boolean {
	return /^(?:(?:gpt|chatgpt)-.+|o\d+(?:[-.].+)?)$/.test(name);
}

/** Pricing candidates only: the exact final segment, then the base before one `@` parameter. */
export function magpiePricingNames(id: string): string[] {
	const name = magpieModelName(id);
	if (!name) return [];
	const at = name.indexOf("@");
	return at > 0 ? [name, name.slice(0, at)] : [name];
}
