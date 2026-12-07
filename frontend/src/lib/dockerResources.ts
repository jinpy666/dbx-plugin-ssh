// Docker 资源（镜像/卷/网络）与引擎概览的前端数据面纯函数：
// payload 归一化、行键/名称、搜索过滤与展示格式化。组件只做接线，
// 可测试逻辑全部留在这里。
import { formatBytes } from "./format";

export const DOCKER_RESOURCE_KINDS = ["images", "volumes", "networks"] as const;
export type DockerResourceKind = (typeof DOCKER_RESOURCE_KINDS)[number];
export type DockerWindowView = "containers" | DockerResourceKind | "compose" | "engine";
export const DOCKER_WINDOW_VIEWS: readonly DockerWindowView[] = [
  "containers",
  ...DOCKER_RESOURCE_KINDS,
  "compose",
  "engine",
];

export interface DockerImageRow {
  id: string;
  repoTags: string[];
  repoDigests: string[];
  createdAt: string;
  size: string;
  sizeBytes: number;
}

export interface DockerVolumeRow {
  name: string;
  driver: string;
  scope: string;
  mountpoint: string;
}

export interface DockerNetworkRow {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
}

export type DockerResourceRow = DockerImageRow | DockerVolumeRow | DockerNetworkRow;

export interface DockerResourcePayload {
  available: boolean;
  needsSudo: boolean;
  kind: DockerResourceKind;
  items: DockerResourceRow[];
}

export interface DockerDiskUsageRow {
  kind: string;
  total: number;
  active: number;
  size: string;
  sizeBytes: number;
  reclaimable: string;
  reclaimableBytes: number;
  reclaimablePercent: number | null;
}

export interface DockerEngineSummary {
  engineVersion: string;
  apiVersion: string;
  operatingSystem: string;
  architecture: string;
  kernelVersion: string;
  storageDriver: string;
  containers: number;
  containersRunning: number;
  containersPaused: number;
  containersStopped: number;
  images: number;
  dockerRootDir: string;
  securityOptions: string[];
  warnings: string[];
}

export interface DockerEnginePayload {
  available: boolean;
  needsSudo: boolean;
  summary: DockerEngineSummary | null;
  diskUsage: DockerDiskUsageRow[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function normalizeImage(value: unknown): DockerImageRow | null {
  const row = asRecord(value);
  if (!row || !asString(row.id)) return null;
  return {
    id: asString(row.id),
    repoTags: asStringArray(row.repoTags),
    repoDigests: asStringArray(row.repoDigests),
    createdAt: asString(row.createdAt),
    size: asString(row.size),
    sizeBytes: asNumber(row.sizeBytes),
  };
}

function normalizeVolume(value: unknown): DockerVolumeRow | null {
  const row = asRecord(value);
  if (!row || !asString(row.name)) return null;
  return {
    name: asString(row.name),
    driver: asString(row.driver),
    scope: asString(row.scope),
    mountpoint: asString(row.mountpoint),
  };
}

function normalizeNetwork(value: unknown): DockerNetworkRow | null {
  const row = asRecord(value);
  if (!row || !asString(row.id)) return null;
  return {
    id: asString(row.id),
    name: asString(row.name),
    driver: asString(row.driver),
    scope: asString(row.scope),
    internal: row.internal === true,
  };
}

/** Normalizes the sidecar payload; malformed rows are dropped, never guessed. */
export function dockerResourcePayload(
  value: unknown,
  kind: DockerResourceKind,
): DockerResourcePayload {
  const payload = asRecord(value);
  const rows = Array.isArray(payload?.items) ? payload.items : [];
  const items: DockerResourceRow[] = [];
  for (const row of rows) {
    const normalized =
      kind === "images"
        ? normalizeImage(row)
        : kind === "volumes"
          ? normalizeVolume(row)
          : normalizeNetwork(row);
    if (normalized) items.push(normalized);
  }
  return {
    available: payload?.available === true,
    needsSudo: payload?.needsSudo === true,
    kind,
    items,
  };
}

export function dockerResourceRowKey(kind: DockerResourceKind, row: DockerResourceRow): string {
  return kind === "volumes" ? (row as DockerVolumeRow).name : (row as DockerImageRow | DockerNetworkRow).id;
}

export function dockerResourceRowLabel(kind: DockerResourceKind, row: DockerResourceRow): string {
  if (kind === "images") {
    const image = row as DockerImageRow;
    return image.repoTags.length ? image.repoTags.join(", ") : dockerShortId(image.id);
  }
  if (kind === "volumes") return (row as DockerVolumeRow).name;
  return (row as DockerNetworkRow).name || (row as DockerNetworkRow).id.slice(0, 12);
}

/** Short id used in tables (`sha256:` prefix folded away). */
export function dockerShortId(id: string): string {
  const value = id.startsWith("sha256:") ? id.slice("sha256:".length) : id;
  return value.slice(0, 12);
}

function rowHaystack(kind: DockerResourceKind, row: DockerResourceRow): string {
  if (kind === "images") {
    const image = row as DockerImageRow;
    return [image.id, ...image.repoTags, ...image.repoDigests].join(" ").toLowerCase();
  }
  if (kind === "volumes") {
    const volume = row as DockerVolumeRow;
    return [volume.name, volume.driver, volume.scope, volume.mountpoint].join(" ").toLowerCase();
  }
  const network = row as DockerNetworkRow;
  return [network.id, network.name, network.driver, network.scope, String(network.internal)]
    .join(" ")
    .toLowerCase();
}

/** Whitespace-token AND search over the kind's identity fields. */
export function filterDockerResources(
  kind: DockerResourceKind,
  rows: readonly DockerResourceRow[],
  query: string,
): DockerResourceRow[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [...rows];
  return rows.filter((row) => {
    const haystack = rowHaystack(kind, row);
    return tokens.every((token) => haystack.includes(token));
  });
}

export function formatDockerResourceSize(row: DockerResourceRow): string {
  const image = row as DockerImageRow;
  if (typeof image.size === "string" && image.size) return image.size;
  return formatBytes(asNumber(image.sizeBytes));
}

/** Normalizes `docker/engine/info`; missing summary stays null instead of zeroes. */
export function dockerEnginePayload(value: unknown): DockerEnginePayload {
  const payload = asRecord(value);
  const summaryRecord = asRecord(payload?.summary);
  const summary: DockerEngineSummary | null = summaryRecord
    ? {
        engineVersion: asString(summaryRecord.engineVersion),
        apiVersion: asString(summaryRecord.apiVersion),
        operatingSystem: asString(summaryRecord.operatingSystem),
        architecture: asString(summaryRecord.architecture),
        kernelVersion: asString(summaryRecord.kernelVersion),
        storageDriver: asString(summaryRecord.storageDriver),
        containers: asNumber(summaryRecord.containers),
        containersRunning: asNumber(summaryRecord.containersRunning),
        containersPaused: asNumber(summaryRecord.containersPaused),
        containersStopped: asNumber(summaryRecord.containersStopped),
        images: asNumber(summaryRecord.images),
        dockerRootDir: asString(summaryRecord.dockerRootDir),
        securityOptions: asStringArray(summaryRecord.securityOptions),
        warnings: asStringArray(summaryRecord.warnings),
      }
    : null;
  const diskRows = Array.isArray(payload?.diskUsage) ? payload.diskUsage : [];
  const diskUsage: DockerDiskUsageRow[] = [];
  for (const value of diskRows) {
    const row = asRecord(value);
    if (!row || !asString(row.kind)) continue;
    diskUsage.push({
      kind: asString(row.kind),
      total: asNumber(row.total),
      active: asNumber(row.active),
      size: asString(row.size),
      sizeBytes: asNumber(row.sizeBytes),
      reclaimable: asString(row.reclaimable),
      reclaimableBytes: asNumber(row.reclaimableBytes),
      reclaimablePercent:
        typeof row.reclaimablePercent === "number" && Number.isFinite(row.reclaimablePercent)
          ? row.reclaimablePercent
          : null,
    });
  }
  return {
    available: payload?.available === true,
    needsSudo: payload?.needsSudo === true,
    summary,
    diskUsage,
  };
}
