import { type ComponentType, lazy, type ReactNode, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { LateFailure } from "../components/LateFailure";
import { type Late, type LateReason, type LateState, late } from "./late";

/** A component loaded on demand, and the call that starts loading it early (on idle, or on an intent such as a hover). */
export type OnDemand<P extends object> = ComponentType<P> & { preload: () => Promise<unknown> };

export interface LateProblem {
	reason: LateReason;
	loading: boolean;
	retry: () => void;
}
export interface LateOptions<P> {
	/** For the owner, when it does not load: "The code editor". */
	name?: string;
	/** Drawn in its place when it does not load, instead of `LateFailure`. */
	failure?: (props: P, problem: LateProblem) => ReactNode;
}

/**
 * `React.lazy` for a component of the app, which suspends the same way. When it cannot be loaded it does not throw: it
 * says so in its own place, and loads again on demand and when the connection is back. `lazy` would keep the failure
 * until the page is reloaded, so here every attempt has one of its own, which never fails: `Body` shows what came of it.
 * Once loaded it renders at once, and an instance is never mounted twice.
 */
export function latePart<P extends object>(
	load: () => Promise<ComponentType<P>>,
	{ name = "This part", failure }: LateOptions<P> = {},
): OnDemand<P> {
	const part = late(load);
	const retry = () => void part().catch(() => {});
	function Body(props: P) {
		const { value, error, loading } = useSyncExternalStore(part.subscribe, part.getState);
		const nothing = !value && !error;
		useEffect(() => {
			// The failure was forgotten before this was drawn.
			if (nothing) retry();
		}, [nothing]);
		if (value) {
			const Component = value.is;
			return <Component {...props} />;
		}
		if (!error) return null;
		const { reason } = error;
		return failure ? (
			failure(props, { reason, loading, retry })
		) : (
			<LateFailure name={name} reason={reason} loading={loading} onRetry={retry} />
		);
	}
	/** All that wait for one attempt wait with the same one. */
	let waiting: ComponentType<P> | undefined;
	const wait = () =>
		(waiting ??= lazy(async () => {
			await part().catch(() => {});
			waiting = undefined;
			return { default: Body };
		}) as ComponentType<P>);
	function LatePart(props: P) {
		const [Shown] = useState(() => {
			const { value, error } = part.getState();
			return value || error ? Body : wait();
		});
		return <Shown {...props} />;
	}
	return Object.assign(LatePart, { preload: part });
}

/** `latePart` with a place of its own: until it has loaded it draws `fallback`, which should take the space the component will, so nothing shifts. */
export function onDemand<P extends object>(
	load: () => Promise<ComponentType<P>>,
	fallback: ReactNode = null,
	options?: LateOptions<P>,
): OnDemand<P> {
	const Part = latePart(load, options);
	const OnDemandComponent = (props: P) => (
		<Suspense fallback={fallback}>
			<Part {...props} />
		</Suspense>
	);
	return Object.assign(OnDemandComponent, { preload: Part.preload });
}

/** A part that is not a component, or whose failure has to be told elsewhere. It loads while `wanted`. */
export function useLate<T>(part: Late<T>, wanted = true): LateState<T> & { retry: () => void } {
	const state = useSyncExternalStore(part.subscribe, part.getState);
	const load = () => void part().catch(() => {});
	useEffect(() => {
		if (wanted) part().catch(() => {});
	}, [part, wanted]);
	return { ...state, retry: load };
}

/** Runs `run` once the browser is idle (or after a short delay where it cannot tell). */
export function whenIdle(run: () => void): () => void {
	if (typeof requestIdleCallback === "function") {
		const id = requestIdleCallback(run, { timeout: 2_000 });
		return () => cancelIdleCallback(id);
	}
	const timer = setTimeout(run, 200);
	return () => clearTimeout(timer);
}
