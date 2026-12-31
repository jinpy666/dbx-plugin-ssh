import { describe, expect, it } from "vitest";
import { createSftpScrollMemory, SFTP_SCROLL_MEMORY_LIMIT } from "./sftpScrollMemory";

describe("createSftpScrollMemory", () => {
  it("remembers scroll offsets per namespace and directory", () => {
    const memory = createSftpScrollMemory();
    memory.set("conn-a", "/var/log", 320);
    memory.set("conn-a", "/etc", 90);
    memory.set("conn-b", "/var/log", 640);
    expect(memory.get("conn-a", "/var/log")).toBe(320);
    expect(memory.get("conn-a", "/etc")).toBe(90);
    expect(memory.get("conn-b", "/var/log")).toBe(640);
    expect(memory.get("conn-a", "/missing")).toBeUndefined();
  });

  it("rounds and ignores invalid offsets", () => {
    const memory = createSftpScrollMemory();
    memory.set("c", "/a", 12.6);
    memory.set("c", "/b", Number.NaN);
    memory.set("c", "/c", -4);
    expect(memory.get("c", "/a")).toBe(13);
    expect(memory.get("c", "/b")).toBeUndefined();
    expect(memory.get("c", "/c")).toBeUndefined();
  });

  it("evicts the least-recently-used entries past the cap", () => {
    const memory = createSftpScrollMemory(3);
    memory.set("c", "/1", 10);
    memory.set("c", "/2", 20);
    memory.set("c", "/3", 30);
    // 访问 /1 使其成为最新，随后写入 /4 应淘汰 /2。
    expect(memory.get("c", "/1")).toBe(10);
    memory.set("c", "/4", 40);
    expect(memory.get("c", "/2")).toBeUndefined();
    expect(memory.get("c", "/1")).toBe(10);
    expect(memory.size()).toBe(3);
  });

  it("caps at the default limit and can be cleared", () => {
    const memory = createSftpScrollMemory();
    for (let i = 0; i < SFTP_SCROLL_MEMORY_LIMIT + 5; i++) memory.set("c", `/d${i}`, i);
    expect(memory.size()).toBe(SFTP_SCROLL_MEMORY_LIMIT);
    expect(memory.get("c", "/d0")).toBeUndefined();
    expect(memory.get("c", `/d${SFTP_SCROLL_MEMORY_LIMIT + 4}`)).toBe(SFTP_SCROLL_MEMORY_LIMIT + 4);
    memory.delete("c", `/d${SFTP_SCROLL_MEMORY_LIMIT + 4}`);
    expect(memory.get("c", `/d${SFTP_SCROLL_MEMORY_LIMIT + 4}`)).toBeUndefined();
    memory.clear();
    expect(memory.size()).toBe(0);
  });
});
