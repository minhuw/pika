import { type Static, type TSchema, Type } from "typebox";

const isBlankString = (value: unknown): boolean => typeof value === "string" && !value.trim();

export interface OmitBlankOptionalsOptions {
	/** Optional field names whose blank values must be preserved (e.g. `note` on `board`, where "" clears a note). */
	keepKeys?: readonly string[];
	/** Optional field names where numeric `0` should be treated as omitted even if not a plain Number/Integer schema (e.g. numeric literal union `rounds`). */
	dropZeroKeys?: readonly string[];
}

/**
 * For `prepareArguments`: returns a copy of `raw` omitting optional fields that a model filled with
 * `""`, `[""]`, `[]`, or (for numeric fields) `0` to leave them unset.
 *
 * - Preserves explicit `0` for boolean fields (which Pi validation coerces to `false`), string fields,
 *   `Type.Unknown()` fields, and undeclared fields.
 * - Never mutates `raw` (which stays intact in the transcript).
 * - Recursively cleans optional fields on plain object items inside typed arrays (e.g. Herder DAG steps/findings).
 */
export function omitBlankOptionals<T extends TSchema>(
	schema: T,
	raw: unknown,
	options: OmitBlankOptionalsOptions = {},
): Static<T> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw as Static<T>;
	const { properties = {}, required = [] } = schema as unknown as {
		properties?: Record<string, TSchema>;
		required?: readonly string[];
	};
	const keepKeys = options.keepKeys ?? [];
	const dropZeroKeys = options.dropZeroKeys ?? [];
	const args: Record<string, unknown> = { ...(raw as Record<string, unknown>) };

	for (const [key, value] of Object.entries(args)) {
		if (required.includes(key) || keepKeys.includes(key)) continue;
		const prop = properties[key];
		if (isBlankString(value)) {
			delete args[key];
		} else if (prop && Type.IsUnknown(prop)) {
			// Unknown schema preserves explicit values (including 0 / blank strings).
		} else if (
			value === 0 &&
			(dropZeroKeys.includes(key) || (prop !== undefined && (Type.IsNumber(prop) || Type.IsInteger(prop))))
		) {
			delete args[key];
		} else if (Array.isArray(value)) {
			const itemSchema = prop && Type.IsArray(prop) ? prop.items : undefined;
			const cleanItems = itemSchema !== undefined && Type.IsObject(itemSchema);
			const kept = value
				.filter((item) => !isBlankString(item))
				.map((item) =>
					cleanItems && item && typeof item === "object" && !Array.isArray(item)
						? omitBlankOptionals(itemSchema, item)
						: item,
				);
			if (kept.length > 0) args[key] = kept;
			else delete args[key];
		}
	}
	return args as Static<T>;
}
