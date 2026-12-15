#!/usr/bin/env node
/**
 * e2e_transfer_live.mjs — the real workbench, a real sidecar, a real sshd.
 *
 * The unit tests cover the transfer loops with stubs and the smoke scripts
 * drive the sidecar directly; nothing exercised the two together. This runs
 * the actual frontend bundle (vite dev server, `live.html?live=…`) in headless
 * Chrome against the actual sidecar binary and the SSH test container, and
 * operates the transfer UI the way a user would (toolbar button, context
 * menu, pause/cancel buttons) over the DevTools protocol — no npm dependency
 * (Node 22 ships a WebSocket client; playwright-core is not needed).
 *
 * A small bridge in this script plays the host: it owns the sidecar's stdio,
 * answers the host-key challenge, forwards the workbench's RPC/binary frames,
 * streams events back over SSE, and implements the host's `fileTransfer`
 * (pick → real files, read → real bytes as base64). `--ipc-delay-ms` adds
 * latency to every message that crosses the bridge, to see how much the
 * staging leg depends on it (the one number that cannot be measured without
 * the real host).
 *
 * What it checks (each with a byte-for-byte SHA-256 check):
 *   1. upload through the host picker (fileTransfer.read path) completes, and
 *      the remote file matches;
 *   2. download through the context menu completes autonomously — no
 *      `sftp/download/next`, no binary frame crosses the bridge — and the
 *      local file matches;
 *   3. pause holds the download and resume finishes it;
 *   4. cancel mid-download leaves no partial file.
 *
 * Usage:
 *   docker start dbx-ssh-test   # linuxserver/openssh-server on 127.0.0.1:2222
 *   DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh \
 *       node scripts/e2e_transfer_live.mjs [--mb 64] [--ipc-delay-ms 2]
 *   CHROME_BIN overrides the browser; SKIPs (exit 0) when Chrome or the
 *   container is unavailable.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const MB = 1024 * 1024;

function parseArgs(argv) {
  const out = { mb: 64, ipcDelayMs: 0, port: 2222, keep: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => argv[++index];
    if (arg === "--mb") out.mb = Number(value());
    else if (arg === "--ipc-delay-ms") out.ipcDelayMs = Number(value());
    else if (arg === "--port") out.port = Number(value());
    else if (arg === "--keep") out.keep = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

function skip(reason) {
  console.log(`SKIP: ${reason}`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Host side of the sidecar protocol (stdio, 5-byte frame header).
// ---------------------------------------------------------------------------
const FRAME_JSON = 0;
const FRAME_BINARY = 1;

class Sidecar {
  constructor(binary, dataDir) {
    this.pending = new Map();
    this.nextId = 1;
    this.listeners = new Set();
    this.buffer = Buffer.alloc(0);
    this.child = spawn(binary, [], { env: { ...process.env, DBX_PLUGIN_DATA_DIR: dataDir }, stdio: ["pipe", "pipe", "pipe"] });
    // stderr is for humans: keep it, nobody reads it in a pipe else it may block.
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString();
    });
    this.child.stdout.on("data", (chunk) => this.push(chunk));
    this.child.on("exit", (code) => {
      for (const { reject } of this.pending.values()) reject(new Error(`sidecar exited (${code})`));
      this.pending.clear();
    });
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 5) return;
      const kind = this.buffer[0];
      const length = this.buffer.readUInt32BE(1);
      if (this.buffer.length < 5 + length) return;
      const payload = this.buffer.subarray(5, 5 + length);
      this.buffer = this.buffer.subarray(5 + length);
      if (kind === FRAME_BINARY) {
        const channelLength = payload.readUInt16BE(0);
        const channel = payload.subarray(2, 2 + channelLength).toString();
        const data = payload.subarray(2 + channelLength);
        for (const listener of this.listeners) listener({ binary: { channel, data } });
        continue;
      }
      const message = JSON.parse(payload.toString());
      if (message.id !== undefined && message.method === undefined) {
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(Object.assign(new Error(String(message.error.message || "sidecar error")), { data: message.error.data }));
        else waiter.resolve(message.result);
        continue;
      }
      if (message.id !== undefined && message.method !== undefined) {
        // A plugin-initiated Host API request: nothing here needs one.
        this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "live bridge has no host API" } });
        continue;
      }
      // Notification. The host answers the host-key challenge itself so the
      // workbench never sees a prompt; everything else is forwarded.
      if (message.method === "connection/challenge") {
        const params = message.params?.params ?? message.params ?? {};
        this.request("ssh/host-key/resolve", { challengeId: params.challengeId, operationId: params.operationId, accept: true, remember: true }).catch(() => undefined);
        continue;
      }
      for (const listener of this.listeners) listener({ event: message });
    }
  }

  send(message) {
    const payload = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(5);
    header[0] = FRAME_JSON;
    header.writeUInt32BE(payload.length, 1);
    this.child.stdin.write(header);
    this.child.stdin.write(payload);
  }

  sendBinary(channel, data) {
    const name = Buffer.from(channel);
    const payload = Buffer.alloc(2 + name.length + data.length);
    payload.writeUInt16BE(name.length, 0);
    name.copy(payload, 2);
    data.copy(payload, 2 + name.length);
    const header = Buffer.alloc(5);
    header[0] = FRAME_BINARY;
    header.writeUInt32BE(payload.length, 1);
    this.child.stdin.write(header);
    this.child.stdin.write(payload);
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  close() {
    this.child.kill();
  }
}

// ---------------------------------------------------------------------------
// Bridge: HTTP + SSE face of the "host" the workbench talks to.
// ---------------------------------------------------------------------------
function startBridge({ sidecar, connection, pickQueue, log, config }) {
  const streams = new Set();
  const handles = new Map();
  // fileTransfer.read calls in flight right now / at peak: the reader must
  // never have more than one outstanding (hosts may not be reentrant).
  const readInFlight = { now: 0, peak: 0 };
  log.readInFlight = readInFlight;
  let nextHandle = 1;

  const sse = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of streams) stream.write(frame);
  };
  const deliver = (event, data) => {
    const forward = () => sse(event, data);
    if (config.ipcDelayMs > 0) setTimeout(forward, config.ipcDelayMs);
    else forward();
  };
  sidecar.listeners.add(({ event, binary }) => {
    if (event) {
      log.events.push({ t: performance.now(), method: event.method, params: event.params });
      deliver("event", event);
    } else {
      log.binaryOut.push({ t: performance.now(), channel: binary.channel, bytes: binary.data.length });
      deliver("binary", { channel: binary.channel, dataBase64: binary.data.toString("base64") });
    }
  });

  const readBody = (request) => new Promise((resolvePromise, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolvePromise(Buffer.concat(chunks)));
    request.on("error", reject);
  });

  const openHandle = (path) => {
    const handleId = `live-${nextHandle++}`;
    handles.set(handleId, { path, fd: openSync(path, "r"), offset: 0 });
    return handleId;
  };

  const server = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Access-Control-Allow-Headers", "content-type, x-dbx-channel, x-dbx-handle, x-dbx-offset");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }
    const url = new URL(request.url, "http://bridge");
    const json = async (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === "/context") {
        // What the host pushes to the workbench: no secrets, the lifecycle
        // below already carried them to the sidecar.
        return json(200, {
          connectionId: connection.id,
          workbenchId: "live-workbench",
          restored: false,
          connection: { name: "live bridge", host: connection.host, port: connection.port, username: connection.username, readOnly: false },
        });
      }
      if (url.pathname === "/events") {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        response.write(": connected\n\n");
        streams.add(response);
        request.on("close", () => streams.delete(response));
        return;
      }
      if (url.pathname === "/binary") {
        const body = await readBody(request);
        const channel = request.headers["x-dbx-channel"] || "";
        if (config.ipcDelayMs > 0) await sleep(config.ipcDelayMs);
        sidecar.sendBinary(channel, body);
        log.binaryIn.push({ t: performance.now(), channel, bytes: body.length });
        return json(200, { result: null });
      }
      if (url.pathname === "/rpc") {
        const { method, params } = JSON.parse((await readBody(request)).toString());
        const started = performance.now();
        const entry = { method, t: started, ms: 0, ok: false, pending: true };
        log.rpc.push(entry);
        let outcome;
        try {
          outcome = { result: await sidecar.request(method, params) };
        } catch (error) {
          outcome = { error: { message: error.message, data: error.data } };
        }
        if (config.ipcDelayMs > 0) await sleep(config.ipcDelayMs);
        entry.ms = performance.now() - started;
        entry.ok = "result" in outcome;
        entry.pending = false;
        return json(200, outcome);
      }
      // ---- host fileTransfer over real files -------------------------------
      if (url.pathname === "/ft/pick") {
        const entry = pickQueue.shift();
        return json(200, { result: { files: entry ? entry.files : [] } });
      }
      if (url.pathname === "/ft/read") {
        const { handleId, offset, length } = JSON.parse((await readBody(request)).toString());
        readInFlight.now += 1;
        readInFlight.peak = Math.max(readInFlight.peak, readInFlight.now);
        const handle = handles.get(handleId);
        if (!handle) {
          readInFlight.now -= 1;
          return json(200, { error: { message: `file handle ${handleId} is closed` } });
        }
        const size = statSync(handle.path).size;
        const wanted = Math.max(0, Math.min(length ?? size - offset, size - offset));
        const buffer = Buffer.alloc(wanted);
        const read = wanted ? readSync(handle.fd, buffer, 0, wanted, offset) : 0;
        handle.offset = offset + read;
        const entry = { t: performance.now(), offset, length: length ?? null, bytes: read };
        log.reads.push(entry);
        if (config.ipcDelayMs > 0) await sleep(config.ipcDelayMs);
        readInFlight.now -= 1;
        return json(200, { result: { dataBase64: buffer.subarray(0, read).toString("base64"), length: read, eof: offset + read >= size } });
      }
      if (url.pathname === "/ft/cancel") {
        const { handleId } = JSON.parse((await readBody(request)).toString());
        const handle = handles.get(handleId);
        if (handle) {
          closeSync(handle.fd);
          handles.delete(handleId);
        }
        return json(200, { result: null });
      }
      if (url.pathname === "/ft/beginSave") {
        const { name } = JSON.parse((await readBody(request)).toString());
        const path = join(config.saveDir, name);
        const handleId = `save-${nextHandle++}`;
        handles.set(handleId, { path, fd: openSync(path, "w"), offset: 0, save: true });
        return json(200, { result: { handleId, chunkBytes: 256 * 1024 } });
      }
      if (url.pathname === "/ft/write") {
        const handle = handles.get(request.headers["x-dbx-handle"]);
        const offset = Number(request.headers["x-dbx-offset"] || 0);
        const body = await readBody(request);
        writeSync(handle.fd, body, 0, body.length, offset);
        return json(200, { result: { written: body.length, nextOffset: offset + body.length } });
      }
      if (url.pathname === "/ft/finish") {
        const { handleId } = JSON.parse((await readBody(request)).toString());
        const handle = handles.get(handleId);
        closeSync(handle.fd);
        handles.delete(handleId);
        return json(200, { result: null });
      }
      // ---- driver controls -------------------------------------------------
      if (url.pathname === "/__control/pick") {
        const { paths } = JSON.parse((await readBody(request)).toString());
        const files = paths.map((path) => {
          const handleId = openHandle(path);
          return { handleId, name: basename(path), size: statSync(path).size, contentType: "application/octet-stream" };
        });
        pickQueue.push({ files });
        return json(200, { result: { files } });
      }
      if (url.pathname === "/__control/config") {
        Object.assign(config, JSON.parse((await readBody(request)).toString()));
        return json(200, { result: { ...config } });
      }
      if (url.pathname === "/__control/drop") {
        const { paths } = JSON.parse((await readBody(request)).toString());
        const files = paths.map((path) => ({ handleId: openHandle(path), name: basename(path), size: statSync(path).size, contentType: "application/octet-stream" }));
        sse("control", { kind: "drop", files });
        return json(200, { result: { files } });
      }
      if (url.pathname === "/__control/rpc") {
        const { method, params } = JSON.parse((await readBody(request)).toString());
        try {
          return json(200, { result: await sidecar.request(method, params ?? {}) });
        } catch (error) {
          return json(200, { error: { message: error.message, data: error.data } });
        }
      }
      if (url.pathname === "/__control/log") {
        return json(200, { rpc: log.rpc, events: log.events, binaryIn: log.binaryIn, binaryOut: log.binaryOut, reads: log.reads });
      }
      if (url.pathname === "/__control/reset") {
        for (const list of Object.values(log)) if (Array.isArray(list)) list.length = 0;
        readInFlight.now = 0;
        readInFlight.peak = 0;
        return json(200, { result: null });
      }
      return json(404, { error: { message: `no such bridge route: ${url.pathname}` } });
    } catch (error) {
      return json(200, { error: { message: error.message } });
    }
  });
  return new Promise((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

const basename = (path) => path.split(/[\\/]/).pop();

// ---------------------------------------------------------------------------
// Headless Chrome over the DevTools protocol.
// ---------------------------------------------------------------------------
async function launchChrome() {
  const candidates = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean);
  const binary = candidates.find((candidate) => existsSync(candidate));
  if (!binary) return undefined;
  const profile = mkdtempSync(join(tmpdir(), "dbx-e2e-chrome-"));
  const port = 9300 + Math.floor(Math.random() * 500);
  const child = spawn(binary, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=1440,900", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "about:blank"], { stdio: "ignore" });
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      return { child, port, profile, version };
    } catch {
      if (Date.now() > deadline) throw new Error("Chrome did not expose its DevTools port");
      await sleep(200);
    }
  }
}

function connectCdp(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  let nextId = 1;
  const consoleErrors = [];
  const ready = new Promise((resolvePromise, reject) => {
    socket.addEventListener("open", resolvePromise);
    socket.addEventListener("error", reject);
  });
  socket.addEventListener("message", (frame) => {
    const message = JSON.parse(frame.data);
    if (message.id !== undefined) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") consoleErrors.push(message.params.exceptionDetails.text + " " + (message.params.exceptionDetails.exception?.description || ""));
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "));
    }
  });
  const send = (method, params = {}) => new Promise((resolvePromise, reject) => {
    const id = nextId++;
    pending.set(id, { resolve: resolvePromise, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    send,
    consoleErrors,
    async open(url) {
      await ready;
      await send("Runtime.enable");
      await send("Page.enable");
      await send("Page.navigate", { url });
    },
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
    async waitFor(expression, timeoutMs = 30000, label = expression) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = await this.evaluate(expression).catch(() => undefined);
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
        await sleep(150);
      }
    },
    close: () => socket.close(),
  };
}

// ---------------------------------------------------------------------------
// The walkthrough.
// ---------------------------------------------------------------------------
async function main() {
  const binary = process.env.DBX_PLUGIN_SIDECAR || join(ROOT, "backend/target/release/dbx-plugin-ssh");
  if (!existsSync(binary)) skip(`sidecar binary not found: ${binary} (build it or set DBX_PLUGIN_SIDECAR)`);
  // The container speaks SSH: any banner back means it is up.
  const sshUp = await new Promise((resolvePromise) => {
    const socket = net.connect({ host: "127.0.0.1", port: args.port });
    socket.on("data", () => { socket.destroy(); resolvePromise(true); });
    socket.on("error", () => resolvePromise(false));
    socket.setTimeout(2000, () => { socket.destroy(); resolvePromise(false); });
  });
  if (!sshUp) skip(`SSH test container is not listening on 127.0.0.1:${args.port} (docker start dbx-ssh-test)`);
  const chrome = await launchChrome();
  if (!chrome) skip("Chrome not found (set CHROME_BIN)");

  const work = mkdtempSync(join(tmpdir(), "dbx-e2e-live-"));
  const dataDir = join(work, "data");
  const downloadDir = join(work, "downloads");
  const saveDir = join(work, "saves");
  const uploadDir = join(work, "upload-source");
  for (const dir of [dataDir, downloadDir, saveDir, uploadDir]) mkdirSync(dir, { recursive: true });

  const failures = [];
  const check = (name, ok, detail = "") => {
    console.log(`    ${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
    if (!ok) failures.push(name);
  };

  const vite = startVite();
  const sidecar = new Sidecar(binary, dataDir);
  const log = { rpc: [], events: [], binaryIn: [], binaryOut: [], reads: [] };
  const config = { ipcDelayMs: args.ipcDelayMs, saveDir };
  const connection = {
    id: "live-connection", name: "live bridge", db_type: "ssh", host: "127.0.0.1", port: args.port, username: "sshuser", password: "DbxTest2026",
    external_config: { authentication: "password" },
  };
  const bridge = await startBridge({ sidecar, connection, pickQueue: [], log, config });
  let cdp;
  try {
    await sidecar.request("plugin/initialize", { host: { protocolVersions: [1] } });
    // The lifecycle the real host sends before the workbench page exists.
    await sidecar.request("connection/connect", {
      provider: { id: "io.dbx.ssh-sftp.connection", databaseType: "ssh" },
      connection,
      runtime: { host: connection.host, port: connection.port },
    });
    await sidecar.request("local/preferences/set", { transfer_compress_mode: "off", downloadDir, downloadUseDefaultDir: true, downloadConflictPolicy: "overwrite" });
    const rpc = async (method, params) => {
      const outcome = await (await fetch(`${bridge.origin}/__control/rpc`, { method: "POST", body: JSON.stringify({ method, params }) })).json();
      if (outcome.error) throw new Error(outcome.error.message);
      return outcome.result;
    };

    const viteUrl = await vite.ready;
    const page = await (await fetch(`http://127.0.0.1:${chrome.port}/json/new?about:blank`, { method: "PUT" })).json();
    cdp = connectCdp(page.webSocketDebuggerUrl);
    const pageUrl = `${viteUrl}live.html?live=${bridge.origin}&render=dom&locale=en`;
    console.log(`    page: ${pageUrl}`);
    await cdp.open(pageUrl);

    // ---- boot: session opened, SFTP panel opened and populated -----------
    try {
      // Let the workbench finish connecting first (interacting mid-boot is its
      // own scenario); then open the file pane like a user would — it starts
      // collapsed (a preference).
      const sessionDeadline = Date.now() + 60000;
      while (!log.rpc.some((entry) => entry.method === "ssh/session/open" && entry.ok)) {
        if (Date.now() > sessionDeadline) throw new Error("workbench did not open a session");
        await sleep(150);
      }
      await cdp.waitFor("!!document.querySelector('button[title=\"Open SFTP panel\"], .path-bar .path-crumbs')", 60000, "toolbar");
      await cdp.evaluate("(document.querySelector('button[title=\"Open SFTP panel\"]') ?? { click() {} }).click()");
      await cdp.waitFor("!!document.querySelector('.path-bar .path-crumbs')", 60000, "SFTP panel");
    } catch (error) {
      // Dump what the page shows so a boot failure is diagnosable from the log.
      console.log("    page text:", (await cdp.evaluate("document.body.innerText.slice(0, 600)")).replace(/\s+/g, " "));
      console.log("    console:", cdp.consoleErrors.slice(0, 8).join(" | ").slice(0, 1200));
      console.log("    rpc:", log.rpc.map((entry) => `${entry.method}${entry.ok ? "" : "!"}`).join(" "));
      console.log("    events:", log.events.map((event) => event.method).join(" "));
      console.log("    sidecar stderr:", sidecar.stderr.slice(-1500));
      throw error;
    }
    const sessionRpc = log.rpc.find((entry) => /^ssh\/session\/(open|attach)$/.test(entry.method) && entry.ok);
    check("workbench opened a session through the live sidecar", !!sessionRpc, sessionRpc ? sessionRpc.method : log.rpc.map((entry) => entry.method).join(" "));
    const sessionId = await (async () => {
      // The response bodies are not in the log; ask the sidecar.
      const sessions = await rpc("ssh/sessions/list", {});
      return (sessions.sessions?.[0]?.sessionId) ?? (Array.isArray(sessions) ? sessions[0]?.sessionId : undefined);
    })();
    const remoteDir = `$HOME/dbx-e2e-${Date.now()}`;
    await rpc("ssh/exec", { sessionId, command: `mkdir -p ${remoteDir} && cd ${remoteDir} && pwd` });
    const remotePath = (await rpc("ssh/exec", { sessionId, command: `cd ${remoteDir} && pwd` })).output.trim().split("\n").pop();
    await cdp.evaluate(`(async () => {
      document.querySelector('.path-bar .path-crumbs').click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const input = document.querySelector('.path-bar input');
      input.value = ${JSON.stringify(remotePath)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor(`document.querySelector('.path-crumbs .current')?.textContent.trim() === ${JSON.stringify(remotePath.split("/").pop())}`, 30000, "SFTP panel navigated to the test directory");

    // ---- 1. upload through the host picker -------------------------------
    console.log(`\n==> upload ${args.mb} MiB through the host picker (ipc delay ${config.ipcDelayMs} ms)`);
    const uploadPath = join(uploadDir, `e2e-${Date.now()}.bin`);
    const uploadBytes = randomBytes(args.mb * MB);
    writeSync(openSync(uploadPath, "w"), uploadBytes);
    const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
    await fetch(`${bridge.origin}/__control/pick`, { method: "POST", body: JSON.stringify({ paths: [uploadPath] }) });
    await fetch(`${bridge.origin}/__control/reset`, { method: "POST" });
    await cdp.evaluate(`document.querySelector('button.icon-teal[title^="Upload"]').click()`);
    const uploadDone = await waitForTerminal(log, "upload", 600000);
    const uploadStart = log.rpc.find((entry) => entry.method === "sftp/upload/start");
    const uploadFinish = log.rpc.find((entry) => entry.method === "sftp/upload/finish");
    const remoteDigest = (await rpc("ssh/exec", { sessionId, command: `sha256sum '${remotePath}/${basename(uploadPath)}'` })).output.trim().split(/\s+/)[0];
    check("uploaded file matches byte for byte", uploadDone.status === "completed" && remoteDigest === sha(uploadBytes), `status=${uploadDone.status}`);
    const stagingMs = uploadFinish ? uploadFinish.t - uploadStart.t : NaN;
    const pushMs = uploadDone.t - (uploadFinish?.t ?? uploadStart.t);
    console.log(`    staging ${args.mb} MiB in ${(stagingMs / 1000).toFixed(2)} s (${(args.mb / (stagingMs / 1000)).toFixed(0)} MiB/s), ${log.reads.length} fileTransfer.read calls; push ${ (pushMs / 1000).toFixed(2)} s`);
    check("upload chunks crossed the bridge in a windowed stream", log.binaryIn.filter((frame) => frame.channel.startsWith("sftp/upload/")).length === Math.ceil(args.mb * MB / (1024 * 1024)), `${log.binaryIn.length} frames`);
    // One 1 MiB read per 1 MiB chunk, plus the read past the end of the file.
    check("reads were batched into 1 MiB pieces", log.reads.length <= args.mb + 1, `${log.reads.length} reads for ${args.mb} MiB`);
    check("every read was in flight alone (one outstanding read at a time)", log.readInFlight.peak <= 1);

    // ---- 2. autonomous download -----------------------------------------
    console.log("\n==> download through the context menu");
    await fetch(`${bridge.origin}/__control/reset`, { method: "POST" });
    await cdp.waitFor(`[...document.querySelectorAll('button.file-row .file-name')].some((node) => node.textContent.includes(${JSON.stringify(basename(uploadPath))}))`, 30000, "uploaded file listed");
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('button.file-row')].find((node) => node.querySelector('.file-name').textContent.includes(${JSON.stringify(basename(uploadPath))}));
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
      return true;
    })()`);
    await cdp.waitFor(`[...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent.trim() === 'Download')`, 10000, "context menu");
    await cdp.evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent.trim() === 'Download').click()`);
    const downloadDone = await waitForTerminal(log, "download", 600000);
    const localBytes = readFileSync(join(downloadDir, basename(uploadPath)));
    check("downloaded file matches byte for byte", downloadDone.status === "completed" && sha(localBytes) === sha(uploadBytes), `status=${downloadDone.status}`);
    const nextCalls = log.rpc.filter((entry) => entry.method === "sftp/download/next").length;
    const downloadFrames = log.binaryOut.filter((frame) => frame.channel.startsWith("sftp/download/")).length;
    const downloadStart = log.rpc.find((entry) => entry.method === "sftp/download/start");
    console.log(`    download ${args.mb} MiB in ${((downloadDone.t - downloadStart.t) / 1000).toFixed(2)} s (${(args.mb / ((downloadDone.t - downloadStart.t) / 1000)).toFixed(0)} MiB/s), ${nextCalls} next RPCs, ${downloadFrames} binary frames back`);
    check("no chunk round trips and no bytes crossed the bridge", nextCalls === 0 && downloadFrames === 0, `${nextCalls} next calls, ${downloadFrames} binary frames`);
    check("the completed event carried the local path", typeof downloadDone.localPath === "string" && existsSync(downloadDone.localPath));
    check("the panel shows the finished download with its path", await cdp.evaluate(`[...document.querySelectorAll('article.transfer-card')].some((card) => card.textContent.includes(${JSON.stringify(basename(uploadPath))}))`));

    // ---- 3 + 4. pause/resume and cancel on a rate-limited download -------
    const remoteBig = `${remotePath}/big-${Date.now()}.bin`;
    await rpc("ssh/exec", { sessionId, command: `head -c ${64 * MB} /dev/urandom > '${remoteBig}'` });
    const bigDigest = (await rpc("ssh/exec", { sessionId, command: `sha256sum '${remoteBig}'` })).output.trim().split(/\s+/)[0];
    for (const scenario of ["pause", "cancel"]) {
      console.log(`\n==> ${scenario} mid-download (rate-limited to 4 MiB/s)`);
      await rpc("local/preferences/set", { transfer_download_limit_kib: 4096 });
      await fetch(`${bridge.origin}/__control/reset`, { method: "POST" });
      await cdp.evaluate(`(async () => {
        const refresh = document.querySelector('section.sftp-pane button.icon-cyan');
        if (!refresh) throw new Error('refresh button not found');
        refresh.click();
        await new Promise((resolve) => setTimeout(resolve, 400));
        const row = [...document.querySelectorAll('button.file-row')].find((node) => node.querySelector('.file-name').textContent.includes(${JSON.stringify(basename(remoteBig))}));
        if (!row) throw new Error('big file not listed');
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }));
        await new Promise((resolve) => setTimeout(resolve, 150));
        [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent.trim() === 'Download').click();
        return true;
      })()`);
      await sleep(1500);
      if (scenario === "pause") {
        const paused = await cdp.evaluate(`(() => { const button = document.querySelector('article.transfer-card button[title="Pause"]'); if (!button) return false; button.click(); return true; })()`);
        check("pause button present and clicked", paused);
        const before = lastProgress(log, "download");
        await sleep(2500);
        const after = lastProgress(log, "download");
        check("paused download stops advancing", before > 0 && after - before < 4 * MB, `transferred ${before} -> ${after} over 2.5 s at 4 MiB/s`);
        check("pause reached the sidecar", log.rpc.some((entry) => entry.method === "sftp/transfer/pause" && entry.ok));
        await cdp.waitFor(`!!document.querySelector('article.transfer-card button[title="Resume"]')`, 10000, "resume button");
        await cdp.evaluate(`document.querySelector('article.transfer-card button[title="Resume"]').click()`);
        const done = await waitForTerminal(log, "download", 120000);
        const bytes = readFileSync(join(downloadDir, basename(remoteBig)));
        check("resumed download completes byte for byte", done.status === "completed" && sha(bytes) === bigDigest);
      } else {
        await cdp.evaluate(`document.querySelector('article.transfer-card button[title="Cancel"]').click()`);
        const done = await waitForTerminal(log, "download", 30000, "cancelled");
        await sleep(800);
        const leftovers = readdirSync(downloadDir).filter((name) => name.includes(basename(remoteBig)) && name !== basename(remoteBig));
        check("cancelled download leaves no partial file", done.status === "cancelled" && leftovers.length === 0, `status=${done.status} ${leftovers}`);
        check("the card shows cancelled", await cdp.evaluate(`[...document.querySelectorAll('article.transfer-card')].some((card) => /cancelled/i.test(card.textContent))`));
      }
      await rpc("local/preferences/set", { transfer_download_limit_kib: 0 });
      try {
        unlinkSync(join(downloadDir, basename(remoteBig)));
      } catch {
        // the cancelled run never produced one
      }
    }

    const realErrors = cdp.consoleErrors.filter((text) => !/favicon|Download the React DevTools|\[vite\]/.test(text));
    check("no page exceptions or console errors", realErrors.length === 0, realErrors.slice(0, 3).join(" | ").slice(0, 300));
  } catch (error) {
    // Anything unexpected: leave the evidence in the log.
    if (cdp) {
      console.log("    console:", cdp.consoleErrors.slice(0, 8).join(" | ").slice(0, 1500));
      console.log("    page text:", (await cdp.evaluate("document.body.innerText.slice(0, 500)").catch(() => "")).replace(/\s+/g, " "));
    }
    console.log("    rpc:", log.rpc.map((entry) => `${entry.method}${entry.ok ? "" : "!"}`).join(" "));
    console.log("    events:", log.events.map((event) => event.method).join(" "));
    console.log("    sidecar stderr:", sidecar.stderr.slice(-2500));
    throw error;
  } finally {
    cdp?.close();
    sidecar.close();
    bridge.server.close();
    vite.child.kill();
    chrome.child.kill();
    await sleep(500); // let Chrome release its profile before it is removed
    if (args.keep) console.log(`    kept ${work}`);
    else rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 });
  }

  if (failures.length) {
    console.log(`\nFAILED: ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log(`\nall live transfer checks passed (ipc delay ${args.ipcDelayMs} ms)`);
}

/** Resolves on the terminal progress event of a transfer with `direction`. */
async function waitForTerminal(log, direction, timeoutMs, expected = "completed") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const terminal = [...log.events].reverse().find((event) => event.method === "sftp/transfer/progress" && event.params.direction === direction && ["completed", "failed", "cancelled"].includes(event.params.status));
    if (terminal) {
      if (terminal.params.status !== expected) throw new Error(`${direction} ended ${terminal.params.status} (expected ${expected}): ${terminal.params.error || ""}`);
      return { ...terminal.params, t: terminal.t };
    }
    if (Date.now() > deadline) throw new Error(`${direction} did not reach a terminal state`);
    await sleep(100);
  }
}

function lastProgress(log, direction) {
  const event = [...log.events].reverse().find((entry) => entry.method === "sftp/transfer/progress" && entry.params.direction === direction);
  return Number(event?.params.transferred ?? 0);
}

function startVite() {
  const port = 5200 + Math.floor(Math.random() * 300);
  // E2E_FRONTEND_DIR runs the walkthrough against another checkout (the
  // baseline, for a before/after under the same emulated bridge latency).
  const frontend = process.env.E2E_FRONTEND_DIR || join(ROOT, "frontend");
  const child = spawn(process.execPath, [join(ROOT, "frontend/node_modules/vite/bin/vite.js"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"], { cwd: frontend, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const ready = new Promise((resolvePromise, reject) => {
    const deadline = setTimeout(() => reject(new Error(`vite dev server did not start:\n${output.slice(-800)}`)), 60000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("Local:")) {
        clearTimeout(deadline);
        resolvePromise(`http://127.0.0.1:${port}/`);
      }
    });
    child.stderr.on("data", (chunk) => (output += chunk.toString()));
    child.on("exit", (code) => { clearTimeout(deadline); reject(new Error(`vite exited (${code})`)); });
  });
  return { child, ready };
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
