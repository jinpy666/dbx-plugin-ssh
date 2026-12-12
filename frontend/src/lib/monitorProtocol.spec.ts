import { describe, expect, it } from "vitest";
import { monitorIdentityDetail } from "./monitorProtocol";

// issue #358：不同分组里有同名主机，只显示名称时分不清。副标题给出
// 「分组 · user@host:port」，宿主清单给多少显示多少。
describe("monitorIdentityDetail (issue #358)", () => {
  it("joins the host-side group and the address from whatever the host list provides", () => {
    expect(monitorIdentityDetail({ groupName: "生产", username: "ops", host: "10.0.0.5", port: 22 })).toBe("生产 · ops@10.0.0.5");
    expect(monitorIdentityDetail({ username: "ops", host: "10.0.0.6", port: 6001 })).toBe("ops@10.0.0.6:6001");
    expect(monitorIdentityDetail({ host: "web-01.internal" })).toBe("web-01.internal");
  });

  it("drops the group when the surrounding section already names it", () => {
    expect(monitorIdentityDetail({ groupName: "生产", host: "10.0.0.5" }, false)).toBe("10.0.0.5");
  });

  it("returns an empty string when nothing distinguishes the host", () => {
    expect(monitorIdentityDetail({})).toBe("");
    expect(monitorIdentityDetail({ port: 22 })).toBe("");
  });
});
