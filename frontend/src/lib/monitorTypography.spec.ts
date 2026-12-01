import { describe, expect, it } from "vitest";
import { monitorRootFontSizePx, resolveMonitorFontVars } from "./monitorTypography";

describe("monitorTypography", () => {
  it("maps default 13px plugin font size to 16px rem root so 0.75rem=12px and 0.8125rem=13px", () => {
    expect(monitorRootFontSizePx(13)).toBe(16);
    expect(resolveMonitorFontVars({ fontFamily: null, fontSize: null }, 13)).toEqual({
      effectiveFontSize: 13,
      rootFontSizePx: 16,
      uiFontFamily: null,
      monoFontFamily: null,
    });
  });

  it("scales root rem proportionally with user font-size overrides and clamps out-of-range values", () => {
    expect(monitorRootFontSizePx(16)).toBe(19.69);
    expect(monitorRootFontSizePx(26)).toBe(32);
    expect(monitorRootFontSizePx(100)).toBe(monitorRootFontSizePx(32));
    expect(monitorRootFontSizePx(-5)).toBe(monitorRootFontSizePx(8));
  });

  it("appends CJK fallback chain when a custom plugin font family is configured", () => {
    const vars = resolveMonitorFontVars({ fontFamily: "'JetBrains Mono', monospace", fontSize: 15 }, 13);
    expect(vars.effectiveFontSize).toBe(15);
    expect(vars.rootFontSizePx).toBe(18.46);
    expect(vars.monoFontFamily).toBe("'JetBrains Mono', monospace");
    expect(vars.uiFontFamily).toContain("'JetBrains Mono', monospace");
    expect(vars.uiFontFamily).toContain("PingFang SC");
  });
});
