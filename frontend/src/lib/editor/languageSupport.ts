// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// 文件名 → 实际注入编辑器的语言扩展。
//
// 插件自带实现优先（Shell/Nginx/Tcl 修掉 legacy 模式的注释误判，Makefile 目录
// 里本来就没有）；其余走 language-data 的懒加载，加载失败（reject / 同步抛错 /
// 未知文件名）静默降级为纯文本。

import type { Extension } from "@codemirror/state";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { makefileLanguage } from "./makefileMode";
import { nginxLanguage } from "./nginxMode";
import { shellLanguage } from "./shellMode";
import { tclLanguage } from "./tclMode";

/** 插件内置着色的四种语言。 */
export type BuiltinEditorLanguage = "shell" | "nginx" | "tcl" | "makefile";

/** makefile 约定名（GNU make 认的几种大小写/后缀）。 */
const MAKEFILE_NAME_RE = /^(?:gnu)?makefile(?:\.(?:am|in|inc|mk|mak|win|dist))?$/i;
const MAKEFILE_EXTENSIONS = new Set(["mk", "mak"]);

/** language-data 的 Nginx 文件名规则（/nginx.*\.conf$/i），内置模式覆盖它。 */
const NGINX_NAME_RE = /nginx.*\.conf$/i;

const TCL_EXTENSIONS = new Set(["tcl", "tk"]);
const SHELL_EXTENSIONS = new Set(["sh", "bash", "zsh", "ksh", "fish"]);

/** shell 约定名：dotfiles 与 `.env`（代码里常见、无扩展名的 shell 文件）。 */
const SHELL_DOTFILE_RE = /^\.(?:bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|zshrc|zprofile|zshenv|zlogin|zlogout|kshrc|shrc|aliases|inputrc|shellrc|bash_functions)$/i;
const SHELL_ENV_FILE_RE = /^\.env(?:\.[\w.-]+)?$/i;

function basenameOf(fileName: string): string {
  return fileName.split(/[\\/]/).pop() ?? fileName;
}

function extensionOf(base: string): string {
  const dot = base.lastIndexOf(".");
  // dotfile（.bashrc）不算扩展名。
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** 文件名 → 插件内置语言（未命中返回 undefined，走 language-data）。 */
export function builtinLanguageFor(fileName: string): BuiltinEditorLanguage | undefined {
  const base = basenameOf(fileName);
  const ext = extensionOf(base);
  if (MAKEFILE_NAME_RE.test(base) || MAKEFILE_EXTENSIONS.has(ext)) return "makefile";
  if (NGINX_NAME_RE.test(base)) return "nginx";
  if (TCL_EXTENSIONS.has(ext)) return "tcl";
  if (
    SHELL_EXTENSIONS.has(ext) ||
    base === "PKGBUILD" ||
    SHELL_DOTFILE_RE.test(base) ||
    SHELL_ENV_FILE_RE.test(base)
  ) {
    return "shell";
  }
  return undefined;
}

/** 文件名 → 语言扩展；内置优先，其余按需加载，任何失败都降级为 undefined（纯文本）。 */
export async function loadLanguageSupport(fileName: string): Promise<Extension | undefined> {
  const builtin = builtinLanguageFor(fileName);
  if (builtin === "shell") return shellLanguage();
  if (builtin === "nginx") return nginxLanguage();
  if (builtin === "tcl") return tclLanguage();
  if (builtin === "makefile") return makefileLanguage();

  const language = LanguageDescription.matchFilename(languages, basenameOf(fileName));
  if (!language) return undefined;
  try {
    return await language.load();
  } catch {
    return undefined;
  }
}
