import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "../components/icons";
import { Callout, cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { useCopyFeedback } from "../lib/clipboard";
import type { NodesClient, NodeView } from "./client";
import type { ParsedPairLink } from "./contract";
import {
	currentBrowserLabel,
	formatMonoCountdown,
	isMobileBrowserLabel,
	normalizeMachineName,
	useSafeConfirmAction,
} from "./pair";

export function PairCommandBox({ command = "pika-node pair", dataAttr = "data-pair-command" }: { command?: string; dataAttr?: string }) {
	const { copied, copy } = useCopyFeedback();
	return (
		<div
			className="flex items-stretch overflow-hidden rounded-sm border border-line bg-code"
			{...{ [dataAttr]: command }}
		>
			<code className="min-w-0 flex-1 overflow-x-auto px-3 py-2 font-mono text-ui whitespace-nowrap text-ink select-all">
				{command}
			</code>
			<button
				type="button"
				onClick={() => void copy(command)}
				className="inline-flex shrink-0 items-center gap-1.5 border-l border-line bg-raised px-3 text-ui font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph max-sm:min-h-11"
				data-copy-pair-command=""
			>
				<Icon name={copied ? "check" : "copy"} size={14} />
				<span>{copied ? "Copied" : "Copy"}</span>
			</button>
		</div>
	);
}

export interface PairErrorViewProps {
	code: string;
	machineName: string;
	onBack: () => void;
	onPairWithFingerprint?: () => void;
}

/** Error states for cancelled/expired/used/conflict/wrong-machine/denied/transport pair endings (matches shots 11–13). */
export function PairErrorView({ code, machineName, onBack, onPairWithFingerprint }: PairErrorViewProps) {
	const headingRef = useRef<HTMLHeadingElement | null>(null);
	useEffect(() => {
		headingRef.current?.focus();
	}, [code]);

	const legacyFallback = onPairWithFingerprint ? (
		<p className="mt-6 text-meta text-muted">
			Using an older pika-node?{" "}
			<button
				type="button"
				onClick={onPairWithFingerprint}
				className="font-medium text-blue hover:underline max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
				data-pair-node=""
			>
				Pair with fingerprint instead
			</button>
		</p>
	) : null;

	if (code === "pair_cancelled") {
		return (
			<div data-pair-cancelled="">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Connection cancelled
				</h1>
				<p className="mt-2 text-ui text-muted">
					You cancelled connecting this browser to {machineName}, so nothing was connected.
				</p>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-ask-new="">
						Ask for a new link
					</Button>
				</div>
				{legacyFallback}
			</div>
		);
	}

	if (code === "pair_token_conflict") {
		return (
			<div data-pair-error="pair_token_conflict">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					This invite was cancelled
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="shield">
						<p className="text-ui text-red">
							Two browsers tried to use the same invite, so neither was allowed. Make a fresh invite before trying again.
						</p>
					</Callout>
				</div>
				<p className="mt-4 text-ui text-muted">
					If you did not open the link twice yourself, someone else may have seen it. Start a new invite from an allowed browser, or run on{" "}
					{machineName}:
				</p>
				<div className="mt-3">
					<PairCommandBox />
				</div>
			</div>
		);
	}

	if (code === "node_key_mismatch") {
		return (
			<div data-pair-error="node_key_mismatch">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Could not verify {machineName}
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="alert">
						<p className="text-ui text-red">
							{machineName} answered with a different key than your link expects, so this browser stopped and sent nothing.
						</p>
					</Callout>
				</div>
				<p className="mt-4 text-ui text-muted">
					Make sure you ran <code className="code-chip">pika-node pair</code> on {machineName} (not another machine or an old copy of its
					data), then try a fresh link.
				</p>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	if (code === "node_key_changed") {
		return (
			<div data-pair-error="node_key_changed">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					{machineName}&apos;s key changed
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="shield">
						<p className="text-ui text-red">
							{machineName} answered with a different key than the one this browser pinned, so the channel closed before anything was sent.
						</p>
					</Callout>
				</div>
				<p className="mt-4 text-ui text-muted">
					If you reinstalled pika-node on {machineName}, forget its old pin first and then pair again.
				</p>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	if (code === "pair_denied") {
		return (
			<div data-pair-error="pair_denied">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Invite closed or request denied
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="shield">
						<p className="text-ui text-red">
							The invite was closed or denied on your other device, so you need a new link to connect to {machineName}.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-ask-new="">
						Ask for a new link
					</Button>
				</div>
				{legacyFallback}
			</div>
		);
	}

	if (code === "pair_token_used") {
		return (
			<div data-pair-error="pair_token_used">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					This link was already used
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="clock">
						<p className="text-ui text-red">
							This pair link was already used, so nothing was connected to {machineName}.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-ask-new="">
						Ask for a new link
					</Button>
				</div>
				{legacyFallback}
			</div>
		);
	}

	if (code === "pair_token_expired") {
		return (
			<div data-pair-error="pair_token_expired">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					This link expired
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="clock">
						<p className="text-ui text-red">
							Pair links work once and expire after 5 minutes, so nothing was connected to {machineName}.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-ask-new="">
						Ask for a new link
					</Button>
				</div>
				{legacyFallback}
			</div>
		);
	}

	if (code === "node_offline" || code === "unknown_node") {
		return (
			<div data-pair-error={code}>
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					{machineName} is offline
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="alert">
						<p className="text-ui text-red">
							Could not reach {machineName}. Check that <code className="code-chip">pika-node</code> is running there, then try again.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	if (code === "too_many_channels") {
		return (
			<div data-pair-error="too_many_channels">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Too many open connections
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="alert">
						<p className="text-ui text-red">
							{machineName} has reached its connection limit. Close another tab or try again in a moment.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	if (code === "handshake_timeout") {
		return (
			<div data-pair-error="handshake_timeout">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Connection timed out
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="clock">
						<p className="text-ui text-red">
							{machineName} did not answer in time. Check that <code className="code-chip">pika-node</code> is online, then try a fresh
							link.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	if (code === "handshake_failed" || code === "decrypt_failed" || code === "protocol_error" || code === "replay") {
		return (
			<div data-pair-error={code}>
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Secure handshake failed
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="shield">
						<p className="text-ui text-red">
							Could not complete the end-to-end handshake with {machineName}. Nothing was connected.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	if (code === "unsupported_version") {
		return (
			<div data-pair-error="unsupported_version">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Update required
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="alert">
						<p className="text-ui text-red">
							{machineName} is running an incompatible version of <code className="code-chip">pika-node</code>. Update it and try again.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	if (code === "client_removed") {
		return (
			<div data-pair-error="client_removed">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					This browser was removed
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="shield">
						<p className="text-ui text-red">
							This browser was removed from {machineName}. Make a fresh link before connecting again.
						</p>
					</Callout>
				</div>
				<div className="mt-3">
					<PairCommandBox />
				</div>
			</div>
		);
	}

	if (code === "client_not_allowed") {
		return (
			<div data-pair-error="client_not_allowed">
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Browser not allowed
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="shield">
						<p className="text-ui text-red">
							{machineName} did not allow this browser. Make a fresh link on {machineName} and try again.
						</p>
					</Callout>
				</div>
				<div className="mt-3">
					<PairCommandBox />
				</div>
			</div>
		);
	}

	if (code === "closed" || code === "disconnected" || code === "client_gone" || code === "fatal") {
		return (
			<div data-pair-error={code}>
				<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
					Connection interrupted
				</h1>
				<div className="mt-4">
					<Callout tone="red" icon="alert">
						<p className="text-ui text-red">
							The connection to {machineName} dropped before pairing finished. Nothing was connected.
						</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onBack} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
						Back to {machineName}
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div data-pair-error={code}>
			<h1 ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
				This link is no longer valid
			</h1>
			<div className="mt-4">
				<Callout tone="red" icon="alert">
					<p className="text-ui text-red">This link is no longer valid. Run the command again.</p>
				</Callout>
			</div>
			<p className="mt-4 text-ui text-muted">
				Run this command on {machineName} to make a new link, or start a new QR invite from a browser that is already connected.
			</p>
			<div className="mt-3">
				<PairCommandBox />
			</div>
		</div>
	);
}

export interface PairFlowProps {
	client: NodesClient;
	parsed: ParsedPairLink;
	view?: NodeView;
	onCancel: () => void;
	onConnected?: () => void;
}

/**
 * Interactive pair-v2 confirmation, 4-digit SAS wait, and error flow.
 * Shared between `/pair/:nodeId` and the inline `Paste link` flow in `NodeGate`.
 */
export function PairFlow({ client, parsed, view, onCancel, onConnected }: PairFlowProps) {
	const [submitted, setSubmitted] = useState(false);
	const [cancelled, setCancelled] = useState(false);
	const [terminalError, setTerminalError] = useState<string | null>(null);
	const [monoNow, setMonoNow] = useState(() => performance.now());
	const cancelRef = useRef<HTMLButtonElement | null>(null);
	const stageHeadingRef = useRef<HTMLHeadingElement | null>(null);
	const submittedRef = useRef(false);
	const connectedRef = useRef(false);
	const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);

	const machineName = view?.info.name ?? parsed.nodeId;
	const host = view?.info.host;
	const link = view?.link;
	const browserLabel = currentBrowserLabel();
	const mobileBrowser = isMobileBrowserLabel(browserLabel);

	const awaitingMono = link?.kind === "awaiting_approval" ? link.expiresMono : undefined;

	useEffect(() => {
		if (awaitingMono === undefined) return;
		setMonoNow(performance.now());
		const timer = setInterval(() => setMonoNow(performance.now()), 1_000);
		const remaining = Math.max(0, awaitingMono - performance.now());
		const exactEnd = setTimeout(() => setMonoNow(performance.now()), remaining + 20);
		return () => {
			clearInterval(timer);
			clearTimeout(exactEnd);
		};
	}, [awaitingMono]);

	// Cancel any queued or in-flight pair connection if the user leaves the page before it finishes.
	useEffect(() => {
		return () => {
			if (!submittedRef.current || connectedRef.current) return;
			// The Workspace takes this view away in the very commit that shows the machine as ready, before the effect below has noted it.
			const node = client.getSnapshot().nodes.find((item) => item.info.id === parsed.nodeId);
			if (node?.link.kind === "ready") return;
			client.cancelPairConnect(parsed.nodeId);
		};
	}, [client, parsed.nodeId]);

	// Never auto-focus Connect; place initial focus on Cancel.
	useEffect(() => {
		if (!submitted && !cancelled) {
			cancelRef.current?.focus();
		}
	}, [submitted, cancelled]);

	// Move focus to the stage heading when transitioning into connecting or waiting so focus never drops to body.
	const waitingForSocket = !view && snapshot.status !== "fatal" && !(snapshot.status === "open" && snapshot.nodesListed);
	const submittedStage = submitted
		? link?.kind === "awaiting_approval"
			? `waiting:${link.pid}`
			: link?.kind === "opening" || link?.kind === "handshaking" || waitingForSocket
				? "connecting"
				: "other"
		: "idle";

	useEffect(() => {
		if (submittedStage === "connecting" || submittedStage.startsWith("waiting:")) {
			stageHeadingRef.current?.focus();
		}
	}, [submittedStage]);

	// Latch terminal error codes once submitted so background retries never bounce back to the Connect screen.
	useEffect(() => {
		if (!submitted) return;
		if (link?.kind === "ready") {
			connectedRef.current = true;
			setTerminalError(null);
			onConnected?.();
			return;
		}
		if (link?.kind === "closed") {
			setTerminalError((prev) => prev ?? link.code);
		} else if (link?.kind === "refused") {
			setTerminalError((prev) => prev ?? link.code);
		} else if (link?.kind === "enrol") {
			setTerminalError((prev) => prev ?? "client_not_allowed");
		} else if (!view && snapshot.status === "fatal") {
			setTerminalError((prev) => prev ?? "fatal");
		} else if (!view && snapshot.status === "open" && snapshot.nodesListed) {
			setTerminalError((prev) => prev ?? "node_offline");
		}
	}, [submitted, link, view, snapshot.status, snapshot.nodesListed, onConnected]);

	const nodeOffline = Boolean(view && !view.info.online);

	const handleConnect = () => {
		if (submitted || nodeOffline) return;
		submittedRef.current = true;
		connectedRef.current = false;
		setTerminalError(null);
		setSubmitted(true);
		// Pass `view?.info.name` only when known (never lock the machine's UUID/id as its display name).
		client.connectWithPairLink(parsed, view?.info.name);
	};

	const isPopup = typeof window !== "undefined" && Boolean(window.opener);
	const connectGuard = useSafeConfirmAction(handleConnect, submitted || nodeOffline, {
		cooldownMs: isPopup ? 500 : 0,
	});

	const handleCancel = () => {
		if (submitted || view?.link.kind !== "ready") {
			submittedRef.current = false;
			client.cancelPairConnect(parsed.nodeId);
			setSubmitted(false);
			setTerminalError(null);
		}
		setCancelled(true);
	};

	const handleAskNewLink = () => {
		if (view?.link.kind !== "ready") {
			submittedRef.current = false;
			client.cancelPairConnect(parsed.nodeId);
		}
		onCancel();
	};

	const handlePairWithFingerprint = () => {
		submittedRef.current = false;
		client.pair(parsed.nodeId);
		onCancel();
	};

	if (!submitted && view?.link.kind === "ready") {
		return (
			<div data-pair-already-connected="">
				<h1 className="text-[18px] font-semibold text-ink">Already connected to {machineName}</h1>
				<p className="mt-2 text-ui text-muted">
					This browser is already connected end-to-end to {machineName}.
				</p>
				<div className="mt-5 flex items-center gap-2 max-sm:flex-col max-sm:items-stretch">
					<Button
						type="button"
						onClick={() => (onConnected ?? onCancel)()}
						className="max-sm:h-11 max-sm:w-full"
						data-pair-open-workspace=""
					>
						Open {machineName}
					</Button>
					<Button type="button" variant="outline" onClick={onCancel} className="max-sm:h-11 max-sm:w-full">
						Cancel
					</Button>
				</div>
			</div>
		);
	}

	if (cancelled) {
		return (
			<PairErrorView
				code="pair_cancelled"
				machineName={machineName}
				onBack={handleAskNewLink}
				onPairWithFingerprint={handlePairWithFingerprint}
			/>
		);
	}

	if (submitted) {
		if (link?.kind === "ready") {
			return (
				<div data-pair-connected="">
					<h1 ref={stageHeadingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
						Connected to {machineName}
					</h1>
				</div>
			);
		}

		if (link?.kind === "awaiting_approval") {
			const requestEnded = monoNow >= link.expiresMono;
			if (requestEnded) {
				return (
					<div data-pair-ended={link.pid}>
						<h1 ref={stageHeadingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
							This request has ended.
						</h1>
						<div className="mt-4">
							<Callout tone="red" icon="clock">
								<p className="text-ui text-red">This request has ended. Make a fresh invite before trying again.</p>
							</Callout>
						</div>
						<div className="mt-5">
							<Button type="button" variant="outline" onClick={handleCancel} className="max-sm:h-11 max-sm:w-full" data-pair-back="">
								Back to {machineName}
							</Button>
						</div>
					</div>
				);
			}
			return (
				<div data-pair-waiting={link.pid}>
					<div className="inline-flex items-center gap-1.5 rounded-full bg-yellow-soft px-2.5 py-1 text-meta font-medium text-yellow">
						<span className="size-1.5 rounded-full bg-yellow-glyph" aria-hidden="true" />
						<span>Waiting for approval</span>
					</div>
					<h1 ref={stageHeadingRef} tabIndex={-1} className="mt-3 text-[18px] font-semibold text-ink outline-none">
						Allow on your other browser
					</h1>
					<p className="mt-2 text-ui text-muted">
						Check that this 4-digit code matches what appears on your other device before pressing Allow.
					</p>

					<div className="mt-5 rounded-md bg-soft px-6 py-5 text-center">
						<div className="text-meta text-muted">Check code</div>
						<div className="mt-1.5 font-mono text-[24px] font-semibold text-ink tnum" data-pair-check-code={link.checkCode}>
							{link.checkCode}
						</div>
					</div>

					<div className="mt-4 flex items-center justify-center gap-1.5 text-meta text-muted tnum">
						<Icon name="clock" size={14} />
						<span>Expires in {formatMonoCountdown(link.expiresMono, monoNow)}</span>
					</div>

					<div className="mt-5 flex justify-center max-sm:block">
						<Button type="button" variant="outline" onClick={handleCancel} className="max-sm:h-11 max-sm:w-full" data-pair-cancel="">
							Cancel
						</Button>
					</div>
				</div>
			);
		}

		const errorCode =
			terminalError ??
			(link?.kind === "closed"
				? link.code
				: link?.kind === "refused"
					? link.code
					: link?.kind === "enrol"
						? "client_not_allowed"
						: !view && snapshot.status === "fatal"
							? "fatal"
							: !view && snapshot.status === "open" && snapshot.nodesListed
								? "node_offline"
								: undefined);
		if (errorCode) {
			return (
				<PairErrorView
					code={errorCode}
					machineName={machineName}
					onBack={handleAskNewLink}
					onPairWithFingerprint={handlePairWithFingerprint}
				/>
			);
		}

		if (link?.kind === "opening" || link?.kind === "handshaking" || waitingForSocket) {
			return (
				<div data-pair-connecting="">
					<h1 ref={stageHeadingRef} tabIndex={-1} className="text-[18px] font-semibold text-ink outline-none">
						Connecting to {machineName}…
					</h1>
					<p className="mt-2 text-ui text-muted" role="status">
						Verifying {machineName}&apos;s key and completing the end-to-end handshake.
					</p>
					<div className="mt-5">
						<Button type="button" variant="outline" onClick={handleCancel} className="max-sm:h-11 max-sm:w-full" data-pair-cancel="">
							Cancel
						</Button>
					</div>
				</div>
			);
		}

		return <PairErrorView code="disconnected" machineName={machineName} onBack={handleCancel} />;
	}

	const isNewMachine = !view?.pin;
	const normalizedName = normalizeMachineName(machineName);
	const sameNameClashId = (() => {
		if (!isNewMachine || !normalizedName) return undefined;
		for (const n of snapshot.nodes) {
			if (n.info.id === parsed.nodeId || !n.pin) continue;
			if (
				normalizeMachineName(n.pin.name) === normalizedName ||
				normalizeMachineName(n.info.name) === normalizedName
			) {
				return n.info.id;
			}
		}
		for (const pin of snapshot.pins ?? []) {
			if (pin.node === parsed.nodeId) continue;
			if (normalizeMachineName(pin.name) === normalizedName) {
				return pin.node;
			}
		}
		return undefined;
	})();
	const shortFingerprint = parsed.nodeFingerprintHex.slice(0, 12).match(/.{1,4}/g)?.join(" ") ?? parsed.nodeFingerprintHex.slice(0, 12);
	const isQrInvite = parsed.modeHint === "confirm_on_approver";

	return (
		<div data-pair-confirm={parsed.nodeId}>
			<h1 className="text-[18px] font-semibold text-ink">Connect this browser to {machineName}?</h1>
			<p className="mt-2 text-ui text-muted">
				{isQrInvite
					? `Once approved on your other browser, this browser can run terminals, start agents, and read files on ${machineName}. You can remove it at any time in Settings.`
					: `Once connected, this browser can run terminals, start agents, and read files on ${machineName}. You can remove it at any time in Settings.`}
			</p>

			{sameNameClashId && (
				<div className="mt-4" data-pair-name-clash={sameNameClashId}>
					<Callout tone="yellow" icon="alert">
						<p className="text-ui text-yellow">
							Another machine you already connected is also called {machineName}. Check that this link came from the right machine before connecting.
						</p>
					</Callout>
				</div>
			)}

			<dl className="mt-5 divide-y divide-line border-y border-line text-ui">
				<div className="flex items-center justify-between gap-4 py-2.5">
					<dt className="shrink-0 text-muted">Machine</dt>
					<dd className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-right">
						<Icon name="server" size={14} className="shrink-0 text-muted" />
						<span className="truncate font-medium text-ink">{machineName}</span>
						{isNewMachine && (
							<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta font-medium text-muted" data-pair-new-machine="">
								New machine
							</span>
						)}
						{host && <span className="truncate font-mono text-meta text-muted max-sm:hidden">{host}</span>}
					</dd>
				</div>
				<div className="flex items-center justify-between gap-4 py-2.5">
					<dt className="shrink-0 text-muted">This browser</dt>
					<dd className="flex min-w-0 items-center gap-1.5 text-right">
						<Icon name={mobileBrowser ? "tablet" : "laptop"} size={14} className="shrink-0 text-muted" />
						<span className="truncate font-medium text-ink">{browserLabel}</span>
					</dd>
				</div>
				<div className="flex items-center justify-between gap-4 py-2.5">
					<dt className="shrink-0 text-muted">{isQrInvite ? "Invite lifetime" : "Link lifetime"}</dt>
					<dd className="text-right text-muted">Up to 5 minutes</dd>
				</div>
			</dl>

			<details className="mt-3 text-meta text-muted" data-pair-details="">
				<summary className="cursor-pointer select-none font-medium text-muted hover:text-ink max-sm:flex max-sm:min-h-11 max-sm:items-center">Details</summary>
				<div className="mt-2 flex items-center justify-between gap-4 rounded-xs bg-soft px-3 py-2">
					<span>Key</span>
					<code className="font-mono text-ink" data-pair-short-fp={shortFingerprint}>
						{shortFingerprint}
					</code>
				</div>
			</details>

			{nodeOffline && (
				<div className="mt-4">
					<Callout tone="yellow">
						<p className="text-ui text-yellow">
							{machineName} is currently offline. Wait for pika-node to reconnect before pressing Connect.
						</p>
					</Callout>
				</div>
			)}

			<div className={cn("mt-5 flex items-center gap-2 max-sm:flex-col max-sm:items-stretch")}>
				<Button
					ref={cancelRef}
					type="button"
					variant="outline"
					onClick={handleCancel}
					className="max-sm:h-11 max-sm:w-full"
					data-pair-cancel=""
				>
					Cancel
				</Button>
				<Button
					type="button"
					{...(sameNameClashId ? { variant: "outline" as const } : {})}
					disabled={nodeOffline}
					onClick={connectGuard.onClick}
					className="max-sm:h-11 max-sm:w-full"
					data-pair-connect=""
				>
					Connect
				</Button>
			</div>
		</div>
	);
}
