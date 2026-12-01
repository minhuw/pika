import { useCallback, useEffect, useRef, useState } from "react";

/** Copies `text`; `navigator.clipboard` needs a secure context, which a pika on plain http to a LAN address is not. */
export async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		const area = document.createElement("textarea");
		area.value = text;
		area.setAttribute("readonly", "");
		area.style.position = "fixed";
		area.style.opacity = "0";
		document.body.append(area);
		area.select();
		try {
			return document.execCommand("copy");
		} catch {
			return false;
		} finally {
			area.remove();
		}
	}
}

export type CopyStatus = "idle" | "copied" | "failed";

/** Copies text and holds `copied` true for `resetMs`, cleaning up timers on unmount or rapid retries. */
export function useCopyFeedback(resetMs = 1500): {
	status: CopyStatus;
	copied: boolean;
	failed: boolean;
	copy: (text: string) => Promise<boolean>;
	reset: () => void;
} {
	const [status, setStatus] = useState<CopyStatus>("idle");
	const timerRef = useRef<number | undefined>(undefined);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
		};
	}, []);

	const reset = useCallback(() => {
		if (timerRef.current !== undefined) {
			window.clearTimeout(timerRef.current);
			timerRef.current = undefined;
		}
		setStatus("idle");
	}, []);

	const copy = useCallback(
		async (text: string): Promise<boolean> => {
			if (timerRef.current !== undefined) {
				window.clearTimeout(timerRef.current);
				timerRef.current = undefined;
			}
			const ok = await copyText(text).catch(() => false);
			if (!mountedRef.current) return ok;
			setStatus(ok ? "copied" : "failed");
			if (ok) {
				timerRef.current = window.setTimeout(() => {
					timerRef.current = undefined;
					setStatus("idle");
				}, resetMs);
			}
			return ok;
		},
		[resetMs],
	);

	return { status, copied: status === "copied", failed: status === "failed", copy, reset };
}
