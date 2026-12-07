// 卷/网络创建表单的纯解析层：把表单草稿变成 `docker/resources/create` 请求。
// 后端仍做最终校验；这里只给出即时、可读的表单错误，避免把明显非法的输入
// 送过网络。错误以 i18n 键 + 占位符返回，组件直接 t(key, values)。

export type DockerCreatableKind = "volumes" | "networks";

export interface DockerResourceCreateDraft {
  name: string;
  driver: string;
  internal: boolean;
  labels: string;
}

export interface DockerCreateIssue {
  key: string;
  values?: Record<string, string | number>;
}

export interface DockerResourceCreateRequest {
  resource: DockerCreatableKind;
  name: string;
  driver?: string;
  internal?: boolean;
  labels?: string[];
}

export const DEFAULT_DRIVER: Record<DockerCreatableKind, string> = {
  volumes: "local",
  networks: "bridge",
};

export const MAX_CREATE_LABELS = 16;

export function emptyDockerResourceCreateDraft(kind: DockerCreatableKind): DockerResourceCreateDraft {
  return { name: "", driver: DEFAULT_DRIVER[kind], internal: false, labels: "" };
}

/** One KEY=VALUE per line; blank lines and surrounding whitespace are dropped. */
export function parseDockerLabelLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const DRIVER_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const LABEL_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export function validateDockerResourceCreate(
  kind: DockerCreatableKind,
  draft: DockerResourceCreateDraft,
): DockerCreateIssue[] {
  const issues: DockerCreateIssue[] = [];
  const name = draft.name.trim();
  const maxName = kind === "volumes" ? 255 : 128;
  if (!name || name.length > maxName || !NAME_RE.test(name)) {
    issues.push({ key: "docker.createNameInvalid", values: { name } });
  }
  const driver = draft.driver.trim();
  if (driver && !DRIVER_RE.test(driver)) {
    issues.push({ key: "docker.createDriverInvalid", values: { driver } });
  }
  const labels = parseDockerLabelLines(draft.labels);
  if (labels.length > MAX_CREATE_LABELS) {
    issues.push({ key: "docker.createTooManyLabels", values: { max: MAX_CREATE_LABELS } });
  }
  for (const label of labels) {
    const split = label.indexOf("=");
    const key = split === -1 ? "" : label.slice(0, split);
    const value = split === -1 ? "" : label.slice(split + 1);
    if (!key || !LABEL_KEY_RE.test(key) || value.length > 256 || /[\u0000\n]/.test(value)) {
      issues.push({ key: "docker.createLabelInvalid", values: { label } });
      break;
    }
  }
  return issues;
}

export function buildDockerResourceCreateRequest(
  kind: DockerCreatableKind,
  draft: DockerResourceCreateDraft,
): DockerResourceCreateRequest | null {
  if (validateDockerResourceCreate(kind, draft).length) return null;
  const labels = parseDockerLabelLines(draft.labels);
  const request: DockerResourceCreateRequest = {
    resource: kind,
    name: draft.name.trim(),
  };
  const driver = draft.driver.trim();
  if (driver) request.driver = driver;
  if (kind === "networks" && draft.internal) request.internal = true;
  if (labels.length) request.labels = labels;
  return request;
}
