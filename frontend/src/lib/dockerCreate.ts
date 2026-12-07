// 容器创建表单的纯解析层：把每行一项的文本转成 `docker/create` 请求。
// 后端仍会做最终校验；这里只负责给出即时、可读的表单错误，避免把明显
// 非法的输入送过网络。

export interface DockerCreatePortBinding {
  hostIp?: string;
  hostPort?: number;
  containerPort: number;
  protocol?: "tcp" | "udp";
}

export interface DockerCreateMountBinding {
  type: "bind" | "volume";
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface DockerCreateContainerRequest {
  name: string;
  image: string;
  command: string[];
  environment: string[];
  ports: DockerCreatePortBinding[];
  mounts: DockerCreateMountBinding[];
  network?: string;
  restartPolicy: string;
  start: boolean;
}

export interface DockerCreateDraft {
  name: string;
  image: string;
  command: string;
  environment: string;
  ports: string;
  mounts: string;
  network: string;
  restartPolicy: string;
  start: boolean;
}

export const DEFAULT_DOCKER_CREATE_DRAFT: DockerCreateDraft = {
  name: "",
  image: "",
  command: "",
  environment: "",
  ports: "",
  mounts: "",
  network: "",
  restartPolicy: "no",
  start: true,
};

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const NETWORK_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseDockerCommandLines(text: string): string[] {
  return lines(text);
}

export function parseDockerEnvLines(text: string): { entries: string[]; errors: string[] } {
  const entries: string[] = [];
  const errors: string[] = [];
  for (const line of lines(text)) {
    const index = line.indexOf("=");
    if (index <= 0) {
      errors.push(`environment: expected KEY=VALUE, got "${line}"`);
      continue;
    }
    const key = line.slice(0, index);
    if (!ENV_KEY_RE.test(key)) {
      errors.push(`environment: invalid key "${key}"`);
      continue;
    }
    entries.push(line);
  }
  return { entries, errors };
}

export function parseDockerPortLines(text: string): {
  ports: DockerCreatePortBinding[];
  errors: string[];
} {
  const ports: DockerCreatePortBinding[] = [];
  const errors: string[] = [];
  for (const line of lines(text)) {
    const [address, rawProtocol = "tcp"] = line.split("/");
    if (rawProtocol !== "tcp" && rawProtocol !== "udp") {
      errors.push(`ports: protocol must be tcp or udp, got "${line}"`);
      continue;
    }
    const parts = (address ?? "").split(":");
    let hostIp = "";
    let hostPortText = "";
    let containerPortText = "";
    if (parts.length === 1) {
      containerPortText = parts[0] ?? "";
    } else if (parts.length === 2) {
      hostPortText = parts[0] ?? "";
      containerPortText = parts[1] ?? "";
    } else if (parts.length === 3) {
      hostIp = parts[0] ?? "";
      hostPortText = parts[1] ?? "";
      containerPortText = parts[2] ?? "";
    } else {
      errors.push(`ports: too many colon-separated parts in "${line}"`);
      continue;
    }
    const containerPort = Number(containerPortText);
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
      errors.push(`ports: invalid container port in "${line}"`);
      continue;
    }
    let hostPort: number | undefined;
    if (hostPortText) {
      hostPort = Number(hostPortText);
      if (!Number.isInteger(hostPort) || hostPort < 0 || hostPort > 65535) {
        errors.push(`ports: invalid host port in "${line}"`);
        continue;
      }
    }
    if (hostIp && hostPort === undefined) {
      errors.push(`ports: host IP requires a host port in "${line}"`);
      continue;
    }
    ports.push({
      ...(hostIp ? { hostIp } : {}),
      ...(hostPort === undefined ? {} : { hostPort }),
      containerPort,
      protocol: rawProtocol,
    });
  }
  return { ports, errors };
}

export function parseDockerMountLines(text: string): {
  mounts: DockerCreateMountBinding[];
  errors: string[];
} {
  const mounts: DockerCreateMountBinding[] = [];
  const errors: string[] = [];
  for (const line of lines(text)) {
    const parts = line.split(":");
    if (parts.length !== 2 && parts.length !== 3) {
      errors.push(`mounts: expected source:target[:ro], got "${line}"`);
      continue;
    }
    const source = (parts[0] ?? "").trim();
    const target = (parts[1] ?? "").trim();
    const mode = (parts[2] ?? "").trim();
    if (!source || !target.startsWith("/")) {
      errors.push(`mounts: source and absolute target are required in "${line}"`);
      continue;
    }
    if (mode && mode !== "ro") {
      errors.push(`mounts: optional mode must be "ro", got "${line}"`);
      continue;
    }
    const type = source.startsWith("/") ? "bind" : "volume";
    if (type === "volume" && !VOLUME_NAME_RE.test(source)) {
      errors.push(`mounts: invalid volume name "${source}"`);
      continue;
    }
    mounts.push({ type, source, target, ...(mode === "ro" ? { readOnly: true } : {}) });
  }
  return { mounts, errors };
}

export interface DockerCreateParseResult {
  request: DockerCreateContainerRequest | null;
  errors: string[];
}

/** Builds the RPC request or returns every field error at once. */
export function buildDockerCreateRequest(draft: DockerCreateDraft): DockerCreateParseResult {
  const errors: string[] = [];
  const name = draft.name.trim();
  const image = draft.image.trim();
  if (!name) errors.push("name is required");
  if (!image) errors.push("image is required");
  if (draft.network.trim() && !NETWORK_NAME_RE.test(draft.network.trim())) {
    errors.push(`network: invalid name "${draft.network.trim()}"`);
  }
  const env = parseDockerEnvLines(draft.environment);
  const ports = parseDockerPortLines(draft.ports);
  const mounts = parseDockerMountLines(draft.mounts);
  errors.push(...env.errors, ...ports.errors, ...mounts.errors);
  if (errors.length) return { request: null, errors };
  return {
    request: {
      name,
      image,
      command: parseDockerCommandLines(draft.command),
      environment: env.entries,
      ports: ports.ports,
      mounts: mounts.mounts,
      ...(draft.network.trim() ? { network: draft.network.trim() } : {}),
      restartPolicy: draft.restartPolicy || "no",
      start: draft.start,
    },
    errors: [],
  };
}
