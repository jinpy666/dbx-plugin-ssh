// Compose 项目清单的前端数据面纯函数：payload 归一化与展示派生。
export interface DockerComposeProject {
  name: string;
  status: string;
  state: string;
  running: number;
  total: number;
  configFiles: string[];
}

export interface DockerComposePayload {
  available: boolean;
  needsSudo: boolean;
  composeVersion: string;
  projects: DockerComposeProject[];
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

export function emptyDockerComposePayload(): DockerComposePayload {
  return { available: false, needsSudo: false, composeVersion: "", projects: [] };
}

/** Normalizes `docker/compose/list`; malformed project rows are dropped. */
export function dockerComposePayload(value: unknown): DockerComposePayload {
  const payload = asRecord(value);
  const rows = Array.isArray(payload?.projects) ? payload.projects : [];
  const projects: DockerComposeProject[] = [];
  for (const row of rows) {
    const project = asRecord(row);
    const name = asString(project?.name);
    if (!project || !name) continue;
    const files = Array.isArray(project.configFiles)
      ? project.configFiles.filter((item): item is string => typeof item === "string")
      : [];
    projects.push({
      name,
      status: asString(project.status),
      state: asString(project.state).toLowerCase(),
      running: asNumber(project.running),
      total: asNumber(project.total),
      configFiles: files,
    });
  }
  return {
    available: payload?.available === true,
    needsSudo: payload?.needsSudo === true,
    composeVersion: asString(payload?.composeVersion),
    projects,
  };
}

/** `running(2)` badge text; falls back to the raw CLI status. */
export function dockerComposeStatusLabel(project: DockerComposeProject): string {
  if (project.total > 0) return `${project.running}/${project.total}`;
  return project.status || project.state || "—";
}
