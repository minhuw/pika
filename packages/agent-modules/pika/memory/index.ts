import type { CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../../host-context.ts";
import { type RepositoryInfo, resolveRepository } from "../repository.ts";
import { cwdOf, errorText, isChildLink, isTopLevelMode, omitUndefined, raceTimeout } from "../util.ts";
import { request, timing } from "./client.ts";
import dreamExtension from "./dream/index.ts";
import { type MemoryPin, PIN_ENTRY } from "./entries.ts";
import { type MemoryView, sectionText } from "./format.ts";
import {
	isConversationMemoryDisabled,
	isConversationMode,
	memoryForgetTool,
	memoryReadTool,
	memorySaveTool,
	scopeParamsFromRepo,
	where,
} from "./tools.ts";

const isPin = (entry: SessionEntry): entry is CustomEntry<MemoryPin> => entry.type === "custom" && entry.customType === PIN_ENTRY;
/** Entries proving a provider request may already have cached the session prompt. */
const isRequested = (entry: SessionEntry) => entry.type === "message"
	? entry.message.role === "user" || entry.message.role === "assistant" || entry.message.role === "toolResult"
	: entry.type === "compaction" || entry.type === "branch_summary";
const readPin = (ctx: ExtensionContext): MemoryPin | undefined =>
	(ctx.sessionManager.getBranch().find(isPin) ?? ctx.sessionManager.getEntries().find(isPin))?.data;

export default function memoryExtension(pi: ExtensionAPI, host: AgentHostContext = createAgentHostContext()): void {
	const toolOpts = omitUndefined({
		userOnly: isConversationMode(host) || undefined,
		defaultActive: isConversationMemoryDisabled(host) ? false : undefined,
	});
	for (const make of [memoryReadTool, memorySaveTool, memoryForgetTool]) pi.registerTool(make(host, toolOpts));

	async function fetchPin(cwd: string): Promise<MemoryPin> {
		const fetchedAt = new Date().toISOString();
		const deadline = Date.now() + timing.indexTimeoutMs;
		try {
			let repository: RepositoryInfo = {};
			const userOnly = isConversationMode(host);
			if (!userOnly) {
				const info = await raceTimeout(resolveRepository(cwd), timing.indexTimeoutMs, true);
				if (!info) throw new Error(`no repository within ${timing.indexTimeoutMs / 1000} s`);
				repository = where(info);
			}
			const scopeParams = scopeParamsFromRepo(repository, userOnly);
			const view = await request<MemoryView>(host, cwd, "GET", "/memory", {
				query: omitUndefined({ view: "index", scopeKey: scopeParams.scopeKey, projectName: scopeParams.projectName }),
				resolveProjectScope: scopeParams.resolveProjectScope,
				timeoutMs: Math.max(1, deadline - Date.now()),
			});
			const archivalCount = typeof view.archivalCount === "number" && view.archivalCount > 0 ? view.archivalCount : undefined;
			return omitUndefined({ index: typeof view.index === "string" ? view.index : null, archivalCount, fetchedAt, ...repository });
		} catch (error) {
			return { index: null, fetchedAt, error: errorText(error) };
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		try {
			if (isChildLink(ctx)) return undefined;
			// Existing pins apply in every mode so print/JSON resumes preserve prompt cache.
			let pin = readPin(ctx);
			if (!pin) {
				if (isConversationMemoryDisabled(host) || !isTopLevelMode(ctx) || ctx.sessionManager.getEntries().some(isRequested)) return undefined;
				pin = await fetchPin(cwdOf(ctx));
				pi.appendEntry<MemoryPin>(PIN_ENTRY, pin);
			}
			// Re-set every run because Pi diffs sections against the transcript.
			if (pin.index !== null && (pin.index || (pin.archivalCount ?? 0) > 0)) {
				event.systemPromptOptions.sections.memory = sectionText(pin.index || "(no pinned notes)", pin.archivalCount ?? 0);
			}
		} catch { /* memory never fails a turn */ }
		return undefined;
	});

	dreamExtension(pi, host);
}
