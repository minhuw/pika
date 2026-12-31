/**
 * A model id's bare name, as pika shows it and as the server reports it (`util::bare_model`): the part after the last
 * `/` (a router or provider prefix such as `codex/` or `google/`), without an `@` and what follows it (a parameter
 * such as `@500k`), trimmed. An id that would leave nothing stays as it is, trimmed.
 */
export function bareModel(id: string): string {
	const trimmed = id.trim();
	const name = trimmed
		.slice(trimmed.lastIndexOf("/") + 1)
		.split("@")[0]
		.trim();
	return name || trimmed;
}

/** `bareModel` for an optional id; blank ids are no model. */
export function bareModelOf(id: unknown): string | undefined {
	return typeof id === "string" && id.trim() ? bareModel(id) : undefined;
}

/** Model display name for a compact row or hover card: bare id, title-cased, with any reasoning-effort suffix left out. */
export function agentModelLabel(model: string | undefined): string | undefined {
	const bare = bareModelOf(model);
	if (!bare) return undefined;
	const cleaned = bare
		.replace(/(?:[:@\s]|[-_])(?:off|minimal|low|medium|high|xhigh|max)$/i, "")
		.replace(/\s*\((?:off|minimal|low|medium|high|xhigh|max)\)$/i, "")
		.trim();
	if (!cleaned) return undefined;
	const tokens = cleaned.split(/[-_\s]+/).filter(Boolean);
	const merged: string[] = [];
	for (const token of tokens) {
		const prev = merged.at(-1);
		if (/^\d+$/.test(token) && prev !== undefined && /^\d+(\.\d+)*$/.test(prev)) merged[merged.length - 1] = `${prev}.${token}`;
		else merged.push(token);
	}
	return merged
		.map((token) => {
			const lower = token.toLowerCase();
			if (lower === "gpt" || lower === "glm" || lower === "ai") return lower.toUpperCase();
			return lower.charAt(0).toUpperCase() + lower.slice(1);
		})
		.join(" ");
}
