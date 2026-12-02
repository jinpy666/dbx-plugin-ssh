import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DOCKER_CLI,
  DOCKER_ENGINE_STORE_KEY,
  dockerEngineParams,
  EMPTY_DOCKER_ENGINE_SETTINGS,
  loadDockerEngineSettings,
  saveDockerEngineSettings,
  validateDockerEngineSettings,
} from "./dockerEngine";
import { pluginStore } from "./pluginStore";

describe("validateDockerEngineSettings", () => {
  it("trims input and keeps empty cli legal (default docker)", () => {
    const { settings, errors } = validateDockerEngineSettings({ cli: "  ", socket: "", host: "", sudo: false });
    expect(settings).toEqual({ cli: "", socket: "", host: "", sudo: false });
    expect(errors).toEqual({});
    expect(DEFAULT_DOCKER_CLI).toBe("docker");
  });

  it("accepts podman names, full paths and both endpoint shapes", () => {
    expect(validateDockerEngineSettings({ cli: "podman", socket: "", host: "" }).errors).toEqual({});
    expect(
      validateDockerEngineSettings({ cli: "/usr/local/bin/podman", socket: "/run/user/1000/podman.sock", host: "" })
        .errors,
    ).toEqual({});
    expect(validateDockerEngineSettings({ cli: "", socket: "", host: "127.0.0.1:2375" }).errors).toEqual({});
  });

  it("rejects shell metacharacters in cli", () => {
    const { errors } = validateDockerEngineSettings({ cli: "docker; rm -rf /", socket: "", host: "" });
    expect(errors.cli).toBe("invalid");
  });

  it("rejects malformed endpoints", () => {
    expect(validateDockerEngineSettings({ cli: "", socket: "unix:///a b.sock", host: "" }).errors.endpoints).toBe(
      "invalid",
    );
    expect(validateDockerEngineSettings({ cli: "", socket: "", host: "no-port-here" }).errors.endpoints).toBe(
      "invalid",
    );
  });

  it("enforces socket/host exclusivity", () => {
    const { errors } = validateDockerEngineSettings({
      cli: "",
      socket: "/run/podman.sock",
      host: "127.0.0.1:2375",
    });
    expect(errors.endpoints).toBe("conflict");
  });
});

describe("dockerEngineParams", () => {
  it("drops empty fields so legacy calls stay untouched", () => {
    expect(dockerEngineParams({ cli: "", socket: "", host: "", sudo: false })).toEqual({});
    expect(dockerEngineParams({ cli: "podman", socket: "", host: "", sudo: false })).toEqual({ cli: "podman" });
    expect(dockerEngineParams({ cli: "podman", socket: "/run/podman.sock", host: "", sudo: false })).toEqual({
      cli: "podman",
      socket: "/run/podman.sock",
    });
  });

  it("passes sudo only when explicitly enabled", () => {
    expect(dockerEngineParams({ cli: "", socket: "", host: "", sudo: true })).toEqual({ sudo: true });
    expect(
      dockerEngineParams({ cli: "podman", socket: "", host: "127.0.0.1:2375", sudo: true }),
    ).toEqual({ cli: "podman", host: "127.0.0.1:2375", sudo: true });
    expect(dockerEngineParams({ cli: "podman", socket: "", host: "", sudo: false })).not.toHaveProperty("sudo");
  });
});

describe("pluginStore persistence", () => {
  beforeEach(() => {
    // node 环境无宿主桥/localStorage → pluginStore 为内存通道；模块级单例
    // 需要逐用例清键隔离。
    pluginStore.removeItem(DOCKER_ENGINE_STORE_KEY);
  });

  it("stores per-connection settings under the single structured key", () => {
    expect(DOCKER_ENGINE_STORE_KEY).toBe("ssh-docker-engine");
    saveDockerEngineSettings("conn-1", { cli: "podman", socket: "", host: "", sudo: false });
    const map = JSON.parse(pluginStore.getItem(DOCKER_ENGINE_STORE_KEY)!);
    expect(map["conn-1"]).toEqual({ cli: "podman", socket: "", host: "", sudo: false });
    expect(
      saveDockerEngineSettings("", { cli: "", socket: "/run/podman.sock", host: "", sudo: false }),
    ).toBeUndefined();
    expect(Object.keys(JSON.parse(pluginStore.getItem(DOCKER_ENGINE_STORE_KEY)!))).toEqual(["conn-1", "local"]);
  });

  it("round-trips saved settings and validates on load", () => {
    saveDockerEngineSettings("conn-1", { cli: "podman", socket: "", host: "127.0.0.1:2375", sudo: true });
    expect(loadDockerEngineSettings("conn-1")).toEqual({
      cli: "podman",
      socket: "",
      host: "127.0.0.1:2375",
      sudo: true,
    });
    // 损坏 JSON 整份回落空映射；非法字段在读取侧同样被过滤。
    pluginStore.setItem(DOCKER_ENGINE_STORE_KEY, "{not json");
    expect(loadDockerEngineSettings("conn-1")).toEqual(EMPTY_DOCKER_ENGINE_SETTINGS);
    pluginStore.setItem(
      DOCKER_ENGINE_STORE_KEY,
      JSON.stringify({
        evil: { cli: 42, socket: "/ok.sock", host: "evil; host" },
      }),
    );
    // socket/host 同时存在触发互斥校验：两者一并剔除（无法判定保谁）。
    expect(loadDockerEngineSettings("evil")).toEqual({ cli: "", socket: "", host: "", sudo: false });
  });

  it("normalizes missing or non-boolean sudo to false", () => {
    // 存量数据早于 sudo 字段：读取侧补 false，不因缺字段整份失效。
    pluginStore.setItem(
      DOCKER_ENGINE_STORE_KEY,
      JSON.stringify({ legacy: { cli: "podman", socket: "", host: "" } }),
    );
    expect(loadDockerEngineSettings("legacy")).toEqual({ cli: "podman", socket: "", host: "", sudo: false });
    pluginStore.setItem(
      DOCKER_ENGINE_STORE_KEY,
      JSON.stringify({ weird: { cli: "", socket: "", host: "", sudo: "yes" } }),
    );
    expect(loadDockerEngineSettings("weird").sudo).toBe(false);
  });

  it("falls back to empty settings for unknown connections", () => {
    expect(loadDockerEngineSettings("never-saved")).toEqual(EMPTY_DOCKER_ENGINE_SETTINGS);
  });
});
