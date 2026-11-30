/**
 * Live bridge host (dev-only): the real workbench against a real sidecar.
 *
 * Opened with `live.html?live=<bridge origin>`; `scripts/e2e_transfer_live.mjs`
 * starts the bridge and drives Chrome. The bridge owns the sidecar process and
 * plays the host's part in the protocol (the connection lifecycle, host-key
 * acceptance). This module is only the page side of it — a thin client:
 *
 *   GET  /context              boot context (connection, workbench)
 *   POST /rpc                  sidecar RPC: `{method, params}` → `{result}` | `{error}`
 *   POST /binary               binary frame: `x-dbx-channel` header, raw body
 *   GET  /events               SSE: `event` / `binary` / `control` frames
 *   POST /ft/pick|read|cancel  the host's fileTransfer, backed by real files
 *   POST /ft/beginSave|write|finish
 *
 * Nothing here mocks behaviour: every invoke reaches the sidecar, every event
 * comes back from it.
 */

import { standaloneArrayBuffer } from "./lib/standaloneBuffer";

type Json = Record<string, unknown>;
type Listener<T> = (event: T) => void;

const live = new URLSearchParams(location.search).get("live");
if (!live) throw new Error("liveBridgeHost needs ?live=<bridge origin>");
const base = live.replace(/\/$/, "");

const context: Json = await (await fetch(`${base}/context`)).json();

const eventListeners = new Set<Listener<DbxPluginEvent>>();
const binaryListeners = new Set<Listener<DbxPluginBinaryEvent>>();
const dropListeners = new Set<Parameters<NonNullable<DbxPluginFileTransferApi["onDrop"]>>[0]>();
const dragListeners = new Set<Listener<boolean>>();

let persistent: Storage | null = null;
try {
  window.localStorage.setItem("__dbx_live_probe__", "1");
  window.localStorage.removeItem("__dbx_live_probe__");
  persistent = window.localStorage;
} catch {
  persistent = null;
}

async function post<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json()) as { result?: T; error?: { message?: string; data?: unknown } };
  if (payload.error) {
    throw Object.assign(new Error(payload.error.message || "bridge error"), { data: payload.error.data });
  }
  return payload.result as T;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (!timeoutMs) return work;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      window.setTimeout(() => reject(new Error(`request timed out after ${timeoutMs} ms`)), timeoutMs);
    }),
  ]);
}

async function call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
  // Host-side requests the workbench makes through the same entry point.
  if (method === "host.getContext") return withTimeout(Promise.resolve(context as T), timeoutMs);
  if (method.startsWith("host.")) return withTimeout(Promise.resolve({} as T), timeoutMs);
  return withTimeout(post<T>("/rpc", { method, params: params ?? {} }), timeoutMs);
}

/** atob + a plain loop: Uint8Array.from(atob(), fn) is several times slower on
 * the 340 KiB strings a 256 KiB chunk arrives as. */
function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

const appearance: DbxPluginAppearance = {
  colorScheme: "dark",
  colors: {
    background: "rgb(19 20 22)",
    foreground: "rgb(215 215 219)",
    muted: "rgb(42 42 45)",
    mutedForeground: "rgb(151 152 157)",
    accent: "rgb(46 47 51)",
    accentForeground: "rgb(221 221 226)",
    border: "rgb(53 54 58)",
    destructive: "rgb(248 113 113)",
  },
  terminal: { fontFamily: "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace", fontSize: 13 },
};

// Same token shape the host installs before loading the plugin page.
const theme: DbxPluginTheme = {
  appearance: "dark",
  tokens: Object.fromEntries(
    Object.entries(appearance.colors).map(([key, value]) => [`--color-${key.replace(/([A-Z])/g, (char) => `-${char.toLowerCase()}`)}`, value]),
  ) as Record<string, string>,
};
theme.tokens["--color-primary"] = "rgb(59 130 246)";
theme.tokens["--color-primary-foreground"] = "rgb(255 255 255)";
theme.tokens["--color-success"] = "rgb(74 222 128)";
theme.tokens["--color-warning"] = "rgb(251 191 36)";
theme.tokens["--color-info"] = "rgb(96 165 250)";
theme.tokens["--font-mono"] = appearance.terminal.fontFamily;
theme.tokens["--font-sans"] = "Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif";
for (const [key, value] of Object.entries(theme.tokens)) document.documentElement.style.setProperty(key, value);
document.documentElement.dataset.dbxTheme = theme.appearance;

// One SSE stream fans out to every listener.
const stream = new EventSource(`${base}/events`);
stream.addEventListener("event", (message) => {
  const event = JSON.parse((message as MessageEvent).data) as DbxPluginEvent;
  for (const listener of [...eventListeners]) listener(event);
});
stream.addEventListener("binary", (message) => {
  const frame = JSON.parse((message as MessageEvent).data) as { channel: string; dataBase64: string };
  const event: DbxPluginBinaryEvent = { channel: frame.channel, data: decodeBase64(frame.dataBase64) };
  for (const listener of [...binaryListeners]) listener(event);
});
// Driver → page controls: the host-level drag/drop the OS would deliver.
stream.addEventListener("control", (message) => {
  const control = JSON.parse((message as MessageEvent).data) as { kind: string; active?: boolean; files?: Json[] };
  if (control.kind === "dragState") for (const listener of [...dragListeners]) listener(Boolean(control.active));
  if (control.kind === "drop") {
    const files = (control.files ?? []) as Array<{ handleId: string; name: string; size: number; contentType: string; relativePath?: string }>;
    for (const listener of [...dropListeners]) listener(files);
  }
});

window.dbxPlugin = {
  ready: Promise.resolve(context),
  context,
  appearance,
  theme,
  locale: "en",
  capabilities: { storage: !!persistent, connectionsApi: true, workbenchTitle: true },
  contributionId: "io.dbx.ssh",
  storage: persistent
    ? {
        get: async (key) => {
          const raw = persistent!.getItem(key);
          if (raw === null) return null;
          try {
            const parsed = JSON.parse(raw);
            return parsed !== null && typeof parsed === "object" ? parsed : raw;
          } catch {
            return raw;
          }
        },
        set: async (key, value) => {
          persistent!.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
          return null;
        },
        delete: async (key) => {
          persistent!.removeItem(key);
          return null;
        },
      }
    : undefined,
  request: (method, params) => call(method, params),
  invoke: (method, params, options) => call(method, params, options?.timeoutMs),
  notify: (method, params) => post("/rpc", { method, params: params ?? {} }).then(() => undefined),
  setTitle: async () => undefined,
  getTitle: async () => "live bridge",
  sendBinary: async (channel, data) => {
    const bytes = typeof data === "string" ? decodeBase64(data) : data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
    await fetch(`${base}/binary`, { method: "POST", headers: { "x-dbx-channel": channel }, body: standaloneArrayBuffer(bytes) });
  },
  onEvent: (listener) => {
    eventListeners.add(listener);
    return () => eventListeners.delete(listener);
  },
  onBinary: (listener) => {
    binaryListeners.add(listener);
    return () => binaryListeners.delete(listener);
  },
  onAppearanceChange: () => () => undefined,
  onContext: () => () => undefined,
  decodeBase64,
  encodeBase64: (value) => {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
    let binary = "";
    for (let index = 0; index < bytes.byteLength; index++) binary += String.fromCharCode(bytes[index]);
    return btoa(binary);
  },
  fileTransfer: {
    pick: (options) => post("/ft/pick", options ?? {}),
    read: async (handleId, offset, length) => post<{ dataBase64: string; length: number; eof: boolean }>("/ft/read", { handleId, offset, length }),
    beginSave: (options) => post("/ft/beginSave", options),
    write: async (handleId, offset, data) => {
      const bytes = typeof data === "string" ? decodeBase64(data) : data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      const response = await fetch(`${base}/ft/write`, {
        method: "POST",
        headers: { "x-dbx-handle": handleId, "x-dbx-offset": String(offset) },
        body: standaloneArrayBuffer(bytes),
      });
      return (await response.json()).result as { written: number; nextOffset: number };
    },
    finish: (handleId) => post("/ft/finish", { handleId }),
    cancel: (handleId) => post("/ft/cancel", { handleId }),
    onDragState: (listener) => {
      dragListeners.add(listener);
      return () => dragListeners.delete(listener);
    },
    onDrop: (listener) => {
      dropListeners.add(listener);
      return () => dropListeners.delete(listener);
    },
  },
};

export {};
