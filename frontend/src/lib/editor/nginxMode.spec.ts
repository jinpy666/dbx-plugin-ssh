// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// Nginx 着色回归：legacy nginx 模式把路径里的 `/*`（`modules/*.conf`）当成
// C 注释起点，之后整篇都被标成注释。nginx 只有词首 `#` 是注释。
import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { HighlightStyle, ensureSyntaxTree } from "@codemirror/language";
import { highlightTree, tags } from "@lezer/highlight";
import { nginxLanguage } from "./nginxMode";

const style = HighlightStyle.define([
  { tag: tags.comment, class: "cm-test-comment" },
  { tag: tags.keyword, class: "cm-test-keyword" },
  { tag: tags.variableName, class: "cm-test-variable" },
  { tag: tags.string, class: "cm-test-string" },
  { tag: tags.number, class: "cm-test-number" },
  { tag: tags.operator, class: "cm-test-operator" },
  { tag: tags.punctuation, class: "cm-test-punctuation" },
]);

function ranges(text: string, extension: Extension = nginxLanguage()) {
  const state = EditorState.create({ doc: text, extensions: [extension] });
  const tree = ensureSyntaxTree(state, text.length, 10_000);
  expect(tree).not.toBeNull();
  const out: Array<{ text: string; classes: string[] }> = [];
  highlightTree(tree!, style, (from, to, classes) => {
    out.push({ text: text.slice(from, to), classes: classes.split(" ") });
  });
  return out;
}

function withClass(text: string, className: string): string[] {
  return ranges(text).filter((range) => range.classes.includes(className)).map((range) => range.text);
}

describe("nginxLanguage comments", () => {
  it("does not treat glob paths as C comments (the swallowed-file bug)", () => {
    const text = [
      "include /usr/share/nginx/modules/*.conf;",
      "http {",
      "    include /etc/nginx/mime.types;",
      "    server { listen 80; }",
      "}",
      "# real comment",
    ].join("\n");
    expect(withClass(text, "cm-test-comment")).toEqual(["# real comment"]);
  });

  it("never opens a C-style / HTML block comment", () => {
    // nginx 没有块注释：`/*` 与 `<!--` 都只是普通词。
    const text = "/* not comment */ worker_processes auto;\n<!-- not comment -->\n# real";
    expect(withClass(text, "cm-test-comment")).toEqual(["# real"]);
  });

  it("only starts a comment at a token boundary", () => {
    // nginx 的 sharp_comment 只在词首置位：词中 `#` 属于参数。
    expect(withClass("proxy_pass http://h/a#b;", "cm-test-comment")).toEqual([]);
    expect(withClass("root /var/www/#dir;", "cm-test-comment")).toEqual([]);
    expect(withClass("server_name a.example.com; # tail", "cm-test-comment")).toEqual(["# tail"]);
    expect(withClass("  # indented", "cm-test-comment")).toEqual(["# indented"]);
    expect(withClass("listen 80;# tight", "cm-test-comment")).toEqual(["# tight"]);
    expect(withClass("location ~ ^/a#b$ { }", "cm-test-comment")).toEqual([]);
  });

  it("keeps # inside single and double quoted strings as text", () => {
    expect(withClass('add_header X-Test "a # b";', "cm-test-comment")).toEqual([]);
    expect(withClass("log_format main 'a # b'; # tail", "cm-test-comment")).toEqual(["# tail"]);
    // 转义引号不提前结束字符串
    expect(withClass('add_header X-Test "a \\" # b"; # tail', "cm-test-comment")).toEqual(["# tail"]);
  });

  it("keeps multi-line quote state and does not leak comments across lines", () => {
    const text = [
      "log_format main 'a # b",
      "  still # string'; # tail",
      "worker_processes auto;",
    ].join("\n");
    expect(withClass(text, "cm-test-comment")).toEqual(["# tail"]);
    expect(withClass(text, "cm-test-keyword")).toEqual(["log_format", "worker_processes"]);
  });

  it("does not leak comment state into following lines", () => {
    const text = "include /a/*.conf;\nworker_processes auto;\n# tail";
    expect(withClass(text, "cm-test-comment")).toEqual(["# tail"]);
    // 后续行的指令名仍然是指令色
    expect(withClass(text, "cm-test-keyword")).toEqual(["include", "worker_processes"]);
  });
});

describe("nginxLanguage tokens", () => {
  it("colors directives at statement start, not arguments", () => {
    const text = [
      "user  nginx;",
      "worker_processes  auto;",
      "events {",
      "    worker_connections  1024;",
      "}",
      "http {",
      "    include /etc/nginx/mime.types;",
      "    default_type application/octet-stream;",
      "    log_format main '$remote_addr - $status';",
      "    access_log /var/log/nginx/access.log main;",
      "    client_max_body_size 300m;",
      "}",
    ].join("\n");
    expect(withClass(text, "cm-test-keyword")).toEqual([
      "user", "worker_processes", "events", "worker_connections", "http",
      "include", "default_type", "log_format", "access_log", "client_max_body_size",
    ]);
    expect(withClass(text, "cm-test-number")).toEqual(["1024", "300m"]);
  });

  it("colors nested server/location blocks", () => {
    const text = [
      "http {",
      "    server {",
      "        listen 443 ssl;",
      "        server_name example.com;",
      "        location /api/ {",
      "            proxy_pass http://backend;",
      "            proxy_set_header Host $host;",
      "        }",
      "    }",
      "}",
    ].join("\n");
    expect(withClass(text, "cm-test-keyword")).toEqual([
      "http", "server", "listen", "server_name", "location", "proxy_pass", "proxy_set_header",
    ]);
    expect(withClass(text, "cm-test-variable")).toEqual(["$host"]);
  });

  it("colors units and decimal numbers", () => {
    expect(withClass("client_max_body_size 1.5m;", "cm-test-number")).toEqual(["1.5m"]);
    expect(withClass("keepalive_timeout 65s;", "cm-test-number")).toEqual(["65s"]);
    expect(withClass("proxy_read_timeout 2h;", "cm-test-number")).toEqual(["2h"]);
    expect(withClass("limit_rate 128;", "cm-test-number")).toEqual(["128"]);
  });

  it("colors variables and string interpolation", () => {
    expect(withClass("set $target http://h;", "cm-test-variable")).toEqual(["$target"]);
    expect(withClass('proxy_set_header Host $host;', "cm-test-variable")).toEqual(["$host"]);
    expect(withClass("rewrite ^/a/(.*)$ /b/$1 permanent;", "cm-test-variable")).toEqual(["$1"]);
    expect(withClass("log_format main 'ua=$http_user_agent';", "cm-test-variable")).toEqual(["$http_user_agent"]);
    expect(withClass("return 200 ${host};", "cm-test-variable")).toEqual(["${host}"]);
  });

  it("colors quoted strings, including multi-line log_format values", () => {
    const text = [
      "log_format main '$remote_addr - $remote_user [$time_local]'",
      "                '$status $body_bytes_sent';",
    ].join("\n");
    expect(withClass(text, "cm-test-string").length).toBeGreaterThan(0);
    expect(withClass(text, "cm-test-comment")).toEqual([]);
  });

  it("colors nested quotes inside double-quoted strings", () => {
    expect(withClass('log_format main \'$a "$b"\';', "cm-test-string").length).toBeGreaterThan(0);
    expect(withClass('log_format main \'$a "$b"\';', "cm-test-comment")).toEqual([]);
  });

  it("colors if conditions with operators", () => {
    const text = "if ($request_method = POST) { return 405; }";
    expect(withClass(text, "cm-test-keyword")).toEqual(["if", "return"]);
    expect(withClass(text, "cm-test-variable")).toEqual(["$request_method"]);
    expect(withClass(text, "cm-test-operator")).toEqual(["="]);
  });
});
