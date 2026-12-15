// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// languageSupport：四个内置语言优先（不触碰 language-data），其余语言走
// language-data 按需加载，加载失败（reject / 同步 throw / 未知文件名）静默降级为纯文本。
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockLangs = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls,
    languages: [
      {
        name: "JavaScript",
        extensions: ["js"],
        filename: /^PKGBUILD$/,
        load: async () => {
          calls.push("JavaScript");
          return { kind: "languageSupport", language: "JavaScript" };
        },
      },
      {
        name: "Markdown",
        extensions: ["md"],
        load: async () => {
          calls.push("Markdown");
          throw new Error("payload unavailable");
        },
      },
      {
        name: "Python",
        extensions: ["py"],
        load: () => {
          calls.push("Python");
          throw new Error("sync loader failure");
        },
      },
      {
        name: "Shell",
        extensions: ["sh", "bash", "zsh"],
        load: async () => {
          calls.push("Shell");
          throw new Error("built-in Shell must win over language-data");
        },
      },
      {
        name: "Nginx",
        extensions: [],
        filename: /nginx.*\.conf$/i,
        load: async () => {
          calls.push("Nginx");
          throw new Error("built-in Nginx must win over language-data");
        },
      },
      {
        name: "Tcl",
        extensions: ["tcl"],
        load: async () => {
          calls.push("Tcl");
          throw new Error("built-in Tcl must win over language-data");
        },
      },
    ],
  };
});

vi.mock("@codemirror/language-data", () => ({ languages: mockLangs.languages }));

import { makefileLanguage } from "./makefileMode";
import { nginxLanguage } from "./nginxMode";
import { shellLanguage } from "./shellMode";
import { tclLanguage } from "./tclMode";
import { builtinLanguageFor, loadLanguageSupport } from "./languageSupport";

describe("builtinLanguageFor", () => {
  it("recognizes shell file names, extensions and shell dotfiles", () => {
    for (const name of ["script.sh", "run.bash", "env.zsh", "tool.ksh", "PKGBUILD", ".bashrc", ".zshrc", ".profile", ".env", ".env.local", "/home/me/.bash_aliases"]) {
      expect(builtinLanguageFor(name), name).toBe("shell");
    }
    expect(builtinLanguageFor("notes.txt")).toBeUndefined();
    expect(builtinLanguageFor("shell.ts")).toBeUndefined();
  });

  it("recognizes nginx configs", () => {
    for (const name of ["nginx.conf", "site.nginx.conf", "NGINX.CONF", "/etc/nginx/nginx.conf"]) {
      expect(builtinLanguageFor(name), name).toBe("nginx");
    }
    expect(builtinLanguageFor("nginx.conf.bak")).toBeUndefined();
    expect(builtinLanguageFor("config.conf")).toBeUndefined();
  });

  it("recognizes tcl scripts", () => {
    expect(builtinLanguageFor("build.tcl")).toBe("tcl");
    expect(builtinLanguageFor("TCL.TCL")).toBe("tcl");
    expect(builtinLanguageFor("tk.tk")).toBe("tcl");
    expect(builtinLanguageFor("tclhistory.txt")).toBeUndefined();
  });

  it("recognizes makefiles", () => {
    for (const name of ["Makefile", "makefile", "GNUmakefile", "Makefile.am", "Makefile.in", "rules.mk", "mod.mak", "/src/Makefile"]) {
      expect(builtinLanguageFor(name), name).toBe("makefile");
    }
    expect(builtinLanguageFor("makefile.txt")).toBeUndefined();
    expect(builtinLanguageFor("mark.mk.bak")).toBeUndefined();
  });
});

describe("loadLanguageSupport", () => {
  beforeEach(() => {
    mockLangs.calls.length = 0;
  });

  it("prefers built-in modes over language-data and never calls load()", async () => {
    expect(await loadLanguageSupport("script.sh")).toBe(shellLanguage());
    expect(await loadLanguageSupport("nginx.conf")).toBe(nginxLanguage());
    expect(await loadLanguageSupport("deploy.tcl")).toBe(tclLanguage());
    expect(await loadLanguageSupport("Makefile")).toBe(makefileLanguage());
    expect(mockLangs.calls).toEqual([]);
  });

  it("loads other languages on demand through language-data", async () => {
    expect(await loadLanguageSupport("app.js")).toEqual({ kind: "languageSupport", language: "JavaScript" });
    expect(mockLangs.calls).toEqual(["JavaScript"]);
    // 带路径同样按文件名匹配
    expect(await loadLanguageSupport("/tmp/app.js")).toEqual({ kind: "languageSupport", language: "JavaScript" });
    expect(mockLangs.calls).toEqual(["JavaScript", "JavaScript"]);
  });

  it("degrades to plain text when load rejects, throws synchronously or the language is unknown", async () => {
    await expect(loadLanguageSupport("README.md")).resolves.toBeUndefined();
    await expect(loadLanguageSupport("tool.py")).resolves.toBeUndefined();
    await expect(loadLanguageSupport("notes.txt")).resolves.toBeUndefined();
    await expect(loadLanguageSupport("")).resolves.toBeUndefined();
    expect(mockLangs.calls).toEqual(["Markdown", "Python"]);
  });
});
