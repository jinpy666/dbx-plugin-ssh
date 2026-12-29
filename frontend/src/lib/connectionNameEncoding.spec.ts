import { describe, expect, it } from "vitest";
import {
  choiceFromOverride,
  effectiveNameEncoding,
  mergeNameEncodingStore,
  normalizeNameEncodingOverride,
  overrideFromChoice,
  SFTP_NAME_ENCODING_OVERRIDES_MAX,
} from "./connectionNameEncoding";

describe("connection name encoding control semantics", () => {
  it("normalizes stored values against the encoding whitelist", () => {
    expect(normalizeNameEncodingOverride("auto")).toBe("auto");
    expect(normalizeNameEncodingOverride("latin-1")).toBe("latin-1");
    // #374：GBK / GB18030 进入白名单（与 sidecar preferences 同向）。
    expect(normalizeNameEncodingOverride("gbk")).toBe("gbk");
    expect(normalizeNameEncodingOverride("gb18030")).toBe("gb18030");
    // 白名单外（big5）/非字符串一律未覆盖——由全局偏好兜底。
    for (const bad of ["big5", "", "AUTO", 7, null, undefined, {}]) {
      expect(normalizeNameEncodingOverride(bad)).toBeNull();
    }
  });

  it("maps store buckets to the multi-state control and back", () => {
    expect(choiceFromOverride("latin-1")).toBe("latin-1");
    expect(choiceFromOverride("auto")).toBe("auto");
    expect(choiceFromOverride("gbk")).toBe("gbk");
    expect(choiceFromOverride("gb18030")).toBe("gb18030");
    for (const bad of ["big5", undefined, 7]) {
      expect(choiceFromOverride(bad)).toBe("follow");
    }
    expect(overrideFromChoice("follow")).toBeNull();
    expect(overrideFromChoice("auto")).toBe("auto");
    expect(overrideFromChoice("latin-1")).toBe("latin-1");
    expect(overrideFromChoice("gbk")).toBe("gbk");
    expect(overrideFromChoice("gb18030")).toBe("gb18030");
  });

  it("resolves effective encoding: connection override > global > auto default", () => {
    expect(effectiveNameEncoding("latin-1", "auto")).toBe("latin-1");
    expect(effectiveNameEncoding(null, "latin-1")).toBe("latin-1");
    expect(effectiveNameEncoding(null, null)).toBe("auto");
    // #374：GBK 家族覆盖/全局生效。
    expect(effectiveNameEncoding("gbk", "latin-1")).toBe("gbk");
    expect(effectiveNameEncoding(null, "gb18030")).toBe("gb18030");
    // 白名单回退：覆盖非法回全局，全局也非法回缺省。
    expect(effectiveNameEncoding("big5", "latin-1")).toBe("latin-1");
    expect(effectiveNameEncoding("big5", "big5")).toBe("auto");
  });

  it("merges read-modify-write stores, dropping invalid buckets and capping size", () => {
    // 非对象 store 按空表处理。
    expect(mergeNameEncodingStore("junk", "conn-1", "auto")).toEqual({ "conn-1": "auto" });
    expect(mergeNameEncodingStore(null, "conn-1", "latin-1")).toEqual({ "conn-1": "latin-1" });
    // 保留其他连接的合法桶（含 #374 起的 gbk）；非法桶与空键丢弃；本连接桶被替换。
    const merged = mergeNameEncodingStore(
      { "conn-1": "auto", "conn-2": "latin-1", "conn-3": "gbk", "": "auto", "conn-4": 7, "conn-5": "big5" },
      "conn-1",
      "latin-1",
    );
    expect(merged).toEqual({ "conn-2": "latin-1", "conn-3": "gbk", "conn-1": "latin-1" });
    // 「跟随全局」= 删除本连接桶，其他连接保留。
    const removed = mergeNameEncodingStore({ "conn-1": "auto", "conn-2": "latin-1" }, "conn-1", null);
    expect(removed).toEqual({ "conn-2": "latin-1" });
    // 超限截断：其他桶最多保留上限个，目标连接仍写入。
    const full: Record<string, string> = {};
    for (let i = 0; i < SFTP_NAME_ENCODING_OVERRIDES_MAX + 5; i += 1) {
      full[`conn-${i}`] = "auto";
    }
    const capped = mergeNameEncodingStore(full, "target", "latin-1");
    expect(Object.keys(capped).length).toBe(SFTP_NAME_ENCODING_OVERRIDES_MAX);
    expect(capped.target).toBe("latin-1");
  });
});
