import type { SourceRef } from "./model";
import type { Revision } from "./session";

export type Finding = {
  snapshot: string;
  producer: { name: string; version: string; rule: string };
  kind: "call" | "callback" | "guard" | "handoff" | "endpoint" | "filter" | "write";
  site: SourceRef;
  targets: SourceRef[];
  conditions: SourceRef[];
  // Downstream tests of a returned value, never preconditions for the call.
  decisionUses?: SourceRef[];
  support: SourceRef[];
  conflicts: SourceRef[];
  status: "observed" | "candidate" | "unknown" | "conflict";
  reason?: string;
  role?: "return" | "condition" | "block" | "write" | null;
  consumer?: string;
  labels?: string[];
  guards?: SourceRef[][];
  signature?: string;
  assembled?: boolean;
  partial?: boolean;
};
export type EvidenceSnapshot = {
  snapshot: string;
  hashes: Record<string, string>;
  pythonKey?: string;
  resultFlow?: "ready" | "partial" | "missing" | null;
  findings: Finding[];
  pycg: boolean;
  warnings: string[];
};
export type EvidenceItem = Finding & {
  change?: "optional" | "added" | "changed" | "conditions" | "coverage";
  added?: number[];
  previous?: string[];
  related?: Finding[];
};
export type EvidenceReport = {
  revision: number;
  base: number;
  decisions?: import("./decisionReview").DecisionReview;
  pending?: boolean;
  warnings: string[];
  items: EvidenceItem[];
  pycg: boolean;
  resultFlow?: EvidenceSnapshot["resultFlow"];
  calls: number;
  omitted: number;
};

// Never feed advisory targets to the impact traversal, design constraints or
// confirmed dependency store. A shared dispatch point is one observation.
export const evidenceByRevision = new WeakMap<Revision, EvidenceSnapshot>();
export function distinctSites(refs: SourceRef[]) {
  return [
    ...new Map(refs.map((r) => [JSON.stringify([r.file, r.line, r.column, r.endLine, r.endColumn]), r])).values(),
  ];
}

export function moves(before: EvidenceSnapshot, now: EvidenceSnapshot) {
  const files = new Map<string, string>();
  const added = new Map<string, string[]>();
  const missing = new Set<string>();
  for (const [path, hash] of Object.entries(now.hashes))
    if (!Object.hasOwn(before.hashes, path)) {
      const list = added.get(hash) ?? [];
      list.push(path);
      added.set(hash, list);
    }
  for (const [path, hash] of Object.entries(before.hashes))
    if (!Object.hasOwn(now.hashes, path)) {
      const choices = added.get(hash);
      if (choices?.length === 1 && !missing.has(hash)) files.set(path, choices[0]);
      else if (missing.has(hash)) for (const k of files.keys()) if (before.hashes[k] === hash) files.delete(k);
      missing.add(hash);
    }
  return (file: string) => files.get(file) ?? file;
}
function identity(f: Finding, file: string) {
  return JSON.stringify([file, f.kind, f.consumer, f.producer.rule]);
}
function groups(facts: Finding[], move: (file: string) => string) {
  const result = new Map<string, Finding[]>();
  for (const f of facts) {
    if (!f.consumer) continue;
    const k = identity(f, move(f.site.file));
    const list = result.get(k) ?? [];
    list.push(f);
    result.set(k, list);
  }
  return result;
}
const same = (x: string) => x;
function targets(f: Finding, move = same) {
  return f.targets.map((r, i) => JSON.stringify([move(r.file), f.labels?.[i] ?? ""]));
}
function delta(f: Finding, old: Finding, move: typeof same, complete: boolean): EvidenceItem {
  if (f.kind === "filter") return f.signature !== old.signature ? { ...f, change: "conditions" } : f;
  const before = targets(old, move),
    current = targets(f);
  const added = current.flatMap((t, i) => (before.includes(t) ? [] : [i]));
  const lost = before.some((t) => !current.includes(t));
  if (!added.length && !lost)
    return f.signature !== old.signature && (f.assembled || old.assembled || f.kind === "callback")
      ? { ...f, change: "conditions" }
      : f;
  const comparable = complete && !old.partial && !f.partial && before.length && current.length;
  if (!comparable) return { ...f, change: "coverage", previous: old.labels };
  if (added.length && !lost && f.assembled && f.status === "candidate")
    return { ...f, change: "optional", added, previous: old.labels };
  return { ...f, change: lost ? "changed" : "added", added, previous: old.labels };
}

export function compareEvidence(
  now: EvidenceSnapshot,
  before: EvidenceSnapshot | undefined,
  revision: number,
  base: number,
): EvidenceReport {
  const move = before ? moves(before, now) : same;
  const old = groups(before?.findings ?? [], move),
    current = groups(now.findings, same);
  const complete = !!before && !before.warnings.length && !now.warnings.length;
  const all: EvidenceItem[] = [];
  const byFile = new Map<string, Finding[]>();
  for (const f of now.findings) {
    const arr = byFile.get(f.site.file) ?? [];
    arr.push(f);
    byFile.set(f.site.file, arr);
  }
  function nearby(f: Finding) {
    const links: Finding[] = [];
    for (const ref of f.targets) {
      const local = byFile.get(ref.file) ?? [];
      const inBody = (r: Finding) => r.site.line >= ref.line && r.site.line <= ref.endLine;
      for (const sub of local) {
        if (inBody(sub) && (sub.kind === "filter" || sub.kind === "callback")) links.push(sub);
        if (sub.kind === "endpoint" && sub.status !== "unknown") links.push(sub);
        if (!inBody(sub) || sub.kind !== "call") continue;
        for (const to of sub.targets) {
          if (to.file !== ref.file) continue;
          for (const x of local)
            if (x.kind === "filter" && x.site.line >= to.line && x.site.line <= to.endLine) links.push(x);
        }
      }
    }
    return [...new Set(links)].slice(0, 8);
  }
  for (const f of now.findings) {
    const key = identity(f, f.site.file);
    const matches = old.get(key);
    // Two syntactically identical consumers can swap order, or be split by a
    // guard. Avoid guessing which call was removed/changed in that situation.
    let item: EvidenceItem =
      matches?.length === 1 && current.get(key)?.length === 1 && before !== now
        ? delta(f, matches[0], move, complete)
        : f;
    if (f.kind === "call" && f.targets.length > 1) {
      item = { ...item, related: nearby(f) };
    }
    if (
      item.change ||
      f.kind !== "call" ||
      f.targets.length > 1 ||
      f.status === "unknown" ||
      f.status === "conflict"
    )
      all.push(item);
  }
  const rank = (f: EvidenceItem) =>
    f.change === "optional"
      ? f.related?.some((r) => r.kind === "filter")
        ? -1
        : 0
      : f.kind === "call" && f.targets.length > 1 && f.assembled
        ? 1
        : f.change === "conditions"
          ? 2
          : f.kind === "filter"
            ? 3
            : f.kind === "endpoint"
              ? 4
              : f.change
                ? 5
                : f.kind === "callback"
                  ? 6
                  : f.targets.length > 1
                    ? 7
                    : 8;
  all.sort((a, b) => rank(a) - rank(b) || a.site.file.localeCompare(b.site.file) || a.site.line - b.site.line);
  const warnings = [...new Set([...(before?.warnings ?? []), ...now.warnings])];
  if (before && before.pycg !== now.pycg) warnings.push("调用解析覆盖范围变化，不能据此判断实现增减");
  return {
    revision,
    base,
    warnings,
    pycg: now.pycg,
    resultFlow: now.resultFlow,
    calls: now.findings.filter((f) => f.kind === "call" && f.targets.length).length,
    items: all.slice(0, 100),
    omitted: Math.max(0, all.length - 100),
  };
}

export function findingTitle(f: EvidenceItem) {
  if (f.change === "optional") return "新增可选实现，原路径仍保留";
  if (f.change === "conditions") return f.kind === "filter" ? "返回后的筛选条件变化" : "选择条件变化";
  if (f.change === "coverage") return "证据范围变化，需核对原路径";
  if (f.change === "changed") return "候选实现变化，旧路径待核对";
  if (f.change === "added") return "新增候选实现";
  if (f.kind === "filter") return "返回后在本地筛选";
  if (f.kind === "endpoint")
    return f.status === "conflict"
      ? "多个服务端口匹配"
      : f.status === "candidate"
        ? "候选服务端点"
        : "服务端点未确认";
  if (f.kind === "callback") return "执行器回调";
  if (f.status === "unknown") return "调用目标未确定";
  return f.assembled ? "同一处调用有多种实现" : "多目标调用待核对";
}
