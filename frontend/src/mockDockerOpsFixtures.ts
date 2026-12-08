// Docker 运维类 mock 夹具（清理 / 卷网络创建 / Compose）：与 sidecar 相同的
// 校验门，供 mock.html 走查与单测使用；由 mockDockerFixtures 统一转出。
/** 清理夹具：形状镜像 sidecar（`available/count/items/reclaimable` + apply 结果）。 */
export function mockDockerPrune(
  method: string,
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  const target = String(params.pruneTarget ?? "");
  const targets: Record<string, { items: Array<{ id: string; label: string; detail: string }>; reclaimable: string }> = {
    containers: {
      items: [
        { id: "3f2a1b4c5d6e", label: "dbx-old-web", detail: "nginx:1.27 · Exited (0) 2 days ago" },
        { id: "9a8b7c6d5e4f", label: "dbx-batch", detail: "busybox:1.36 · Created" },
      ],
      reclaimable: "3.1MB",
    },
    images: {
      items: [{ id: "sha256:0f1e2d3c4b5a", label: "<none>", detail: "78.5MB" }],
      reclaimable: "78.5MB",
    },
    volumes: {
      items: [{ id: "dbx-orphan", label: "dbx-orphan", detail: "local" }],
      reclaimable: "220MB",
    },
    networks: { items: [], reclaimable: "0B" },
    buildCache: { items: [], reclaimable: "880MB" },
  };
  if (!(target in targets)) {
    throw new Error(
      `Unsupported prune target '${target}'. Supported: containers, images, volumes, networks, buildCache`,
    );
  }
  if (method === "docker/prune/preview") {
    const entry = targets[target];
    if (fixtureMode === "off") {
      return { available: false, needsSudo: false, target, count: 0, items: [], reclaimable: "0B", reclaimableBytes: 0 };
    }
    if (fixtureMode === "sudo") {
      return { available: false, needsSudo: true, target, count: 0, items: [], reclaimable: "0B", reclaimableBytes: 0 };
    }
    return {
      available: true,
      needsSudo: false,
      target,
      count: entry.items.length,
      items: entry.items,
      reclaimable: entry.reclaimable,
      reclaimableBytes: 0,
    };
  }
  if (params.confirm !== true) {
    throw new Error(`docker/prune/apply requires confirm: true (pruneTarget '${target}')`);
  }
  if (fixtureMode === "off") throw new Error("docker CLI not found");
  return { success: true, target, reclaimed: targets[target].reclaimable, output: "" };
}

/** 卷/网络创建夹具：形状镜像 sidecar（成功时回显 resource/name）。 */
export function mockDockerResourceCreate(
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  const resource = String(params.resource ?? "");
  if (resource !== "volumes" && resource !== "networks") {
    throw new Error(
      `Unsupported docker resource create '${resource}': supported volumes, networks (images come from docker/images/pull and docker/images/tag)`,
    );
  }
  const name = String(params.name ?? "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw new Error(`Invalid ${resource === "volumes" ? "volume" : "network"} name '${name}'`);
  }
  if (fixtureMode === "off") throw new Error("docker CLI not found");
  if (fixtureMode === "sudo") throw new Error("permission denied while trying to connect to the Docker daemon socket");
  return { success: true, resource, name, output: name };
}

/** Compose 清单夹具：形状镜像 sidecar（version + projects）。 */
export function mockDockerComposeList(fixtureMode: string | null): Record<string, unknown> {
  if (fixtureMode === "off") {
    return { available: false, needsSudo: false, composeVersion: "", projects: [] };
  }
  if (fixtureMode === "sudo") {
    return { available: false, needsSudo: true, composeVersion: "", projects: [] };
  }
  return {
    available: true,
    needsSudo: false,
    composeVersion: "2.29.7",
    projects: [
      { name: "dbx", status: "running(2)", state: "running", running: 2, total: 2, configFiles: ["/srv/dbx/docker-compose.yml"] },
      { name: "obs", status: "exited(1)", state: "exited", running: 0, total: 1, configFiles: ["/srv/obs/compose.yaml", "/srv/obs/compose.override.yaml"] },
    ],
  };
}

/** Compose 动作夹具：与 sidecar 相同的 confirm/项目名/动作门。 */
export function mockDockerComposeAction(
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  const project = String(params.project ?? "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(project)) {
    throw new Error(`Invalid compose project name '${project}'`);
  }
  const action = String(params.action ?? "");
  if (!["stop", "restart", "down"].includes(action)) {
    throw new Error(`Unsupported compose action '${action}'. Supported: stop, restart, down`);
  }
  if (params.confirm !== true) {
    throw new Error(`docker/compose/action requires confirm: true (project '${project}')`);
  }
  if (fixtureMode === "off") throw new Error("docker CLI not found");
  return { success: true, project, action, output: "" };
}

/** Compose up 夹具：与 sidecar 相同的文件门与 confirm 门。 */
export function mockDockerComposeUp(
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  const configFile = String(params.configFile ?? "");
  const lower = configFile.toLowerCase();
  if (!configFile.startsWith("/")) {
    throw new Error(`Invalid compose file '${configFile}': expected an absolute path`);
  }
  if (configFile.includes("..")) {
    throw new Error(`Invalid compose file '${configFile}': '..', NUL and newlines are not allowed`);
  }
  if (!lower.endsWith(".yml") && !lower.endsWith(".yaml")) {
    throw new Error(`Invalid compose file '${configFile}': expected a .yml or .yaml file`);
  }
  if (params.confirm !== true) {
    throw new Error("docker/compose/up requires confirm: true (it creates or recreates containers)");
  }
  if (fixtureMode === "off") throw new Error("docker CLI not found");
  return {
    success: true,
    project: String(params.project ?? ""),
    configFile,
    build: params.build === true,
    output: "",
  };
}

/** 资源详情夹具：形状镜像 sidecar（`{resource, id, details, usedBy}`），
 *  id/name 门与 sidecar 的 `docker/resources/inspect` 一致。 */
export function mockDockerResourceInspect(
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  const resource = String(params.resource ?? "");
  if (!["images", "volumes", "networks"].includes(resource)) {
    throw new Error(`Unsupported docker resource '${resource}'. Supported: images, volumes, networks`);
  }
  const id = String(params.id ?? "");
  const valid =
    resource === "images"
      ? /^(sha256:)?[0-9a-f]{12,64}$/.test(id)
      : resource === "volumes"
        ? /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(id)
        : /^[0-9a-f]{12,64}$/.test(id);
  if (!valid) throw new Error(`Invalid ${resource} id '${id}'`);
  if (fixtureMode === "off") throw new Error("docker CLI not found");
  if (fixtureMode === "sudo") {
    throw new Error("permission denied while trying to connect to the Docker daemon socket");
  }
  const webRow = { id: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", name: "web-nginx", state: "running" };
  const dbRow = { id: "b2c3d4e5f6a718293a4b5c6d7e8f9012345678a", name: "postgres", state: "running" };
  if (resource === "images") {
    const known = id.includes("1a2b3c4d5e6f");
    return {
      resource,
      id,
      details: {
        id,
        repoTags: known ? ["nginx:1.27", "nginx:latest"] : [`image-${id.slice(-12)}:latest`],
        repoDigests: known ? [`repo@sha256:${"0".repeat(64)}`] : [],
        createdAt: "2026-11-20T08:15:04Z",
        size: known ? "142MB" : "0B",
        sizeBytes: known ? 142_000_000 : 0,
        architecture: "amd64",
        os: "linux",
        author: "NGINX Docker Maintainers",
        labels: { maintainer: "nginx", "org.opencontainers.image.version": "1.27" },
      },
      usedBy: known ? [webRow] : [],
    };
  }
  if (resource === "volumes") {
    return {
      resource,
      id,
      details: {
        name: id,
        driver: "local",
        scope: "local",
        mountpoint: `/var/lib/docker/volumes/${id}/_data`,
        labels: { team: "dbx" },
        createdAt: "2026-11-01T10:00:00Z",
      },
      usedBy: id === "pgdata" ? [dbRow] : [],
    };
  }
  return {
    resource,
    id,
    details: {
      id,
      name: id === "3c4d5e6f7081" ? "app-net" : `net-${id.slice(-6)}`,
      driver: "bridge",
      scope: "local",
      internal: false,
      attachable: true,
      labels: { "com.docker.compose.project": "dbx" },
      ipam: [{ subnet: "172.18.0.0/16", gateway: "172.18.0.1" }],
    },
    usedBy: [
      { ...webRow, state: "" },
      { ...dbRow, state: "" },
    ],
  };
}

/** 容器提交夹具：容器 id / 仓库 / 标签门与 sidecar 一致。 */
export function mockDockerCommit(
  params: Record<string, unknown>,
  fixtureMode: string | null,
): Record<string, unknown> {
  const containerId = String(params.containerId ?? "");
  if (!/^[0-9a-f]{12,64}$/.test(containerId)) throw new Error(`Invalid containerId '${containerId}'`);
  const repository = String(params.repository ?? "");
  const lastSegment = repository.split("/").pop() ?? "";
  if (
    !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*(?::[0-9]+)?$/.test(repository) ||
    repository.includes("@") ||
    lastSegment.includes(":")
  ) {
    throw new Error(`Invalid repository '${repository}': pass the tag separately (tag parameter)`);
  }
  const tag = String(params.tag ?? "latest");
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) throw new Error(`Invalid tag '${tag}'`);
  if (fixtureMode === "off") throw new Error("docker CLI not found");
  const image = `${repository}:${tag}`;
  return {
    success: true,
    containerId,
    image,
    imageId: "d1e2f3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6",
    output: "",
  };
}
