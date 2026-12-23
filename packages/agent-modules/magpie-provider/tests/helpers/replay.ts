import { getCurrentSystemMessage, type Model, normalizeContext } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { type ContextEvent, convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type ContextHandler = (event: any, ctx: ExtensionContext) => any;

/** The Responses input Pi builds for the session: `context` handlers, restored system prompt, then Pi's own converter. */
export async function piInput(
	ctx: ExtensionContext,
	handlers: ContextHandler[],
	options?: Parameters<typeof convertResponsesMessages>[3],
) {
	const transcript = structuredClone(ctx.sessionManager.buildSessionProjection().messages);
	const head = getCurrentSystemMessage(transcript.filter((message) => message.role === "system"));
	let messages: ContextEvent["messages"] = transcript.filter((message) => message.role !== "system");
	for (const handler of handlers) messages = (await handler({ type: "context", messages }, ctx))?.messages ?? messages;
	return convertResponsesMessages(
		ctx.model as Model<"openai-responses">,
		normalizeContext({ messages: convertToLlm(head ? [head, ...messages] : messages) }),
		new Set(),
		options,
	) as unknown as Record<string, unknown>[];
}
