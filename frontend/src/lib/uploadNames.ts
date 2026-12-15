// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）features/transfers/lib/uploadNames.ts
// 批次内重名预留：同一批选择里可能出现两个同名文件（来自不同本地目录），
// 或归档成员路径重复。远端同名探测无法发现「同批另一个尚未落地的同名项」，
// 并发/顺序上传会静默互相覆盖（后写覆盖前写，用户看到只传了一部分）。
// 这里维护一个批次级名字集合，第二个同名项按 `name (1).ext` 规则让位。

/** 从 `name` 派生一个未出现在 `reserved` 里的名字，并把它加入集合。 */
export function reserveUploadName(name: string, reserved?: Set<string>): string {
  if (!reserved) return name;
  if (!reserved.has(name)) {
    reserved.add(name);
    return name;
  }
  const slash = name.lastIndexOf("/");
  const dot = name.lastIndexOf(".");
  // 扩展名只在最后一段里识别，避免 `a.b/file` 被拆成 stem="a"。
  const hasExtension = dot > slash + 1;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const extension = hasExtension ? name.slice(dot) : "";
  for (let counter = 1; counter <= 999; counter += 1) {
    const candidate = `${stem} (${counter})${extension}`;
    if (!reserved.has(candidate)) {
      reserved.add(candidate);
      return candidate;
    }
  }
  const fallback = `${stem} (${Date.now().toString(36)})${extension}`;
  reserved.add(fallback);
  return fallback;
}
