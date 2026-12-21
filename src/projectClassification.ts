import type { Revision } from "./session";
import { projectPathExcluded } from "./projectSnapshot.ts";

export type SourceGroup = "product" | "test" | "example" | "development";
export type SourceRole = "production" | "auxiliary";
export type SourceScope = SourceRole | "all";
export interface SourceClassification {
  group: SourceGroup;
  reason: string;
}
export const classificationFile = ".logic-workbench.json";

const groups = new Set<SourceGroup>(["product", "test", "example", "development"]);
const exampleFolders = /^(?:__fixtures__|fixtures?|examples?|samples?|demos?|playgrounds?)$/;
const testFolders = /^(?:__tests__|tests?|specs?|e2e|testdata)$/;
const toolsFolders = /^(?:tools?|devtools|tooling|ci|scripts?)$/;
const namedTest = /^(?:test_|conftest\.|pytest\.)|\.(?:test|spec)\.|_test\.[a-z]+$/;
const developmentFiles =
  /^(?:smoke|bench(?:mark)?|eval(?:uate)?|check|lint|format|build|bundle|publish|pack|validate|setup|bootstrap|release)(?:[._-]|$)/;
const evaluationFolders = /^(?:benchmarks?|evals?|evaluations?)$/;
const evaluationFiles = /(?:^|[._-])(?:bench(?:marks?)?|eval(?:uate|uation)?)(?:[._-]|$)/;
const samplePreparation =
  /^(?:prepare|generate|seed|build|create)[_-].*?(?:datasets?|samples?|fixtures?|corpus|data)(?:[._-]|$)/;
const maintenanceScript = /^(?:package|verify|acceptance|demo)(?:[._-]|$)/;

export function evaluationPath(file: string) {
  const parts = file.toLowerCase().split("/");
  return evaluationFiles.test(parts.pop()!) || parts.some((p) => evaluationFolders.test(p));
}

function jsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return;
  try {
    const data: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {
    // Incomplete manifests during a write do not change file classification rules.
  }
}

function publicManifestTargets(revision: Revision) {
  const manifestTargets = new Set<string>();
  for (const [file, text] of Object.entries(revision.files)) {
    if (!/^(?:.*\/)?(?:package\.json|pyproject\.toml)$/.test(file)) continue;
    const directory = file.slice(0, file.lastIndexOf("/") + 1);
    function add(target: string) {
      const cleaned = target.replace(/^\.\//, "");
      if (projectPathExcluded(directory + cleaned)) return;
      for (const path of [directory + cleaned, directory + "src/" + cleaned]) {
        if (Object.hasOwn(revision.files, path)) manifestTargets.add(path);
      }
    }
    function collect(value: unknown, depth = 0) {
      if (typeof value === "string") add(value);
      if (depth >= 6 || !value || typeof value !== "object") return;
      for (const target of Object.values(value)) collect(target, depth + 1);
    }
    if (file.endsWith("package.json")) {
      const data = jsonObject(text);
      for (const key of ["main", "module", "bin", "browser", "exports"]) collect(data?.[key]);
    } else {
      const block = /^\[(?:project\.scripts|tool\.poetry\.scripts)\][ \t]*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm;
      for (const [, entries] of text.matchAll(block)) {
        for (const [, module] of entries.matchAll(/^[^#=\r\n]+=[ \t]*['"]([\w.]+):[\w.]+['"]/gm)) {
          add(module.replaceAll(".", "/") + ".py");
          add(module.replaceAll(".", "/") + "/__init__.py");
        }
      }
    }
  }
  return manifestTargets;
}

function directoryRules(revision: Revision, overrides: Readonly<Record<string, SourceGroup>>) {
  const rules = new Map<string, SourceGroup>();
  const configured = jsonObject(revision.files[classificationFile])?.scope;
  for (const value of [configured, overrides]) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const [pattern, group] of Object.entries(value)) {
      const directory = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
      if (groups.has(group) && !projectPathExcluded(directory)) rules.set(directory, group);
    }
  }
  return [...rules].sort(([a], [b]) => b.length - a.length || a.localeCompare(b));
}

// Some projects ship their only interactive host under "demo". Require a
// real server handler with a listener. Fixtures and explicit rules still win.
export function serviceFolders(revision: Pick<Revision, "files">, files: readonly string[]) {
  const dirs = new Set<string>();
  for (const file of files) {
    if (!/\.(?:py|[cm]?[jt]sx?)$/i.test(file) || namedTest.test(file.split("/").at(-1)!)) continue;
    const source = revision.files[file] ?? "";
    if (
      (/\bdef\s+do_(?:POST|GET)\s*\(/.test(source) && /\.serve_forever\s*\(/.test(source)) ||
      (/\.(?:post|get|route)\s*\(/.test(source) && /\.(?:listen|run)\s*\(/.test(source))
    )
      dirs.add(file.slice(0, file.lastIndexOf("/") + 1));
  }
  return dirs;
}

export function classifyProject(
  revision: Revision,
  overrides: Readonly<Record<string, SourceGroup>> = {},
): Map<string, SourceClassification> {
  const declaredTargets = publicManifestTargets(revision);
  const indexes = [revision.indexes?.python, revision.indexes?.script, revision.indexes?.http];
  const entries = indexes.flatMap((index) =>
    index && !index.failed ? index.structure.entries.filter((entry) => !entry.pending) : [],
  );
  const interactive = new Set(
    entries.filter((entry) => entry.kind === "page" || entry.kind === "http").map((entry) => entry.source.file),
  );
  const rules = directoryRules(revision, overrides);
  const hosts = serviceFolders(
    revision,
    Object.keys(revision.files).filter((f) => /(^|\/)demos?\//i.test(f)),
  );
  const result = new Map<string, SourceClassification>();
  const developmentCandidates = new Set<string>();
  const evaluationCandidates = new Set<string>();
  const toolScripts = new Set<string>();
  for (const file of Object.keys(revision.files)) {
    const [override, group] = rules.find(([target]) => file === target || file.startsWith(target + "/")) ?? [];
    const parts = file.toLowerCase().split("/");
    const name = parts.pop()!;
    let classification: SourceClassification;
    if (override && group) classification = { group, reason: "项目范围设置：" + override };
    else if (
      hosts.has(file.slice(0, file.lastIndexOf("/") + 1)) &&
      !namedTest.test(name) &&
      !parts.some((p) => testFolders.test(p) || (exampleFolders.test(p) && !/^demos?$/.test(p)))
    )
      classification = { group: "product", reason: "可执行的交互服务" };
    else if (parts.some((part) => exampleFolders.test(part)))
      classification = { group: "example", reason: "样例或测试素材目录" };
    else if (parts.some((part) => testFolders.test(part)) || namedTest.test(name)) {
      classification = { group: "test", reason: "测试目录或测试文件命名" };
    } else if (declaredTargets.has(file)) {
      classification = { group: "product", reason: "项目清单声明的运行入口" };
    } else if (interactive.has(file)) {
      classification = { group: "product", reason: "索引确认的页面或服务入口" };
    } else if (
      parts.some((part) => [".github", ".gitlab", "docs", "documentation", "ci"].includes(part)) ||
      name === classificationFile ||
      name === ".gitignore"
    ) {
      classification = { group: "development", reason: "文档、配置或自动化目录" };
    } else {
      if (
        parts.some((part) => evaluationFolders.test(part)) ||
        evaluationFiles.test(name) ||
        samplePreparation.test(name)
      ) {
        evaluationCandidates.add(file);
      }
      if (parts.some((part) => toolsFolders.test(part)) && maintenanceScript.test(name)) toolScripts.add(file);
      if (developmentFiles.test(name) && parts.some((part) => toolsFolders.test(part))) {
        classification = { group: "development", reason: "构建、检查或评测脚本" };
      } else if (parts.some((part) => toolsFolders.test(part) && !/^scripts?$/.test(part))) {
        classification = { group: "development", reason: "开发工具目录，可由运行时调用关系确认" };
        developmentCandidates.add(file);
      } else classification = { group: "product", reason: "项目源码或运行资料" };
    }
    result.set(file, classification);
  }

  const productCommand = entries.some(
    ({ kind, source: { file } }) =>
      kind === "script" &&
      result.get(file)?.group === "product" &&
      !evaluationCandidates.has(file) &&
      !toolScripts.has(file),
  );
  // An ambiguous script name can be the project's only entry. Use a separate product entry as context.
  if (interactive.size || declaredTargets.size || productCommand) {
    for (const file of toolScripts) {
      result.set(file, { group: "development", reason: "独立打包、验收或演示脚本" });
      developmentCandidates.add(file);
    }
    for (const file of evaluationCandidates) {
      result.set(file, { group: "development", reason: "评测或样本准备工具" });
      developmentCandidates.delete(file);
    }
  } else evaluationCandidates.clear();

  const runtime = new Map<string, Set<string>>();
  for (const index of indexes)
    for (const link of index?.structure.links ?? []) {
      if (!link.target || link.pending || link.unresolved) continue;
      const target = link.target.file;
      const depends = developmentCandidates.has(target) && link.kind === "import";
      if (!depends && !["call", "render", "http"].includes(link.kind)) continue;
      const calls = runtime.get(link.source.file) ?? new Set<string>();
      calls.add(target);
      runtime.set(link.source.file, calls);
    }
  const product = new Set([...result].flatMap(([file, { group }]) => (group === "product" ? [file] : [])));
  for (const file of product)
    for (const target of runtime.get(file) ?? []) {
      if (!developmentCandidates.has(target) && !evaluationCandidates.has(target)) continue;
      result.set(target, { group: "product", reason: "被正式功能调用的运行时依赖" });
      product.add(target);
    }
  return result;
}
