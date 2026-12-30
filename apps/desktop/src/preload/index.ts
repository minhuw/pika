import { ipcRenderer, webFrame } from "electron";
import {
	type DesktopPlatform,
	IPC_CHANNELS,
	isDesktopNotificationPayload,
	isNotificationId,
	isValidDesktopPolicy,
	sanitizeClientLabel,
	sanitizePickDirectoryOptions,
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
	const optStr = (v: unknown) => (typeof v === "string" ? v : undefined);

	const simpleChannels: Record<string, string> = {
		getConfig: IPC_CHANNELS.getConfig,
		cancelPairing: IPC_CHANNELS.cancelPairing,
		signOut: IPC_CHANNELS.signOut,
		"localNode.getStatus": IPC_CHANNELS.localNodeGetStatus,
		"localNode.start": IPC_CHANNELS.localNodeStart,
		"localNode.stop": IPC_CHANNELS.localNodeStop,
		"localNode.getStopOnQuit": IPC_CHANNELS.localNodeGetStopOnQuit,
		"localNode.getLingerStatus": IPC_CHANNELS.localNodeGetLingerStatus,
		"localNode.getDesktopPolicy": IPC_CHANNELS.localNodeGetDesktopPolicy,
		"localNode.getRtcHelperStatus": IPC_CHANNELS.localNodeGetRtcHelperStatus,
		"localNode.installRtcHelper": IPC_CHANNELS.localNodeInstallRtcHelper,
		"updater.getState": IPC_CHANNELS.updaterGetState,
		"updater.check": IPC_CHANNELS.updaterCheck,
		"updater.restart": IPC_CHANNELS.updaterRestart,
	};

	const invokeHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {
		...Object.fromEntries(Object.entries(simpleChannels).map(([k, ch]) => [k, () => ipcRenderer.invoke(ch)])),
		setServerUrl: (url) => ipcRenderer.invoke(IPC_CHANNELS.setServerUrl, String(url ?? "")),
		startPairing: (serverUrl, clientName, options) => {
			const ticket = options && typeof options === "object" ? (options as { requestLocalJoinTicket?: unknown }).requestLocalJoinTicket : undefined;
			return ipcRenderer.invoke(
				IPC_CHANNELS.startPairing,
				optStr(serverUrl),
				optStr(clientName),
				typeof ticket === "boolean" ? { requestLocalJoinTicket: ticket } : undefined,
			);
		},
		openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.openExternal, String(url ?? "")),
		pickDirectory: (options) => ipcRenderer.invoke(IPC_CHANNELS.pickDirectory, sanitizePickDirectoryOptions(options)),
		"localNode.installService": (options) =>
			ipcRenderer.invoke(IPC_CHANNELS.localNodeInstallService, {
				dryRun: Boolean(options && typeof options === "object" && (options as { dryRun?: unknown }).dryRun),
			}),
		"localNode.setStopOnQuit": (enabled) => ipcRenderer.invoke(IPC_CHANNELS.localNodeSetStopOnQuit, Boolean(enabled)),
		"localNode.setDesktopPolicy": (policy, options) =>
			isValidDesktopPolicy(policy)
				? ipcRenderer.invoke(IPC_CHANNELS.localNodeSetDesktopPolicy, policy, {
						confirmed: Boolean(options && typeof options === "object" && (options as { confirmed?: unknown }).confirmed === true),
					})
				: Promise.reject(new Error('Invalid desktop policy. Expected "off", "view", or "control".')),
		"localNode.bootstrapAdminKey": (label) =>
			ipcRenderer.invoke(IPC_CHANNELS.localNodeBootstrapAdminKey, typeof label === "string" ? sanitizeClientLabel(label) : undefined),
		"localNode.trustClientKey": (publicKey, label) =>
			ipcRenderer.invoke(
				IPC_CHANNELS.localNodeTrustClientKey,
				typeof publicKey === "string" ? publicKey : "",
				typeof label === "string" ? sanitizeClientLabel(label) : undefined,
			),
	};

	const closePort = (p: MessagePort) => {
		try {
			p.close();
		} catch {
			// Ignore close errors.
		}
	};

	let cleanedUp = false;
	let mainWorldReady = false;
	let pendingWsPort: MessagePort | null = null;
	const targetOrigin = window.location.origin && window.location.origin !== "null" ? window.location.origin : "*";

	const transferWsPortToMainWorld = (wsPort: MessagePort) => {
		window.postMessage({ __pikaWsPort: nonce }, targetOrigin, [wsPort]);
	};

	type IpcListener = (event: Electron.IpcRendererEvent, payload?: unknown) => void;
	const onWsPort: IpcListener = (event) => {
		const wsPort = event.ports?.[0];
		if (!wsPort) return;
		if (cleanedUp) {
			closePort(wsPort);
			return;
		}
		if (mainWorldReady) {
			transferWsPortToMainWorld(wsPort);
		} else {
			if (pendingWsPort) closePort(pendingWsPort);
			pendingWsPort = wsPort;
		}
	};

	const forwardedEvents: Array<[string, IpcListener]> = [
		[IPC_CHANNELS.wsPort, onWsPort],
		[
			IPC_CHANNELS.wsEvent,
			(_e, raw) => {
				const payload = raw as WsBridgeEvent;
				if (payload.kind === "close") activeWsIds.delete(payload.id);
				port1.postMessage({ type: "wsEvent", payload });
			},
		],
		...(
			[
				[IPC_CHANNELS.configChanged, "configChanged"],
				[IPC_CHANNELS.navigate, "navigate"],
				[IPC_CHANNELS.toggleWorkspace, "toggleWorkspace"],
				[IPC_CHANNELS.updateStatus, "updateStatus"],
			] as const
		).map(([ch, event]): [string, IpcListener] => [ch, (_e, payload) => port1.postMessage({ type: "event", event, payload })]),
	];
	for (const [ch, fn] of forwardedEvents) ipcRenderer.on(ch, fn);
	// Request a direct main<->renderer MessageChannelMain port for zero-double-copy WebSocket traffic.
	ipcRenderer.send(IPC_CHANNELS.wsConnectPort);

	const cleanup = () => {
		if (cleanedUp) return;
		cleanedUp = true;
		for (const id of activeWsIds) ipcRenderer.send(IPC_CHANNELS.wsClose, id, 1001, "pagehide");
		activeWsIds.clear();
		if (pendingWsPort) {
			closePort(pendingWsPort);
			pendingWsPort = null;
		}
		for (const [ch, fn] of forwardedEvents) ipcRenderer.removeListener(ch, fn);
		port1.onmessage = null;
		closePort(port1);
	};
	window.addEventListener("pagehide", cleanup, { once: true });

	port1.onmessage = (ev: MessageEvent) => {
		const msg = ev.data as Record<string, unknown> | null;
		if (!msg || typeof msg !== "object") return;
		const args = Array.isArray(msg.args) ? msg.args : [];
		if (msg.type === "invoke") {
			const method = typeof msg.method === "string" ? msg.method : "";
			const handler = Object.prototype.hasOwnProperty.call(invokeHandlers, method) ? invokeHandlers[method] : undefined;
			if (!handler) {
				port1.postMessage({ type: "invokeResult", reqId: msg.reqId, ok: false, error: `Unsupported IPC method: ${method}` });
				return;
			}
			void handler(...args).then(
				(result) => !cleanedUp && port1.postMessage({ type: "invokeResult", reqId: msg.reqId, ok: true, result }),
				(err) =>
					!cleanedUp &&
					port1.postMessage({
						type: "invokeResult",
						reqId: msg.reqId,
						ok: false,
						error: err instanceof Error ? err.message : String(err),
					}),
			);
		} else if (msg.type === "send") {
			const [value] = args;
			if (msg.method === "setBadgeCount" && Number.isFinite(value)) ipcRenderer.send(IPC_CHANNELS.setBadgeCount, value);
			else if (msg.method === "notify" && isDesktopNotificationPayload(value)) ipcRenderer.send(IPC_CHANNELS.notify, value);
			else if (msg.method === "closeNotification" && isNotificationId(value)) ipcRenderer.send(IPC_CHANNELS.closeNotification, value);
		} else if (typeof msg.id === "string" && msg.id) {
			if (msg.type === "wsOpen") {
				activeWsIds.add(msg.id);
				ipcRenderer.send(IPC_CHANNELS.wsOpen, msg.id, String(msg.url ?? ""));
			} else if (msg.type === "wsSend" && activeWsIds.has(msg.id)) {
				ipcRenderer.send(IPC_CHANNELS.wsSend, msg.id, String(msg.data ?? ""));
			} else if (msg.type === "wsClose" && activeWsIds.has(msg.id)) {
				ipcRenderer.send(IPC_CHANNELS.wsClose, msg.id, typeof msg.code === "number" ? msg.code : undefined, optStr(msg.reason));
			}
		}
	};
	port1.start();

	const mainWorldScript = `(() => {
  if (window.electronAPI) return false;
  const ALLOWED_DEV_ORIGIN = ${JSON.stringify(allowedDevOrigin)};
  if ((window.location.protocol !== "app:" || window.location.hostname !== "pika") && (!ALLOWED_DEV_ORIGIN || window.location.origin !== ALLOWED_DEV_ORIGIN)) return false;
  const NONCE = ${JSON.stringify(nonce)}, PLATFORM = ${JSON.stringify(platform)}, WS_PREFIX = ${JSON.stringify(nonce.slice(0, 8))};
  const WS_ACK_BATCH_BYTES = 65536;
  const addListener = window.addEventListener.bind(window), removeListener = window.removeEventListener.bind(window);
  let port = null, wsPort = null, nextReqId = 1, nextWsId = 1;
  let pendingConfigChange = null, configChangeFlushScheduled = false, ackFlushScheduled = false;
  const pendingPosts = [], pendingWsPosts = [], pendingResolvers = new Map(), wsHandlers = new Map(), pendingAckBytes = new Map();
  const eventListeners = { configChanged: new Set(), navigate: new Set(), toggleWorkspace: new Set(), updateStatus: new Set() };
  const sendOrQueue = (msg) => (port ? port.postMessage(msg) : pendingPosts.push(msg));
  const sendWsOrQueue = (msg) => (wsPort ? wsPort.postMessage(msg) : pendingWsPosts.push(msg));
  const flushAcks = () => {
    ackFlushScheduled = false;
    if (!wsPort || pendingAckBytes.size === 0) return;
    for (const [id, bytes] of pendingAckBytes) {
      if (bytes > 0) wsPort.postMessage({ type: "wsAck", id, bytes });
    }
    pendingAckBytes.clear();
  };
  const recordAck = (id, bytes) => {
    if (!wsPort || typeof bytes !== "number" || bytes <= 0) return;
    const next = (pendingAckBytes.get(id) || 0) + bytes;
    if (next >= WS_ACK_BATCH_BYTES) {
      pendingAckBytes.delete(id);
      wsPort.postMessage({ type: "wsAck", id, bytes: next });
    } else {
      pendingAckBytes.set(id, next);
      if (!ackFlushScheduled) {
        ackFlushScheduled = true;
        queueMicrotask(flushAcks);
      }
    }
  };
  const handleWsEvent = (pl) => {
    const h = pl && typeof pl.id === "string" ? wsHandlers.get(pl.id) : null;
    if (h) {
      h(pl);
      if (pl.kind === "close") {
        wsHandlers.delete(pl.id);
        pendingAckBytes.delete(pl.id);
      }
    }
    if (pl && pl.kind === "message" && typeof pl.bytes === "number" && pl.bytes > 0) {
      recordAck(pl.id, pl.bytes);
    }
  };
  const onPortMessage = (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "invokeResult") {
      const p = pendingResolvers.get(msg.reqId);
      if (!p) return;
      pendingResolvers.delete(msg.reqId);
      msg.ok ? p.resolve(msg.result) : p.reject(new Error(typeof msg.error === "string" ? msg.error : "IPC call failed"));
    } else if (msg.type === "wsEvent") {
      handleWsEvent(msg.payload);
    } else if (msg.type === "event") {
      const set = Object.prototype.hasOwnProperty.call(eventListeners, msg.event) ? eventListeners[msg.event] : null;
      if (!set) return;
      if (msg.event === "configChanged" && set.size === 0) {
        pendingConfigChange = msg.payload;
        return;
      }
      for (const fn of [...set]) {
        try { msg.event === "toggleWorkspace" ? fn() : fn(msg.payload); } catch (err) { console.error(err); }
      }
    }
  };
  const onInit = (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__pikaInit !== NONCE || !ev.ports || ev.ports.length !== 1) return;
    ev.stopImmediatePropagation();
    removeListener("message", onInit, true);
    port = ev.ports[0];
    port.onmessage = onPortMessage;
    port.start();
    while (pendingPosts.length > 0) port.postMessage(pendingPosts.shift());
  };
  const onWsInit = (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__pikaWsPort !== NONCE || !ev.ports || ev.ports.length !== 1) return;
    ev.stopImmediatePropagation();
    removeListener("message", onWsInit, true);
    wsPort = ev.ports[0];
    wsPort.onmessage = (wev) => handleWsEvent(wev.data);
    wsPort.start();
    while (pendingWsPosts.length > 0) wsPort.postMessage(pendingWsPosts.shift());
  };
  addListener("message", onInit, true);
  addListener("message", onWsInit, true);
  addListener("pagehide", () => {
    if (wsPort) {
      for (const id of wsHandlers.keys()) {
        try { wsPort.postMessage({ type: "wsClose", id, code: 1001, reason: "pagehide" }); } catch {}
      }
      try { wsPort.close(); } catch {}
      wsPort = null;
    }
    wsHandlers.clear();
    pendingAckBytes.clear();
  }, { once: true });
  const invoke = (method, ...args) => new Promise((resolve, reject) => {
    if (method === "getConfig") pendingConfigChange = null;
    const reqId = nextReqId++;
    pendingResolvers.set(reqId, { resolve, reject });
    sendOrQueue({ type: "invoke", reqId, method, args });
  });
  const subscribe = (set, fn) => (typeof fn !== "function" ? () => {} : (set.add(fn), () => { set.delete(fn); }));
  const subscribeConfigChange = (fn) => {
    const unsub = subscribe(eventListeners.configChanged, fn);
    if (typeof fn === "function" && pendingConfigChange !== null && !configChangeFlushScheduled) {
      configChangeFlushScheduled = true;
      queueMicrotask(() => {
        configChangeFlushScheduled = false;
        const payload = pendingConfigChange;
        if (payload === null) return;
        pendingConfigChange = null;
        for (const listener of [...eventListeners.configChanged]) {
          try { listener(payload); } catch (err) { console.error(err); }
        }
      });
    }
    return unsub;
  };
  const optStr = (v) => (typeof v === "string" ? v : undefined);
  function createWebSocket(url) {
    let state = 0;
    const listeners = new Map(), id = "ws-" + WS_PREFIX + "-" + String(nextWsId++);
    const ws = {
      CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3,
      get readyState() { return state; },
      onopen: null, onmessage: null, onclose: null, onerror: null,
      addEventListener(type, fn) {
        if (typeof fn !== "function") return;
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        set.add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      send(text) { sendWsOrQueue({ type: "wsSend", id, data: String(text) }); },
      close(code, reason) {
        if (state === 2 || state === 3) return;
        state = 2;
        sendWsOrQueue({ type: "wsClose", id, code, reason });
      }
    };
    const emit = (type, ev) => {
      const prop = ws["on" + type];
      if (typeof prop === "function") { try { prop.call(ws, ev); } catch (err) { console.error(err); } }
      for (const fn of [...(listeners.get(type) ?? [])]) { try { fn.call(ws, ev); } catch (err) { console.error(err); } }
    };
    wsHandlers.set(id, (ev) => {
      if (ev.kind === "open" && state === 0) { state = 1; emit("open", new Event("open")); }
      else if (ev.kind === "message" && state === 1) emit("message", new MessageEvent("message", { data: ev.data }));
      else if (ev.kind === "error" && state !== 3) emit("error", new Event("error"));
      else if (ev.kind === "close" && state !== 3) {
        state = 3;
        emit("close", new CloseEvent("close", { code: typeof ev.code === "number" ? ev.code : 1006, reason: typeof ev.reason === "string" ? ev.reason : "", wasClean: Boolean(ev.wasClean) }));
      }
    });
    sendWsOrQueue({ type: "wsOpen", id, url: String(url) });
    return ws;
  }
  const localNode = Object.freeze({
    getStatus: () => invoke("localNode.getStatus"),
    installService: (o) => invoke("localNode.installService", o && typeof o === "object" ? { dryRun: Boolean(o.dryRun) } : undefined),
    start: () => invoke("localNode.start"),
    stop: () => invoke("localNode.stop"),
    getStopOnQuit: () => invoke("localNode.getStopOnQuit"),
    setStopOnQuit: (enabled) => invoke("localNode.setStopOnQuit", Boolean(enabled)),
    getLingerStatus: () => invoke("localNode.getLingerStatus"),
    getDesktopPolicy: () => invoke("localNode.getDesktopPolicy"),
    setDesktopPolicy: (p, o) => invoke("localNode.setDesktopPolicy", p, { confirmed: Boolean(o && typeof o === "object" && o.confirmed === true) }),
    bootstrapAdminKey: (label) => invoke("localNode.bootstrapAdminKey", optStr(label)),
    trustClientKey: (pub, label) => invoke("localNode.trustClientKey", typeof pub === "string" ? pub : "", optStr(label)),
    getRtcHelperStatus: () => invoke("localNode.getRtcHelperStatus"),
    installRtcHelper: () => invoke("localNode.installRtcHelper")
  });
  const updater = Object.freeze({
    getState: () => invoke("updater.getState"),
    check: () => invoke("updater.check"),
    restart: () => invoke("updater.restart"),
    onStatus: (fn) => subscribe(eventListeners.updateStatus, fn)
  });
  const electronAPI = Object.freeze({
    platform: PLATFORM,
    getConfig: () => invoke("getConfig"),
    onConfigChange: subscribeConfigChange,
    setServerUrl: (url) => invoke("setServerUrl", String(url)),
    startPairing: (url, name, o) => invoke("startPairing", url, name, o && typeof o === "object" && typeof o.requestLocalJoinTicket === "boolean" ? { requestLocalJoinTicket: o.requestLocalJoinTicket } : undefined),
    cancelPairing: () => invoke("cancelPairing"),
    signOut: () => invoke("signOut"),
    createWebSocket,
    setBadgeCount: (count) => sendOrQueue({ type: "send", method: "setBadgeCount", args: [count] }),
    notify: (p) => {
      if (!p || typeof p !== "object") return;
      const { id, title, body, target } = p;
      sendOrQueue({ type: "send", method: "notify", args: [{ id, title, body, target }] });
    },
    closeNotification: (id) => sendOrQueue({ type: "send", method: "closeNotification", args: [id] }),
    openExternal: (url) => invoke("openExternal", String(url)),
    pickDirectory: (o) => {
      const clean = {};
      if (o && typeof o === "object") {
        for (const k of ["defaultPath", "title", "buttonLabel"]) if (typeof o[k] === "string") clean[k] = o[k];
      }
      return invoke("pickDirectory", clean);
    },
    onNavigate: (fn) => subscribe(eventListeners.navigate, fn),
    onToggleWorkspace: (fn) => subscribe(eventListeners.toggleWorkspace, fn),
    localNode,
    updater
  });
  Object.defineProperty(window, "electronAPI", { value: electronAPI, enumerable: true, configurable: false, writable: false });
  return true;
})();`;

	void webFrame.executeJavaScript(mainWorldScript).then(
		(ready) => {
			if (!ready || cleanedUp) {
				cleanup();
				return closePort(port2);
			}
			mainWorldReady = true;
			window.postMessage({ __pikaInit: nonce }, targetOrigin, [port2]);
			if (pendingWsPort) {
				const wsPort = pendingWsPort;
				pendingWsPort = null;
				transferWsPortToMainWorld(wsPort);
			}
		},
		() => {
			cleanup();
			closePort(port2);
		},
	);
}
