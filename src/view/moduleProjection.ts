import { localRows } from "./changeScope";
import { distinctSites } from "../flowEvidence";
import type { BusinessChanges } from "../businessChanges";
import { applyDesign, type Capability, type Design } from "../designRules";
import type { LogicAction, LogicLayer, LogicWire } from "../projectLogic";

export function capabilities(layer?: LogicLayer): Capability[] {
  const found =
    layer?.nodes.flatMap((n) =>
      n.capability ? [{ id: n.capability.key, title: n.title, files: n.capability.files }] : [],
    ) ?? [];
  if (layer?.architecture?.unassigned.length)
    found.push({ id: "unassigned", title: "待归属", files: layer.architecture.unassigned });
  return found;
}

const names = { calls: "调用", delivers: "交付", evaluates: "评测", shares: "共用", continues: "继续" };
export function moduleProjection(layer: LogicLayer, design: Design, changes?: BusinessChanges, parent?: string) {
  const { modules, constraints, unresolved } = applyDesign(design, capabilities(layer));
  const index = new Map(modules.map((m) => [m.id, m]));
  const context = parent && index.get(parent)?.group ? parent : undefined;
  const parents = (id: string) => {
    const ids = new Set<string>();
    while (id && !ids.has(id)) {
      ids.add(id);
      id = index.get(id)?.parent ?? "";
    }
    return [...ids];
  };
  const sourceIds = layer.nodes.map((n) => n.capability?.key);
  const assignments = new Map<string, string[]>();
  for (const m of modules)
    for (const file of m.files) {
      const path = changes?.moved?.[file] ?? file;
      const ids = assignments.get(path) ?? [];
      ids.push(m.id);
      assignments.set(path, ids);
    }
  const owner = (f: string) => {
    const ids = assignments.get(f);
    return ids?.length === 1 && ids[0] !== "unassigned" ? ids[0] : undefined;
  };
  const focus = (id: string) => {
    const path = parents(id),
      at = context ? path.indexOf(context) : path.length;
    return at > 0 ? path[at - 1] : undefined;
  };
  const nodes: LogicAction[] = [],
    sources: number[][] = [],
    files: string[][] = [],
    edges: LogicWire[] = [],
    wires: number[] = [];
  const displayed = new Map<string, number>();
  for (const m of modules) {
    if (m.parent !== context || m.id === "unassigned") continue;
    const members = modules.filter((x) => focus(x.id) === m.id),
      children = members.filter((x) => x.parent === m.id);
    const refs = sourceIds.flatMap((id, i) => (id && focus(id) === m.id ? [i] : []));
    const base = layer.nodes[sourceIds.indexOf(m.id)];
    const paths = [...new Set(members.flatMap((x) => x.files).map((f) => changes?.moved?.[f] ?? f))];
    const summary =
      children.map((x) => x.title).join(" · ") ||
      paths
        .map((f) => f.split("/").at(-1))
        .slice(0, 3)
        .join(" · ");
    displayed.set(m.id, nodes.length);
    sources.push(refs);
    files.push(paths);
    nodes.push({
      ...(base ?? {
        input: "",
        output: "",
        id: m.id,
        evidence: refs.flatMap((i) => layer.nodes[i].evidence),
        terminal: false,
      }),
      role: m.id === "unassigned" ? "待核对" : children.length ? "分组" : "模块",
      title: m.title,
      rule: m.detail || base?.rule || summary || "尚无归属文件",
      capability: { key: m.id, files: paths },
    });
  }
  if (!context)
    layer.nodes.forEach((n, i) => {
      if (!sourceIds[i]) {
        sources.push([i]);
        files.push(n.evidence.map((r) => r.file));
        nodes.push(n);
      }
    });
  function at(i: number) {
    const key = sourceIds[i];
    return key ? displayed.get(focus(key) ?? "") : sources.findIndex((x) => x[0] === i);
  }
  const exists = new Map<string, number>();
  const alternatives: { wire: LogicWire; original: number }[][] = [];
  function attach(i: number, wire: LogicWire, original: number) {
    alternatives[i].push({ wire, original });
    edges[i] = { ...edges[i], evidence: distinctSites([...edges[i].evidence, ...wire.evidence]) };
  }
  for (const [i, edge] of layer.edges.entries()) {
    const from = at(edge.from),
      to = at(edge.to);
    if (from == null || to == null || from < 0 || to < 0 || from === to) continue;
    const key = JSON.stringify([from, to, edge.relation ?? edge.label, !!edge.resume]);
    const previous = exists.get(key);
    if (previous != null) {
      attach(previous, edge, i);
      continue;
    }
    exists.set(key, edges.length);
    alternatives.push([{ wire: edge, original: i }]);
    const label = edge.relation
      ? edge.label === "使用实现" && edge.resolved
        ? "源码调用"
        : edge.label.startsWith(names[edge.relation])
          ? edge.label
          : names[edge.relation] + " · " + edge.label
      : edge.label;
    edges.push({ ...edge, from, to, label });
    wires.push(i);
  }
  const dependencies = changes?.dependencies ?? layer.architecture?.dependencies ?? [];
  const mismatches: { label: string; file: string; line: number; verified: boolean }[] = [];
  const pending = !!changes?.items.length && !changes.dependencies;
  const hints = new Map<string, Set<string>>();
  function hint(file: string, other: string | undefined, verb: string) {
    if (!other || !assignments.get(file)?.includes("unassigned")) return;
    const values = hints.get(file) ?? new Set<string>();
    values.add(verb + "「" + index.get(other)!.title + "」");
    hints.set(file, values);
  }
  const proofKeys = new Set<string>();
  for (const proof of dependencies) {
    const a = owner(proof.from),
      b = owner(proof.to);
    hint(proof.from, b, "调用");
    hint(proof.to, a, "被调用方，来自");
    if (!a || !b || a === b) continue;
    const caller = parents(a),
      callee = parents(b);
    for (const rule of constraints) {
      if (!caller.includes(rule.from) || !callee.includes(rule.to)) continue;
      const key = rule.from + "→" + rule.to;
      if (proofKeys.has(key)) continue;
      proofKeys.add(key);
      mismatches.push({
        label: index.get(a)!.title + " → " + index.get(b)!.title,
        file: proof.from,
        line: proof.line,
        verified: !pending,
      });
    }
    const from = displayed.get(focus(a) ?? ""),
      to = displayed.get(focus(b) ?? "");
    if (from == null || to == null || from === to) continue;
    const prior = edges.findIndex((e) => e.from === from && e.to === to && !e.resume);
    const fresh =
      changes?.dependencies &&
      !layer.architecture?.dependencies.some((e) => e.from === proof.from && e.to === proof.to);
    if (
      prior < 0 &&
      !fresh &&
      !index.get(a)?.group &&
      !index.get(b)?.group &&
      !design.operations.some(
        (op) => op.op === "assign" && (op.files.includes(proof.from) || op.files.includes(proof.to)),
      )
    )
      continue;
    const wire: LogicWire = {
      from,
      to,
      kind: "call",
      label: fresh ? "新增调用" : "调用",
      relation: "calls",
      resolved: true,
      when:
        proof.from +
        " · L" +
        proof.line +
        (proof.column == null ? "" : ":" + (proof.column + 1)) +
        " → " +
        proof.to +
        " · L" +
        proof.target,
      evidence: [
        { file: proof.from, line: proof.line, endLine: proof.line, column: proof.column },
        { file: proof.to, line: proof.target, endLine: proof.target, column: proof.targetColumn },
      ],
    };
    if (prior >= 0) {
      attach(prior, wire, -1);
      continue;
    }
    edges.push(wire);
    alternatives.push([{ wire, original: -1 }]);
    wires.push(-1);
  }
  const items = nodes.map((node) => (changes ? localRows(node, changes) : []));
  const paths = layer.architecture!.paths.flatMap((p) => {
    const ids = p.nodes.map((id) => at(layer.nodes.findIndex((n) => n.id === id)));
    const sequence = ids.filter((x, i): x is number => x !== undefined && x >= 0 && (!i || x !== ids[i - 1]));
    return sequence.length > 1 &&
      sequence.every((v, i) => !i || edges.some((e) => !e.resume && e.from === sequence[i - 1] && e.to === v))
      ? [{ title: p.title, sequence }]
      : [];
  });
  const unplaced =
    changes?.items.filter(
      (c) =>
        !items.some((list) => list.includes(c)) &&
        (!c.direct.length || assignments.get(c.file)?.includes("unassigned")),
    ) ?? [];
  return {
    layer: { ...layer, nodes, edges },
    items,
    paths,
    unplaced,
    unresolved,
    mismatches,
    hints,
    sources,
    files,
    wires,
    alternatives,
    context,
    index,
  };
}
