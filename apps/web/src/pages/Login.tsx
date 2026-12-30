import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { useGalleryOpen, useMe } from "../components/AuthGate";
import { PikaLogo } from "../components/icons";
import { ServerVersion } from "../components/Layout";
import { Button } from "../components/ui";
import { ApiError, useApi } from "../lib/api";
import { normalizeBase, withBase } from "../lib/base";
import { formatWait } from "../lib/format";
import { clearMemoryPendingPair, clearPendingPair } from "../nodes/pair";

/** The browser's location; tests replace `replace`. */
export const browserLocation = { replace: (url: string) => window.location.replace(url) };

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PATH_CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/;

/** Only same-app paths are followed after signing in. */
export function safeNext(value: string | null): string {
	if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\") || value.startsWith("/login")) return "/";
	if (CONTROL_CHAR_RE.test(value)) return "/";
	const pathPart = value.split(/[?#]/, 1)[0] ?? "";
	if (PATH_CONTROL_OR_SPACE_RE.test(pathPart)) return "/";
	try {
		const parsed = new URL(value, "https://same-origin.invalid");
		if (parsed.origin !== "https://same-origin.invalid") return "/";
		if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//") || parsed.pathname.startsWith("/\\")) return "/";
		if (parsed.pathname === "/login" || parsed.pathname.startsWith("/login/")) return "/";
	} catch {
		return "/";
	}
	return value;
}

/** Resolves full-page `/auth/client/authorize` target (respecting `base` without double-prefixing), or `null`. */
export function resolveFullPageAuthNext(target: string, base: string): string | null {
	const path = target.split(/[?#]/, 1)[0] ?? "";
	const normalizedBase = normalizeBase(base);
	if (normalizedBase !== "/" && path === `${normalizedBase}/auth/client/authorize`) {
		return target;
	}
	if (path === "/auth/client/authorize") {
		return withBase(normalizedBase, target);
	}
	return null;
}

export function loginErrorMessage(cause: unknown): string {
	if (cause instanceof ApiError && cause.status === 401) return "Wrong password";
	if (cause instanceof ApiError && cause.status === 429) {
		return cause.retryAfter === undefined
			? "Too many attempts. Try again later."
			: `Too many attempts. Try again in ${formatWait(cause.retryAfter)}.`;
	}
	return cause instanceof Error ? cause.message : String(cause);
}

export function LoginPage() {
	const api = useApi();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const me = useMe();
	const mode = me.data?.authMode;
	const next = params.get("next");
	const nextTarget = safeNext(next);
	const fullPageTarget = resolveFullPageAuthNext(nextTarget, api.base);
	const earlyRedirect = mode === "proxy" || mode === "none" || (next !== null && Boolean(me.data?.authenticated));
	const gallery = useGalleryOpen(mode === "password" && me.data?.authenticated === false);

	useEffect(() => {
		if (earlyRedirect && fullPageTarget) {
			browserLocation.replace(fullPageTarget);
		}
	}, [earlyRedirect, fullPageTarget]);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			await api.login(password);
			queryClient.removeQueries();
			if (fullPageTarget) {
				browserLocation.replace(fullPageTarget);
				return;
			}
			navigate(nextTarget, { replace: true });
		} catch (cause) {
			clearPendingPair();
			clearMemoryPendingPair();
			setError(loginErrorMessage(cause));
			setBusy(false);
		}
	};

	// A reverse proxy or no authentication has nothing to sign in to. A browser that is already signed in and has
	// somewhere to go, as when the owner follows the public pages' Sign in link, goes straight on.
	if (earlyRedirect) {
		return fullPageTarget ? null : <Navigate to={nextTarget} replace />;
	}

	return (
		<main className="flex min-h-full flex-col items-center justify-center bg-sidebar px-6 py-12 text-ink">
			<form
				onSubmit={(event) => void submit(event)}
				className="w-full max-w-[360px] rounded-md border border-line-strong bg-raised px-6 py-6 shadow-float"
				aria-label="Sign in"
			>
				<div className="flex flex-col items-center text-center">
					<div className="flex items-center gap-2.5">
						<PikaLogo size={32} className="shrink-0" />
						<span className="font-brand text-title font-semibold text-ink" aria-hidden="true">
							pika
						</span>
					</div>
					<h1 className="mt-4 text-heading font-semibold">Sign in to pika</h1>
					<p className="mt-1 text-talk text-muted">This server is password protected.</p>
				</div>
				<label className="mt-5 block text-ui font-medium text-ink" htmlFor="pika-password">
					Password
				</label>
				<input
					id="pika-password"
					type="password"
					autoComplete="current-password"
					autoFocus
					value={password}
					onChange={(event) => setPassword(event.target.value)}
					className="mt-1.5 h-7 w-full rounded-sm border border-line-strong bg-page px-3 text-ui text-ink transition-colors duration-150 outline-none focus:border-blue-glyph"
				/>
				{error && (
					<div role="alert" className="mt-2 text-ui text-red">
						{error}
					</div>
				)}
				<Button type="submit" variant="default" disabled={busy || password === ""} className="mt-4 w-full justify-center">
					{busy ? "Signing in…" : "Continue"}
				</Button>
			</form>
			{gallery.data && (
				<Link
					to="/public"
					className="mt-4 rounded-sm px-1 text-ui font-medium text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent"
				>
					Browse public trajectories
				</Link>
			)}
			<ServerVersion className="mt-3 text-center text-subtle" />
		</main>
	);
}
