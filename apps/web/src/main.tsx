import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { readBasePath } from "./lib/base";
import { getDesktopBridge, syncDesktopMeta, type DesktopConfig } from "./lib/desktop";
import "./styles.css";

const DevAgentation =
	import.meta.env.DEV && import.meta.env.MODE !== "test" ? lazy(() => import("./DevAgentation")) : null;

async function boot() {
	const bridge = getDesktopBridge();
	let initialDesktopConfig: DesktopConfig | undefined;
	if (bridge) {
		try {
			initialDesktopConfig = await bridge.getConfig();
			syncDesktopMeta(initialDesktopConfig);
		} catch {
			// Fall back to App's async getConfig() if initial boot IPC fails.
		}
	}
	createRoot(document.getElementById("root")!).render(
		<StrictMode>
			<App base={readBasePath()} {...(initialDesktopConfig ? { initialDesktopConfig } : {})} />
			{DevAgentation && (
				<Suspense fallback={null}>
					<DevAgentation />
				</Suspense>
			)}
		</StrictMode>,
	);
}

void boot();
