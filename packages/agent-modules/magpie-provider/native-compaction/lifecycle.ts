import { randomUUID } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../http-stream.ts";
import { resolveMagpieAlias } from "../model-aliases.ts";
import * as nc from "./native-compaction.ts";

const MAGPIE_COMPACTION_COMMAND = "magpie-native-compaction";
/**
 * Asks other extensions on `pi.events` for the changes their `context` handlers make: Pi runs those handlers only for its
 * own requests. A listener answers synchronously by replacing `messages`, which were built from the session's `entries`.
 */
const COMPACTION_CONTEXT_EVENT = "pi-extensions.compaction-context.v1";
export type MagpieCompactionConfig = { enabled: boolean; models: string[]; fallbackToBuiltin: boolean };

export const isEligibleModel = (m: { provider?: unknown; api?: unknown; id?: unknown } | undefined, cfg: MagpieCompactionConfig): boolean =>
	Boolean(cfg.enabled && m?.provider === "magpie" && m.api === "openai-responses" && typeof m.id === "string" && cfg.models.includes(m.id));

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errorSummary = (e: unknown): string =>
	e instanceof nc.RemoteCompactionError ? (e.status !== undefined ? `HTTP ${e.status} (${e.code}).` : `${e.code}.`) : errorMessage(e);
const notify = (ctx: ExtensionContext, msg: string, type: "info" | "warning" | "error") => {
	if (ctx.hasUI) ctx.ui.notify(msg, type);
};
function rewritePayload(raw: unknown, input: nc.ResponseItem[]): Record<string, unknown> | undefined {
	if (!isRecord(raw)) return undefined;
	const { messages: _m, previous_response_id: _p, ...rest } = raw;
	return { ...rest, input };
}

export function registerNativeCompaction(pi: ExtensionAPI, loadConfig: (ctx: ExtensionContext) => MagpieCompactionConfig): void {
	const activeModel = (ctx: ExtensionContext): Model<any> | undefined => (ctx.model ? resolveMagpieAlias(ctx.model) : undefined);
	const inScope = (ctx: ExtensionContext, cp: nc.CheckpointLookupReadOnly): boolean => {
		const m = activeModel(ctx);
		return (
			cp.status === "invalid" ||
			(cp.status === "valid" && (!m || cp.checkpoint.details.modelKey !== nc.modelKey(m))) ||
			m?.provider === "magpie"
		);
	};
	// Read for every request, as Pi does, so that a changed setting applies at once.
	const imagesBlocked = (): boolean => pi.getSettings().images?.blockImages === true;
	const tryLoad = (ctx: ExtensionContext, forceNotify = false): MagpieCompactionConfig | undefined => {
		try {
			return loadConfig(ctx);
		} catch (e) {
			const msg = `Magpie native compaction configuration failed: ${errorMessage(e)}`;
			if (forceNotify) ctx.ui.notify(msg, "error");
			else notify(ctx, msg, "error");
			return undefined;
		}
	};
	pi.on("context", (event, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		const lookup = nc.inspectNativeCheckpoint(branch);
		if (lookup.status !== "valid" || !inScope(ctx, lookup)) return undefined;
		const messages = nc.withCheckpointPlaceholder(event.messages, branch, lookup.checkpoint);
		return messages ? { messages } : undefined;
	});
	pi.on("before_provider_request", (event, ctx) => {
		const cp = nc.inspectNativeCheckpoint(ctx.sessionManager.getBranch());
		if (cp.status === "none") return undefined;
		const model = activeModel(ctx);
		try {
			if (!inScope(ctx, cp)) return undefined;
			if (!model) throw new Error("No active model is selected.");
			if (!isRecord(event.payload)) throw new Error("The provider request payload is not an object.");
			return rewritePayload(event.payload, nc.replayCheckpoint(event.payload.input, cp, model, imagesBlocked()));
		} catch (error) {
			ctx.abort();
			notify(ctx, `Magpie native-compaction request blocked: ${errorMessage(error)}`, "error");
			return rewritePayload(event.payload, []);
		}
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const config = tryLoad(ctx);
		if (!config) return { cancel: true };
		const model = activeModel(ctx);
		const checkpoint = nc.inspectNativeCheckpoint(event.branchEntries);
		if (!inScope(ctx, checkpoint)) return undefined;
		if (!model || !isEligibleModel(model, config)) {
			if (checkpoint.status === "none") return undefined;
			notify(
				ctx,
				"This session contains a native Responses checkpoint. Select its original model and enable native compaction for it before compacting.",
				"error",
			);
			return { cancel: true };
		}
		try {
			if (event.customInstructions?.trim())
				notify(ctx, "Custom summary instructions are ignored by the native Responses compaction protocol.", "warning");
			const excludeLastAssistantError = event.reason === "overflow" && event.willRetry;
			const input = nc.effectiveInputForBranch({
				branch: event.branchEntries,
				model,
				tools: pi.getAllTools(),
				excludeLastAssistantError,
				...(excludeLastAssistantError ? {} : { checkpoint }),
				applyContext: (messages, entries) => {
					const request = { messages, entries };
					pi.events?.emit(COMPACTION_CONTEXT_EVENT, request);
					return request.messages;
				},
				blockImages: imagesBlocked(),
			});
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok || !auth.apiKey) throw new Error(auth.ok ? "Magpie authentication is unavailable." : auth.error);
			const url = nc.resolveCompactUrl(auth.baseUrl ?? model.baseUrl);
			const headers = nc.buildCompactHeaders({ apiKey: auth.apiKey, headers: auth.headers, sessionId: ctx.sessionManager.getSessionId() });
			const body = nc.buildCompactRequestBody(model, input);
			const remote = await nc.callRemoteCompaction({ url, headers, body, model, signal: event.signal });
			const base = { kind: nc.NATIVE_COMPACTION_KIND, version: nc.NATIVE_COMPACTION_VERSION, modelKey: nc.modelKey(model) } as const;
			const details: nc.NativeCompactionDetails = { ...base, endpoint: "responses", replacementHistory: remote.replacementHistory };
			notify(ctx, `Magpie native compaction complete (${details.replacementHistory.length} canonical items).`, "info");
			const summary = `Magpie native compaction checkpoint (${randomUUID()}).`;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary, firstKeptEntryId, tokensBefore, usage: remote.usage, details } };
		} catch (error) {
			if (event.signal.aborted) return { cancel: true };
			const summary = errorSummary(error);
			if (nc.shouldFallbackToBuiltinCompaction({ checkpoint, fallbackToBuiltin: config.fallbackToBuiltin })) {
				notify(ctx, `Magpie native compaction failed; falling back to Pi's built-in summarizer. ${summary}`, "warning");
				return undefined;
			}
			notify(ctx, `Magpie native compaction failed: ${summary}`, "error");
			return { cancel: true };
		}
	});
	const handleCommand = async (args: string, ctx: ExtensionContext) => {
		pi.appendEntry("pi-extensions.command", { command: MAGPIE_COMPACTION_COMMAND, kind: "extension", extension: "magpie-provider" });
		if (args.trim()) return ctx.ui.notify(`Usage: /${MAGPIE_COMPACTION_COMMAND}`, "error");
		const config = tryLoad(ctx, true);
		if (!config) return;
		const selected = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
		const enabled = isEligibleModel(activeModel(ctx), config);
		const fb = config.fallbackToBuiltin ? "on" : "off";
		const msg = `${enabled ? "Enabled" : "Disabled"} for ${selected}. Fallback to built-in: ${fb}. Allowlist: ${config.models.join(", ") || "(empty)"}.`;
		ctx.ui.notify(msg, enabled ? "info" : "warning");
	};
	pi.registerCommand(MAGPIE_COMPACTION_COMMAND, {
		description: "Show whether native Magpie compaction is active for the selected model.",
		handler: handleCommand,
	});
}
