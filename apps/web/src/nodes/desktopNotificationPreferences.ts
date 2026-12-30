import { useSyncExternalStore } from "react";
import { readLocal, writeLocal } from "../lib/storage";

const KEY = "desktopNotificationsEnabled";
const listeners = new Set<() => void>();

export function getDesktopNotificationsEnabled(): boolean {
	return readLocal(KEY) !== "false";
}

export function setDesktopNotificationsEnabled(enabled: boolean): void {
	writeLocal(KEY, String(enabled));
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useDesktopNotificationsEnabled(): boolean {
	return useSyncExternalStore(subscribe, getDesktopNotificationsEnabled);
}
