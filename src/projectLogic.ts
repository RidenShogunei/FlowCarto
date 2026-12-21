import type { ModelFlow, ModelReport, ProjectLogicRole, SourceRef } from "./model";
import { businessAtlas } from "./businessAtlas.ts";

export const linkKinds = ["call", "event", "data", "condition", "shared"] as const;
export type LogicKind = (typeof linkKinds)[number];
export type LogicOrigin = "model" | "report" | "local" | "flow";
export interface LogicAction {
  capability?: { key: string; files: string[] };
  title: string;
  role: string;
  input: string;
  rule: string;
  output: string;
  evidence: SourceRef[];
  id?: string;
  changes?: string[];
  addition?: "module" | "local" | "step" | "optional" | "branch";
  affected?: boolean;
  explained?: boolean;
  projectRole?: ProjectLogicRole;
  awaitingInput?: boolean;
  scenes?: string[];
  part?: "module" | "flow" | "file" | "symbol" | "block" | "statement" | "call";
  count?: number;
  icon?: string;
  // Only assigned by the host for a verified revision.
  code?: { ref: SourceRef; lines: string[]; clipped: boolean }[];
  terminal?: boolean;
  pending?: string;
  returnTo?: number;
  target?: SourceRef;
}
export interface LogicWire {
  relation?: import("./model").ModuleRelation;
  resolved?: true;
  resume?: true;
  integration?: "uses" | "invoked" | "shared" | "optional" | "branch" | "impact";
  from: number;
  to: number;
  kind: LogicKind;
  label: string;
  when: string;
  evidence: SourceRef[];
}
export interface LogicLayer {
  architecture?: import("./capabilityDiscovery").Architecture;
  business?: boolean;
  title: string;
  nodes: LogicAction[];
  edges: LogicWire[];
  omitted?: number;
}
/** Paths are indices below root. A child is meaningful only inside its own immutable snapshot. */
export interface LogicAtlas {
  business?: boolean;
  revision: number;
  origin: LogicOrigin;
  layers: Record<string, LogicLayer>;
  files: number;
  total: number;
  partial?: boolean;
  project?: boolean;
  projectPending?: boolean;
  overview?: ModelReport["overview"];
  routes?: {
    id: string;
    path: string;
    title: string;
    category?: ModelFlow["category"];
    generating?: boolean;
    output?: string;
    input?: string;
    trigger?: string;
    entry?: SourceRef;
  }[];
  generation?: string;
}
export interface LogicState {
  atlas?: LogicAtlas;
  previous?: LogicAtlas;
  local?: LogicAtlas;
  enabled: boolean;
  busy?: string;
  error?: string;
  failed?: string;
  progress?: { done: number; total: number };
  explainable?: boolean;
  explanation?: { path: string; title: string; lines: string[] };
}

export function pathFor(path: string, index: number) {
  return path + "/" + index;
}
export function changeKey(name: string, ref: SourceRef) {
  return JSON.stringify([ref.file, ref.line, name]);
}
export function overlaps(a: SourceRef, b: SourceRef) {
  return a.file === b.file && a.line <= b.endLine && b.line <= a.endLine;
}

function record(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("项目图缺少对象。");
  return x as Record<string, unknown>;
}
function field(x: unknown, max: number, required = false) {
  if (typeof x !== "string" || x.length > max || (required && !x.trim()))
    throw new Error("项目图缺少有效的职责或说明。");
  return x.trim();
}
function list(x: unknown, n: number, required = false) {
  if (!Array.isArray(x) || x.length > n || (required && !x.length))
    throw new Error("项目图的节点、连线或依据数量无效。");
  return x as unknown[];
}
function endpoint(x: unknown, count: number) {
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < 1 || x > count)
    throw new Error("项目图引用了不存在的节点。");
  return x - 1;
}

/** Only the host can map a model's ephemeral evidence numbers to source locations. */
export function logicObject(content: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(content.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, "$1"));
  } catch {
    throw new Error("项目图响应不是完整的 JSON，请重试。");
  }
  return record(raw);
}
export function readLogicLayer(content: string, refs: SourceRef[]): LogicLayer {
  const obj = logicObject(content);
  const evidence = (x: unknown) =>
    Array.from(new Set(list(x, 12, true))).map((i) => {
      if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 1 || !refs[i - 1])
        throw new Error("项目图引用了未提供的源码。");
      const { file, line, endLine, revision } = refs[i - 1];
      return { file, line, endLine, revision };
    });
  const nodes = list(obj.actions ?? obj.nodes, 12, true).map((x) => {
    const a = record(x);
    return {
      title: field(a.action ?? a.title, 80, true),
      role: field(a.role, 60, true),
      input: field(a.input, 300),
      rule: field(a.rule, 700, true),
      output: field(a.output, 300),
      evidence: evidence(a.refs),
    };
  });
  const titles = new Map(nodes.map((n, i) => [n.title, i]));
  if (titles.size !== nodes.length) throw new Error("项目图节点需要不同的动作名称。");
  const end = (v: unknown) => {
    if (typeof v !== "string") return endpoint(v, nodes.length);
    const name = v.trim(),
      found = titles.get(name);
    if (found != null) return found;
    // Some backends prefix a title with its role. Only exact, unique pairs are safe.
    const matches = nodes.flatMap((n, i) => (n.role + n.title === name ? [i] : []));
    if (matches.length !== 1) throw new Error("连线没有唯一的目标。");
    return matches[0];
  };
  let omitted = 0;
  const edges: LogicWire[] = [];
  for (const x of list(obj.edges, 28)) {
    try {
      const a = record(x),
        from = end(a.from),
        to = end(a.to);
      const kind = a.kind as LogicKind;
      if (from === to || !linkKinds.includes(kind)) throw new Error("项目图包含无效的交接类型或自连线。");
      edges.push({
        from,
        to,
        kind,
        label: field(a.label, 80, true),
        when: field(a.when, 400),
        evidence: evidence(a.refs),
      });
    } catch {
      omitted++;
    }
  }
  return { title: field(obj.title, 150, true), nodes, edges, ...(omitted ? { omitted } : {}) };
}

export function validAtlas(value: LogicAtlas, files: Record<string, string>, revision: number) {
  if (
    value?.revision !== revision ||
    value.origin !== "model" ||
    (value.partial != null && typeof value.partial !== "boolean") ||
    !value.layers?.root ||
    typeof value.layers !== "object" ||
    !Number.isSafeInteger(value.files) ||
    !Number.isSafeInteger(value.total) ||
    value.files < 0 ||
    value.files > value.total ||
    value.total > Object.keys(files).length ||
    Object.keys(value.layers).length > 256
  )
    return false;
  const lengths = new Map<string, number>();
  const known = (r: SourceRef) => {
    if (!r || r.revision !== revision || typeof r.file !== "string" || !Object.hasOwn(files, r.file)) return false;
    if (!lengths.has(r.file)) lengths.set(r.file, files[r.file].split("\n").length);
    return (
      Number.isSafeInteger(r.line) &&
      Number.isSafeInteger(r.endLine) &&
      r.line > 0 &&
      r.endLine >= r.line &&
      r.endLine <= lengths.get(r.file)!
    );
  };
  return Object.entries(value.layers).every(([path, layer]) => {
    if (
      !/^root(?:\/(?:[0-9]|1[01]))*$/.test(path) ||
      !layer ||
      !Array.isArray(layer.nodes) ||
      !Array.isArray(layer.edges)
    )
      return false;
    const p = path.lastIndexOf("/");
    if (p > 0 && !value.layers[path.slice(0, p)]?.nodes[Number(path.slice(p + 1))]) return false;
    if (
      !layer.nodes.length ||
      layer.nodes.length > 12 ||
      layer.edges.length > 28 ||
      (layer.omitted != null && (!Number.isSafeInteger(layer.omitted) || layer.omitted < 0 || layer.omitted > 28))
    )
      return false;
    const strings = (...fields: unknown[]) => fields.every((s) => typeof s === "string" && s.length <= 700);
    const anchored = (a: LogicAction | LogicWire) =>
      Array.isArray(a?.evidence) && a.evidence.length > 0 && a.evidence.length <= 12 && a.evidence.every(known);
    return (
      strings(layer.title) &&
      layer.nodes.every((n) => anchored(n) && strings(n.role, n.title, n.input, n.rule, n.output)) &&
      layer.edges.every(
        (e) =>
          anchored(e) &&
          strings(e.label, e.when) &&
          linkKinds.includes(e.kind) &&
          e.from !== e.to &&
          [e.from, e.to].every((i) => Number.isInteger(i) && !!layer.nodes[i]),
      )
    );
  });
}

export function supportedProjectLink(
  link: { evidence: SourceRef[] },
  from: { evidence: SourceRef[] },
  to: { evidence: SourceRef[] },
) {
  return [from, to].every((node) =>
    node.evidence.some((anchor) => link.evidence.some((ref) => overlaps(anchor, ref))),
  );
}

/** Check the structure of the accepted map without inferring calls from node order. */
export function projectGraphComplete(project: NonNullable<ModelReport["project"]>) {
  return !projectGraphIssues(project).length;
}

export function projectGraphIssues(project: NonNullable<ModelReport["project"]>) {
  const entries = project.nodes.filter((node) => node.role === "entry");
  const responsibilities = project.nodes.filter((node) => node.role === "responsibility");
  const outcomes = project.nodes.filter((node) => node.role === "outcome");
  const issues: string[] = [];
  if (!entries.length) issues.push("缺少业务入口");
  if (!responsibilities.length) issues.push("缺少处理步骤");
  if (!outcomes.length) issues.push("缺少用户可见的结果");
  if (issues.length) return issues;
  const nodes = new Map(project.nodes.map((node) => [node.id, node]));
  const outgoing = new Map(project.nodes.map((node) => [node.id, [] as string[]]));
  for (const link of project.links) {
    // A future user action cannot complete any part of this request.
    if (link.resume) continue;
    const from = nodes.get(link.from),
      to = nodes.get(link.to);
    if (from && to && supportedProjectLink(link, from, to)) outgoing.get(from.id)!.push(to.id);
  }
  function reachable(id: string) {
    const found = new Set<string>(),
      pending = [id];
    while (pending.length) {
      const next = pending.pop()!;
      if (found.has(next)) continue;
      found.add(next);
      pending.push(...outgoing.get(next)!);
    }
    return found;
  }
  const entryReach = entries.map((node) => reachable(node.id));
  const coreReach = responsibilities.map((node) => ({ id: node.id, downstream: reachable(node.id) }));
  const name = (id: string) => "「" + nodes.get(id)!.title.slice(0, 28) + "」";
  for (const [i, found] of entryReach.entries())
    if (!coreReach.some((core) => found.has(core.id))) issues.push(name(entries[i].id) + "缺少后续处理");
  for (const core of coreReach) {
    if (!entryReach.some((found) => found.has(core.id))) issues.push(name(core.id) + "缺少触发入口");
    if (!outcomes.some((node) => core.downstream.has(node.id))) issues.push(name(core.id) + "未连到结果");
  }
  for (const node of outcomes)
    if (!coreReach.some((core) => core.downstream.has(node.id))) issues.push(name(node.id) + "缺少来源步骤");
  return issues;
}

/** Reuse already approved project reports, including partial results. A list is not a chain. */
export function fromReport(
  report: ModelReport,
  revision: number,
  partial: boolean,
  snapshot?: Pick<import("./session").Revision, "id" | "files">,
): LogicAtlas | undefined {
  if (report.business) return businessAtlas(report, revision, partial, snapshot);
  const layers: Record<string, LogicLayer> = {};
  const top: LogicLayer = (layers.root = { title: "项目如何运转", nodes: [], edges: [] });
  const ids = new Map<number, number>(),
    files = new Set<string>();
  const routes: NonNullable<LogicAtlas["routes"]> = [];
  const sources = (refs: SourceRef[]) =>
    refs
      .filter((r) => r.revision == null || r.revision === revision)
      .map((r) => {
        files.add(r.file);
        return { ...r, revision };
      });
  const product = report.scope?.group !== "all" && report.flows.some((f) => !f.group || f.group === "product");
  report.flows.forEach((flow, i) => {
    if (product && flow.group && flow.group !== "product") return;
    const positions = new Map<number, number>();
    const steps: LogicLayer = { title: flow.title, nodes: [], edges: [] };
    flow.steps.forEach((step, j) => {
      const evidence = sources(step.evidence);
      if (!evidence.length) return;
      positions.set(j + 1, steps.nodes.length);
      steps.nodes.push({
        id: step.id ?? JSON.stringify([step.title, evidence[0].file, evidence[0].line, j]),
        title: step.title,
        role: "",
        rule: step.detail,
        input: "",
        output: "",
        evidence,
      });
    });
    if (!steps.nodes.length) return;
    for (const link of flow.transitions ?? []) {
      const from = positions.get(link.from),
        to = positions.get(link.to),
        evidence = sources(link.evidence);
      if (from !== undefined && to !== undefined && from !== to && evidence.length)
        steps.edges.push({ from, to, kind: "condition", label: link.title, when: link.detail, evidence });
    }
    const idx = top.nodes.length;
    ids.set(i + 1, idx);
    const routeId = flow.id ?? JSON.stringify([flow.title, steps.nodes[0].evidence[0].file, i]);
    top.nodes.push({
      id: routeId,
      title: flow.title,
      role: flow.trigger || "项目场景",
      input: flow.input || "",
      rule: flow.summary || steps.nodes[0].rule,
      output: flow.outcome || "",
      evidence: steps.nodes.flatMap((n) => n.evidence),
    });
    const path = pathFor("root", idx);
    layers[path] = steps;
    const entry = flow.verification?.entry && sources([flow.verification.entry])[0];
    routes.push({
      id: routeId,
      path,
      title: flow.title,
      generating: flow.generating,
      category: flow.category,
      output: flow.outcome,
      input: flow.input,
      trigger: flow.trigger,
      entry,
    });
  });
  for (const link of report.sceneLinks ?? []) {
    const from = ids.get(link.from),
      to = ids.get(link.to),
      evidence = sources(link.evidence);
    if (
      from === undefined ||
      to === undefined ||
      from === to ||
      !evidence.length ||
      link.relation?.status === "pending"
    )
      continue;
    const kind = link.relation?.kind;
    // Shared dependencies do not imply one scene invokes another.
    if (kind && kind !== "shared")
      top.edges.push({
        from,
        to,
        kind: kind === "event" || kind === "data" ? kind : "call",
        label: link.title,
        when: link.detail,
        evidence,
      });
  }
  let projectPending: boolean | undefined;
  if (report.project?.nodes.length) {
    const project: LogicLayer = { title: "项目架构", nodes: [], edges: [] };
    const positions = new Map<string, number>();
    const nodes: NonNullable<ModelReport["project"]>["nodes"] = [];
    const links: NonNullable<ModelReport["project"]>["links"] = [];
    for (const node of report.project.nodes) {
      const evidence = sources(node.evidence);
      if (!evidence.length) continue;
      positions.set(node.id, project.nodes.length);
      nodes.push({ ...node, evidence });
      project.nodes.push({
        id: node.id,
        title: node.title,
        rule: node.detail,
        role: "",
        input: "",
        output: "",
        projectRole: node.role,
        scenes: node.scenes,
        evidence,
      });
    }
    for (const link of report.project.links) {
      const from = positions.get(link.from),
        to = positions.get(link.to);
      if (from === undefined || to === undefined || from === to) continue;
      const evidence = sources(link.evidence);
      if (supportedProjectLink({ evidence }, project.nodes[from], project.nodes[to])) {
        links.push({ ...link, evidence });
        project.edges.push({ from, to, kind: "data", label: link.title, when: link.detail, evidence });
      }
    }
    if (project.nodes.length) {
      layers.project = project;
      projectPending = !projectGraphComplete({ nodes, links });
    }
  }
  const brief = report.overview;
  const overview =
    brief?.entries.length &&
    brief.evidence.length &&
    [...brief.evidence, ...brief.entries.map((e) => e.source)].every((r) => r.revision === revision)
      ? {
          ...brief,
          evidence: sources(brief.evidence),
          entries: brief.entries.map((item) => ({
            ...item,
            scene: routes.some((route) => route.id === item.scene && route.category === "core")
              ? item.scene
              : undefined,
          })),
        }
      : undefined;
  if (!top.nodes.length && !layers.project && !overview) return;
  return {
    revision,
    origin: "report",
    layers,
    files: files.size,
    total: report.coverage?.scopeFiles ?? files.size,
    partial,
    routes,
    overview,
    project: !!layers.project,
    projectPending,
    generation: report.generationId,
  };
}
