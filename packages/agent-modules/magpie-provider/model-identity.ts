/** Read an exact model name without interpreting gateway routing prefixes. */
export function magpieModelName(id: string): string | undefined {
	if (!id || /[\s\p{Cc}*?\[\]{}]/u.test(id)) return undefined;
	const segments = id.split("/");
	return segments.every(segment => segment.length > 0) ? segments[segments.length - 1] : undefined;
}

/** Pricing candidates only: the exact final segment, then the base before one `@` parameter. */
export function magpiePricingNames(id: string): string[] {
	const name = magpieModelName(id);
	if (!name) return [];
	const parameter = name.indexOf("@");
	return parameter > 0 ? [name, name.slice(0, parameter)] : [name];
}
