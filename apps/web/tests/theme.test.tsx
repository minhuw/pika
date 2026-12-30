import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { applyThemePreference, THEME_STORAGE_KEY, useAppliedTheme, useTheme } from "../src/lib/theme";
import { installMatchMedia } from "./support/media";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const Toggler = ({ onToggle }: { onToggle: (fn: () => void) => void }) => {
	onToggle(useTheme().toggle);
	return null;
};
const Reader = () => <span data-testid="applied">{useAppliedTheme()}</span>;

describe("theme", () => {
	it.each([
		[false, "light", "Switch to dark theme"],
		[true, "dark", "Switch to light theme"],
	] as const)("follows system dark=%s as %s until toggled", async (systemDark, theme, button) => {
		if (systemDark) installMatchMedia(true);
		renderApp("/", createFakeServer({}).fetch);
		expect([Boolean(await screen.findByRole("button", { name: button }, firstRender)), document.documentElement.dataset.theme]).toEqual([
			true,
			theme,
		]);
		if (systemDark) expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
	});
	it("toggles and persists the choice across reloads", async () => {
		const first = renderApp("/", createFakeServer({}).fetch);
		fireEvent.click(await screen.findByRole("button", { name: "Switch to dark theme" }, firstRender));
		expect([document.documentElement.dataset.theme, localStorage.getItem(THEME_STORAGE_KEY)]).toEqual(["dark", "dark"]);
		first.unmount();
		delete document.documentElement.dataset.theme;
		renderApp("/", createFakeServer({}).fetch);
		const toLight = await screen.findByRole("button", { name: "Switch to light theme" }, firstRender);
		expect(document.documentElement.dataset.theme).toBe("dark");
		fireEvent.click(toLight);
		expect([document.documentElement.dataset.theme, localStorage.getItem(THEME_STORAGE_KEY)]).toEqual(["light", "light"]);
	});
	it("lets a view that only reads the theme follow another component's toggle", async () => {
		let toggle = () => {};
		render(
			<>
				<Toggler
					onToggle={(fn) => {
						toggle = fn;
					}}
				/>
				<Reader />
			</>,
		);
		expect(screen.getByTestId("applied").textContent).toBe("light");
		await act(async () => toggle());
		expect(screen.getByTestId("applied").textContent).toBe("dark");
	});
	it("resumes following OS prefers-color-scheme changes after switching back to System", async () => {
		const listeners = new Set<() => void>();
		const media = {
			matches: false,
			media: "(prefers-color-scheme: dark)",
			onchange: null,
			addEventListener: (_: string, fn: () => void) => listeners.add(fn),
			removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
			addListener: () => {},
			removeListener: () => {},
			dispatchEvent: () => true,
		};
		const prev = Object.getOwnPropertyDescriptor(window, "matchMedia");
		Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: () => media });
		try {
			localStorage.setItem(THEME_STORAGE_KEY, "dark");
			render(
				<>
					<Toggler onToggle={() => {}} />
					<Reader />
				</>,
			);
			expect(screen.getByTestId("applied").textContent).toBe("dark");

			await act(async () => {
				applyThemePreference("system");
			});
			expect([localStorage.getItem(THEME_STORAGE_KEY), screen.getByTestId("applied").textContent]).toEqual([null, "light"]);

			await act(async () => {
				media.matches = true;
				for (const fn of listeners) fn();
			});
			expect([document.documentElement.dataset.theme, screen.getByTestId("applied").textContent]).toEqual(["dark", "dark"]);
		} finally {
			if (prev) Object.defineProperty(window, "matchMedia", prev);
			else delete (window as { matchMedia?: unknown }).matchMedia;
		}
	});
});
