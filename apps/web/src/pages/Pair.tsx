import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { PikaLogo } from "../components/icons";
import { Callout } from "../components/ui";
import { Button } from "../components/ui/button";
import type { NodesSnapshot } from "../nodes/client";
import { parsePairLink, type ParsedPairLink } from "../nodes/contract";
import {
	clearMemoryPendingPair,
	clearPendingPair,
	isPairErrorCode,
	peekMemoryPendingPair,
	peekPendingPair,
} from "../nodes/pair";
import { PairCommandBox, PairFlow } from "../nodes/PairFlow";
import { useWorkspaceRuntime } from "../nodes/runtime";

const EMPTY_SNAPSHOT: NodesSnapshot = { status: "loading", nodes: [] };
const noop = () => () => {};

/**
 * `/pair/:nodeId` route: reads the one-time `#<pid>.<S>.<nodeFpB64>` secret from `location.hash`
 * (or stashed `sessionStorage` after login), immediately scrubs it from the address bar via
 * `history.replaceState`, and waits for an explicit human `Connect` click before opening a channel.
 */
function readIncomingPairLink(nodeId: string, locationHash: string): ParsedPairLink | undefined {
	const memLink = peekMemoryPendingPair(nodeId);
	if (memLink) return memLink;
	const liveHash = locationHash || (typeof window !== "undefined" ? window.location.hash : "");
	const rawFragment = liveHash && liveHash !== "#" ? liveHash : peekPendingPair(nodeId);
	if (!rawFragment) return undefined;
	return parsePairLink(rawFragment, nodeId || undefined);
}

export function PairPage() {
	const { nodeId = "" } = useParams();
	const location = useLocation();
	const navigate = useNavigate();
	const runtime = useWorkspaceRuntime();

	const [parsed, setParsed] = useState<ParsedPairLink | undefined>(() =>
		readIncomingPairLink(nodeId, location.hash),
	);
	const parsedRef = useRef(parsed);
	parsedRef.current = parsed;

	// Replace the active link whenever a second pair link arrives in the same tab (route navigation or hashchange),
	// and immediately scrub `#fragment`, `history.state`, `sessionStorage`, and memory handoff.
	useEffect(() => {
		const adoptIncoming = (incomingHash: string) => {
			const next = readIncomingPairLink(nodeId, incomingHash);
			const prev = parsedRef.current;
			if (next && (!prev || prev.nodeId !== next.nodeId || prev.pid !== next.pid || prev.secret !== next.secret)) {
				if (prev) {
					const prevView = runtime.client?.getSnapshot().nodes.find((n) => n.info.id === prev.nodeId);
					// Never cut a live connected channel when another link is opened in this tab.
					if (prevView && prevView.link.kind !== "ready") {
						runtime.client?.cancelPairConnect(prev.nodeId);
					}
				}
				parsedRef.current = next;
				setParsed(next);
			}
			clearPendingPair();
			clearMemoryPendingPair();
			if (typeof window !== "undefined" && (window.location.hash || incomingHash || window.history.state !== null)) {
				window.history.replaceState(null, "", window.location.pathname + window.location.search);
			}
		};

		adoptIncoming(location.hash);

		if (typeof window === "undefined") return;
		const onHashChange = () => adoptIncoming(window.location.hash);
		window.addEventListener("hashchange", onHashChange);
		return () => window.removeEventListener("hashchange", onHashChange);
	}, [location.hash, location.key, location.pathname, location.search, nodeId, runtime]);

	// Open the browser control socket so node metadata (name, host, online) is available.
	// NodesClient never auto-connects channels to unpinned nodes.
	useEffect(() => {
		runtime.ensureClient();
	}, [runtime]);

	const client = runtime.client;
	const snapshot = useSyncExternalStore(
		client?.subscribe ?? noop,
		client?.getSnapshot ?? (() => EMPTY_SNAPSHOT),
	);
	const resolvedNodeId = parsed?.nodeId ?? nodeId;
	const view = snapshot.nodes.find((item) => item.info.id === resolvedNodeId);
	const isLinkError = Boolean(
		view?.link.kind === "closed" &&
			(isPairErrorCode(view.link.code) || view.link.code === "handshake_timeout" || view.link.code === "handshake_failed"),
	);
	const stageLabel = !parsed || isLinkError
		? "Error"
		: view?.link.kind === "awaiting_approval"
			? "Waiting"
			: "Connect";

	const goWorkspace = () => {
		if (resolvedNodeId) navigate(`/workspace/${encodeURIComponent(resolvedNodeId)}`, { replace: true });
		else navigate("/workspace", { replace: true });
	};

	return (
		<div className="flex min-h-full flex-col bg-page text-ink" data-pair-page={resolvedNodeId}>
			<header className="flex h-11 shrink-0 items-center justify-between border-b border-line bg-sidebar px-4">
				<Link to="/workspace" className="inline-flex items-center gap-2 text-ui font-semibold text-ink max-sm:h-11">
					<PikaLogo size={16} />
					<span>Pika</span>
				</Link>
				<span className="text-ui font-medium text-muted">{stageLabel}</span>
			</header>

			<main className="mx-auto w-full max-w-[560px] flex-1 px-6 py-10 max-sm:px-4 max-sm:py-6">
				{!parsed ? (
					<div data-pair-invalid="">
						<h1 className="text-[18px] font-semibold text-ink">This link is incomplete</h1>
						<div className="mt-4">
							<Callout tone="red" icon="alert">
								<p className="text-ui text-red">
									The pairing token is missing or invalid. Nothing was connected.
								</p>
							</Callout>
						</div>
						<p className="mt-4 text-ui text-muted">
							Run this command on your machine to make a fresh link, or start a QR invite from a browser that is already connected.
						</p>
						<div className="mt-3">
							<PairCommandBox />
						</div>
						<div className="mt-5">
							<Button type="button" variant="outline" onClick={goWorkspace} className="max-sm:h-11 max-sm:w-full">
								Back to Workspace
							</Button>
						</div>
					</div>
				) : !client ? (
					<p className="text-ui text-muted" role="status">
						Loading…
					</p>
				) : (
					<PairFlow
						key={`${parsed.nodeId}:${parsed.pid}`}
						client={client}
						parsed={parsed}
						{...(view ? { view } : {})}
						onCancel={goWorkspace}
						onConnected={goWorkspace}
					/>
				)}
			</main>
		</div>
	);
}
