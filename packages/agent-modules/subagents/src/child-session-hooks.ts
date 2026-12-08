/**
 * child-session-hooks.ts — Process-global child-session hooks and `pi-extensions.session-link` entry builder.
 */

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type ChildSessionHook, RUNTIME_REGISTRY_KEYS, getChildSessionHooks as readChildSessionHooks } from "../../runtime-registry.ts";
import { isPlainObject } from "./internal-helpers.js";

export const CHILD_SESSION_HOOKS_KEY = RUNTIME_REGISTRY_KEYS.childSessionHooks;
export type { ChildSessionHook };

export function getChildSessionHooks(): ChildSessionHook[] {
	return readChildSessionHooks();
}

export function childSessionHookFactories(hooks: ChildSessionHook[]): { name: string; factory: ExtensionFactory }[] {
	return hooks.map((hook) => ({ name: hook.name, factory: hook.extensionFactory }));
}

export const SESSION_LINK_CUSTOM_TYPE = "pi-extensions.session-link";

export interface SubagentSessionLink {
	kind: "subagent";
	parentSessionId?: string;
	parentSessionFile?: string;
	parentToolCallId?: string;
	agentId?: string;
	parentAgentId?: string;
	workflowId?: string;
	agentType?: string;
	description?: string;
}

export const SESSION_LINK_STANDARD_FIELDS: readonly string[] = [
	"kind",
	"parentSessionId",
	"parentSessionFile",
	"parentToolCallId",
	"agentId",
	"parentAgentId",
	"workflowId",
	"agentType",
	"description",
];

export const LINK_DATA_MAX_BYTES = 8 * 1024;

export function buildSubagentSessionLink(
	fields: Omit<SubagentSessionLink, "kind">,
	extra?: Record<string, unknown>,
): SubagentSessionLink & Record<string, unknown> {
	const link: SubagentSessionLink & Record<string, unknown> = { kind: "subagent" };
	for (const [key, value] of Object.entries(fields) as [keyof typeof fields, string | undefined][]) {
		if (value !== undefined) link[key] = value;
	}
	if (extra) {
		for (const [key, value] of Object.entries(extra)) {
			if (!SESSION_LINK_STANDARD_FIELDS.includes(key)) link[key] = value;
		}
	}
	return link;
}

function assertJsonValue(value: unknown, path: string, ancestors: Set<object>): void {
	if (value === null || typeof value === "string" || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`linkData is not JSON-serializable: ${path} is ${value}`);
		return;
	}
	if (Array.isArray(value) || isPlainObject(value)) {
		if (ancestors.has(value)) throw new Error(`linkData is not JSON-serializable: ${path} is a circular reference`);
		ancestors.add(value);
		if (Array.isArray(value)) value.forEach((item, index) => assertJsonValue(item, `${path}[${index}]`, ancestors));
		else for (const [key, item] of Object.entries(value)) assertJsonValue(item, `${path}.${key}`, ancestors);
		ancestors.delete(value);
		return;
	}
	const kind =
		value === undefined
			? "undefined"
			: typeof value === "object"
				? `a ${(value as object).constructor?.name ?? "non-plain"} object`
				: `a ${typeof value}`;
	throw new Error(`linkData is not JSON-serializable: ${path} is ${kind}`);
}

export function validateLinkData(value: unknown): Record<string, unknown> {
	if (!isPlainObject(value)) throw new Error("linkData must be a plain object");
	for (const key of Object.keys(value)) {
		if (SESSION_LINK_STANDARD_FIELDS.includes(key)) {
			throw new Error(`linkData key "${key}" collides with a standard session-link field`);
		}
	}
	assertJsonValue(value, "linkData", new Set());
	const json = JSON.stringify(value);
	const bytes = Buffer.byteLength(json, "utf8");
	if (bytes > LINK_DATA_MAX_BYTES) {
		throw new Error(`linkData is too large: ${bytes} bytes as JSON (limit ${LINK_DATA_MAX_BYTES})`);
	}
	return JSON.parse(json) as Record<string, unknown>;
}
