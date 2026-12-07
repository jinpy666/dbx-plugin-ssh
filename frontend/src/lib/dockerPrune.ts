// Docker 清理（prune）的前端数据面纯函数：预览 payload 归一化、目标元数据
// 与 i18n 键映射。视图只做接线，可测试逻辑全部留在这里。

export const DOCKER_PRUNE_TARGETS = [
  "containers",
  "images",
  "volumes",
  "networks",
  "buildCache",
] as const;
export type DockerPruneTarget = (typeof DOCKER_PRUNE_TARGETS)[number];

export interface DockerPruneItem {
  id: string;
  label: string;
  detail: string;
}

export interface DockerPrunePreview {
  available: boolean;
  needsSudo: boolean;
  target: DockerPruneTarget;
  count: number;
  items: DockerPruneItem[];
  reclaimable: string;
  reclaimableBytes: number;
}

export interface DockerPruneResult {
  success: boolean;
  target: DockerPruneTarget;
  reclaimed: string;
}

const LABEL_KEYS: Record<DockerPruneTarget, string> = {
  containers: "docker.pruneTargetContainers",
  images: "docker.pruneTargetImages",
  volumes: "docker.pruneTargetVolumes",
  networks: "docker.pruneTargetNetworks",
  buildCache: "docker.pruneTargetBuildCache",
};

export function dockerPruneTargetLabelKey(target: DockerPruneTarget): string {
  return LABEL_KEYS[target] ?? "docker.pruneTitle";
}

export function isDockerPruneTarget(value: unknown): value is DockerPruneTarget {
  return (
    typeof value === "string" &&
    (DOCKER_PRUNE_TARGETS as readonly string[]).includes(value)
  );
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

export function emptyDockerPrunePreview(target: DockerPruneTarget): DockerPrunePreview {
  return {
    available: false,
    needsSudo: false,
    target,
    count: 0,
    items: [],
    reclaimable: "0B",
    reclaimableBytes: 0,
  };
}

/** Normalizes `docker/prune/preview`; malformed item rows are dropped. */
export function dockerPrunePreviewPayload(
  value: unknown,
  fallbackTarget: DockerPruneTarget,
): DockerPrunePreview {
  const payload = asRecord(value);
  const target = isDockerPruneTarget(payload?.target) ? payload.target : fallbackTarget;
  const rows = Array.isArray(payload?.items) ? payload.items : [];
  const items: DockerPruneItem[] = [];
  for (const row of rows) {
    const item = asRecord(row);
    if (!item || !asString(item.id)) continue;
    items.push({
      id: asString(item.id),
      label: asString(item.label) || asString(item.id),
      detail: asString(item.detail),
    });
  }
  return {
    available: payload?.available === true,
    needsSudo: payload?.needsSudo === true,
    target,
    count: payload?.available === true ? asNumber(payload?.count) || items.length : 0,
    items,
    reclaimable: asString(payload?.reclaimable) || "0B",
    reclaimableBytes: asNumber(payload?.reclaimableBytes),
  };
}

export function dockerPruneResultPayload(value: unknown): DockerPruneResult {
  const payload = asRecord(value);
  const target = isDockerPruneTarget(payload?.target) ? payload.target : "containers";
  return {
    success: payload?.success === true,
    target,
    reclaimed: asString(payload?.reclaimed),
  };
}
