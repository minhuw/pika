import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext, ChildSessionHook } from "../../host-context.ts";

export type { ChildSessionHook };

export interface Member {
	markChild(): void;
	status(): string;
	canConnect(): boolean;
}

const RELAY_STATE_KEY = "pika.relay";

export interface Shared {
	children: Set<string>;
	members: Map<object, { sessionId: string; member: Member }>;
	hook?: ChildSessionHook;
	unsupportedNotified: boolean;
}

export const shared = (host: AgentHostContext): Shared =>
	host.getOrCreateState<Shared>(RELAY_STATE_KEY, () => ({
		children: new Set(),
		members: new Map(),
		unsupportedNotified: false,
	}));

function createChildHookFactory(host: AgentHostContext): (pi: ExtensionAPI) => void {
	return function childHookFactory(pi: ExtensionAPI): void {
		let id: string | undefined;
		pi.on("session_start", (_event, ctx) => {
			try {
				id = ctx.sessionManager.getSessionId();
				const state = shared(host);
				state.children.add(id);
				for (const entry of state.members.values()) if (entry.sessionId === id) entry.member.markChild();
			} catch { /* never throw into pi */ }
		});
		pi.on("session_shutdown", () => {
			if (id !== undefined) shared(host).children.delete(id);
			id = undefined;
		});
	};
}

/** Keeps the child hook registered only while at least one relay member could connect. */
export function syncHook(host: AgentHostContext): void {
	const state = shared(host);
	state.hook ??= { name: "relay", extensionFactory: createChildHookFactory(host) };
	const wanted = [...state.members.values()].some(({ member }) => {
		try { return member.canConnect(); } catch { return false; }
	});
	host.childSessionHooks.sync("relay", state.hook, wanted);
}

export function join(host: AgentHostContext, self: object, sessionId: string, member: Member): void {
	shared(host).members.set(self, { sessionId, member });
	syncHook(host);
}

export function leave(host: AgentHostContext, self: object): void {
	shared(host).members.delete(self);
	syncHook(host);
}
