import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { readLocal, removeLocal, writeLocal } from "./storage";

export type Theme = "light" | "dark";
export type ThemePreference = Theme | "system";

export const THEME_STORAGE_KEY = "pika-theme";

function storedTheme(): Theme | null {
	const value = readLocal(THEME_STORAGE_KEY);
	return value === "light" || value === "dark" ? value : null;
}

function systemTheme(): Theme {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "light";
	return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function initialTheme(): Theme {
	return storedTheme() ?? systemTheme();
}

export function readThemePreference(): ThemePreference {
	return storedTheme() ?? "system";
}

const themeListeners = new Set<() => void>();
const appliedThemeListeners = new Set<() => void>();
let appliedThemeObserver: MutationObserver | null = null;

function readAppliedTheme(): Theme {
	if (typeof document === "undefined") return "light";
	const attr = document.documentElement.dataset.theme;
	if (attr === "dark") return "dark";
	if (attr === "light") return "light";
	return initialTheme();
}

function notifyAppliedThemeListeners(): void {
	for (const listener of [...appliedThemeListeners]) listener();
}

function notifyThemeListeners(): void {
	for (const listener of [...themeListeners]) listener();
	notifyAppliedThemeListeners();
}

function subscribeAppliedTheme(listener: () => void): () => void {
	appliedThemeListeners.add(listener);
	if (appliedThemeObserver === null && typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
		appliedThemeObserver = new MutationObserver(notifyAppliedThemeListeners);
		appliedThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
	}
	return () => {
		appliedThemeListeners.delete(listener);
		if (appliedThemeListeners.size === 0 && appliedThemeObserver !== null) {
			appliedThemeObserver.disconnect();
			appliedThemeObserver = null;
		}
	};
}

export function subscribeThemePreference(listener: () => void): () => void {
	themeListeners.add(listener);
	return () => themeListeners.delete(listener);
}

/** Persists a Light / Dark / System theme preference and immediately updates `<html data-theme>`. */
export function applyThemePreference(pref: ThemePreference): Theme {
	if (pref === "system") {
		removeLocal(THEME_STORAGE_KEY);
		const resolved = systemTheme();
		if (typeof document !== "undefined") document.documentElement.dataset.theme = resolved;
		notifyThemeListeners();
		return resolved;
	}
	writeLocal(THEME_STORAGE_KEY, pref);
	if (typeof document !== "undefined") document.documentElement.dataset.theme = pref;
	notifyThemeListeners();
	return pref;
}

/** Applies the theme to `<html data-theme>`; follows the system whenever no explicit preference is stored. */
export function useTheme(): { theme: Theme; toggle: () => void } {
	const [theme, setTheme] = useState<Theme>(initialTheme);

	useEffect(() => {
		document.documentElement.dataset.theme = theme;
	}, [theme]);

	useEffect(() => {
		const sync = () => setTheme(initialTheme());
		const unsubscribe = subscribeThemePreference(sync);
		if (typeof window.matchMedia !== "function") return unsubscribe;
		const media = window.matchMedia("(prefers-color-scheme: dark)");
		const onChange = () => {
			if (!storedTheme()) setTheme(media.matches ? "dark" : "light");
		};
		media.addEventListener?.("change", onChange);
		return () => {
			unsubscribe();
			media.removeEventListener?.("change", onChange);
		};
	}, []);

	const toggle = useCallback(() => {
		const next: Theme = initialTheme() === "dark" ? "light" : "dark";
		applyThemePreference(next);
	}, []);

	return { theme, toggle };
}

/**
 * The theme on `<html data-theme>`, followed via a single shared module-level `MutationObserver`
 * and `useSyncExternalStore` so N diff/terminal/editor views never allocate N observers.
 */
export function useAppliedTheme(): Theme {
	return useSyncExternalStore(subscribeAppliedTheme, readAppliedTheme, () => "light");
}
