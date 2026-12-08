// Docker 资源详情（`docker/resources/inspect`）的前端归一化层：sidecar
// 已做安全投影，这里只补默认值与丢弃坏行，组件不直接信任 RPC payload。
import type { DockerResourceKind } from "./dockerResources";

export interface DockerUsedByRow {
  id: string;
  name: string;
  state: string;
}

export interface DockerIpamRow {
  subnet: string;
  gateway: string;
}

/** 三类资源共用一个超集，弹窗按 kind 只渲染相关字段。 */
export interface DockerResourceDetails {
  id: string;
  name: string;
  repoTags: string[];
  repoDigests: string[];
  createdAt: string;
  size: string;
  sizeBytes: number;
  architecture: string;
  os: string;
  author: string;
  labels: Record<string, string>;
  driver: string;
  scope: string;
  mountpoint: string;
  internal: boolean;
  attachable: boolean;
  ipam: DockerIpamRow[];
}

export interface DockerResourceDetailsPayload {
  resource: DockerResourceKind;
  id: string;
  details: DockerResourceDetails;
  usedBy: DockerUsedByRow[];
}

export const DOCKER_RESOURCE_LABEL_KEYS: Record<DockerResourceKind, string> = {
  images: "docker.viewImages",
  volumes: "docker.viewVolumes",
  networks: "docker.viewNetworks",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function asLabels(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) return {};
  const labels: Record<string, string> = {};
  for (const [key, label] of Object.entries(record)) {
    if (typeof label === "string") labels[key] = label;
  }
  return labels;
}

function asIpam(value: unknown): DockerIpamRow[] {
  if (!Array.isArray(value)) return [];
  const rows: DockerIpamRow[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    if (!row) continue;
    rows.push({ subnet: asString(row.subnet), gateway: asString(row.gateway) });
  }
  return rows;
}

function asUsedBy(value: unknown): DockerUsedByRow[] {
  if (!Array.isArray(value)) return [];
  const rows: DockerUsedByRow[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    const id = asString(row?.id);
    if (!row || !id) continue;
    rows.push({
      id,
      name: asString(row.name),
      state: asString(row.state),
    });
  }
  return rows;
}

function normalizeDetails(value: unknown, fallbackId: string): DockerResourceDetails {
  const row = asRecord(value);
  const sizeBytes =
    typeof row?.sizeBytes === "number" && Number.isFinite(row.sizeBytes) ? row.sizeBytes : 0;
  return {
    id: asString(row?.id) || fallbackId,
    name: asString(row?.name),
    repoTags: asStringArray(row?.repoTags),
    repoDigests: asStringArray(row?.repoDigests),
    createdAt: asString(row?.createdAt),
    size: asString(row?.size),
    sizeBytes,
    architecture: asString(row?.architecture),
    os: asString(row?.os),
    author: asString(row?.author),
    labels: asLabels(row?.labels),
    driver: asString(row?.driver),
    scope: asString(row?.scope),
    mountpoint: asString(row?.mountpoint),
    internal: row?.internal === true,
    attachable: row?.attachable === true,
    ipam: asIpam(row?.ipam),
  };
}

/** Normalizes the inspect payload; missing fields degrade to empty values. */
export function dockerResourceDetailsPayload(
  value: unknown,
  kind: DockerResourceKind,
  requestedId: string,
): DockerResourceDetailsPayload {
  const payload = asRecord(value);
  const id = asString(payload?.id) || requestedId;
  return {
    resource: kind,
    id,
    details: normalizeDetails(payload?.details, id),
    usedBy: asUsedBy(payload?.usedBy),
  };
}

/** Label rows for rendering, stable sorted by key. */
export function dockerLabelEntries(
  labels: Record<string, string>,
): Array<{ key: string; value: string }> {
  return Object.entries(labels)
    .map(([key, value]) => ({ key, value }))
    .sort((left, right) => left.key.localeCompare(right.key));
}
