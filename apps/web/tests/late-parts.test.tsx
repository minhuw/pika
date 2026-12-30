/** Parts that are loaded late: what stands in their place when they do not come, and how they come after all. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type ComponentType, Suspense, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectionIsBack, explainLoad, keepLoading, LateError, late } from "../src/lib/late";
import { latePart, onDemand } from "../src/lib/onDemand";

const PAGE = (entry: string) =>
	`<!doctype html><script src="./boot.js"></script><script type="module" src="/u/a/assets/${entry}"></script>`;
const page = (entry: string, status = 200) => vi.fn(async () => new Response(PAGE(entry), { status }));
const gone = () => new TypeError("Failed to fetch dynamically imported module: http://x/assets/a.js");
const failure = () => document.querySelector<HTMLElement>("[data-late-failure]")?.dataset.lateFailure;
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
let online = true;

beforeEach(() => {
	online = true;
	vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const script = document.createElement("script");
	script.type = "module";
	script.setAttribute("src", "/u/a/assets/index-one.js");
	// jsdom would not run it, but does not have to know.
	document.head.append(script);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => (online ? new Response(PAGE("index-one.js")) : Promise.reject(new TypeError("Failed to fetch")))),
	);
});
afterEach(() => {
	cleanup();
	document.head.querySelector('script[type="module"]')?.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** A part whose attempts end as told. */
function parts(...ends: ("fails" | "works")[]) {
	let mounts = 0;
	const Part = ({ label }: { label: string }) => {
		const [n] = useState(() => ++mounts);
		return <p data-part={n}>{label}</p>;
	};
	const load = vi.fn(async (): Promise<ComponentType<{ label: string }>> => {
		if ((ends.shift() ?? "works") === "fails") throw gone();
		return Part;
	});
	return { load, mounts: () => mounts };
}

describe("why a part did not load", () => {
	const reason = async () => {
		const error = await late(() => Promise.reject(gone()))().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(LateError);
		return (error as LateError).reason;
	};
	it("tells an update from a cut connection by the page of the server, and never guesses one", async () => {
		expect(await reason()).toBe("failed");
		vi.stubGlobal("fetch", page("index-two.js"));
		expect(await reason()).toBe("updated");
		expect(vi.mocked(fetch).mock.calls[0]![0].toString()).toBe(`${location.origin}/u/a/`);
		vi.stubGlobal("fetch", page("index-two.js", 502));
		expect(await reason()).toBe("offline");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))),
		);
		expect(await reason()).toBe("offline");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("<!doctype html><h1>Sign in</h1>")),
		);
		expect(await reason()).toBe("failed");
	});
	it("asks a server on this machine also without a network, once", async () => {
		online = false;
		vi.stubGlobal("fetch", page("index-two.js"));
		expect(await reason()).toBe("updated");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("explains the failures of libraries that load parts of their own, and nothing else", async () => {
		expect(await explainLoad(gone())).toMatchObject({ reason: "failed" });
		const syntax = new Error("Parse error on line 2");
		expect(await explainLoad(syntax)).toBe(syntax);
	});
});

describe("a part in its place", () => {
	it("leaves what is beside it alone, and Try again loads it", async () => {
		const { load, mounts } = parts("fails", "works");
		const Part = onDemand(load, <i>wait</i>, { name: "The code editor" });
		render(
			<>
				<textarea defaultValue="typed" />
				<Part label="here" />
			</>,
		);
		expect(screen.getByText("wait")).toBeTruthy();
		await settle();
		expect(failure()).toBe("failed");
		expect(screen.getByText("The code editor could not be loaded")).toBeTruthy();
		expect(document.querySelector("textarea")!.value).toBe("typed");
		fireEvent.click(screen.getByText("Try again"));
		await settle();
		expect(screen.getByText("here")).toBeTruthy();
		expect([load.mock.calls.length, mounts()]).toEqual([2, 1]);
	});

	it("offers a reload, and no Try again, once trying again did not help", async () => {
		const Part = latePart(parts("fails", "fails").load);
		render(
			<Suspense>
				<Part label="" />
			</Suspense>,
		);
		await settle();
		fireEvent.click(screen.getByText("Try again"));
		await settle();
		expect(failure()).toBe("stuck");
		expect(screen.queryByText("Try again")).toBeNull();
		expect(screen.getByText("Reload")).toBeTruthy();
	});

	it("says that Pika was updated, and then does not load again by itself", async () => {
		vi.stubGlobal("fetch", page("index-two.js"));
		const { load } = parts("fails", "works");
		const Part = latePart(load);
		render(
			<Suspense>
				<Part label="" />
			</Suspense>,
		);
		await settle();
		expect(screen.getByText("Pika was updated")).toBeTruthy();
		expect(screen.getByText("Reload")).toBeTruthy();
		act(connectionIsBack);
		await settle();
		expect(load).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the browser is online", () => window.dispatchEvent(new Event("online"))],
		["the server is connected", connectionIsBack],
	])("loads by itself when %s, once each time, and never in between", async (_name, back) => {
		online = false;
		const { load } = parts("fails", "fails", "works");
		const Part = latePart(load);
		render(
			<Suspense>
				<Part label="here" />
			</Suspense>,
		);
		await settle();
		expect(failure()).toBe("offline");
		await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 300))));
		expect(load).toHaveBeenCalledTimes(1);
		act(() => void back());
		await settle();
		expect([load.mock.calls.length, failure()]).toEqual([2, "offline"]);
		act(() => void back());
		await settle();
		expect(load).toHaveBeenCalledTimes(3);
		expect(screen.getByText("here")).toBeTruthy();
	});

	it("has one attempt for all who show it, and all get it", async () => {
		const { load } = parts("fails", "works");
		const Part = onDemand(load);
		render(
			<>
				<Part label="one" />
				<Part label="two" />
			</>,
		);
		await settle();
		expect(document.querySelectorAll("[data-late-failure]")).toHaveLength(2);
		act(connectionIsBack);
		await settle();
		expect([screen.getByText("one"), screen.getByText("two")]).toHaveLength(2);
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("does not load for somebody who has gone, and gives who comes later a new attempt", async () => {
		const { load } = parts("fails", "works");
		const Part = onDemand(load);
		const { unmount } = render(<Part label="one" />);
		unmount();
		await settle();
		act(connectionIsBack);
		await settle();
		expect(load).toHaveBeenCalledTimes(1);
		await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 1_050))));
		render(<Part label="later" />);
		expect(failure()).toBeUndefined();
		await settle();
		expect(screen.getByText("later")).toBeTruthy();
	});

	it("keeps the state of the part when its owner is drawn again", async () => {
		const { load, mounts } = parts("works");
		const Part = onDemand(load);
		const { rerender } = render(<Part label="a" />);
		await settle();
		rerender(<Part label="b" />);
		expect(screen.getByText("b")).toBeTruthy();
		expect(mounts()).toBe(1);
	});

	it("leaves an error of the part itself to the boundary around it", async () => {
		const seen = vi.spyOn(console, "error").mockImplementation(() => {});
		const Part = onDemand(async () => () => {
			useEffect(() => {});
			throw new Error("a bug");
		});
		await expect(
			act(async () => {
				render(<Part />);
				await new Promise((resolve) => setTimeout(resolve, 5));
			}),
		).rejects.toThrow("a bug");
		expect(failure()).toBeUndefined();
		seen.mockRestore();
	});
});

it("goes on with work that a part was missing for, until it is stopped", async () => {
	const work = vi.fn(async () => void (await Promise.reject(new LateError("offline"))));
	const errors: unknown[] = [];
	const stop = keepLoading(work, (error) => errors.push(error));
	await settle();
	connectionIsBack();
	await settle();
	expect([work.mock.calls.length, errors.length]).toEqual([2, 2]);
	stop();
	connectionIsBack();
	await settle();
	expect(work).toHaveBeenCalledTimes(2);
	const bug = vi.fn(async () => void (await Promise.reject(new Error("a bug"))));
	keepLoading(bug, () => {});
	await settle();
	connectionIsBack();
	expect(bug).toHaveBeenCalledTimes(1);
});
