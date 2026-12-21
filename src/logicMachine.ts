import type { ArchitectureView, StructureFile, StructureLink } from "./architecture";
import type { ModelReport, SourceRef } from "./model";
import { pathFor, type LogicAction, type LogicAtlas, type LogicLayer, type LogicWire } from "./projectLogic";

const domains: [RegExp, string, string][] = [
  [/^(?:view|views|ui|components|pages|screens|frontend|client|web|webview)$/, "界面组件", "view"],
  [/^(?:extension|activate|main|entry|index|app|server|cli|bootstrap)$/, "应用入口", "entry"],
  [/^(?:analyzer|analysis|parser|compiler|indexer)$/, "源码分析", "code"],
  [/^(?:model|models|llm|ai|agent|codex|providers?)$/, "模型与接口", "chip"],
  [/^(?:session|workspace|history|state|snapshot|cache|storage|database|db)$/, "工作区与状态", "store"],
  [/^(?:graph|architecture|workflow|business|relations?|project|layout)$/, "架构与业务图", "network"],
  [/^(?:api|http|routes?|controllers?|endpoints?|rpc)$/, "接口与路由", "signal"],
  [/^(?:task|jobs?|workers?|queue|scheduler)$/, "任务调度", "chip"],
  [/^(?:helpers?|utils?|shared|common|lib|core)$/, "公共组件", "box"],
  [/^(?:auth|login|permissions?)$/, "身份与权限", "entry"],
  [/^(?:test|tests|fixtures?|samples?|examples?|demo|scripts)$/, "测试与辅助", "code"],
];
function groupName(file: string) {
  const pieces = file.split("/");
  const name = pieces.pop()!.replace(/\.[^.]+$/, "");
  while (pieces.length && /^(src|source|app|packages)$/i.test(pieces[0])) pieces.shift();
  const stem = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\W_]+/);
  const key = pieces[0]?.toLowerCase();
  const domain = key
    ? domains.find(([rx]) => rx.test(key))
    : (domains.find(([rx]) => rx.test(stem[0])) ??
      domains.find(([rx]) => stem.slice(1).some((token) => rx.test(token))));
  if (domain) return { title: domain[1], icon: domain[2] };
  return { title: pieces[0] || name, icon: "box" };
}
// Split large groups by the nearest named directory or file family first.
// Fall back to ranges only when there are no useful boundaries in the names.
function partitions(items: StructureFile[]) {
  if (items.length <= 9) return items.map((f) => ({ list: [f], label: "" }));
  const families = new Map<string, StructureFile[]>();
  for (const f of items) {
    const basename = f.file.split("/").at(-1)!;
    const prefix = basename.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[ ._-]/)[0];
    const key = domains.find(([re]) => re.test(prefix.toLowerCase()))?.[1] ?? prefix;
    if (!families.has(key)) families.set(key, []);
    families.get(key)!.push(f);
  }
  const major = Array.from(families, ([label, list]) => ({ label, list }))
    .filter((g) => g.list.length > 1)
    .sort((a, b) => b.list.length - a.list.length)
    .slice(0, 7);
  if (major.length && major[0].list.length < items.length) {
    const included = new Set(major.flatMap((g) => g.list));
    const other = items.filter((f) => !included.has(f));
    if (other.length) major.push({ label: "其他文件", list: other });
    return major;
  }
  const size = Math.ceil(items.length / 8);
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => {
    const list = items.slice(i * size, (i + 1) * size);
    return { list, label: list[0].file.split("/").at(-1) + " … " + list.at(-1)!.file.split("/").at(-1) };
  });
}
const names = {
  call: "调用",
  construct: "实例化",
  render: "渲染",
  http: "请求",
  import: "导入",
  export: "导出",
  type: "类型",
};
function connections(links: StructureLink[], owners: Map<string, number>): LogicWire[] {
  const pairs = new Map<string, StructureLink[]>();
  for (const link of links) {
    if (!link.target || link.pending || link.unresolved) continue;
    const from = owners.get(link.source.file),
      to = owners.get(link.target.file);
    if (from === undefined || to === undefined || from === to) continue;
    const key = from + "/" + to;
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key)!.push(link);
  }
  return Array.from(pairs.values(), (group) => {
    const runtime = group.filter((l) => l.kind === "call" || l.kind === "render" || l.kind === "http");
    const active = runtime.length ? runtime : group,
      first = active[0];
    const counts = new Map<string, number>();
    for (const l of active) counts.set(names[l.kind], (counts.get(names[l.kind]) ?? 0) + 1);
    const labels = Array.from(counts, ([k, v]) => k + " " + v);
    return {
      from: owners.get(first.source.file)!,
      to: owners.get(first.target!.file)!,
      kind: runtime.length ? "call" : "shared",
      label: labels.join(" · "),
      when:
        (runtime.length ? "已解析的源码关系" : "静态依赖") +
        "\n" +
        active
          .slice(0, 8)
          .map((l) => l.source.file + ":" + l.source.line + " → " + l.target!.file + " · " + l.label)
          .join("\n"),
      evidence: active.slice(0, 6).flatMap((l) => [l.source, l.target!]),
    };
  });
}

function action(title: string, evidence: SourceRef[], rule: string): LogicAction {
  return { title, evidence, rule, role: "", input: "", output: "" };
}

// File ownership and cross-component edges come from the same scoped index. A flow
// can light up several components without manufacturing a dependency between them.
export function attachMachine(
  atlas: LogicAtlas,
  report: ModelReport,
  data: ArchitectureView,
  allowed: Set<string>,
) {
  if (!atlas.project || atlas.revision !== data.revision || data.pending || data.partial) return;
  const files = data.files.filter((f) => allowed.has(f.file));
  if (!files.length) return;
  const roots = new Map<string, { icon: string; files: StructureFile[] }>();
  for (const file of files) {
    const { title, icon } = groupName(file.file);
    if (!roots.has(title)) roots.set(title, { icon, files: [] });
    roots.get(title)!.files.push(file);
  }
  // Flat directories may contain hundreds of unrelated, single-file features.
  // Keep the detailed inventory reachable without laying it all out at once.
  let groups = Array.from(roots, ([title, item]) => ({ title, ...item })).sort(
    (a, b) => b.files.length - a.files.length,
  );
  if (groups.length > 8) {
    groups = groups
      .slice(0, 7)
      .concat({ title: "其他组件", icon: "box", files: groups.slice(7).flatMap((g) => g.files) });
  }
  const matches = new Map<string, Set<string>>();
  for (const route of atlas.routes ?? []) {
    for (const node of atlas.layers[route.path].nodes)
      for (const { file } of node.evidence) {
        if (!matches.has(file)) matches.set(file, new Set());
        matches.get(file)!.add(route.id);
      }
  }
  const links = data.links.filter((l) =>
    [l.source, l.target].every(
      (r) => r && allowed.has(r.file) && (r.revision == null || r.revision === atlas.revision),
    ),
  );
  const bySource = new Map<string, StructureLink[]>();
  for (const link of links) {
    if (!bySource.has(link.source.file)) bySource.set(link.source.file, []);
    bySource.get(link.source.file)!.push(link);
  }
  const refs = new Map(
    files.map((f) => [
      f.file,
      f.symbols[0]?.source ?? { file: f.file, line: 1, endLine: 1, revision: atlas.revision },
    ]),
  );
  const descriptions = new Map(
    report.modules.flatMap((m) =>
      m.evidence
        .filter((e) => e.revision == null || e.revision === atlas.revision)
        .map((e) => [e.file, m] as const),
    ),
  );
  const make = (name: string, items: StructureFile[], icon: string): LogicAction => {
    const evidence = items.slice(0, 12).map((f) => refs.get(f.file)!);
    const scenes = Array.from(new Set(items.flatMap((f) => Array.from(matches.get(f.file) ?? []))));
    const paths = items.map((f) => f.file);
    return {
      ...action(name, evidence, paths.slice(0, 8).join(" · ")),
      id: JSON.stringify([name, paths[0], paths.at(-1)]),
      part: "module",
      count: items.length,
      icon,
      scenes,
      output:
        paths.length === 1
          ? paths[0]
          : paths
              .slice(0, 3)
              .map((s) => s.split("/").at(-1))
              .join("  ·  "),
    };
  };
  const build = (path: string, title: string, items: StructureFile[]) => {
    const owners = new Map<string, number>(),
      nodes: LogicAction[] = [];
    for (const { list, label } of partitions(items)) {
      const index = nodes.length;
      for (const f of list) owners.set(f.file, index);
      const f = list[0],
        desc = descriptions.get(f.file);
      const name = f.file.split("/").at(-1)!;
      if (list.length > 1) {
        nodes.push(make(label, list, "box"));
        build(pathFor(path, index), label, list);
      } else {
        const info = make(name, list, "file");
        nodes.push({
          ...info,
          part: "file",
          id: "file:" + f.file,
          output: desc?.title ?? f.language,
          rule: desc?.detail ?? f.summary ?? f.file,
        });
      }
    }
    atlas.layers[path] = {
      title,
      nodes,
      edges: connections(
        items.flatMap((f) => bySource.get(f.file) ?? []),
        owners,
      ),
    };
  };
  const owners = new Map<string, number>();
  const root: LogicLayer = { title: "项目架构", nodes: [], edges: [] };
  groups.forEach(({ title, icon, files }, i) => {
    for (const f of files) owners.set(f.file, i);
    const node = make(title, files, icon);
    if (files.length === 1) {
      node.part = "file";
      node.id = "file:" + files[0].file;
    } else build(pathFor("machine", i), title, files);
    root.nodes.push(node);
  });
  root.edges = connections(links, owners);
  atlas.layers.machine = root;
}
