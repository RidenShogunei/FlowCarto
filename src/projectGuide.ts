import type { Revision } from "./session";
import type { SourceRef } from "./model";

type Window = { file: string; line: number; count: number };
type Root = { title: string; source: SourceRef; boundary?: string };
export interface ProjectGuide {
  kind: string;
  name?: string;
  entries: Root[];
  windows: Window[];
}

function descriptor(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 100) : undefined;
}

// The guide only plans reads. The agent must still obtain each excerpt through
// read_file, cite it at the current revision, and verify every primary path.
export function projectGuide(
  revision: Revision,
  files: readonly string[],
  product: (file: string) => boolean,
): ProjectGuide | undefined {
  const scope = new Set(files.filter((file) => product(file) && Object.hasOwn(revision.files, file)));
  const windows: Window[] = [];
  const entries: Root[] = [];
  const lines = new Map<string, string[]>();
  const read = (file: string) => {
    if (!scope.has(file)) return [];
    if (!lines.has(file)) lines.set(file, revision.files[file].split(/\r?\n/));
    return lines.get(file)!;
  };
  const add = (file: string, line: number, count = 10) => {
    if (!scope.has(file) || line < 1 || line > read(file).length || windows.length >= 32) return;
    const end = Math.min(read(file).length, line + count - 1);
    if (windows.some((w) => w.file === file && w.line <= line && w.line + w.count > end)) return;
    windows.push({ file, line, count: end - line + 1 });
  };
  function root(file: string, line: number, title: string, boundary?: string) {
    if (
      !scope.has(file) ||
      line < 1 ||
      line > read(file).length ||
      entries.some((r) => r.source.file === file && r.source.line === line)
    )
      return;
    entries.push({ title, boundary, source: { file, line, endLine: line, revision: revision.id } });
    add(file, line, 10);
  }
  const indexes = Object.values(revision.indexes ?? {}).filter((i) => i && !i.failed);
  const indexed = indexes.flatMap((i) =>
    i.structure.entries.filter(
      (e) =>
        !e.pending &&
        scope.has(e.source.file) &&
        (e.source.revision === undefined || e.source.revision === i.revision),
    ),
  );
  const byDepth = (a: string, b: string) => a.split("/").length - b.split("/").length || a.localeCompare(b);
  const manifest = [...scope].filter((f) => /(^|\/)(package\.json|pyproject\.toml)$/.test(f)).sort(byDepth)[0];
  const base = manifest?.slice(0, manifest.lastIndexOf("/") + 1) ?? "";
  const readme = [...scope].filter((f) => /(^|\/)readme(?:\.(md|rst|txt))?$/i.test(f)).sort(byDepth)[0];
  if (readme) {
    add(readme, 1, 27);
    const examples = read(readme).findIndex((line) => /演示|样例|示例|\bdemos?\b|\bexamples?\b/i.test(line));
    if (examples >= 0) add(readme, Math.max(1, examples), 4);
  }
  let name: string | undefined,
    kind = "";
  // Resolve compiled entry points only when the corresponding source is unambiguous.
  function sourceFor(value: string) {
    const path = value.replace(/^\.\//, "");
    if (path.split("/").some((p) => !p || p === "..")) return;
    const stem = path.replace(/\.[cm]?[jt]sx?$/i, "");
    const variants = new Set([base + stem, base + stem.replace(/^(?:dist|build|out|lib)\//, "src/")]);
    const match = [...scope].filter(
      (f) => /\.[cm]?[jt]sx?$/.test(f) && variants.has(f.replace(/\.[cm]?[jt]sx?$/, "")),
    );
    return scope.has(base + path) ? base + path : match.length === 1 ? match[0] : undefined;
  }
  if (manifest?.endsWith("package.json")) {
    add(manifest, 1, 17);
    let pkg;
    try {
      pkg = JSON.parse(revision.files[manifest].replace(/^\uFEFF/, ""));
    } catch {
      /* Partial file during save. */
    }
    name = descriptor(pkg?.displayName) ?? descriptor(pkg?.name);
    const main = descriptor(pkg?.main) ?? descriptor(pkg?.module) ?? descriptor(pkg?.browser);
    const host = !!pkg?.engines?.vscode;
    const target = main && sourceFor(main);
    if (host && target) {
      const code = read(target);
      const activation =
        code.findIndex((l) =>
          /^\s*(?:export\s+(?:(?:async\s+)?function\s+|(?:const|let|var)\s+)activate\b|(?:module\.)?exports\.activate\s*=)/.test(
            l,
          ),
        ) + 1;
      if (activation) {
        kind = "VS Code 扩展";
        root(
          target,
          activation,
          "激活扩展并注册功能",
          "仅解释激活时实际执行的初始化和注册。结果是已注册的命令或视图可供使用。不要执行回调中的逻辑，不要声称自动打开界面或运行后续命令。",
        );
        const commands: unknown[] = Array.isArray(pkg?.contributes?.commands) ? pkg.contributes.commands : [];
        const nav = new Set(
          Object.values(pkg?.contributes?.menus ?? {}).flatMap((items) =>
            Array.isArray(items)
              ? items.filter((item) => item?.group?.startsWith?.("navigation")).map((item) => item.command)
              : [],
          ),
        );
        const registered = code.flatMap((l, i) => {
          const match =
            /^\s*(?:[\w.]+\s*(?:=\s*|\(\s*))?(?:[\w$]+\.)*register(?:TextEditor)?Command\s*\(\s*["']([^"']+)["']\s*,\s*(.*)/.exec(
              l,
            );
          if (!match) return [];
          const command = commands.find(
            (c) => c && typeof c === "object" && "command" in c && c.command === match[1],
          );
          if (!command || typeof command !== "object" || !("title" in command)) return [];
          const title = descriptor(command.title) ?? match[1];
          return [{ title, id: match[1], line: i + 1, handler: match[2] }];
        });
        const primary = registered.filter(
          (c) =>
            !/demo|example|sample|演示|示例|配置|调试|测试|清除|settings|configure|clear|debug/i.test(
              c.id + " " + c.title,
            ),
        );
        primary.sort((a, b) => Number(nav.has(b.id)) - Number(nav.has(a.id)));
        const command = primary[0];
        if (command) {
          root(
            target,
            command.line,
            command.title,
            "从用户执行这个命令到处理函数首次交付结果为止。不要延伸到下一次保存或另一个命令。",
          );
          const line = read(manifest).findIndex((l) => l.includes(command.id)) + 1;
          if (line) add(manifest, line, Math.min(12, read(manifest).length - line + 1));
          const names = command.handler.match(/[A-Za-z_$][\w$]*/g) ?? [];
          for (const token of names.slice(0, 3).reverse()) {
            const handler =
              code.findIndex((l) => l.includes("function " + token + "(") || l.includes("const " + token + " =")) +
              1;
            if (handler) {
              add(target, handler, 14);
              break;
            }
          }
        }
        const message =
          code.findIndex((l) =>
            /^\s*case\s+["'][^"']+["']:\s*await\s+[\w.]+\.(run|execute|start|submit|generate)\s*\(/.test(l),
          ) + 1;
        if (message && code.some((l) => l.includes(".onDidReceiveMessage("))) {
          root(
            target,
            message,
            "处理视图发起的任务",
            "核对发送方和具体处理函数。用用户在界面发起的操作命名，例如生成什么报告。结果只写本次任务的交付。",
          );
          const action = /case\s+["']([\w.-]+)["']/.exec(code[message - 1])?.[1];
          if (action) {
            const sender = new RegExp("\\btype\\s*:\\s*['\"]" + action.replaceAll(".", "\\.") + "['\"]");
            for (const file of scope) {
              if (file === target || !/\.[jt]sx?$/.test(file)) continue;
              const start = read(file).findIndex((l) => sender.test(l) && /send\(|postMessage\(/.test(l));
              if (start >= 0) {
                add(file, Math.max(1, start - 2), 9);
                break;
              }
            }
          }
          const link = revision.indexes?.script?.structure.links.find(
            (l) =>
              l.source.file === target &&
              l.source.line === message &&
              l.kind === "call" &&
              !l.pending &&
              !l.unresolved &&
              l.target &&
              scope.has(l.target.file),
          );
          if (link?.target)
            add(link.target.file, link.target.line, Math.min(32, link.target.endLine - link.target.line + 1));
        }
        const save = code.findIndex((l) => /\bworkspace\.onDidSaveTextDocument\s*\(/.test(l)) + 1;
        if (save)
          root(
            target,
            save,
            "保存文档后更新工作区",
            "从已保存文件触发的回调开始，说明过滤、状态变化和用户在哪看到更新。",
          );
        // Include both ends of the editor lifecycle, even when the indexed
        // call graph stops at a callback, constructor, debounce or message.
        const events: [RegExp, number, number][] = [
          [/\bcreateWebviewPanel\s*\(/, 7, 29],
          [/\bnew\s+\w+\(context,\s*folder/, 4, 9],
          [/\bshowTextDocument\(|\.webview\??\.postMessage\(\w+\)/, 8, 12],
          [/\bcreateFileSystemWatcher\(/, 2, 16],
          [/\bawait\s+(?:scan|collect|read|capture)\w*\s*\(.*(?:folder|workspace|uri)/i, 4, 29],
          [/\bsetTimeout\(\s*\(\)\s*=>/, 2, 17],
          [/\bregisterWebviewViewProvider\(/, 2, 13],
          [/\bnew\s+\w+\(.*=>\s*this\.\w+\(\)/, 2, 5],
        ];
        for (const [pattern, before, count] of events) {
          const at = code.findIndex((l) => pattern.test(l));
          if (at >= 0) add(target, Math.max(1, at + 1 - before), count);
        }
      }
    } else if (!host) {
      const bin = typeof pkg?.bin === "string" ? [pkg.bin] : Object.values(pkg?.bin ?? {});
      for (const item of bin.slice(0, 3)) {
        const file = typeof item === "string" ? sourceFor(item) : undefined;
        if (file) root(file, 1, "命令行入口");
      }
      if (entries.length) kind = "命令行工具";
      if (target && /\.[cm]?[jt]sx?$/.test(target)) {
        root(target, 1, "软件包入口");
        kind ||= "JavaScript / TypeScript 软件包";
      }
    }
  } else if (manifest) {
    add(manifest, 1, 31);
    const text = revision.files[manifest];
    name = /^name\s*=\s*["']([^"']+)["']/m.exec(text)?.[1]?.slice(0, 100);
    const block = /^\[(?:project\.scripts|tool\.poetry\.scripts)\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(
      text,
    )?.[1];
    for (const [, command, module, fn] of (block ?? "").matchAll(/^([\w.-]+)\s*=\s*["']([\w.]+):(\w+)["']/gm)) {
      const path = module.replaceAll(".", "/") + ".py";
      const file = [base + path, base + "src/" + path].find((f) => scope.has(f));
      if (!file) continue;
      const at = read(file).findIndex((l) => new RegExp("^(?:async )?def\\s+" + fn + "\\s*\\(").test(l));
      if (at >= 0) root(file, at + 1, command);
      if (entries.length >= 4) break;
    }
    if (entries.length) kind = "Python 命令行工具";
  }
  if (!entries.length) {
    const publicEntries = indexed.filter((e) => e.kind !== "script");
    const chosen = publicEntries.length ? publicEntries : indexed.filter((e) => e.kind === "script");
    for (const e of chosen.slice(0, 4)) root(e.source.file, e.source.line, e.title);
    if (!entries.length) return;
    kind = chosen.some((e) => e.kind === "page")
      ? "Web 应用"
      : chosen.some((e) => e.kind === "http")
        ? "HTTP 服务"
        : chosen[0].kind === "script"
          ? "脚本项目"
          : "软件包";
  }
  for (const {
    source: { file, line },
  } of entries) {
    if (kind !== "VS Code 扩展") {
      add(file, line, 48);
      const end = read(file).length;
      if (end > line + 47) add(file, end - 17, 18);
    }
  }
  return { kind, name, entries, windows };
}
