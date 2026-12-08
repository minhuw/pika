import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./http-stream.ts";
import type { MagpieModel } from "./model-aliases.ts";

const FAST_ENTRY = "magpie-fast";

function fastEnabled(ctx: ExtensionContext): boolean {
	const entry = ctx.sessionManager
		.getBranch()
		.findLast((e) => e.type === "custom" && e.customType === FAST_ENTRY && isRecord(e.data) && typeof e.data.enabled === "boolean");
	return entry?.type === "custom" ? (entry.data as { enabled: boolean }).enabled : false;
}

/** Require both the active selection and the current catalog to support Fast. */
function currentFastModel(ctx: ExtensionContext): MagpieModel | undefined {
	const sel = ctx.model;
	if (sel?.provider !== "magpie" || sel.api !== "openai-responses") return undefined;
	const cur = ctx.modelRegistry.getAll().find((m) => m.provider === sel.provider && m.id === sel.id) as MagpieModel | undefined;
	return cur && cur.api === sel.api && cur.magpieServiceTiers?.includes("priority") ? cur : undefined;
}

export function registerMagpieFast(pi: ExtensionAPI): void {
	const handler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] = async (args, ctx) => {
		pi.appendEntry("pi-extensions.command", { command: "fast", kind: "extension", extension: "magpie-provider" });
		const action = args.trim().toLowerCase();
		const enabled = fastEnabled(ctx);
		if (action === "status") {
			const msg = !enabled
				? "Fast is off."
				: currentFastModel(ctx)
					? "Fast is on for this Magpie model."
					: "Fast is on, but the selected model does not advertise a supported Fast tier.";
			return ctx.ui.notify(msg, "info");
		}
		if (!["", "on", "off", "toggle"].includes(action)) return ctx.ui.notify("Usage: /fast [on|off|toggle|status]", "warning");
		const next = action === "on" ? true : action === "off" ? false : !enabled;
		if (next && !currentFastModel(ctx))
			return ctx.ui.notify("Fast requires a Magpie Responses model whose current catalog advertises priority.", "warning");
		if (next !== enabled) pi.appendEntry(FAST_ENTRY, { enabled: next });
		const msg = next
			? "Fast is on for supported Magpie Responses models in this session. Usage may increase."
			: "Fast is off for this session.";
		ctx.ui.notify(msg, "info");
	};
	pi.registerCommand("fast", { description: "Toggle Fast for supported Magpie Responses models in this session", handler });
	pi.on("before_provider_request", (event, ctx) => {
		if (!fastEnabled(ctx)) return;
		const model = currentFastModel(ctx);
		if (!model || !isRecord(event.payload) || event.payload.model !== (model.magpieAliasTarget ?? model.id)) return;
		return { ...event.payload, service_tier: "priority" };
	});
}
