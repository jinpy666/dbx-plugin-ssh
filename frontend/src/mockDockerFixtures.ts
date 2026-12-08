/**
 * Docker 面板 mock 夹具（B2 容器指标）：镜像 sidecar `docker/stats` 的响应
 * 形状，供 mock.html 视觉走查与前端单测使用。只在 mockDbxHost 里被调用，
 * 生产构建不打包（mockDbxHost 仅在 `?mock` 模式动态加载）。
 *
 * 契约（docs/PROTOCOL.zh-CN.md「Docker 管理面板」）：
 * `{available, needsSudo, sampledAt, stats: [{containerId, name, cpuPercent,
 * memBytes, memLimitBytes, memPercent, netRxBytes, netTxBytes, netRxRate,
 * netTxRate, blockReadBytes, blockWriteBytes, pids}]}`。
 * 与计划 §2.1 一致：未运行的容器可能被 CLI 跳过（数组里没有该 id；Docker 29
 * 等版本对显式指定的已停止容器返回 0 值行，解析端两种都接受）；
 * `?docker=off` → available:false，`?docker=sudo` → needsSudo:true。
 */

const MAX_CONTAINERS = 50;
const CONTAINER_ID_RE = /^[0-9a-f]{12,64}$/;

interface MockStatRow {
  name: string;
  running: boolean;
  cpuPercent: number;
  memBytes: number;
  memLimitBytes: number;
  netRxBytes: number;
  netTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  pids: number;
}

/** 与 docker/list 夹具同一批容器；exited 的 db-postgres 不在 stats 输出里。 */
const KNOWN_ROWS: Record<string, MockStatRow> = {
  "d4a7c9f1e2b3a1c0d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7": {
    name: "web-nginx",
    running: true,
    cpuPercent: 1.8,
    memBytes: 29_780_787,
    memLimitBytes: 8_266_908_057,
    netRxBytes: 1_284_500,
    netTxBytes: 862_000,
    blockReadBytes: 4_500_000,
    blockWriteBytes: 1_200_000,
    pids: 9,
  },
  "9f8e7d6c5b4a": {
    name: "cache-redis",
    running: true,
    cpuPercent: 0.4,
    memBytes: 12_582_912,
    memLimitBytes: 2_040_109_465,
    netRxBytes: 340_000,
    netTxBytes: 120_000,
    blockReadBytes: 900_000,
    blockWriteBytes: 640_000,
    pids: 5,
  },
  "1a2b3c4d5e6f": {
    name: "db-postgres",
    running: false,
    cpuPercent: 0,
    memBytes: 0,
    memLimitBytes: 0,
    netRxBytes: 0,
    netTxBytes: 0,
    blockReadBytes: 0,
    blockWriteBytes: 0,
    pids: 0,
  },
  "0f1e2d3c4b5a": {
    name: "worker-queue",
    running: true, // paused 仍算运行中：stats 给 0 CPU
    cpuPercent: 0,
    memBytes: 41_943_040,
    memLimitBytes: 1_073_741_824,
    netRxBytes: 52_000,
    netTxBytes: 18_000,
    blockReadBytes: 120_000,
    blockWriteBytes: 30_000,
    pids: 12,
  },
};

function fallbackRow(id: string): MockStatRow {
  const seed = Number.parseInt(id.slice(-4), 16) || 1;
  return {
    name: `container-${id.slice(0, 8)}`,
    running: true,
    cpuPercent: Math.round((seed % 800) / 100) / 10,
    memBytes: 16 * 1024 * 1024 + (seed % 4096) * 1024,
    memLimitBytes: 2 * 1024 * 1024 * 1024,
    netRxBytes: 100_000 + (seed % 1000) * 128,
    netTxBytes: 50_000 + (seed % 500) * 64,
    blockReadBytes: 500_000,
    blockWriteBytes: 200_000,
    pids: 2 + (seed % 20),
  };
}

function parseIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid containerIds: expected an array of 1-50 container ids");
  }
  if (raw.length === 0 || raw.length > MAX_CONTAINERS) {
    throw new Error(`Invalid containerIds: expected 1-${MAX_CONTAINERS} ids, got ${raw.length}`);
  }
  const ids: string[] = [];
  for (const entry of raw) {
    const id = String(entry);
    if (!CONTAINER_ID_RE.test(id)) {
      throw new Error(`Invalid containerId '${id}': expected 12-64 lowercase hex characters`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** `docker/stats` 的 mock 响应；`mode` 来自 URL 的 `?docker=off|sudo`。 */
export function mockDockerStatsPayload(
  params: Record<string, unknown>,
  mode?: string | null,
): Record<string, unknown> {
  const sampledAt = Date.now();
  if (mode === "off") {
    return { available: false, needsSudo: false, sampledAt, stats: [] };
  }
  if (mode === "sudo") {
    return { available: false, needsSudo: true, sampledAt, stats: [] };
  }
  const ids = parseIds(params.containerIds);
  const stats = ids.flatMap((containerId, index) => {
    const row = KNOWN_ROWS[containerId] ?? fallbackRow(containerId);
    if (!row.running) return [];
    return [
      {
        containerId,
        name: row.name,
        cpuPercent: row.cpuPercent,
        memBytes: row.memBytes,
        memLimitBytes: row.memLimitBytes,
        memPercent:
          row.memLimitBytes > 0
            ? Math.round((row.memBytes / row.memLimitBytes) * 10_000) / 100
            : 0,
        netRxBytes: row.netRxBytes,
        netTxBytes: row.netTxBytes,
        // sidecar 的差分值：mock 里给稳定速率，让指标条不走「首帧 0」路径。
        netRxRate: 12_000 + index * 3_000,
        netTxRate: 4_000 + index * 1_500,
        blockReadBytes: row.blockReadBytes,
        blockWriteBytes: row.blockWriteBytes,
        pids: row.pids,
      },
    ];
  });
  return { available: true, needsSudo: false, sampledAt, stats };
}

// —— B4 容器文件（只读 list/read）—————————————————————————

const FILES_TREE: Record<string, Array<{ name: string; kind: "file" | "dir" | "link" | "other"; size: number }>> = {
  "/": [
    { name: "etc", kind: "dir", size: 0 },
    { name: "var", kind: "dir", size: 0 },
    { name: "home", kind: "dir", size: 0 },
    { name: "tmp", kind: "dir", size: 0 },
    { name: "app.log", kind: "file", size: 24_576 },
    { name: "current", kind: "link", size: 0 },
    { name: ".dockerenv", kind: "file", size: 0 },
  ],
  "/etc": [
    { name: "nginx", kind: "dir", size: 0 },
    { name: "hostname", kind: "file", size: 12 },
    { name: "os-release", kind: "file", size: 384 },
  ],
  "/etc/nginx": [{ name: "nginx.conf", kind: "file", size: 1_482 }],
  "/var": [
    { name: "log", kind: "dir", size: 0 },
    { name: "lib", kind: "dir", size: 0 },
  ],
  "/var/log": [
    { name: "nginx", kind: "dir", size: 0 },
    { name: "messages", kind: "file", size: 92_132 },
  ],
  "/home": [{ name: "user", kind: "dir", size: 0 }],
  "/home/user": [
    { name: "server.js", kind: "file", size: 2_048 },
    { name: ".env", kind: "file", size: 64 },
  ],
};

function normalizeFilesPath(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value || !value.startsWith("/")) {
    throw new Error(`Invalid path '${value}': expected an absolute container path`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value) || value.includes("..") || value.startsWith("//")) {
    throw new Error(`Invalid path '${value}': rejected by the path gate`);
  }
  return value.length > 1 ? value.replace(/\/+$/, "") || "/" : value;
}

function requireFileContainer(params: Record<string, unknown>): string {
  const containerId = String(params.containerId ?? "");
  if (!CONTAINER_ID_RE.test(containerId)) {
    throw new Error(`Invalid containerId '${containerId}': expected 12-64 lowercase hex characters`);
  }
  return containerId;
}

/** `docker/files/list` 的 mock 响应（最多 500 条，size 仅普通文件）。 */
export function mockDockerFilesListing(params: Record<string, unknown>): Record<string, unknown> {
  requireFileContainer(params);
  const path = normalizeFilesPath(params.path);
  const showHidden = params.showHidden === true;
  const entries = (FILES_TREE[path] ?? [])
    .filter((entry) => showHidden || !entry.name.startsWith("."))
    .map((entry) => ({
      name: entry.name,
      path: path === "/" ? `/${entry.name}` : `${path}/${entry.name}`,
      kind: entry.kind,
      size: entry.kind === "file" ? entry.size : 0,
    }));
  return { path, entries, truncated: false };
}

const SAMPLE_FILE_TEXT = "hello from the container fixture\n";

/** `docker/files/read` 的 mock 响应；路径不存在时像 sidecar 一样报错。 */
export function mockDockerFileRead(params: Record<string, unknown>): Record<string, unknown> {
  requireFileContainer(params);
  const path = normalizeFilesPath(params.path);
  const parent = path.slice(0, path.lastIndexOf("/")) || "/";
  const name = path.slice(path.lastIndexOf("/") + 1);
  const entry = (FILES_TREE[parent] ?? []).find((item) => item.name === name);
  if (!entry || entry.kind !== "file") {
    throw new Error("docker/files/read: not a regular file");
  }
  const maxBytes = Number(params.maxBytes ?? 1024 * 1024);
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, 8 * 1024 * 1024) : 1024 * 1024;
  const bytes = new TextEncoder().encode(SAMPLE_FILE_TEXT);
  const shown = bytes.slice(0, Math.min(bytes.length, limit));
  const base64 = typeof btoa === "function" ? btoa(String.fromCharCode(...shown)) : "";
  return {
    path,
    dataBase64: base64,
    size: bytes.length,
    truncated: bytes.length > shown.length,
  };
}

// —— 资源清单 / 引擎概览（docker/resources/list|remove、docker/engine/info）——
// 形状镜像 sidecar：`{available, needsSudo, resource, items}` 与
// `{available, needsSudo, summary, diskUsage}`。?docker=off / sudo 走降级分支。

const RESOURCE_KIND_SET = new Set(["images", "volumes", "networks"]);
const IMAGE_ID_RE = /^(sha256:)?[0-9a-f]{12,64}$/;
const NETWORK_ID_RE = /^[0-9a-f]{12,64}$/;
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;

function requireResourceKind(params: Record<string, unknown>): string {
  const resource = String(params.resource ?? "");
  if (!RESOURCE_KIND_SET.has(resource)) {
    throw new Error(`Unsupported docker resource '${resource}'. Supported: images, volumes, networks`);
  }
  return resource;
}

function mockImages(): Record<string, unknown>[] {
  return [
    {
      id: "sha256:1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809",
      repoTags: ["nginx:1.27", "nginx:latest"],
      repoDigests: ["nginx@sha256:9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0"],
      createdAt: "2026-11-20 08:15:04 +0000 UTC",
      size: "142MB",
      sizeBytes: 142_000_000,
    },
    {
      id: "sha256:2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a",
      repoTags: ["redis:7-alpine"],
      repoDigests: [],
      createdAt: "2026-11-18 12:30:00 +0000 UTC",
      size: "41.2MB",
      sizeBytes: 41_200_000,
    },
    {
      id: "sha256:3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b",
      repoTags: ["postgres:16"],
      repoDigests: [],
      createdAt: "2026-10-02 21:30:00 +0000 UTC",
      size: "432MB",
      sizeBytes: 432_000_000,
    },
    {
      id: "sha256:4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c",
      repoTags: [],
      repoDigests: [],
      createdAt: "2026-09-12 04:00:00 +0000 UTC",
      size: "78.5MB",
      sizeBytes: 78_500_000,
    },
  ];
}

function mockVolumes(): Record<string, unknown>[] {
  return [
    { name: "pgdata", driver: "local", scope: "local", mountpoint: "/var/lib/docker/volumes/pgdata/_data" },
    { name: "app-data", driver: "local", scope: "local", mountpoint: "/var/lib/docker/volumes/app-data/_data" },
    { name: "cache", driver: "local", scope: "local", mountpoint: "/var/lib/docker/volumes/cache/_data" },
  ];
}

function mockNetworks(): Record<string, unknown>[] {
  return [
    { id: "0f1e2d3c4b5a", name: "bridge", driver: "bridge", scope: "local", internal: false },
    { id: "1a2b3c4d5e6f", name: "host", driver: "host", scope: "local", internal: false },
    { id: "2b3c4d5e6f70", name: "none", driver: "null", scope: "local", internal: true },
    { id: "3c4d5e6f7081", name: "app-net", driver: "bridge", scope: "local", internal: false },
  ];
}

export function mockDockerResources(
  method: string,
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  if (method.startsWith("docker/prune/")) return mockDockerPrune(method, params, fixtureMode);
  if (method === "docker/compose/list") return mockDockerComposeList(fixtureMode);
  if (method === "docker/compose/action") return mockDockerComposeAction(params, fixtureMode);
  if (method === "docker/compose/up") return mockDockerComposeUp(params, fixtureMode);
  if (method === "docker/commit") return mockDockerCommit(params, fixtureMode);
  if (method === "docker/resources/create") return mockDockerResourceCreate(params, fixtureMode);
  if (method === "docker/resources/inspect") return mockDockerResourceInspect(params, fixtureMode);
  if (method === "docker/engine/info") {
    if (fixtureMode === "off") {
      return { available: false, needsSudo: false, summary: null, diskUsage: [] };
    }
    if (fixtureMode === "sudo") {
      return { available: false, needsSudo: true, summary: null, diskUsage: [] };
    }
    return {
      available: true,
      needsSudo: false,
      summary: {
        engineVersion: "27.3.1",
        apiVersion: "1.47",
        operatingSystem: "Ubuntu 24.04.1 LTS",
        architecture: "x86_64",
        kernelVersion: "6.8.0-45-generic",
        storageDriver: "overlay2",
        containers: 4,
        containersRunning: 2,
        containersPaused: 1,
        containersStopped: 1,
        images: 4,
        dockerRootDir: "/var/lib/docker",
        securityOptions: ["name=apparmor", "name=seccomp,profile=builtin"],
        warnings: [],
      },
      diskUsage: [
        { kind: "images", total: 4, active: 3, size: "694MB", sizeBytes: 694_000_000, reclaimable: "78.5MB", reclaimableBytes: 78_500_000, reclaimablePercent: 11 },
        { kind: "containers", total: 4, active: 2, size: "12.4MB", sizeBytes: 12_400_000, reclaimable: "3.1MB", reclaimableBytes: 3_100_000, reclaimablePercent: 25 },
        { kind: "volumes", total: 3, active: 2, size: "1.2GB", sizeBytes: 1_200_000_000, reclaimable: "220MB", reclaimableBytes: 220_000_000, reclaimablePercent: 18 },
        { kind: "buildCache", total: 12, active: 0, size: "880MB", sizeBytes: 880_000_000, reclaimable: "880MB", reclaimableBytes: 880_000_000, reclaimablePercent: 100 },
      ],
    };
  }
  const resource = requireResourceKind(params);
  if (method === "docker/resources/remove") {
    const id = String(params.id ?? "");
    const valid =
      resource === "images"
        ? IMAGE_ID_RE.test(id)
        : resource === "volumes"
          ? VOLUME_NAME_RE.test(id)
          : NETWORK_ID_RE.test(id);
    if (!valid) throw new Error(`Invalid ${resource} id '${id}'`);
    if (fixtureMode === "off") throw new Error(`${resource} remove failed: docker CLI not found`);
    return { success: true, id, output: `${id}\n` };
  }
  const items =
    resource === "images" ? mockImages() : resource === "volumes" ? mockVolumes() : mockNetworks();
  if (fixtureMode === "off") {
    return { available: false, needsSudo: false, resource, items: [] };
  }
  if (fixtureMode === "sudo") {
    return { available: false, needsSudo: true, resource, items: [] };
  }
  return { available: true, needsSudo: false, resource, items };
}

// —— 容器创建 / 重命名（docker/create、docker/rename）——————————————
// 形状镜像 sidecar：create → {id, name, started, output}；rename →
// {success, id, name}。?docker=off 时与真实 CLI 缺失同形报错。

const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_REFERENCE_RE = /^[A-Za-z0-9_.\/:@+-]{1,512}$/;

export function mockDockerContainerMutation(
  method: string,
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  if (method.startsWith("docker/images/")) {
    return mockDockerImageOps(method, params, fixtureMode);
  }
  if (method === "docker/clone") {
    const containerId = String(params.containerId ?? "");
    const name = String(params.name ?? "");
    if (!CONTAINER_ID_RE.test(containerId)) {
      throw new Error(`Invalid containerId '${containerId}': expected 12-64 lowercase hex characters`);
    }
    if (!CONTAINER_NAME_RE.test(name)) throw new Error(`Invalid container name '${name}'`);
    if (fixtureMode === "off") throw new Error("clone failed: docker CLI not found");
    return {
      id: "6a5b4c3d2e1f00998877665544332211ffeeddccbbaa99887766554433221100",
      name,
      sourceId: containerId,
      image: "sha256:fixture",
      started: false,
    };
  }
  if (method === "docker/rename") {
    const containerId = String(params.containerId ?? "");
    const name = String(params.name ?? "");
    if (!CONTAINER_ID_RE.test(containerId)) {
      throw new Error(`Invalid containerId '${containerId}': expected 12-64 lowercase hex characters`);
    }
    if (!CONTAINER_NAME_RE.test(name)) throw new Error(`Invalid container name '${name}'`);
    if (fixtureMode === "off") throw new Error("rename failed: docker CLI not found");
    return { success: true, id: containerId, name };
  }
  const request = (params.request ?? {}) as Record<string, unknown>;
  const name = String(request.name ?? "");
  const image = String(request.image ?? "");
  if (!CONTAINER_NAME_RE.test(name)) throw new Error(`Invalid container name '${name}'`);
  if (!IMAGE_REFERENCE_RE.test(image) || image.startsWith("-")) {
    throw new Error(`Invalid image reference '${image}'`);
  }
  if (fixtureMode === "off") throw new Error("create failed: docker CLI not found");
  const id = "5f4e3d2c1b0a99887766554433221100ffeeddccbbaa99887766554433221100";
  return { id, name, started: request.start === true, output: `${id}\n` };
}

// —— 镜像操作（docker/images/pull|tag|untag|history）——————————————
function mockDockerImageOps(
  method: string,
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  if (method === "docker/images/history") {
    return {
      image: String(params.image ?? ""),
      layers: [
        {
          id: "sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
          createdAt: "2026-04-17T07:53:24+08:00",
          createdBy: 'CMD ["/bin/sh"]',
          size: "0B",
          sizeBytes: 0,
          comment: "buildkit.dockerfile.v0",
        },
        {
          id: "<missing>",
          createdAt: "2026-04-17T07:53:24+08:00",
          createdBy: "ADD alpine-minirootfs.tar.gz / # buildkit",
          size: "10.5MB",
          sizeBytes: 10_500_000,
          comment: "buildkit.dockerfile.v0",
        },
      ],
    };
  }
  if (method === "docker/images/push") {
    const reference = String(params.image ?? "");
    if (!IMAGE_REFERENCE_RE.test(reference) || reference.startsWith("-") || reference.includes("@")) {
      throw new Error(`Invalid push reference '${reference}': expected repository[:tag]`);
    }
    if (fixtureMode === "off") throw new Error("docker CLI not found");
    return { success: true, image: reference, output: "" };
  }
  if (method === "docker/images/export") {
    const path = String(params.path ?? "");
    if (!path.startsWith("/") || path.includes("..") || !path.toLowerCase().endsWith(".tar")) {
      throw new Error(`Invalid export path '${path}': expected an absolute .tar path`);
    }
    if (fixtureMode === "off") throw new Error("docker CLI not found");
    return { success: true, image: String(params.image ?? ""), path, output: "" };
  }

  const image = String(params.image ?? "");
  if (!IMAGE_REFERENCE_RE.test(image) || image.startsWith("-")) {
    throw new Error(`Invalid image reference '${image}'`);
  }
  if (fixtureMode === "off") throw new Error("docker CLI not found");
  if (method === "docker/images/pull") {
    return { image, output: `{{SECRET_xvv4olyw}}` };
  }
  if (method === "docker/images/tag") {
    const target = String(params.targetReference ?? "");
    if (!IMAGE_REFERENCE_RE.test(target) || target.startsWith("-")) {
      throw new Error(`Invalid tag target '${target}'`);
    }
    return { success: true, image, targetReference: target };
  }
  if (method === "docker/images/untag") {
    const reference = String(params.reference ?? "");
    if (!IMAGE_REFERENCE_RE.test(reference) || reference.startsWith("-")) {
      throw new Error(`Invalid untag reference '${reference}'`);
    }
    return { success: true, reference, output: "" };
  }
  throw new Error(`Unexpected docker image method: ${method}`);
}

// —— 容器文件分块下载（docker/files/download）——
const DOWNLOAD_FIXTURE = "0123456789abcdef".repeat(1024);

export function mockDockerFileDownload(params: Record<string, unknown>): Record<string, unknown> {
  requireFileContainer(params);
  const path = normalizeFilesPath(params.path);
  const offset = Number(params.offset ?? 0);
  const maxBytes = Number(params.maxBytes ?? 4 * 1024 * 1024);
  if (!Number.isInteger(offset) || offset < 0) throw new Error("Invalid offset");
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error("Invalid maxBytes");
  const bytes = new TextEncoder().encode(DOWNLOAD_FIXTURE);
  const slice = bytes.slice(offset, Math.min(bytes.length, offset + maxBytes));
  const base64 = typeof btoa === "function" ? btoa(String.fromCharCode(...slice)) : "";
  return {
    path,
    offset,
    nextOffset: offset + slice.length,
    size: bytes.length,
    dataBase64: base64,
    eof: offset + slice.length >= bytes.length,
  };
}

// 延迟/耗时夹具另置于 mockLatencyFixtures.ts；经此处转出，让 mockDbxHost 保持单一夹具入口。
export { MOCK_CONNECT_TIMINGS, mockLatencyProbe } from "./mockLatencyFixtures";
import {
  mockDockerComposeAction,
  mockDockerComposeList,
  mockDockerComposeUp,
  mockDockerCommit,
  mockDockerPrune,
  mockDockerResourceCreate,
  mockDockerResourceInspect,
} from "./mockDockerOpsFixtures";
export {
  mockDockerComposeAction,
  mockDockerComposeList,
  mockDockerComposeUp,
  mockDockerCommit,
  mockDockerPrune,
  mockDockerResourceCreate,
  mockDockerResourceInspect,
};
