// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { nextDockerLogStreamId, useDockerLogStream, DOCKER_LOG_START_TIMEOUT_MS } from "./useDockerLogStream";
import { dockerLogOutChannel } from "../lib/dockerLogStream";

// Docker 日志流组合式（B3）：订阅先于 RPC（start 返回前的帧不丢）、二进制
// 帧解码/合流、end/error/降级 chunk、generation 作废旧闭包、stop 与作用域
// 卸载清理。宿主 api 与 invoke 全部注入，rAF 同步化以便断言。

type BinaryHandler = (event: { channel: string; data?: Uint8Array; dataBase64?: string }) => void;
type EventHandler = (event: Record<string, unknown>) => void;

function logFrame(stream: number, sequence: number, text: string): Uint8Array {
  const payload = new TextEncoder().encode(text);
  const bytes = new Uint8Array(9 + payload.length);
  bytes[0] = stream;
  new DataView(bytes.buffer).setBigUint64(1, BigInt(sequence), false);
  bytes.set(payload, 9);
  return bytes;
}

function fakeHost() {
  let binary: BinaryHandler | undefined;
  let events: EventHandler | undefined;
  return {
    host: {
      onBinary: (handler: BinaryHandler) => {
        binary = handler;
        return () => { binary = undefined; };
      },
      onEvent: (handler: EventHandler) => {
        events = handler;
        return () => { events = undefined; };
      },
      decodeBase64: (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0)),
    },
    emitBinary: (event: { channel: string; data?: Uint8Array; dataBase64?: string }) => binary?.(event),
    emitEvent: (event: Record<string, unknown>) => events?.(event),
    hasSubscribers: () => Boolean(binary || events),
  };
}

function mount(options: { invoke?: ReturnType<typeof vi.fn>; host?: ReturnType<typeof fakeHost> | null } = {}) {
  const host = options.host === null ? null : options.host ?? fakeHost();
  const onData = vi.fn();
  const onEnd = vi.fn();
  const onError = vi.fn();
  const invoke = options.invoke ?? vi.fn(async () => ({}));
  const scope = effectScope();
  const api = scope.run(() =>
    useDockerLogStream({
      onData,
      onEnd,
      onError,
      invoke: invoke as unknown as (method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<unknown>,
      api: () => (host ? (host.host as unknown as typeof window.dbxPlugin) : undefined),
    }),
  )!;
  return { api, scope, host: host as ReturnType<typeof fakeHost>, onData, onEnd, onError, invoke };
}

beforeEach(() => {
  // 帧合流走 rAF；同步化后 emit 即可断言 onData。
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});

describe("nextDockerLogStreamId", () => {
  it("keeps ids unique and within the safe channel charset", () => {
    const first = nextDockerLogStreamId(1_700_000_000_000);
    const second = nextDockerLogStreamId(1_700_000_000_000);
    expect(first).not.toBe(second);
    expect(first).toMatch(/^docker-log-[a-z0-9]+-\d+$/);
    expect(dockerLogOutChannel(first)).toBe(`docker/logs/out/${first}`);
  });
});

describe("useDockerLogStream start", () => {
  it("subscribes before the RPC and accepts frames that arrive before it returns", async () => {
    let resolveStart: (value: unknown) => void = () => {};
    const invoke = vi.fn(() => new Promise((resolve) => { resolveStart = resolve; }));
    const { api, host, onData } = mount({ invoke });
    const pending = api.start({ target: "c1" });
    // start 先 await 一次 stop（异步收尾），让出一拍后再读 requested id。
    await vi.waitFor(() => expect(api.streamId.value).toMatch(/^docker-log-/));
    const requested = api.streamId.value;
    // start 尚未返回，帧已可到达。
    host.emitBinary({ channel: dockerLogOutChannel(requested), data: logFrame(0, 1, "hello") });
    expect(onData).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(onData.mock.calls[0]![0])).toBe("hello");

    resolveStart({ streamId: "server-stream" });
    await expect(pending).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/logs/stream/start",
      { target: "c1", requestedStreamId: requested },
      { timeoutMs: DOCKER_LOG_START_TIMEOUT_MS },
    );
    expect(api.streamId.value).toBe("server-stream");
    expect(api.active.value).toBe(true);
  });

  it("decodes stdout/stderr, drops state frames, unknown tags and foreign channels", async () => {
    const { api, host, onData } = mount();
    await api.start({});
    const channel = dockerLogOutChannel(api.streamId.value);

    host.emitBinary({ channel, data: logFrame(0, 1, "out") });
    host.emitBinary({ channel, data: logFrame(1, 2, "err") });
    host.emitBinary({ channel, data: logFrame(2, 3, "state") });
    host.emitBinary({ channel, data: logFrame(9, 4, "bogus") });
    host.emitBinary({ channel: "docker/logs/out/other", data: logFrame(0, 5, "other") });
    host.emitBinary({ channel, data: undefined });

    expect(onData.mock.calls.map(([bytes]) => new TextDecoder().decode(bytes))).toEqual(["out", "err"]);
  });

  it("decodes the base64 fallback when the host ships no bytes", async () => {
    const { api, host, onData } = mount();
    await api.start({});
    const frame = logFrame(0, 1, "b64");
    let binary = "";
    for (const byte of frame) binary += String.fromCharCode(byte);
    host.emitBinary({ channel: dockerLogOutChannel(api.streamId.value), dataBase64: btoa(binary) });
    expect(new TextDecoder().decode(onData.mock.calls[0]![0])).toBe("b64");
  });

  it("reports a missing host api", async () => {
    const { api, onError } = mount({ host: null });
    await expect(api.start({})).resolves.toBe(false);
    expect(api.active.value).toBe(false);
    expect(api.error.value).toBe("Host API unavailable");
    expect(onError).toHaveBeenCalledWith("Host API unavailable");
  });

  it("reports start failures and tears the subscription down", async () => {
    const invoke = vi.fn(async () => { throw new Error("session gone"); });
    const { api, host, onError } = mount({ invoke });
    await expect(api.start({})).resolves.toBe(false);
    expect(api.active.value).toBe(false);
    expect(api.error.value).toBe("session gone");
    expect(onError).toHaveBeenCalledWith("session gone");
    expect(host.hasSubscribers()).toBe(false);
  });
});

describe("useDockerLogStream events", () => {
  it("ends the stream on docker/logs/end and ignores later frames", async () => {
    const { api, host, onData, onEnd } = mount();
    await api.start({});
    const channel = dockerLogOutChannel(api.streamId.value);
    host.emitEvent({ method: "docker/logs/end", params: { streamId: api.streamId.value, reason: "exited" } });
    expect(api.active.value).toBe(false);
    expect(api.endedReason.value).toBe("exited");
    expect(onEnd).toHaveBeenCalledWith("exited");

    host.emitBinary({ channel, data: logFrame(0, 9, "late") });
    expect(onData).not.toHaveBeenCalled();
  });

  it("keeps the stream active on docker/logs/error but surfaces the message", async () => {
    const { api, host, onError } = mount();
    await api.start({});
    host.emitEvent({ method: "docker/logs/error", params: { streamId: api.streamId.value, error: "permission denied" } });
    expect(api.active.value).toBe(true);
    expect(api.error.value).toBe("permission denied");
    expect(onError).toHaveBeenCalledWith("permission denied");
  });

  it("renders degraded docker/logs/chunk text events", async () => {
    const { api, host, onData } = mount();
    await api.start({});
    host.emitEvent({ method: "docker/logs/chunk", params: { streamId: api.streamId.value, text: "fallback\n", sequence: 3 } });
    expect(new TextDecoder().decode(onData.mock.calls[0]![0])).toBe("fallback\n");
  });

  it("ignores events for other streams and non-backend env events", async () => {
    const { api, host, onData, onEnd } = mount();
    await api.start({});
    host.emitEvent({ type: "env", params: { streamId: api.streamId.value } });
    host.emitEvent({ method: "docker/logs/end", params: { streamId: "someone-else" } });
    host.emitEvent({ method: "docker/logs/chunk", params: { streamId: "someone-else", text: "x" } });
    expect(api.active.value).toBe(true);
    expect(onData).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
  });
});

describe("useDockerLogStream stop", () => {
  it("stops the remote stream and invalidates the old subscription", async () => {
    const invoke = vi.fn(async () => ({}));
    const { api, host, onData } = mount({ invoke });
    await api.start({});
    const channel = dockerLogOutChannel(api.streamId.value);
    await api.stop();
    expect(api.active.value).toBe(false);
    expect(api.streamId.value).toBe("");
    expect(invoke).toHaveBeenCalledWith("docker/logs/stream/stop", { streamId: channel.slice("docker/logs/out/".length) }, { timeoutMs: 15_000 });

    host.emitBinary({ channel, data: logFrame(0, 9, "late") });
    expect(onData).not.toHaveBeenCalled();
  });

  it("is idempotent without a stream and skips the RPC when notify is false", async () => {
    const invoke = vi.fn(async () => ({}));
    const { api } = mount({ invoke });
    await api.stop();
    expect(invoke).not.toHaveBeenCalled();

    await api.start({});
    await api.stop({ notify: false });
    expect((invoke.mock.calls as unknown[][]).some(([method]) => method === "docker/logs/stream/stop")).toBe(false);
  });

  it("stops the previous stream when start is called again", async () => {
    const invoke = vi.fn(async () => ({}));
    const { api } = mount({ invoke });
    await api.start({});
    const first = api.streamId.value;
    await api.start({});
    expect(invoke).toHaveBeenCalledWith("docker/logs/stream/stop", { streamId: first }, { timeoutMs: 15_000 });
  });

  it("stops on scope disposal", async () => {
    const invoke = vi.fn(async () => ({}));
    const { api, scope } = mount({ invoke });
    await api.start({});
    const id = api.streamId.value;
    scope.stop();
    expect(invoke).toHaveBeenCalledWith("docker/logs/stream/stop", { streamId: id }, { timeoutMs: 15_000 });
  });
});
