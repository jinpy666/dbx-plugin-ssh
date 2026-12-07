// 容器创建表单解析：命令/环境变量/端口/挂载的错误聚合与请求组装。
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DOCKER_CREATE_DRAFT,
  buildDockerCreateRequest,
  parseDockerCommandLines,
  parseDockerEnvLines,
  parseDockerMountLines,
  parseDockerPortLines,
} from "./dockerCreate";

describe("parseDockerCommandLines", () => {
  it("drops blank lines and trims each argument line", () => {
    expect(parseDockerCommandLines(" sh \n\n -c \n echo hi \n")).toEqual(["sh", "-c", "echo hi"]);
  });
});

describe("parseDockerEnvLines", () => {
  it("accepts KEY=VALUE and keeps the value after the first equals", () => {
    const parsed = parseDockerEnvLines("FOO=bar\nTOKEN=a=b\n");
    expect(parsed.errors).toEqual([]);
    expect(parsed.entries).toEqual(["FOO=bar", "TOKEN=a=b"]);
  });

  it("reports missing equals and invalid keys", () => {
    const parsed = parseDockerEnvLines("NOEQUALS\n1KEY=x\nOK=1\n");
    expect(parsed.entries).toEqual(["OK=1"]);
    expect(parsed.errors).toHaveLength(2);
  });
});

describe("parseDockerPortLines", () => {
  it("accepts container, host:container and hostIp:host:container forms", () => {
    const parsed = parseDockerPortLines("80\n8080:80\n127.0.0.1:8443:443/tcp\n53:53/udp\n");
    expect(parsed.errors).toEqual([]);
    expect(parsed.ports).toEqual([
      { containerPort: 80, protocol: "tcp" },
      { hostPort: 8080, containerPort: 80, protocol: "tcp" },
      { hostIp: "127.0.0.1", hostPort: 8443, containerPort: 443, protocol: "tcp" },
      { hostPort: 53, containerPort: 53, protocol: "udp" },
    ]);
  });

  it("rejects bad ports, protocols and host-ip-without-port", () => {
    const parsed = parseDockerPortLines("0\n70000:80\n80/sctp\n127.0.0.1::80\n");
    expect(parsed.ports).toEqual([]);
    expect(parsed.errors).toHaveLength(4);
  });
});

describe("parseDockerMountLines", () => {
  it("detects bind vs volume and the read-only flag", () => {
    const parsed = parseDockerMountLines("/srv/app:/app\npgdata:/var/lib/postgresql/data:ro\n");
    expect(parsed.errors).toEqual([]);
    expect(parsed.mounts).toEqual([
      { type: "bind", source: "/srv/app", target: "/app" },
      { type: "volume", source: "pgdata", target: "/var/lib/postgresql/data", readOnly: true },
    ]);
  });

  it("rejects relative targets and unsupported modes", () => {
    const parsed = parseDockerMountLines("data:relative\n/srv/app:/app:rw\n");
    expect(parsed.mounts).toEqual([]);
    expect(parsed.errors).toHaveLength(2);
  });
});

describe("buildDockerCreateRequest", () => {
  it("assembles a full request from the draft", () => {
    const parsed = buildDockerCreateRequest({
      ...DEFAULT_DOCKER_CREATE_DRAFT,
      name: "web",
      image: "nginx:1.27",
      command: "sh\n-c\necho hi",
      environment: "FOO=bar",
      ports: "8080:80",
      mounts: "data:/data:ro",
      network: "app-net",
      restartPolicy: "unless-stopped",
      start: false,
    });
    expect(parsed.errors).toEqual([]);
    expect(parsed.request).toEqual({
      name: "web",
      image: "nginx:1.27",
      command: ["sh", "-c", "echo hi"],
      environment: ["FOO=bar"],
      ports: [{ hostPort: 8080, containerPort: 80, protocol: "tcp" }],
      mounts: [{ type: "volume", source: "data", target: "/data", readOnly: true }],
      network: "app-net",
      restartPolicy: "unless-stopped",
      start: false,
    });
  });

  it("aggregates every field error and returns no request", () => {
    const parsed = buildDockerCreateRequest({
      ...DEFAULT_DOCKER_CREATE_DRAFT,
      name: "",
      image: "",
      environment: "NOEQUALS",
      ports: "0",
      mounts: "data:relative",
      network: "bad/network",
    });
    expect(parsed.request).toBeNull();
    expect(parsed.errors.length).toBeGreaterThanOrEqual(6);
  });
});
