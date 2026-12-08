import { randomUUID } from "node:crypto";
import { getCurrentSystemMessage, type Tool, type TranscriptMessages, toToolDeclaration } from "@earendil-works/pi-ai";
import { sha256 } from "./blocks.ts";
import type { RequestTiming } from "./store.ts";
import type { RequestCompletion, RequestInput, Uploader } from "./uploader.ts";
import { isRecord, omitUndefined } from "./util.ts";

interface ModelInfo { provider?: string; api?: string; model?: string }
export interface ContextSnapshot { hash: string; sections: Record<string, string>; tools: Tool[] }
export interface TimingEntryDraft { type: "custom"; customType: "pi-extensions.timing"; data: { targetEntryId: string } & RequestTiming }
interface Call {
	at: string; model: ModelInfo; inline: boolean; messages?: unknown[];
	requestId?: string; seq?: number; spooled?: "payload" | "context"; timing?: RequestTiming;
}
interface AssistantLike extends ModelInfo { role: "assistant"; timestamp: number; responseId?: string }

const TOKEN_KINDS: Record<string, RequestTiming["firstToken"]> = {
	text_delta: "text", thinking_delta: "thinking", toolcall_delta: "toolCall",
};

function systemContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
}

function buildContextSnapshot(messages: unknown[]): ContextSnapshot {
	const sys = getCurrentSystemMessage(messages as TranscriptMessages);
	const rawSections: Record<string, string> = {};
	if (sys?.sections) for (const [name, value] of Object.entries(sys.sections)) if (typeof value === "string") rawSections[name] = value;
	const sysContent = systemContentText(sys?.content);
	const sections: Record<string, string> = sysContent
		? rawSections.preamble === undefined ? { preamble: sysContent, ...rawSections } : { content: sysContent, ...rawSections }
		: rawSections;
	const tools = (sys?.toolsAdded ?? []).map(toToolDeclaration);
	return { hash: sha256(JSON.stringify({ sections, tools })), sections, tools };
}

export const isAssistant = (message: unknown): message is AssistantLike =>
	isRecord(message) && message.role === "assistant" && typeof message.timestamp === "number";

const modelFields = (m: ModelInfo): ModelInfo => omitUndefined({ provider: m.provider || undefined, api: m.api || undefined, model: m.model || undefined });
const mergeModel = (msg: AssistantLike, base: ModelInfo): ModelInfo => ({ provider: msg.provider ?? base.provider, api: msg.api ?? base.api, model: msg.model ?? base.model });

/** Pairs model calls with assistant messages and records per-call timing / context snapshots. */
export class SessionCapture {
	owner: object;
	opened?: Promise<void>;
	private seq = 0;
	private call?: Call;
	private lastSnapshotHash?: string;
	private pendingTiming?: { timing: RequestTiming; assistantTimestamp: number };

	constructor(
		readonly sessionId: string, readonly key: string, private readonly uploader: () => Uploader | undefined,
		owner: object, private readonly emitSnapshot?: (snapshot: ContextSnapshot) => void,
	) { this.owner = owner; }

	seedSnapshotHash(hash: string | undefined): void { if (hash) this.lastSnapshotHash = hash; }
	resetSnapshot(): void { this.lastSnapshotHash = undefined; }

	onContext(messages: unknown[], model: ModelInfo): void {
		this.settle();
		const inline = this.uploader()?.inlineTiming ?? false;
		this.call = omitUndefined<Call>({ at: new Date().toISOString(), model, inline, messages: inline ? undefined : messages });
		if (inline) {
			const snapshot = buildContextSnapshot(messages);
			if (snapshot.hash !== this.lastSnapshotHash) { this.lastSnapshotHash = snapshot.hash; this.emitSnapshot?.(snapshot); }
		}
	}

	onPayload(payload: unknown, model: ModelInfo): void {
		if (this.call?.inline) { (this.call.timing ??= {}).sentAt = Date.now(); return; }
		if (!this.call && this.uploader()?.inlineTiming) return;
		const json = JSON.stringify(payload) ?? "null";
		if (!this.call || this.call.spooled === "payload") {
			this.settle();
			this.call = { at: new Date().toISOString(), model, inline: false };
		}
		const call = this.call;
		(call.timing ??= {}).sentAt = Date.now();
		call.requestId ??= randomUUID();
		call.spooled = "payload";
		void this.uploader()?.enqueueRequest(this.input(call, "payload", model), { json }, { awaiting: true });
	}

	onAssistantStart(message: AssistantLike): void {
		const call = this.call;
		if (!call || call.inline || !call.messages || call.spooled) return;
		call.requestId = randomUUID();
		call.spooled = "context";
		void this.uploader()?.enqueueRequest(this.input(call, "context", mergeModel(message, call.model)), { value: { messages: call.messages } }, { awaiting: true });
	}

	onResponse(): void {
		const call = this.call;
		if (call && call.timing?.responseAt === undefined) (call.timing ??= {}).responseAt = Date.now();
	}

	onUpdate(message: unknown, type: string): void {
		const call = this.call;
		if (!call || call.timing?.firstToken !== undefined) return;
		const kind = TOKEN_KINDS[type];
		if (!kind || !isAssistant(message)) return;
		const timing = (call.timing ??= {});
		timing.firstTokenAt = Date.now();
		timing.firstToken = kind;
	}

	onAssistant(message: AssistantLike): void {
		const call = this.call;
		if (!call) return;
		this.call = undefined;
		if (call.inline) {
			if (call.timing && Object.keys(call.timing).length > 0) this.pendingTiming = { timing: call.timing, assistantTimestamp: message.timestamp };
			return;
		}
		const model = mergeModel(message, call.model);
		const assistant = omitUndefined({ timestamp: message.timestamp, responseId: message.responseId || undefined });
		const timing = call.timing ? { timing: call.timing } : {};
		if (call.requestId !== undefined) {
			const completion: RequestCompletion = { ...modelFields(model), assistant, ...timing };
			void this.uploader()?.completeRequest(call.requestId, completion);
		} else if (call.messages) {
			void this.uploader()?.enqueueRequest({ ...this.input(call, "context", model), assistant, ...timing }, { value: { messages: call.messages } });
		}
	}

	onTurnEnd(event: { messageEntryId?: string; message?: unknown }): TimingEntryDraft | undefined {
		const pending = this.pendingTiming;
		this.pendingTiming = undefined;
		if (!pending || !event.messageEntryId) return undefined;
		if (isAssistant(event.message) && event.message.timestamp !== pending.assistantTimestamp) return undefined;
		return { type: "custom", customType: "pi-extensions.timing", data: { targetEntryId: event.messageEntryId, ...pending.timing } };
	}

	settle(): void {
		const call = this.call;
		this.call = undefined;
		this.pendingTiming = undefined;
		if (call?.requestId !== undefined) void this.uploader()?.completeRequest(call.requestId);
	}

	private input(call: Call, fidelity: RequestInput["fidelity"], model: ModelInfo): RequestInput {
		return { id: call.requestId ?? randomUUID(), sessionId: this.sessionId, seq: (call.seq ??= ++this.seq), at: call.at, fidelity, ...modelFields(model) };
	}
}
