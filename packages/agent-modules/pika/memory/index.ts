import type { BeforeAgentStartEvent, BeforeAgentStartEventResult, CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../../host-context.ts";
import type { Relay } from "../relay/index.ts";
import { type RepositoryInfo, resolveRepository } from "../repository.ts";
import { cwdOf, errorText, isChildLink, isTopLevelMode, omitUndefined, raceTimeout } from "../util.ts";
import { NoAnswer, request, timing } from "./client.ts";
import dreamExtension from "./dream/index.ts";
import { type MemoryPin, PIN_ENTRY } from "./entries.ts";
import { type MemoryView, sectionText } from "./format.ts";
import { ROOM_MEMORY_TYPE, roomMemoryUpdate, type RoomMemoryView } from "./rooms.ts";
import {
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

export default function memoryExtension(
	pi: ExtensionAPI,
	host: AgentHostContext = createAgentHostContext(),
	relay: Relay = { inRoom: () => false },
): void {
	for (const make of [memoryReadTool, memorySaveTool, memoryForgetTool]) pi.registerTool(make(host));
	/** The last request for room memory got no answer. */
	let unanswered = false;

	async function fetchPin(cwd: string): Promise<MemoryPin> {
		const fetchedAt = new Date().toISOString();
		const deadline = Date.now() + timing.indexTimeoutMs;
		try {
			const info = await raceTimeout(resolveRepository(cwd), timing.indexTimeoutMs, true);
			if (!info) throw new Error(`no repository within ${timing.indexTimeoutMs / 1000} s`);
			const repository: RepositoryInfo = where(info);
			const scopeParams = scopeParamsFromRepo(repository);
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

	async function addSection(event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<void> {
		try {
			if (isChildLink(ctx)) return;
			// Existing pins apply in every mode so print/JSON resumes preserve prompt cache.
			let pin = readPin(ctx);
			if (!pin) {
				if (!isTopLevelMode(ctx) || ctx.sessionManager.getEntries().some(isRequested)) return;
				pin = await fetchPin(cwdOf(ctx));
				pi.appendEntry<MemoryPin>(PIN_ENTRY, pin);
			}
			// Re-set every run because Pi diffs sections against the transcript.
			if (pin.index !== null && (pin.index || (pin.archivalCount ?? 0) > 0)) {
				event.systemPromptOptions.sections.memory = sectionText(pin.index || "(no pinned notes)", pin.archivalCount ?? 0);
			}
		} catch { /* memory never fails a turn */ }
	}

	/**
	 * What the model does not know yet of its rooms' memory, as a hidden message, fetched within `timing.indexTimeoutMs`
	 * in all. While relay cannot say whether the session is in a room, a server that does not answer is asked no more:
	 * it would hold up every run of a session that is likely in none, and relay lists the rooms once it reaches the server.
	 */
	async function roomMessage(ctx: ExtensionContext): Promise<BeforeAgentStartEventResult["message"]> {
		try {
			if (isChildLink(ctx) || !isTopLevelMode(ctx)) return undefined;
			const inRoom = relay.inRoom();
			if (inRoom === false || (inRoom === undefined && unanswered)) return undefined;
			const sessionId = ctx.sessionManager.getSessionId();
			const view = await request<RoomMemoryView>(host, cwdOf(ctx), "GET", "/memory/rooms", {
				query: { sessionId },
				timeoutMs: timing.indexTimeoutMs,
			});
			unanswered = false;
			const update = roomMemoryUpdate(Array.isArray(view.rooms) ? view.rooms : [], ctx.sessionManager.getBranch());
			return update ? { customType: ROOM_MEMORY_TYPE, content: update.content, display: false, details: update.details } : undefined;
		} catch (error) {
			unanswered = error instanceof NoAnswer;
			return undefined; // memory never fails a turn
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		// Together, so a first run waits for the slower of the two fetches, not for both in turn.
		const [message] = await Promise.all([roomMessage(ctx), addSection(event, ctx)]);
		return message ? { message } : undefined;
	});

	dreamExtension(pi, host);
}
