import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext } from "../host-context.ts";

export const SESSION_LINK_TYPE = "pi-extensions.session-link";

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Strips userinfo from every URL in `text` so error messages never echo credentials. */
export const withoutCredentials = (text: string): string => text.replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#]*@/gi, "$1");

/** Human-readable error message from any thrown value. */
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isErrno = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | undefined)?.code === code;
export const safeJson = (value: unknown): string => { try { return JSON.stringify(value) ?? ""; } catch { return ""; } };
export const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
	try { const value: unknown = JSON.parse(text); return isRecord(value) ? value : undefined; } catch { return undefined; }
};

export const cwdOf = (ctx: ExtensionContext): string => ctx.sessionManager.getCwd() || ctx.cwd;
export const isConversation = (host?: AgentHostContext): boolean => host?.config.sessionKind === "conversation";
export const isTopLevelMode = (ctx: ExtensionContext): boolean => ctx.mode === "tui" || ctx.mode === "rpc";
export const isChildLink = (ctx: ExtensionContext): boolean =>
	ctx.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === SESSION_LINK_TYPE);

export const plural = (count: number, word: string, many = `${word}s`): string => `${count} ${count === 1 ? word : many}`;
export const foldSpaces = (text: string): string => text.replace(/\s+/g, " ").trim();
export const singleLine = (text: string): string => text.replace(/[\r\n]+/g, " ");
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const completeSubcommand = (subcommands: readonly string[], prefix: string): { value: string; label: string }[] | null => {
	const typed = prefix.trim();
	const items = subcommands.filter((name) => name.startsWith(typed) && name !== typed).map((name) => ({ value: name, label: name }));
	return items.length ? items : null;
};

export const unrefTimer = <T extends ReturnType<typeof setTimeout>>(timer: T): T => { timer.unref?.(); return timer; };

/** Races `promise` against a `ms` timeout, always clearing the timer; returns `undefined` on timeout. */
export async function raceTimeout<T>(promise: Promise<T> | undefined, ms: number, unref = false): Promise<T | undefined> {
	if (!promise) return undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), ms);
				if (unref) timer.unref?.();
			}),
		]);
	} finally { clearTimeout(timer); }
}

/** Returns a shallow copy with `undefined` values stripped so JSON wire payloads omit unset optional fields. */
export function omitUndefined<T extends object>(obj: T): T {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value;
	return out as T;
}
