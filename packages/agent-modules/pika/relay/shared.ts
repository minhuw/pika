import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ChildSessionHook, getOrCreateChildSessionHooks, getOrCreateProcessSingleton, RUNTIME_REGISTRY_KEYS } from "../../runtime-registry.ts";

export const CHILD_SESSION_HOOKS = RUNTIME_REGISTRY_KEYS.childSessionHooks;
export type { ChildSessionHook };

export interface Member {
	markChild(): void;
	status(): string;
	canConnect(): boolean;
}

const SHARED = Symbol.for("pi-extensions.relay");

interface Shared {
	children: Set<string>;
	members: Map<object, { sessionId: string; member: Member }>;
	hook?: ChildSessionHook;
	unsupportedNotified: boolean;
}

export const shared = (): Shared =>
	getOrCreateProcessSingleton<Shared>(SHARED, () => ({ children: new Set(), members: new Map(), unsupportedNotified: false }));

function childHookFactory(pi: ExtensionAPI): void {
	let id: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		try {
			id = ctx.sessionManager.getSessionId();
			const state = shared();
			state.children.add(id);
			for (const entry of state.members.values()) if (entry.sessionId === id) entry.member.markChild();
		} catch { /* never throw into pi */ }
	});
	pi.on("session_shutdown", () => {
		if (id !== undefined) shared().children.delete(id);
		id = undefined;
	});
}

/** Keeps the child hook registered only while at least one relay member could connect. */
export function syncHook(): void {
	const state = shared();
	state.hook ??= { name: "relay", extensionFactory: childHookFactory };
	const wanted = [...state.members.values()].some(({ member }) => {
		try { return member.canConnect(); } catch { return false; }
	});
	const hooks = getOrCreateChildSessionHooks();
	if (wanted) hooks.add(state.hook);
	else hooks.delete(state.hook);
}

export function join(self: object, sessionId: string, member: Member): void {
	shared().members.set(self, { sessionId, member });
	syncHook();
}

export function leave(self: object): void {
	shared().members.delete(self);
	syncHook();
}
