import { getCurrentSystemMessage, type Tool, type TranscriptMessages, toToolDeclaration } from "@earendil-works/pi-ai";
import { isRecord, sha256 } from "./util.ts";

export interface RequestTiming { sentAt?: number; responseAt?: number; firstTokenAt?: number; firstToken?: "text" | "thinking" | "toolCall" }
export interface ContextSnapshot { hash: string; sections: Record<string, string>; tools: Tool[] }
export interface TimingEntryDraft { type: "custom"; customType: "pi-extensions.timing"; data: { targetEntryId: string } & RequestTiming }
interface Call { timing?: RequestTiming }
interface AssistantLike { role: "assistant"; timestamp: number; responseId?: string }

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

/** Pairs model calls with assistant messages and emits inline timing + deduplicated context snapshots. */
export class SessionCapture {
	readonly sessionId: string;
	readonly key: string;
	owner: object;
	opened?: Promise<void>;
	private readonly emitSnapshot?: (snapshot: ContextSnapshot) => void;
	private call?: Call;
	private lastSnapshotHash?: string;
	private pendingTiming?: { timing: RequestTiming; assistantTimestamp: number };

	constructor(
		sessionId: string, key: string, owner: object,
		emitSnapshot?: (snapshot: ContextSnapshot) => void,
	) {
		this.sessionId = sessionId;
		this.key = key;
		this.owner = owner;
		this.emitSnapshot = emitSnapshot;
	}

	seedSnapshotHash(hash: string | undefined): void { if (hash) this.lastSnapshotHash = hash; }
	resetSnapshot(): void { this.lastSnapshotHash = undefined; }

	onContext(messages: unknown[]): void {
		this.settle();
		this.call = {};
		const snapshot = buildContextSnapshot(messages);
		if (snapshot.hash !== this.lastSnapshotHash) {
			this.lastSnapshotHash = snapshot.hash;
			this.emitSnapshot?.(snapshot);
		}
	}

	onPayload(): void {
		if (this.call) (this.call.timing ??= {}).sentAt = Date.now();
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
		if (call.timing && Object.keys(call.timing).length > 0) {
			this.pendingTiming = { timing: call.timing, assistantTimestamp: message.timestamp };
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
		this.call = undefined;
		this.pendingTiming = undefined;
	}
}
