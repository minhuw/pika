import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { PikaLogo } from "./icons";
import { BUTTON, Callout, cx } from "./ui";
import { desktopConfigChanged, useDesktop, type DesktopConfig, type PikaDesktopBridge } from "../lib/desktop";

function initialServerUrl(config?: DesktopConfig): string {
	if (!config?.origin) return "";
	const origin = config.origin.replace(/\/+$/, "");
	return config.basePath && config.basePath !== "/" ? `${origin}${config.basePath}` : origin;
}

export function DesktopPairing({
	bridge,
	config,
	onPaired,
}: {
	bridge: PikaDesktopBridge;
	config: DesktopConfig;
	onPaired?: (next: DesktopConfig) => void;
}) {
	const desktop = useDesktop();
	const queryClient = useQueryClient();
	const [serverUrl, setServerUrl] = useState(() => initialServerUrl(config));
	const [pairing, setPairing] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const mountedRef = useRef(true);
	const submitSeqRef = useRef(0);
	const cancelledSeqRef = useRef(0);
	const propConfig = desktop.config ?? config;
	const prevPropConfigRef = useRef(propConfig);
	const latestConfigRef = useRef<DesktopConfig>(propConfig);
	if (desktopConfigChanged(prevPropConfigRef.current, propConfig)) {
		prevPropConfigRef.current = propConfig;
		latestConfigRef.current = propConfig;
	}

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		return bridge.onConfigChange((next) => {
			latestConfigRef.current = next;
		});
	}, [bridge]);

	useEffect(() => {
		const nextUrl = initialServerUrl(config);
		if (nextUrl && !pairing) setServerUrl((current) => current || nextUrl);
	}, [config.origin, config.basePath, pairing]);

	const warning = config.storageWarning || (config.persistenceRefused ? "OS encrypted credential storage is unavailable. Your sign-in will stay in memory for this session only." : undefined);

	const isActive = (seq: number) =>
		mountedRef.current && submitSeqRef.current === seq && cancelledSeqRef.current < seq;

	const transitionConfig = (next: DesktopConfig) => {
		if (desktopConfigChanged(latestConfigRef.current, next)) {
			// Clear cached queries *before* transitioning config (prior to AuthGate mounting),
			// never after onConfigChange has already mounted AuthGate and started fetching.
			queryClient.removeQueries();
			latestConfigRef.current = next;
			desktop.setConfig(next);
		} else {
			latestConfigRef.current = next;
		}
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const trimmed = serverUrl.trim();
		if (!trimmed) {
			setError("Enter your pika server URL.");
			return;
		}
		const seq = ++submitSeqRef.current;
		setError(null);
		setPairing(true);
		try {
			const configured = await bridge.setServerUrl(trimmed);
			if (!isActive(seq)) return;
			if (!configured.ok) {
				if (latestConfigRef.current.paired) return;
				setError(configured.error ?? "Invalid server URL.");
				setPairing(false);
				return;
			}
			if (
				latestConfigRef.current.paired &&
				(!configured.config?.paired || desktopConfigChanged(latestConfigRef.current, configured.config))
			) {
				return;
			}
			if (configured.config) {
				transitionConfig(configured.config);
				if (configured.config.paired) {
					onPaired?.(configured.config);
					return;
				}
			}
			const result = await bridge.startPairing(trimmed);
			if (!isActive(seq)) return;
			if (!result.ok) {
				if (latestConfigRef.current.paired) return;
				setError(result.error ?? "Pairing failed.");
				setPairing(false);
				return;
			}
			if (
				latestConfigRef.current.paired &&
				(!result.config?.paired || desktopConfigChanged(latestConfigRef.current, result.config))
			) {
				return;
			}
			if (result.config) {
				transitionConfig(result.config);
				onPaired?.(result.config);
			} else if (!latestConfigRef.current.paired) {
				queryClient.removeQueries();
			}
		} catch (cause) {
			if (!isActive(seq)) return;
			if (latestConfigRef.current.paired) return;
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (isActive(seq)) {
				setPairing(false);
			}
		}
	};

	const cancel = async () => {
		cancelledSeqRef.current = submitSeqRef.current;
		try {
			await bridge.cancelPairing();
		} finally {
			if (mountedRef.current && cancelledSeqRef.current >= submitSeqRef.current) {
				setPairing(false);
			}
		}
	};

	return (
		<main className="flex min-h-full flex-col items-center justify-center bg-sidebar px-6 py-12 text-ink" data-desktop-pairing="">
			<form
				onSubmit={(event) => void submit(event)}
				className="w-full max-w-[400px] rounded-lg border border-line-strong bg-raised px-6 py-6 shadow-float"
				aria-label="Connect to pika"
			>
				<div className="flex flex-col items-center text-center">
					<div className="flex items-center gap-2.5">
						<PikaLogo size={32} className="shrink-0" />
						<span className="font-brand text-[21px] font-semibold tracking-[-0.015em] text-ink" aria-hidden="true">
							pika
						</span>
					</div>
					<h1 className="mt-4 text-[18px] leading-snug font-semibold tracking-[-0.015em]">Connect to pika</h1>
					<p className="mt-1 text-[13px] text-muted">Pair this desktop app with your pika server using your browser.</p>
				</div>

				{warning && (
					<div className="mt-4" data-storage-warning="">
						<Callout tone="yellow" title="Ephemeral session storage">
							{warning}
						</Callout>
					</div>
				)}

				<label className="mt-5 block text-[13px] font-medium text-ink" htmlFor="pika-server-url">
					Server URL
				</label>
				<input
					id="pika-server-url"
					type="url"
					placeholder="https://pika.example.com"
					value={serverUrl}
					disabled={pairing}
					onChange={(event) => setServerUrl(event.target.value)}
					className="mt-1.5 h-9 w-full rounded-[5px] border border-line-strong bg-page px-3 text-[13.5px] text-ink transition-colors duration-150 outline-none focus:border-accent disabled:opacity-60"
				/>

				{error && (
					<div role="alert" className="mt-2 text-[13px] text-red">
						{error}
					</div>
				)}

				<div className="mt-4 flex gap-2">
					<button type="submit" disabled={pairing || serverUrl.trim() === ""} className={cx(BUTTON.primary, "h-9 flex-1 justify-center")}>
						{pairing ? "Waiting for browser…" : "Sign in with browser"}
					</button>
					{pairing && (
						<button type="button" onClick={() => void cancel()} className={cx(BUTTON.secondary, "h-9 px-3")}>
							Cancel
						</button>
					)}
				</div>
			</form>
		</main>
	);
}
