import { ipcRenderer, webFrame } from "electron";
import {
	IPC_CHANNELS,
	isValidDesktopPolicy,
	sanitizeClientLabel,
	sanitizePickDirectoryOptions,
	type DesktopNotificationPayload,
	type DesktopPlatform,
	type WsBridgeEvent,
} from "../shared/ipc";

const platform: DesktopPlatform =
	process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : "win32";

const isAppOrigin = window.location.protocol === "app:" && window.location.hostname === "pika";
const allowedDevOrigin: string | null =
	!isAppOrigin && window.location.protocol === "http:"
		? (() => {
				const origin = ipcRenderer.sendSync(IPC_CHANNELS.getDevOrigin);
				return typeof origin === "string" && origin.length > 0 && window.location.origin === origin ? origin : null;
			})()
		: null;

if (isAppOrigin || allowedDevOrigin !== null) {
	const nonce = globalThis.crypto.randomUUID();
	const { port1, port2 } = new MessageChannel();
	const activeWsIds = new Set<string>();

	const invokeHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {
		getConfig: () => ipcRenderer.invoke(IPC_CHANNELS.getConfig),
		setServerUrl: (url: unknown) => ipcRenderer.invoke(IPC_CHANNELS.setServerUrl, String(url ?? "")),
		startPairing: (serverUrl?: unknown, clientName?: unknown, options?: unknown) => {
			const rawOpts = options && typeof options === "object" ? (options as { requestLocalJoinTicket?: unknown }) : null;
			const cleanOpts =
				rawOpts && typeof rawOpts.requestLocalJoinTicket === "boolean"
					? { requestLocalJoinTicket: rawOpts.requestLocalJoinTicket }
					: undefined;
			return ipcRenderer.invoke(
				IPC_CHANNELS.startPairing,
				typeof serverUrl === "string" ? serverUrl : undefined,
				typeof clientName === "string" ? clientName : undefined,
				cleanOpts,
			);
		},
		cancelPairing: () => ipcRenderer.invoke(IPC_CHANNELS.cancelPairing),
		signOut: () => ipcRenderer.invoke(IPC_CHANNELS.signOut),
		openExternal: (url: unknown) => ipcRenderer.invoke(IPC_CHANNELS.openExternal, String(url ?? "")),
		pickDirectory: (options?: unknown) =>
			ipcRenderer.invoke(IPC_CHANNELS.pickDirectory, sanitizePickDirectoryOptions(options)),
		"localNode.getStatus": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeGetStatus),
		"localNode.installService": (options?: unknown) => {
			const rawOpts = options && typeof options === "object" ? (options as { dryRun?: unknown }) : null;
			return ipcRenderer.invoke(IPC_CHANNELS.localNodeInstallService, {
				dryRun: Boolean(rawOpts?.dryRun),
			});
		},
		"localNode.start": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeStart),
		"localNode.stop": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeStop),
		"localNode.getStopOnQuit": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeGetStopOnQuit),
		"localNode.setStopOnQuit": (enabled: unknown) =>
			ipcRenderer.invoke(IPC_CHANNELS.localNodeSetStopOnQuit, Boolean(enabled)),
		"localNode.getLingerStatus": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeGetLingerStatus),
		"localNode.getDesktopPolicy": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeGetDesktopPolicy),
		"localNode.setDesktopPolicy": (policy: unknown, options?: unknown) => {
			if (!isValidDesktopPolicy(policy)) {
				return Promise.reject(new Error('Invalid desktop policy. Expected "off", "view", or "control".'));
			}
			const confirmed =
				Boolean(options && typeof options === "object" && (options as { confirmed?: unknown }).confirmed === true);
			return ipcRenderer.invoke(IPC_CHANNELS.localNodeSetDesktopPolicy, policy, { confirmed });
		},
		"localNode.bootstrapAdminKey": (label?: unknown) =>
			ipcRenderer.invoke(
				IPC_CHANNELS.localNodeBootstrapAdminKey,
				typeof label === "string" ? sanitizeClientLabel(label) : undefined,
			),
		"localNode.trustClientKey": (publicKey: unknown, label?: unknown) =>
			ipcRenderer.invoke(
				IPC_CHANNELS.localNodeTrustClientKey,
				typeof publicKey === "string" ? publicKey : "",
				typeof label === "string" ? sanitizeClientLabel(label) : undefined,
			),
		"localNode.getRtcHelperStatus": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeGetRtcHelperStatus),
		"localNode.installRtcHelper": () => ipcRenderer.invoke(IPC_CHANNELS.localNodeInstallRtcHelper),
	};

	const onWsEvent = (_event: Electron.IpcRendererEvent, payload: WsBridgeEvent) => {
		if (payload.kind === "close") {
			activeWsIds.delete(payload.id);
		}
		port1.postMessage({ type: "wsEvent", payload });
	};
	const forwardedEvents: Array<[string, (_event: Electron.IpcRendererEvent, payload?: unknown) => void]> = [
		[IPC_CHANNELS.wsEvent, onWsEvent as (_event: Electron.IpcRendererEvent, payload?: unknown) => void],
		...(
			[
				[IPC_CHANNELS.configChanged, "configChanged"],
				[IPC_CHANNELS.navigate, "navigate"],
				[IPC_CHANNELS.toggleWorkspace, "toggleWorkspace"],
			] as const
		).map(([channel, event]) => [
			channel,
			(_e: Electron.IpcRendererEvent, payload?: unknown) => port1.postMessage({ type: "event", event, payload }),
		] as [string, (_event: Electron.IpcRendererEvent, payload?: unknown) => void]),
	];
	for (const [channel, listener] of forwardedEvents) {
		ipcRenderer.on(channel, listener);
	}

	const closePort = (p: MessagePort) => {
		try {
			p.close();
		} catch {
			// Ignore close errors.
		}
	};

	let cleanedUp = false;
	const cleanup = () => {
		if (cleanedUp) return;
		cleanedUp = true;
		for (const id of activeWsIds) {
			ipcRenderer.send(IPC_CHANNELS.wsClose, id, 1001, "pagehide");
		}
		activeWsIds.clear();
		for (const [channel, listener] of forwardedEvents) {
			ipcRenderer.removeListener(channel, listener);
		}
		port1.onmessage = null;
		closePort(port1);
	};

	window.addEventListener("pagehide", cleanup, { once: true });

	port1.onmessage = (ev: MessageEvent) => {
		const msg = ev.data as Record<string, unknown> | null;
		if (!msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "invoke": {
				const reqId = msg.reqId;
				const method = typeof msg.method === "string" ? msg.method : "";
				const args = Array.isArray(msg.args) ? msg.args : [];
				const handler = Object.prototype.hasOwnProperty.call(invokeHandlers, method)
					? invokeHandlers[method]
					: undefined;
				if (!handler) {
					port1.postMessage({ type: "invokeResult", reqId, ok: false, error: `Unsupported IPC method: ${method}` });
					return;
				}
				void handler(...args).then(
					(result) => {
						if (!cleanedUp) {
							port1.postMessage({ type: "invokeResult", reqId, ok: true, result });
						}
					},
					(err) => {
						if (!cleanedUp) {
							port1.postMessage({
								type: "invokeResult",
								reqId,
								ok: false,
								error: err instanceof Error ? err.message : String(err),
							});
						}
					},
				);
				break;
			}
			case "send": {
				const method = typeof msg.method === "string" ? msg.method : "";
				const args = Array.isArray(msg.args) ? msg.args : [];
				if (method === "setBadgeCount") {
					ipcRenderer.send(IPC_CHANNELS.setBadgeCount, Number(args[0]));
				} else if (method === "notify") {
					const raw = args[0] as Partial<DesktopNotificationPayload> | undefined;
					if (raw && typeof raw === "object") {
						ipcRenderer.send(IPC_CHANNELS.notify, {
							id: String(raw.id ?? ""),
							title: String(raw.title ?? ""),
							body: String(raw.body ?? ""),
							route: String(raw.route ?? ""),
						} satisfies DesktopNotificationPayload);
					}
				} else if (method === "closeNotification") {
					ipcRenderer.send(IPC_CHANNELS.closeNotification, String(args[0] ?? ""));
				}
				break;
			}
			case "wsOpen": {
				const id = typeof msg.id === "string" ? msg.id : "";
				if (id) {
					activeWsIds.add(id);
					ipcRenderer.send(IPC_CHANNELS.wsOpen, id, String(msg.url ?? ""));
				}
				break;
			}
			case "wsSend": {
				const id = typeof msg.id === "string" ? msg.id : "";
				if (id && activeWsIds.has(id)) {
					ipcRenderer.send(IPC_CHANNELS.wsSend, id, String(msg.data ?? ""));
				}
				break;
			}
			case "wsClose": {
				const id = typeof msg.id === "string" ? msg.id : "";
				if (id && activeWsIds.has(id)) {
					const code = typeof msg.code === "number" ? msg.code : undefined;
					const reason = typeof msg.reason === "string" ? msg.reason : undefined;
					ipcRenderer.send(IPC_CHANNELS.wsClose, id, code, reason);
				}
				break;
			}
		}
	};
	port1.start();

	const mainWorldScript = `(() => {
  if (window.electronAPI) return false;
  const ALLOWED_DEV_ORIGIN = ${JSON.stringify(allowedDevOrigin)};
  if (
    (window.location.protocol !== "app:" || window.location.hostname !== "pika") &&
    (!ALLOWED_DEV_ORIGIN || window.location.origin !== ALLOWED_DEV_ORIGIN)
  ) return false;

  const NONCE = ${JSON.stringify(nonce)};
  const PLATFORM = ${JSON.stringify(platform)};
  const WS_PREFIX = ${JSON.stringify(nonce.slice(0, 8))};
  const addListener = window.addEventListener.bind(window);
  const removeListener = window.removeEventListener.bind(window);

  let port = null;
  const pendingPosts = [];
  let nextReqId = 1;
  let nextWsId = 1;
  const pendingResolvers = new Map();
  const wsHandlers = new Map();
  const eventListeners = {
    configChanged: new Set(),
    navigate: new Set(),
    toggleWorkspace: new Set()
  };

  const sendOrQueue = (msg) => {
    if (port) {
      port.postMessage(msg);
    } else {
      pendingPosts.push(msg);
    }
  };

  const onPortMessage = (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "invokeResult") {
      const pending = pendingResolvers.get(msg.reqId);
      if (!pending) return;
      pendingResolvers.delete(msg.reqId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(typeof msg.error === "string" ? msg.error : "IPC call failed"));
      }
      return;
    }
    if (msg.type === "wsEvent") {
      const payload = msg.payload;
      if (!payload || typeof payload.id !== "string") return;
      const handler = wsHandlers.get(payload.id);
      if (!handler) return;
      handler(payload);
      if (payload.kind === "close") {
        wsHandlers.delete(payload.id);
      }
      return;
    }
    if (msg.type === "event") {
      const listeners = Object.prototype.hasOwnProperty.call(eventListeners, msg.event) ? eventListeners[msg.event] : null;
      if (!listeners) return;
      for (const fn of [...listeners]) {
        try {
          if (msg.event === "toggleWorkspace") fn();
          else fn(msg.payload);
        } catch (err) {
          console.error(err);
        }
      }
    }
  };

  const onInit = (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__pikaInit !== NONCE || !ev.ports || ev.ports.length !== 1) {
      return;
    }
    ev.stopImmediatePropagation();
    removeListener("message", onInit, true);
    port = ev.ports[0];
    port.onmessage = onPortMessage;
    port.start();
    while (pendingPosts.length > 0) {
      port.postMessage(pendingPosts.shift());
    }
  };

  addListener("message", onInit, true);

  const invoke = (method, ...args) => {
    const reqId = nextReqId++;
    return new Promise((resolve, reject) => {
      pendingResolvers.set(reqId, { resolve, reject });
      sendOrQueue({ type: "invoke", reqId, method, args });
    });
  };

  const subscribe = (set, listener) => {
    if (typeof listener !== "function") return () => {};
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };

  function createWebSocket(url) {
    let state = 0;
    const listeners = new Map();
    const id = "ws-" + WS_PREFIX + "-" + String(nextWsId++);

    const ws = {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
      get readyState() { return state; },
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      addEventListener(type, fn) {
        if (typeof fn !== "function") return;
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      send(text) {
        sendOrQueue({ type: "wsSend", id, data: String(text) });
      },
      close(code, reason) {
        if (state === 2 || state === 3) return;
        state = 2;
        sendOrQueue({ type: "wsClose", id, code, reason });
      }
    };

    const emit = (type, ev) => {
      const prop = ws["on" + type];
      if (typeof prop === "function") {
        try { prop.call(ws, ev); } catch (err) { console.error(err); }
      }
      const set = listeners.get(type);
      if (set) {
        for (const fn of [...set]) {
          try { fn.call(ws, ev); } catch (err) { console.error(err); }
        }
      }
    };

    wsHandlers.set(id, (ev) => {
      if (ev.kind === "open") {
        if (state !== 0) return;
        state = 1;
        emit("open", new Event("open"));
      } else if (ev.kind === "message") {
        if (state !== 1) return;
        emit("message", new MessageEvent("message", { data: ev.data }));
      } else if (ev.kind === "error") {
        if (state === 3) return;
        emit("error", new Event("error"));
      } else if (ev.kind === "close") {
        if (state === 3) return;
        state = 3;
        emit("close", new CloseEvent("close", {
          code: typeof ev.code === "number" ? ev.code : 1006,
          reason: typeof ev.reason === "string" ? ev.reason : "",
          wasClean: Boolean(ev.wasClean)
        }));
      }
    });

    sendOrQueue({ type: "wsOpen", id, url: String(url) });
    return ws;
  }

  const localNode = Object.freeze({
    getStatus: () => invoke("localNode.getStatus"),
    installService: (options) =>
      invoke("localNode.installService", options && typeof options === "object" ? { dryRun: Boolean(options.dryRun) } : undefined),
    start: () => invoke("localNode.start"),
    stop: () => invoke("localNode.stop"),
    getStopOnQuit: () => invoke("localNode.getStopOnQuit"),
    setStopOnQuit: (enabled) => invoke("localNode.setStopOnQuit", Boolean(enabled)),
    getLingerStatus: () => invoke("localNode.getLingerStatus"),
    getDesktopPolicy: () => invoke("localNode.getDesktopPolicy"),
    setDesktopPolicy: (policy, options) =>
      invoke(
        "localNode.setDesktopPolicy",
        policy,
        options && typeof options === "object" ? { confirmed: options.confirmed === true } : { confirmed: false }
      ),
    bootstrapAdminKey: (label) => invoke("localNode.bootstrapAdminKey", typeof label === "string" ? label : undefined),
    trustClientKey: (publicKey, label) =>
      invoke("localNode.trustClientKey", typeof publicKey === "string" ? publicKey : "", typeof label === "string" ? label : undefined),
    getRtcHelperStatus: () => invoke("localNode.getRtcHelperStatus"),
    installRtcHelper: () => invoke("localNode.installRtcHelper")
  });

  const electronAPI = Object.freeze({
    platform: PLATFORM,
    getConfig: () => invoke("getConfig"),
    onConfigChange: (listener) => subscribe(eventListeners.configChanged, listener),
    setServerUrl: (url) => invoke("setServerUrl", String(url)),
    startPairing: (serverUrl, clientName, options) =>
      invoke(
        "startPairing",
        serverUrl,
        clientName,
        options && typeof options === "object" && typeof options.requestLocalJoinTicket === "boolean"
          ? { requestLocalJoinTicket: options.requestLocalJoinTicket }
          : undefined
      ),
    cancelPairing: () => invoke("cancelPairing"),
    signOut: () => invoke("signOut"),
    createWebSocket,
    setBadgeCount: (count) => sendOrQueue({ type: "send", method: "setBadgeCount", args: [Number(count)] }),
    notify: (payload) => {
      const clean = payload && typeof payload === "object"
        ? {
            id: String(payload.id ?? ""),
            title: String(payload.title ?? ""),
            body: String(payload.body ?? ""),
            route: String(payload.route ?? "")
          }
        : null;
      if (clean) sendOrQueue({ type: "send", method: "notify", args: [clean] });
    },
    closeNotification: (id) => sendOrQueue({ type: "send", method: "closeNotification", args: [String(id ?? "")] }),
    openExternal: (url) => invoke("openExternal", String(url)),
    pickDirectory: (options) => {
      const clean = {};
      if (options && typeof options === "object") {
        if (typeof options.defaultPath === "string") clean.defaultPath = options.defaultPath;
        if (typeof options.title === "string") clean.title = options.title;
        if (typeof options.buttonLabel === "string") clean.buttonLabel = options.buttonLabel;
      }
      return invoke("pickDirectory", clean);
    },
    onNavigate: (listener) => subscribe(eventListeners.navigate, listener),
    onToggleWorkspace: (listener) => subscribe(eventListeners.toggleWorkspace, listener),
    localNode
  });

  Object.defineProperty(window, "electronAPI", {
    value: electronAPI,
    enumerable: true,
    configurable: false,
    writable: false
  });
  return true;
})();`;

	void webFrame.executeJavaScript(mainWorldScript).then(
		(ready) => {
			if (!ready) {
				cleanup();
				closePort(port2);
				return;
			}
			const targetOrigin =
				window.location.origin && window.location.origin !== "null" ? window.location.origin : "*";
			window.postMessage({ __pikaInit: nonce }, targetOrigin, [port2]);
		},
		() => {
			cleanup();
			closePort(port2);
		},
	);
}
