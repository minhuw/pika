import { CLOUD_NODE_ID } from "../../lib/devices";
import { type Identity, type NodeInfo, sanitize, toBase64Url } from "../contract";
import type { KeyStore, PinnedNode } from "../identity";
import { OptimisticLedger } from "../optimistic-ledger";
import type { LearnedSlashCommandsStore } from "../slash-commands";
import type { CloudNodePresence, NodeSocket, SocketCloseInfo } from "../socket";
import type { LocalNodeTrustProvider, LocalTrustInfo, NodeEntry, NodeLink, NodesSnapshot, NodeView } from "./types";

/** Channel closes after which the page opens a new channel on its own; any other close waits for the user. */
export const TRANSIENT_CLOSE_CODES: ReadonlySet<string> = new Set(["disconnected", "node_offline", "client_gone"]);

const FATAL_CLOSE_MESSAGES: Readonly<Record<number, string>> = {
	4401: "session unauthorized or revoked",
	4429: "too many node connections",
	4503: "nodes are unavailable on this server",
};

export function formatFatalClose(close: SocketCloseInfo | undefined): string {
	if (!close) return "The node socket closed fatally.";
	const reason = sanitize(close.reason).trim() || FATAL_CLOSE_MESSAGES[close.code] || "connection rejected";
	return `Closed (${close.code}): ${reason}`;
}

export function createNodeEntry(): NodeEntry {
	return {
		link: { kind: "idle" },
		rawTerminals: [],
		terminals: [],
		rawAgents: [],
		agents: [],
		agentMutationMeta: new Map(),
		ledger: new OptimisticLedger(),
		agentThreads: new Map(),
		threadLru: new Set(),
		activeAgentAttachments: new Set(),
		graceDetachTimers: new Map(),
		attachingAgents: new Map(),
		prefetchingAgents: new Map(),
		agentSyncAttemptedLeaf: new Map(),
		archiveCoalescers: new Map(),
		inFlightCompact: new Map(),
		inFlightAbort: new Map(),
		inFlightStopTask: new Map(),
		pendingSpawns: new Map(),
		initialPromptByAgent: new Map(),
		cancelledSpawns: new Map(),
		bootstrapPendingAgents: new Set(),
		bootstrapQueues: new Map(),
		prewarmInFlight: new Set(),
		prewarmCooldownUntil: new Map(),
		magpieQuotaCache: new Map(),
		botRuns: new Map(),
		botNeeds: new Map(),
		pairRequests: [],
		epoch: 0,
		handshakeRetries: 0,
		appendedSinceLruCheck: 0,
	};
}

/**
 * Best-effort local desktop trust bootstrap (`trustClientKey`); returns pinned node metadata when
 * the local daemon reports a matching server URL, or `undefined` when unavailable / mismatched.
 */
export async function bootstrapLocalTrust(
	localTrust: LocalNodeTrustProvider,
	identity: Identity,
	label: string,
): Promise<LocalTrustInfo | undefined> {
	try {
		const trust = await localTrust.trustClientKey(toBase64Url(identity.spki), label);
		const expected = localTrust.serverUrl.trim().replace(/\/+$/, "");
		const actual = trust.serverUrl?.trim().replace(/\/+$/, "");
		if (trust.ok && trust.nodePublicKey && trust.nodeFingerprint && (!expected || !actual || actual === expected)) {
			return {
				nodePublicKey: trust.nodePublicKey,
				nodeFingerprint: trust.nodeFingerprint,
			};
		}
	} catch {
		// Best-effort local desktop trust bootstrap; remote nodes remain unaffected.
	}
	return undefined;
}

/** Auto-pins a locally trusted desktop node on first sight and persists the TOFU pin. */
export function maybeAutoPinLocalNode(entry: NodeEntry, info: NodeInfo, localTrust: LocalTrustInfo | undefined, store: KeyStore): void {
	// The desktop app has just put this key on the local node's list again, so an earlier removal no longer holds.
	if ((!entry.pin || entry.pin.removed) && localTrust && info.publicKey && info.publicKey === localTrust.nodePublicKey) {
		const pin: PinnedNode = {
			node: info.id,
			fingerprint: localTrust.nodeFingerprint,
			publicKey: localTrust.nodePublicKey,
			name: info.name,
			pinnedAt: Date.now(),
		};
		entry.pin = pin;
		void store.pin(pin).catch(() => {});
	}
}

/** Builds a confirmed TOFU `PinnedNode` after the user verifies the node fingerprint in `confirm`. */
export function buildConfirmedPin(node: string, entry: NodeEntry, socket: NodeSocket | undefined): PinnedNode {
	const link = entry.link;
	if (link.kind !== "confirm") throw new Error("There is no node key waiting for confirmation.");
	return {
		node,
		fingerprint: link.nodeFingerprint,
		publicKey: link.nodeKey,
		name: socket?.nodes.find((item) => item.id === node)?.name ?? node,
		pinnedAt: Date.now(),
	};
}

/**
 * Decides whether a pinned online node should automatically initiate a channel connection, resetting
 * `handshakeRetries` if the node reconnected with a newer `connectedAt` after a handshake timeout.
 */
export function shouldAutoConnectNode(entry: NodeEntry, info: NodeInfo): boolean {
	if (!entry.pin || entry.pin.removed || !info.online) return false;
	const link = entry.link;
	const reconnectedAfterHandshakeTimeout =
		link.kind === "closed" &&
		link.code === "handshake_timeout" &&
		info.connectedAt !== undefined &&
		info.connectedAt !== entry.lastAttemptConnectedAt;
	if (reconnectedAfterHandshakeTimeout) {
		entry.handshakeRetries = 0;
	}
	// A node that was stopped says goodbye with "closed". Once it is connected anew, so is the channel.
	const restarted =
		link.kind === "closed" && link.code === "closed" && info.connectedAt !== undefined && info.connectedAt !== entry.lastAttemptConnectedAt;
	return (
		link.kind === "idle" ||
		reconnectedAfterHandshakeTimeout ||
		restarted ||
		(link.kind === "refused" && TRANSIENT_CLOSE_CODES.has(link.code)) ||
		(link.kind === "closed" && TRANSIENT_CLOSE_CODES.has(link.code))
	);
}

/** The channel is not there now and comes back by itself (`shouldAutoConnectNode`). Any other end needs the owner. */
export function comesBack(link: NodeLink): boolean {
	if (link.kind === "closed" || link.kind === "refused")
		return TRANSIENT_CLOSE_CODES.has(link.code) || (link.kind === "closed" && link.code === "closed");
	return link.kind === "idle" || link.kind === "opening" || link.kind === "handshaking";
}

/** Clears stale runtime state for a node omitted from an authoritative server list while retaining its TOFU pin. */
export function resetRevokedNodeEntry(
	entry: NodeEntry,
	callbacks: {
		drop: (entry: NodeEntry, code?: string) => void;
		clearPendingSpawns: (entry: NodeEntry) => void;
		clearStreamNode: () => void;
	},
): void {
	if (
		!entry.channel &&
		entry.link.kind === "idle" &&
		entry.rawTerminals.length === 0 &&
		entry.rawAgents.length === 0 &&
		!entry.rawCheckouts
	) {
		return;
	}
	callbacks.drop(entry, "closed");
	entry.link = { kind: "idle" };
	entry.rawTerminals = [];
	entry.terminals = [];
	entry.rawAgents = [];
	entry.agents = [];
	entry.agentsTruncated = undefined;
	entry.agentMutationMeta = new Map();
	entry.ledger.clear();
	entry.agentThreads = new Map();
	entry.threadLru.clear();
	entry.activeAgentAttachments.clear();
	callbacks.clearPendingSpawns(entry);
	entry.cachedCapabilities = undefined;
	callbacks.clearStreamNode();
	entry.rawCheckouts = undefined;
	entry.checkouts = undefined;
	entry.checkoutsTruncated = undefined;
	entry.bots = undefined;
	entry.botRuns = new Map();
	entry.botNeeds = new Map();
	entry.pairRequests = [];
	entry.justPairedAt = undefined;
	entry.error = undefined;
	entry.errorRequestId = undefined;
	entry.cachedView = undefined;
}

function cloudPresenceEqual(a: CloudNodePresence | undefined, b: CloudNodePresence | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.cloudAgentCapability !== b.cloudAgentCapability || a.cloudAgentV1 !== b.cloudAgentV1) return false;
	if (a.capabilities === b.capabilities) return true;
	if (!a.capabilities || !b.capabilities || a.capabilities.length !== b.capabilities.length) return false;
	for (let i = 0; i < a.capabilities.length; i++) {
		if (a.capabilities[i] !== b.capabilities[i]) return false;
	}
	return true;
}

function nodeInfoEqual(a: NodeInfo, b: NodeInfo): boolean {
	return (
		a === b ||
		(a.id === b.id &&
			a.name === b.name &&
			a.online === b.online &&
			a.host === b.host &&
			a.connectedAt === b.connectedAt &&
			a.lastSeenAt === b.lastSeenAt &&
			a.documentAccess === b.documentAccess)
	);
}

export function buildNodesSnapshot(params: {
	socket: NodeSocket | undefined;
	status: NodesSnapshot["status"];
	failure: string | undefined;
	fatalClose: SocketCloseInfo | undefined;
	identity: Identity | undefined;
	identitySpki?: string | undefined;
	entries: ReadonlyMap<string, NodeEntry>;
	getEntry: (node: string) => NodeEntry;
	getCapabilities: (node: string) => ReadonlySet<string>;
	learnedCommands: LearnedSlashCommandsStore;
}): NodesSnapshot {
	const { socket, status, failure, fatalClose, identity, identitySpki, entries, getEntry, getCapabilities, learnedCommands } = params;
	const authoritative = socket?.status === "open" && socket.nodesReceived;
	// RFC-010 invariant: `"__cloud__"` is never a physical `NodeView`.
	const online = new Map((socket?.nodes ?? []).filter((info) => info.id !== CLOUD_NODE_ID).map((info) => [info.id, info]));
	// Before the server's authoritative node list arrives (connecting/offline), keep pinned nodes
	// visible as offline placeholders; once the server sends its full enrolled list (which includes
	// both online and offline nodes), never resurrect revoked nodes as ghost entries in the sidebar.
	if (!authoritative) {
		for (const [id, entry] of entries) {
			if (id !== CLOUD_NODE_ID && !online.has(id) && entry.pin) online.set(id, { id, name: entry.pin.name, online: false });
		}
	}
	const spki = identity ? (identitySpki ?? toBase64Url(identity.spki)) : undefined;
	const pins: PinnedNode[] = [];
	for (const entry of entries.values()) {
		if (entry.pin) pins.push(entry.pin);
	}
	return {
		nodesListed: authoritative === true,
		status,
		...(failure ? { failure } : {}),
		...(fatalClose ? { fatalClose } : {}),
		...(identity && spki ? { fingerprint: identity.fingerprint, spki } : {}),
		...(pins.length > 0 ? { pins } : {}),
		nodes: [...online.values()].map((info) => {
			const entry = getEntry(info.id);
			const learned = learnedCommands.forNode(info.id);
			const listed = entry.link.kind === "ready" && entry.listedBy !== undefined && entry.listedBy === entry.channel;
			const agentsListed = entry.link.kind === "ready" && entry.agentsListedBy !== undefined && entry.agentsListedBy === entry.channel;
			const agentsTruncated = agentsListed ? Boolean(entry.agentsTruncated) : false;
			const capabilities = entry.link.kind === "ready" ? getCapabilities(info.id) : undefined;
			const cloudPresence = socket?.cloudPresenceOf(info.id);
			const checkoutsTruncated = entry.checkouts ? Boolean(entry.checkoutsTruncated) : undefined;
			const botRuns = entry.botRuns.size > 0 ? entry.botRuns : undefined;
			const botNeeds = entry.botNeeds.size > 0 ? entry.botNeeds : undefined;
			const pairRequests = entry.pairRequests.length > 0 ? entry.pairRequests : undefined;

			const cached = entry.cachedView;
			if (
				cached &&
				nodeInfoEqual(cached.sourceInfo, info) &&
				cached.view.pin === entry.pin &&
				cached.view.link === entry.link &&
				cached.view.terminals === entry.terminals &&
				cached.listed === listed &&
				cached.view.agents === entry.agents &&
				cached.agentsListed === agentsListed &&
				cached.agentsTruncated === agentsTruncated &&
				cached.view.agentThreads === entry.agentThreads &&
				cached.view.agentMutationMeta === entry.agentMutationMeta &&
				cached.learned === learned &&
				cached.view.checkouts === entry.checkouts &&
				cached.view.checkoutsTruncated === checkoutsTruncated &&
				cached.view.error === entry.error &&
				cached.view.errorRequestId === entry.errorRequestId &&
				cached.view.epoch === entry.epoch &&
				cached.capabilities === capabilities &&
				cloudPresenceEqual(cached.view.cloudPresence, cloudPresence) &&
				cached.view.bots === entry.bots &&
				cached.view.botRuns === botRuns &&
				cached.view.botNeeds === botNeeds &&
				cached.view.pairRequests === pairRequests &&
				cached.view.justPairedAt === entry.justPairedAt &&
				Boolean(cached.view.legacyEnrolRequested) === Boolean(entry.legacyEnrolRequested)
			) {
				return cached.view;
			}

			const displayName = entry.pin?.nameLocked && entry.pin.name.trim() ? sanitize(entry.pin.name) : sanitize(info.name);
			const cleanInfo =
				cached && nodeInfoEqual(cached.sourceInfo, info) && cached.view.info.name === displayName
					? cached.view.info
					: { ...info, name: displayName, ...(info.host ? { host: sanitize(info.host) } : {}) };

			const view: NodeView = {
				info: cleanInfo,
				...(entry.pin ? { pin: entry.pin } : {}),
				link: entry.link,
				terminals: entry.terminals,
				listed,
				agents: entry.agents,
				agentsListed,
				agentsTruncated,
				agentThreads: entry.agentThreads,
				agentMutationMeta: entry.agentMutationMeta,
				...(learned ? { learnedCommands: learned } : {}),
				...(entry.checkouts ? { checkouts: entry.checkouts, checkoutsTruncated: Boolean(entry.checkoutsTruncated) } : {}),
				...(entry.error ? { error: entry.error } : {}),
				...(entry.errorRequestId ? { errorRequestId: entry.errorRequestId } : {}),
				epoch: entry.epoch,
				...(capabilities ? { capabilities } : {}),
				...(cloudPresence ? { cloudPresence } : {}),
				...(entry.bots ? { bots: entry.bots } : {}),
				...(botRuns ? { botRuns } : {}),
				...(botNeeds ? { botNeeds } : {}),
				...(pairRequests ? { pairRequests } : {}),
				...(entry.justPairedAt !== undefined ? { justPairedAt: entry.justPairedAt } : {}),
				...(entry.legacyEnrolRequested ? { legacyEnrolRequested: true } : {}),
			};
			entry.cachedView = { sourceInfo: info, view, learned, capabilities, listed, agentsListed, agentsTruncated };
			return view;
		}),
	};
}
