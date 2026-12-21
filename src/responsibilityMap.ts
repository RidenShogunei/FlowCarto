import type { ArchitectureView, StructureEntry, StructureFile, StructureLink } from "./architecture";
import type { ChangedFile } from "./model";

export type Layer = "entry" | "core" | "support" | "auxiliary";
export interface Responsibility {
  id: string;
  title: string;
  layer: Layer;
  scope: string;
  reason: string;
  members: { source: StructureFile; role: string }[];
  entries: StructureEntry[];
  changed: ChangedFile[];
  impacted: string[];
  outgoing: Connection[];
  incoming: Connection[];
  internal: StructureLink[];
}
export interface Connection {
  from: string;
  to: string;
  runtime: StructureLink[];
  dependencies: StructureLink[];
  pending: StructureLink[];
  changed?: boolean;
}
export const basename = (path: string) => path.split("/").at(-1)!;
const stem = (path: string) => basename(path).replace(/\.[^.]+$/, "");
const tokens = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter(Boolean);
const runtime = (link: StructureLink) => link.kind === "call" || link.kind === "render" || link.kind === "http";
const getSet = (map: Map<string, Set<string>>, key: string) => {
  if (!map.has(key)) map.set(key, new Set());
  return map.get(key)!;
};

// Name hints describe responsibilities, never the existence or direction of a call.
// Unrecognised features keep their own names. Separate namespaces never merge by title.
const names = new Map<string, string>([
  ["auth", "身份认证"],
  ["authentication", "身份认证"],
  ["login", "登录"],
  ["user", "用户管理"],
  ["session", "会话管理"],
  ["dialog", "对话编排"],
  ["chat", "对话处理"],
  ["conversation", "对话处理"],
  ["query", "查询处理"],
  ["search", "搜索"],
  ["analysis", "分析执行"],
  ["analytics", "统计分析"],
  ["payment", "支付"],
  ["order", "订单"],
  ["checkout", "结算"],
  ["billing", "账单"],
  ["cart", "购物车"],
  ["sync", "同步"],
  ["message", "消息处理"],
  ["notification", "通知"],
  ["file", "文件处理"],
  ["task", "任务处理"],
  ["report", "报告生成"],
  ["event", "事件处理"],
  ["email", "邮件"],
  ["question", "问题处理"],
  ["workflow", "流程编排"],
  ["upload", "上传"],
  ["export", "导出"],
  ["parser", "解析"],
  ["validation", "校验"],
  ["policy", "策略校验"],
  ["rules", "规则处理"],
  ["cache", "缓存"],
  ["connection", "连接管理"],
  ["database", "数据库访问"],
  ["db", "数据库访问"],
  ["config", "配置"],
  ["catalog", "目录管理"],
  ["llm", "模型调用"],
  ["logging", "日志"],
  ["logger", "日志"],
  ["storage", "存储"],
  ["shared", "共用逻辑"],
  ["utils", "工具函数"],
  ["ui", "界面组件"],
  ["ir", "中间表示"],
  ["region", "区域处理"],
  ["semantic", "语义处理"],
  ["dataset", "数据集"],
  ["quantity", "数量处理"],
  ["nl", "自然语言处理"],
  ["plan", "计划处理"],
  ["probe", "连接检查"],
]);
const capabilities = new Map<string, string>([
  ["parse", "解析"],
  ["parser", "解析"],
  ["answer", "组织回答"],
  ["prompt", "提示词"],
  ["reducer", "状态更新"],
  ["pipeline", "流程编排"],
  ["runtime", "运行调度"],
  ["execution", "执行"],
  ["execute", "执行"],
  ["validation", "校验"],
  ["validate", "校验"],
  ["rules", "规则"],
  ["ops", "运算"],
  ["sql", "SQL 编译"],
  ["store", "状态存储"],
  ["repository", "数据存取"],
  ["client", "客户端"],
  ["service", "服务逻辑"],
  ["controller", "请求处理"],
  ["handler", "请求处理"],
  ["schema", "数据结构"],
  ["model", "数据模型"],
  ["ir", "中间表示"],
  ["dataset", "数据集"],
  ["time", "时间处理"],
  ["view", "视图"],
  ["router", "路由"],
  ["route", "路由"],
  ["routes", "路由"],
  ["middleware", "中间件"],
  ["filter", "过滤"],
  ["format", "格式化"],
]);
const support =
  /^(?:db|database|storage|repository|connection|config|settings|logger|logging|cache|utils|policy|client|catalog|types|schema|models|llm)$/;
const generic =
  /^(?:app|main|init|index|mod|lib|core|src|api|server|tool|tools|run|get|set|base|common|use|service|services|utils|handle)$/;
function describe(source: StructureFile, parts: string[]) {
  const words = new Set(source.symbols.flatMap((s) => tokens(s.name)));
  if (parts.includes("sql") && words.has("compile")) return "SQL 编译";
  if (parts.includes("catalog") && words.has("identifier")) return "标识符管理";
  if (words.has("readonly") && words.has("open")) return "建立只读连接";
  if (words.has("handler") && parts.some((p) => /^(serve|server|api|http)$/.test(p))) return "接收请求";
  if (words.has("build") && words.has("request")) return "构造请求";
  if (words.has("query") && words.has("execute")) return "执行查询";
  if (words.has("load") && words.has("env")) return "读取环境配置";
  if (words.has("plan") && words.has("execute")) return "执行计划";
  if (words.has("validate") && words.has("plan")) return "校验计划";
  const label =
    parts
      .slice(1)
      .map((token) => capabilities.get(token))
      .find(Boolean) ?? capabilities.get(parts[0]);
  const symbol = source.symbols.find((s) => s.kind !== "value" && !s.name.startsWith("_"));
  return (
    label ||
    source.summary?.split(/[\r\n。]/)[0]?.slice(0, 36) ||
    symbol?.name ||
    (basename(source.file) === "__init__.py" ? "包初始化" : stem(source.file))
  );
}

// Keep the file addressable in the source index, even if the docstring was lost
// when the source was saved. Never use an unreadable comment to name a module.
export function readableSummary(value?: string) {
  return value && !/\?{3,}|\uFFFD/.test(value) ? value : undefined;
}

function feature(source: StructureFile, entries: StructureEntry[], aux: boolean, prefixes: Map<string, number>) {
  const path = source.file,
    directory = path.slice(0, path.lastIndexOf("/") + 1);
  const parts = tokens(stem(path)),
    first = parts[0] ?? "";
  const symbols = source.symbols.flatMap((s) => tokens(s.name));
  const readonly = symbols.includes("readonly") && support.test(first);
  const key = (layer: Layer, group: string, title: string, reason: string) => ({
    id: JSON.stringify([directory, layer, group]),
    title,
    layer,
    reason,
    scope: directory.slice(0, -1),
  });
  if (aux) return key("auxiliary", "aux", "辅助代码", "项目范围内的测试、示例或开发工具");
  if (entries.length || source.requests?.length) {
    const origin = [...tokens(basename(directory.slice(0, -1))), ...parts];
    const web =
      source.requests?.length ||
      entries.some((e) => e.kind === "http") ||
      origin.some((p) => /^(serve|server|http|api|web)$/.test(p));
    const page = entries.some((e) => e.kind === "page");
    const cli = origin.includes("cli") || (entries.some((e) => e.kind === "script") && symbols.includes("parser"));
    const topic = parts.find((p) => names.has(p));
    const label = page
      ? "页面入口"
      : web
        ? "请求服务"
        : cli
          ? "命令行入口"
          : parts.includes("probe")
            ? "连接检查"
            : entries.some((e) => e.kind === "script")
              ? topic
                ? names.get(topic) + " · 脚本"
                : "脚本入口"
              : "应用入口";
    return key("entry", path, label, "索引识别的入口 · " + basename(path));
  }
  if (basename(path) === "__init__.py") return key("support", "package", "包初始化", "Python 包声明");
  const folder = basename(directory.slice(0, -1));
  if (names.has(folder) && !support.test(folder) && !generic.test(folder) && !support.test(first)) {
    return key("core", folder, names.get(folder)!, "按功能目录归纳 · " + folder);
  }
  // Group domain-prefixed files in a flat tree. A generic adapter may expose
  // a domain-specific public function even when its own filename is uninformative.
  const named = generic.test(first)
    ? source.symbols
        .flatMap((s) => (s.name.startsWith("_") ? [] : tokens(s.name)))
        .find((p) => names.has(p) && !support.test(p))
    : undefined;
  const token = named ?? first;
  const family = names.has(token) || (!generic.test(token) && (prefixes.get(directory + token) ?? 0) > 1);
  const layer = support.test(token) || (!family && parts.some((p) => support.test(p))) ? "support" : "core";
  const label = readonly
    ? "只读数据访问"
    : named && first === "tool"
      ? names.get(token)?.replace(/处理$/, "") + "调度"
      : names.get(token);
  const title = label ?? (family ? token : stem(path));
  return key(
    layer,
    family ? token : path,
    title,
    named ? "公开声明关键字 · " + named : family ? "同目录命名 · " + token : "按文件保留 · " + basename(path),
  );
}

export function responsibilityMap(data: ArchitectureView) {
  const aux = new Set(data.auxiliary);
  const byFile = new Map<string, Responsibility>(),
    byId = new Map<string, Responsibility>();
  const entrances = new Map<string, StructureEntry[]>(),
    prefixes = new Map<string, number>();
  const changes = new Map((data.round?.changes ?? []).map((c) => [c.file, c]));
  const callers = new Map<string, Set<string>>();
  const direct = new Map<string, StructureLink>();
  for (const e of data.entries) {
    const list = entrances.get(e.source.file) ?? [];
    list.push(e);
    entrances.set(e.source.file, list);
  }
  const marker = (s: StructureFile) => Number(basename(s.file) === "__init__.py");
  const files = data.files
    .map((s) => ({ ...s, summary: readableSummary(s.summary) }))
    .sort((a, b) => marker(a) - marker(b) || a.file.localeCompare(b.file));
  for (const { file } of files) {
    if (aux.has(file) || entrances.has(file)) continue;
    const prefix = file.slice(0, file.lastIndexOf("/") + 1) + tokens(stem(file))[0];
    prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
  }
  for (const source of files) {
    const file = source.file,
      entries = entrances.get(file) ?? [];
    const label = feature(source, entries, aux.has(file), prefixes);
    if (source.file.endsWith("/__init__.py") && !entries.length && !source.symbols.length && !aux.has(file)) {
      // Attach inert package markers to their own folder without changing another folder's identity.
      const sibling = [...byId.values()].find((g) => g.scope === label.scope && g.layer === "core");
      if (sibling) label.id = sibling.id;
    }
    let group = byId.get(label.id);
    if (!group) {
      group = {
        ...label,
        members: [],
        entries: [],
        internal: [],
        changed: [],
        impacted: [],
        incoming: [],
        outgoing: [],
      };
      byId.set(label.id, group);
    }
    if (group.layer === "core" && label.reason.startsWith("公开声明") && !group.reason.includes(label.reason))
      group.reason += " · " + label.reason;
    group.members.push({ source, role: describe(source, tokens(stem(file))) });
    group.entries.push(...entries);
    const change = changes.get(file);
    if (change) group.changed.push(change);
    byFile.set(file, group);
  }
  const pairs = new Map<string, Connection>();
  const updated = new Set(
    data.round?.relations.files.filter((e) => e.status !== "removed").map((e) => JSON.stringify([e.from, e.to])),
  );
  for (const link of data.links) {
    if (!link.target || link.unresolved) continue;
    const a = link.source.file,
      b = link.target.file,
      from = byFile.get(a),
      to = byFile.get(b);
    if (!from || !to) continue;
    if (a !== b && !link.pending && runtime(link) && from.layer !== "auxiliary" && to.layer !== "auxiliary") {
      getSet(callers, b).add(a);
      const path = JSON.stringify([a, b]);
      if (!direct.has(path)) direct.set(path, link);
    }
    if (from === to) {
      if (a !== b) from.internal.push(link);
      continue;
    }
    const key = JSON.stringify([from.id, to.id]);
    let edge = pairs.get(key);
    if (!edge) {
      edge = { from: from.id, to: to.id, runtime: [], dependencies: [], pending: [] };
      pairs.set(key, edge);
      from.outgoing.push(edge);
      to.incoming.push(edge);
    }
    if (link.pending) edge.pending.push(link);
    else if (runtime(link)) {
      edge.runtime.push(link);
      if (updated.has(JSON.stringify([a, b]))) edge.changed = true;
    } else edge.dependencies.push(link);
  }

  // Reverse reachability uses actual file pairs. Combining all methods of a
  // logical group into one vertex here would invent paths between unrelated files.
  const impacted = new Set<string>();
  const via = new Map<string, StructureLink>();
  if (data.round && !data.round.pending && !data.pending && !data.partial) {
    const queue = [...changes.keys()].filter((file) => byFile.has(file) && !aux.has(file));
    // A removed target has no current vertex. Only follow documented old calls,
    // never manufacture an edge from a deleted import alone.
    for (const e of data.round.relations.files) {
      if (
        e.status !== "removed" ||
        changes.get(e.to)?.kind !== "deleted" ||
        !byFile.has(e.from) ||
        aux.has(e.from)
      )
        continue;
      const old = e.previous.find((l) => !l.pending && !l.unresolved && runtime(l));
      if (!old) continue;
      getSet(callers, e.to).add(e.from);
      direct.set(JSON.stringify([e.from, e.to]), old);
      queue.push(e.to);
    }
    const seen = new Set(queue);
    for (let i = 0; i < queue.length; i++)
      for (const caller of callers.get(queue[i]) ?? []) {
        if (seen.has(caller)) continue;
        seen.add(caller);
        queue.push(caller);
        via.set(caller, direct.get(JSON.stringify([caller, queue[i]]))!);
        impacted.add(caller);
        byFile.get(caller)!.impacted.push(caller);
      }
  }
  const groups = [...byId.values()];
  const count = new Map<string, number>();
  const active = (e: Connection) =>
    e.runtime.length > 0 && byId.get(e.from)?.layer !== "auxiliary" && byId.get(e.to)?.layer !== "auxiliary";
  for (const g of groups) {
    count.set(g.title, (count.get(g.title) ?? 0) + 1);
    const weight = (p: string) => callers.get(p)?.size ?? 0;
    g.members.sort((a, b) => weight(b.source.file) - weight(a.source.file));
    g.incoming.sort((a, b) => b.runtime.length - a.runtime.length);
    g.outgoing.sort((a, b) => b.runtime.length - a.runtime.length);
  }
  for (const g of groups)
    if (count.get(g.title)! > 1)
      g.title += " · " + (g.layer === "entry" ? g.members[0].source.file : g.scope || "根目录");
  const score = (g: Responsibility) => {
    const incoming = g.incoming.filter(active),
      outgoing = g.outgoing.filter(active);
    const origins = new Set(incoming.map((e) => e.from)).size;
    const entryCall = incoming.some((e) => byId.get(e.from)?.layer === "entry");
    const routes = g.entries.some((e) => e.kind === "page" || e.kind === "http");
    const servesCore = g.layer === "entry" && outgoing.some((e) => byId.get(e.to)?.layer === "core");
    return (
      (routes ? 10 : 0) +
      (servesCore ? 15 : 0) +
      (entryCall && g.layer !== "entry" ? 5 : 0) +
      Math.min(6, origins) * 2 +
      Math.min(5, outgoing.length) +
      Math.min(6, g.members.length) +
      Number(g.internal.some((e) => !e.pending && runtime(e))) * 2
    );
  };
  const scores = new Map(groups.map((g) => [g.id, score(g)]));
  groups.sort((a, b) => scores.get(b.id)! - scores.get(a.id)! || a.id.localeCompare(b.id));
  const layers = { entry: [], core: [], support: [], auxiliary: [] } as Record<Layer, Responsibility[]>;
  for (const g of groups) layers[g.layer].push(g);
  const links = [...pairs.values()].filter(active);
  const entryImpacts = layers.entry.filter((g) => g.impacted.length);
  function impactPath(file: string) {
    const path: StructureLink[] = [];
    let edge = via.get(file);
    while (edge?.target) {
      path.push(edge);
      edge = via.get(edge.target.file);
    }
    return path;
  }
  return { groups, byFile, byId, layers, links, impacted, entryImpacts, impactPath };
}
export type ResponsibilityMap = ReturnType<typeof responsibilityMap>;
