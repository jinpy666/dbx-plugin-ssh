// 卷/网络创建表单的纯解析与校验测试。
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DRIVER,
  buildDockerResourceCreateRequest,
  emptyDockerResourceCreateDraft,
  parseDockerLabelLines,
  validateDockerResourceCreate,
} from "./dockerResourceCreate";

describe("parseDockerLabelLines", () => {
  it("drops blank lines and trims each entry", () => {
    expect(parseDockerLabelLines(" team=dbx \n\n env=dev\n")).toEqual(["team=dbx", "env=dev"]);
    expect(parseDockerLabelLines("   ")).toEqual([]);
  });
});

describe("validateDockerResourceCreate", () => {
  it("accepts the default volume draft after a valid name", () => {
    const draft = { ...emptyDockerResourceCreateDraft("volumes"), name: "dbx-data" };
    expect(validateDockerResourceCreate("volumes", draft)).toEqual([]);
    expect(draft.driver).toBe(DEFAULT_DRIVER.volumes);
  });

  it("reports an invalid name, driver and label in one pass", () => {
    const issues = validateDockerResourceCreate("networks", {
      name: "-bad",
      driver: "bad driver",
      internal: false,
      labels: "noequals\nbad key=v",
    });
    expect(issues.map((issue) => issue.key)).toEqual([
      "docker.createNameInvalid",
      "docker.createDriverInvalid",
      "docker.createLabelInvalid",
    ]);
  });

  it("caps the label count", () => {
    const labels = Array.from({ length: 17 }, (_, index) => `k${index}=v`).join("\n");
    const issues = validateDockerResourceCreate("volumes", {
      name: "ok",
      driver: "",
      internal: false,
      labels,
    });
    expect(issues).toEqual([{ key: "docker.createTooManyLabels", values: { max: 16 } }]);
  });

  it("bounds the network name at 128 and the volume name at 255", () => {
    const long = "a".repeat(129);
    expect(validateDockerResourceCreate("networks", { name: long, driver: "", internal: false, labels: "" }))
      .toHaveLength(1);
    expect(validateDockerResourceCreate("volumes", { name: long, driver: "", internal: false, labels: "" }))
      .toEqual([]);
  });
});

describe("buildDockerResourceCreateRequest", () => {
  it("omits empty optional fields", () => {
    expect(
      buildDockerResourceCreateRequest("volumes", {
        name: "dbx-data",
        driver: "  ",
        internal: false,
        labels: "",
      }),
    ).toEqual({ resource: "volumes", name: "dbx-data" });
  });

  it("keeps driver, internal and labels for networks", () => {
    expect(
      buildDockerResourceCreateRequest("networks", {
        name: "dbx-net",
        driver: "bridge",
        internal: true,
        labels: "team=dbx\n",
      }),
    ).toEqual({
      resource: "networks",
      name: "dbx-net",
      driver: "bridge",
      internal: true,
      labels: ["team=dbx"],
    });
  });

  it("never sends internal for volumes", () => {
    const request = buildDockerResourceCreateRequest("volumes", {
      name: "dbx-data",
      driver: "",
      internal: true,
      labels: "",
    });
    expect(request).toEqual({ resource: "volumes", name: "dbx-data" });
  });

  it("returns null while the form is invalid", () => {
    expect(
      buildDockerResourceCreateRequest("volumes", { name: "", driver: "", internal: false, labels: "" }),
    ).toBeNull();
  });
});
