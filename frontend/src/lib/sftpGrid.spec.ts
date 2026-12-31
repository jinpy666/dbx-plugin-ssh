import { describe, expect, it } from "vitest";
import { DEFAULT_COLUMN_WIDTHS, type SftpListColumn } from "./sftpEntries";
import { SFTP_CHECK_COL_WIDTH, sftpCheckTrack, sftpColumnTrack, sftpGridMinWidth, sftpGridMinWidthForOrder, sftpNameTrack } from "./sftpGrid";

describe("responsive SFTP grid", () => {
  it("gives the name column the flexible fill and optional columns fixed pixel tracks", () => {
    expect(sftpNameTrack(240)).toBe("minmax(240px, 1fr)");
    expect(sftpColumnTrack("modified", 130)).toBe("130px");
    expect(sftpColumnTrack("size", 80)).toBe("80px");
    expect(sftpColumnTrack("kind", 64)).toBe("64px");
  });

  it("uses the readable minimum when a custom width is too small", () => {
    expect(sftpColumnTrack("modified", 20)).toBe("72px");
    expect(sftpColumnTrack("kind", 20)).toBe("60px");
  });

  it("computes the horizontal-scroll threshold from tracks and gaps", () => {
    // issue #360 续作：复选框列是固定窄轨（宽 + 间距），不计入比例分配。
    expect(sftpCheckTrack()).toBe(`${SFTP_CHECK_COL_WIDTH}px`);
    expect(sftpGridMinWidth(240, ["modified", "size", "kind"], DEFAULT_COLUMN_WIDTHS)).toBe(
      SFTP_CHECK_COL_WIDTH + 16 + 240 + 20 + 130 + 80 + 64 + 48,
    );
  });

  it("computes the threshold for an arbitrary column order (name anywhere)", () => {
    const order: SftpListColumn[] = ["modified", "name", "size"];
    expect(sftpGridMinWidthForOrder(order, 240, DEFAULT_COLUMN_WIDTHS)).toBe(
      SFTP_CHECK_COL_WIDTH + 20 + (130 + 16) + (240 + 16) + (80 + 16),
    );
  });
});
