import type { Static, TObject } from "typebox";

const blank = (value: unknown) => typeof value === "string" && !value.trim();

/**
 * A tool call's raw arguments without the optional ones a model filled in only to leave them out: blank strings,
 * arrays of nothing else, and 0 in `zeroFields`. For `prepareArguments`, which runs before validation rejects a blank
 * or coerces it to 0. Returns a copy, since `raw` is the call in the transcript; all other values stay for validation.
 */
export function omitBlankOptionals<T extends TObject>(raw: unknown, schema: T, zeroFields: readonly string[] = []): Static<T> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw as Static<T>;
	const args: Record<string, unknown> = { ...raw };
	// TypeBox leaves `required` out of a schema whose fields are all optional.
	const required: readonly string[] = schema.required ?? [];
	for (const [name, value] of Object.entries(args)) {
		if (required.includes(name)) continue;
		if (Array.isArray(value)) {
			const kept = value.filter((item) => !blank(item));
			if (kept.length) args[name] = kept;
			else delete args[name];
		} else if (blank(value) || (value === 0 && zeroFields.includes(name))) {
			delete args[name];
		}
	}
	return args as Static<T>;
}
