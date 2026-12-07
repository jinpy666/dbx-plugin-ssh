#!/usr/bin/env python3
"""真机模拟：在本地 Docker 引擎上跑一遍工作台的 Docker 全链路。

覆盖 Compose（up/list/restart/stop/down）、卷与网络创建/删除、容器
create→commit→image export→清理，以及 prune 预览。全部对象使用一次性
名称（`dbx-sim-<时间戳>`），结束时在 finally 里清理，残留为零。

用法：
    cargo build --locked --manifest-path backend/Cargo.toml
    python3 scripts/simulate_docker_workbench.py
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sidecar_client import SidecarClient  # noqa: E402

BINARY = os.environ.get("DBX_PLUGIN_SIDECAR", "backend/target/debug/dbx-plugin-ssh")
IMAGE = os.environ.get("DBX_SIM_IMAGE", "alpine:3.20")


def step(message: str) -> None:
    print(f"—— {message}")


def main() -> int:
    stamp = int(time.time())
    project = f"dbx-sim-{stamp}"
    workdir = tempfile.mkdtemp(prefix="dbx-sim-")
    compose_file = os.path.join(workdir, "docker-compose.yml")
    volume = f"dbx-sim-vol-{stamp}"
    network = f"dbx-sim-net-{stamp}"
    image_repo = f"dbx-sim-img-{stamp}"
    container = f"dbx-sim-ctr-{stamp}"
    export_path = os.path.join(workdir, "image.tar")

    with open(compose_file, "w", encoding="utf-8") as handle:
        handle.write(
            "services:\n"
            "  web:\n"
            f"    image: {IMAGE}\n"
            '    command: ["sleep", "300"]\n'
        )

    client = SidecarClient.start(binary=BINARY, timeout=30)
    container_id = ""
    try:
        client.initialize()
        target = {"target": "local"}

        step(f"compose up（{project}）")
        up = client.request(
            "docker/compose/up",
            {"target": "local", "project": project, "configFile": compose_file, "confirm": True},
            timeout=300,
        )
        assert up.get("success") is True, up

        step("compose list 应看到该项目 running")
        listing = client.request("docker/compose/list", target, timeout=60)
        found = [item for item in listing["projects"] if item["name"] == project]
        assert found, f"project {project} missing from compose ls: {listing}"
        print(f"   status={found[0]['status']} files={found[0]['configFiles']}")

        step("compose restart")
        client.request(
            "docker/compose/action",
            {"target": "local", "project": project, "action": "restart", "confirm": True},
            timeout=300,
        )

        step("compose stop → 状态应为 exited")
        client.request(
            "docker/compose/action",
            {"target": "local", "project": project, "action": "stop", "confirm": True},
            timeout=300,
        )
        stopped = client.request("docker/compose/list", target, timeout=60)
        found = [item for item in stopped["projects"] if item["name"] == project]
        assert found and found[0]["state"] == "exited", found
        print(f"   status={found[0]['status']}")

        step("compose down")
        client.request(
            "docker/compose/action",
            {"target": "local", "project": project, "action": "down", "confirm": True},
            timeout=300,
        )
        gone = client.request("docker/compose/list", target, timeout=60)
        assert not [item for item in gone["projects"] if item["name"] == project], gone

        step("创建/删除卷与内部网络")
        client.request(
            "docker/resources/create",
            {"target": "local", "resource": "volumes", "name": volume, "labels": ["sim=workbench"]},
            timeout=60,
        )
        client.request(
            "docker/resources/create",
            {"target": "local", "resource": "networks", "name": network, "internal": True},
            timeout=60,
        )
        client.request(
            "docker/resources/remove",
            {"target": "local", "resource": "volumes", "id": volume},
            timeout=60,
        )
        net = client.request(
            "docker/resources/remove",
            {"target": "local", "resource": "networks", "id": _network_id(client, network)},
            timeout=60,
        )
        assert net.get("success") is True, net

        step("容器 create → commit → export → 清理")
        created = client.request(
            "docker/create",
            {"target": "local", "request": {"name": container, "image": IMAGE}},
            timeout=120,
        )
        container_id = created["id"]
        commit = client.request(
            "docker/commit",
            {
                "target": "local",
                "containerId": container_id,
                "repository": image_repo,
                "tag": "v1",
                "message": "workbench simulation",
            },
            timeout=300,
        )
        assert commit.get("success") is True and commit.get("imageId"), commit
        print(f"   image={commit['image']} id={commit['imageId'][:19]}")

        exported = client.request(
            "docker/images/export",
            {"target": "local", "image": commit["imageId"], "path": export_path},
            timeout=300,
        )
        assert exported.get("success") is True, exported
        size = os.path.getsize(export_path)
        assert size > 0, "exported tar is empty"
        print(f"   tar={size} bytes")

        client.request(
            "docker/resources/remove",
            {"target": "local", "resource": "images", "id": commit["imageId"]},
            timeout=120,
        )
        client.request(
            "docker/action",
            {"target": "local", "containerId": container_id, "action": "rm"},
            timeout=120,
        )
        container_id = ""

        step("prune 预览（不执行）")
        for prune_target in ("containers", "images", "volumes", "networks", "buildCache"):
            preview = client.request(
                "docker/prune/preview",
                {"target": "local", "pruneTarget": prune_target},
                timeout=60,
            )
            assert preview["target"] == prune_target, preview
            print(f"   {prune_target}: count={preview['count']} reclaimable={preview['reclaimable']}")

        print("真机模拟通过：Compose / 资源 / 容器 / 镜像 / 清理 全链路 OK")
        return 0
    finally:
        # 兜底清理：不依赖断言是否已经走到清理步骤。
        try:
            client.request(
                "docker/compose/action",
                {"target": "local", "project": project, "action": "down", "confirm": True},
                timeout=300,
            )
        except Exception:  # noqa: BLE001 - 项目可能已 down 或从未起来
            pass
        for method, params in (
            ("docker/resources/remove", {"target": "local", "resource": "volumes", "id": volume}),
            ("docker/resources/remove", {"target": "local", "resource": "images", "id": f"{image_repo}:v1"}),
        ):
            try:
                client.request(method, params, timeout=120)
            except Exception:  # noqa: BLE001
                pass
        if container_id:
            try:
                client.request(
                    "docker/action",
                    {"target": "local", "containerId": container_id, "action": "rm"},
                    timeout=120,
                )
            except Exception:  # noqa: BLE001
                pass
        shutil.rmtree(workdir, ignore_errors=True)


def _network_id(client: SidecarClient, name: str) -> str:
    listing = client.request(
        "docker/resources/list", {"target": "local", "resource": "networks"}, timeout=60
    )
    for item in listing["items"]:
        if item["name"] == name:
            return item["id"]
    raise AssertionError(f"network {name} not found in inventory")


if __name__ == "__main__":
    sys.exit(main())
