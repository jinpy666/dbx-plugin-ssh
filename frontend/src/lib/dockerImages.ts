// 镜像操作的数据形状与归一化：层历史 payload、标签目标的基本校验。
import { formatBytes } from "./format";

export interface DockerImageLayer {
  id: string;
  createdAt: string;
  createdBy: string;
  size: string;
  sizeBytes: number;
  comment: string;
}

export interface DockerImageHistory {
  image: string;
  layers: DockerImageLayer[];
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

export function dockerImageHistoryPayload(value: unknown): DockerImageHistory {
  const payload = asRecord(value);
  const rows = Array.isArray(payload?.layers) ? payload.layers : [];
  const layers: DockerImageLayer[] = [];
  for (const row of rows) {
    const record = asRecord(row);
    if (!record || !asString(record.id)) continue;
    layers.push({
      id: asString(record.id),
      createdAt: asString(record.createdAt),
      createdBy: asString(record.createdBy),
      size: asString(record.size),
      sizeBytes: asNumber(record.sizeBytes),
      comment: asString(record.comment),
    });
  }
  return { image: asString(payload?.image), layers };
}

export function formatImageLayerSize(layer: DockerImageLayer): string {
  return layer.size || formatBytes(layer.sizeBytes);
}

/** UI-side check only; the sidecar owns the authoritative reference gate. */
export function isTagTarget(target: string): boolean {
  const value = target.trim();
  return value.length > 0 && !/[\s]/.test(value) && !value.includes("@") && !value.startsWith("-");
}
