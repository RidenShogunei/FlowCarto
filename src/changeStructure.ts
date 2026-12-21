import { selectedFiles } from "./agentSources";
import { pathScopeEmpty } from "./analysisScope";
import { restrictedLine } from "./businessEvidence";
import { classifyProject, evaluationPath } from "./projectClassification";
import { collectStructures, owner } from "./programSlices";
import type { ModelScopeSelection, SourceRef } from "./model";
import { lineRanges, type Revision } from "./session";

type Index = ReturnType<typeof collectStructures>;
type Range = ReturnType<typeof lineRanges>[number];
type Node = { id: string; title: string; evidence: SourceRef[] };
export type Connection = {
  action: "added" | "removed";
  kind: "call" | "render" | "http";
  site: SourceRef;
  target: SourceRef;
  caller: string;
  callee: string;
  rule?: { id: string; title: string };
};
export type Attachment = {
  type: "evaluation";
  title: string;
  signals: string[];
  consumes: string[];
  external: boolean;
};

export const codeFile = /\.(?:py|[cm]?[jt]sx?)$/i;
const leaf = (path: string) => path.split("/").at(-1)!;
const matches = (s: string, re: RegExp) =>
  s.split(/\r?\n/).some((l) => !l.trimStart().startsWith("#") && re.test(l));
function evaluation(file: string, content: string) {
  if (!evaluationPath(file) || !codeFile.test(file)) return;
  const signals: string[] = [];
  if (
    matches(
      content,
      /__name__\s*==\s*["']__main__|require\.main\s*===?\s*module|argparse\.ArgumentParser|process\.argv/,
    )
  )
    signals.push("独立运行入口");
  if (
    matches(content, /\b(?:build_cases|load_cases|test_cases|dataset|fixtures?|benchmark_cases|samples|cases)\b/i)
  )
    signals.push("构造或读取评测用例");
  if (
    matches(
      content,
      /\b(?:compare|evaluate|score|accuracy|assertEqual|expected|reference|gold|baseline|precision|recall|bench|benchmark|metrics|assert)\b/i,
    )
  )
    signals.push("对照结果或计算指标");
  if (matches(content, /\b(?:replay\w*|mock\w*|patch|scriptedmodel|frozen_time)\b/i))
    signals.push("回放或模拟执行");
  if (signals.length < 2 || !signals.some((s) => s.includes("指标") || s.includes("回放"))) return;
  return signals;
}

// An auxiliary file is shown in the local review only. It must not grant
// permission to read new sources into the model or extend an explicit scope.
export function reviewScope(rev: Revision, selection: ModelScopeSelection, original: Revision) {
  const view = rev === original ? rev : { ...rev, indexes: { ...original.indexes, ...rev.indexes } };
  const member = selectedFiles(view, selection.scope, selection.paths);
  const auxiliary = new Map<string, string[]>();
  const grouped = classifyProject(view);
  for (const file of Object.keys(rev.files)) {
    if (!evaluationPath(file) || !codeFile.test(file)) continue;
    const group = grouped.get(file);
    if (
      !member.has(file) &&
      (group?.group !== "development" ||
        !pathScopeEmpty(selection.paths) ||
        group.reason.startsWith("项目范围设置"))
    )
      continue;
    const signals = evaluation(file, rev.files[file]);
    if (!signals) continue;
    auxiliary.set(file, signals);
    member.add(file);
  }
  return { member, auxiliary };
}

/** Translate a position in a later snapshot back to the immutable business
 * report. Never claim direct overlap for text written after the baseline. */
export function mapToReport(ranges: Range[], start: number, length: number) {
  let shift = 0;
  for (const r of ranges) {
    if (r.newStart >= start + Math.max(length, 1)) break;
    if (r.newStart + r.newLength > start || (!r.newLength && r.newStart >= start))
      return { line: r.oldStart, length: 0 };
    shift += r.oldLength - r.newLength;
  }
  return { line: start + shift, length };
}
function symbol(index: Index, ref: SourceRef) {
  const found = owner(index.nodes, ref);
  return found && found.name !== ref.file ? found.name : leaf(ref.file);
}
function calls(index: Index) {
  const links = new Map<string, Connection>();
  for (const edge of index.links) {
    if (!edge.target || (edge.kind !== "call" && edge.kind !== "http" && edge.kind !== "render")) continue;
    const caller = symbol(index, edge.source),
      callee = symbol(index, edge.target);
    if (restrictedLine(caller) || restrictedLine(callee)) continue;
    const key = JSON.stringify([edge.kind, edge.source.file, caller, edge.target.file, callee]);
    if (!links.has(key))
      links.set(key, { action: "added", kind: edge.kind, site: edge.source, target: edge.target, caller, callee });
  }
  return links;
}

export class StructureDelta {
  private readonly changed = new Map<string, Connection[]>();
  private readonly sourceMaps = new Map<string, Range[]>();
  readonly after: Index;
  readonly before: Index;
  private readonly rules = new Map<string, Node[]>();
  private readonly inbound = new Map<Index, Map<string, Index["links"]>>();
  constructor(
    private original: Revision,
    private base: Revision,
    private current: Revision,
    allowed: Set<string>,
    member: Set<string>,
    nodes: Node[],
  ) {
    this.before = collectStructures(base, allowed);
    this.after = collectStructures(current, member);
    for (const n of nodes)
      for (const file of new Set(n.evidence.map((e) => e.file))) {
        const list = this.rules.get(file) ?? [];
        list.push(n);
        this.rules.set(file, list);
      }
    for (const index of [this.before, this.after]) {
      const byFile = new Map<string, Index["links"]>();
      for (const link of index.links) {
        if (!link.target) continue;
        const list = byFile.get(link.target.file) ?? [];
        list.push(link);
        byFile.set(link.target.file, list);
      }
      this.inbound.set(index, byFile);
    }
    if (!current.indexes) return;
    const old = calls(this.before),
      now = calls(this.after);
    for (const [side, other] of [
      [old, now],
      [now, old],
    ] as const)
      for (const [key, link] of side) {
        if (other.has(key)) continue;
        const file = link.site.file;
        if (base.files[file] === current.files[file] || !this.complete(file) || !this.complete(link.target.file))
          continue;
        link.action = side === old ? "removed" : "added";
        link.rule = this.closest(link.target, side === old ? base : current);
        const links = this.changed.get(file) ?? [];
        links.push(link);
        this.changed.set(file, links);
      }
  }
  private complete(file: string) {
    const language = file.endsWith(".py") ? "python" : "script";
    return [this.base, this.current].every((r) => {
      if (r.files[file] === undefined) return !r.inventory?.unavailable.length && !r.inventory?.byteLimitReached;
      const index = r.indexes?.[language];
      return (
        index &&
        !index.failed &&
        index.structure.files.some((f) => f.file === file) &&
        !index.issues.some((e) => !e.file || e.file === file)
      );
    });
  }
  private closest(at: SourceRef, revision: Revision) {
    if (!this.original.files[at.file]) return;
    const key = revision.id + "/" + at.file;
    if (!this.sourceMaps.has(key)) {
      const a = this.original.files[at.file],
        b = revision.files[at.file];
      const changes = a === b ? [] : lineRanges(a, b);
      if (a !== b && !changes.length) return;
      this.sourceMaps.set(key, changes);
    }
    const mapped = mapToReport(this.sourceMaps.get(key)!, at.line, 1);
    if (!mapped.length) return;
    const hit = this.rules
      .get(at.file)
      ?.filter((n) =>
        n.evidence.some((e) => e.file === at.file && e.line <= mapped.line && mapped.line <= e.endLine),
      )
      .sort((a, b) => b.id.split("/").length - a.id.split("/").length);
    const node = hit?.[0];
    if (node && !hit?.some((n) => n !== node && !node.id.startsWith(n.id + "/")))
      return { id: node.id, title: node.title };
  }
  forRange(file: string, r: Range) {
    return (
      this.changed.get(file)?.filter((c) => {
        const [line, size] = c.action === "removed" ? [r.oldStart, r.oldLength] : [r.newStart, r.newLength];
        return size > 0 && c.site.line < line + size && c.site.endLine >= line;
      }) ?? []
    );
  }
  // New helper definitions may only connect to a known rule through a new
  // caller. The link is evidence for a candidate, never a direct business hit.
  callers(file: string, r: Range) {
    const found = new Map<string, { id: string; title: string; why: string; candidate: true }>();
    for (const action of ["added", "removed"] as const) {
      const rev = action === "added" ? this.current : this.base;
      const index = action === "added" ? this.after : this.before;
      const [line, len] = action === "added" ? [r.newStart, r.newLength] : [r.oldStart, r.oldLength];
      if (!len) continue;
      for (const link of this.inbound.get(index)?.get(file) ?? []) {
        const target = link.target;
        if (!target || target.file !== file || target.line < line || target.line >= line + len) continue;
        const at = link.source;
        const fn = owner(index.nodes, at);
        const node = this.closest(at, rev) ?? (fn && this.closest(fn.source, rev));
        if (!node) continue;
        found.set(node.id, {
          ...node,
          why:
            (action === "added" ? "当前" : "原有") +
            "调用 · " +
            leaf(at.file) +
            ":" +
            at.line +
            " → " +
            symbol(index, target),
          candidate: true,
        });
        if (found.size >= 5) break;
      }
    }
    return [...found.values()];
  }
  attachment(file: string, signals: string[]): Attachment {
    const index = this.current.files[file] === undefined ? this.before : this.after;
    const text = this.current.files[file] ?? this.base.files[file];
    const calls = new Set<string>();
    let inbound = false;
    for (const edge of index.links) {
      if (!edge.target || edge.source.file === edge.target.file) continue;
      if (edge.source.file === file) calls.add(symbol(index, edge.target));
      if (edge.target.file === file && !evaluationPath(edge.source.file)) inbound = true;
    }
    // Only list imported symbols actually used as calls in this script.
    for (const match of text.matchAll(
      /(?:^|\n)\s*(?:from\s+(?!(?:collections|datetime|pathlib|typing|dataclasses|contextlib|unittest|functools|itertools|json|math)\b)[\w.]+\s+import\s+|import\s*\{)([^}\n;]+)/g,
    )) {
      for (const token of match[1].split(",")) {
        const id = token
          .trim()
          .split(/\s+as\s+/)
          .at(-1)!;
        if (/^[a-z_]\w{2,60}$/i.test(id) && !restrictedLine(id) && new RegExp("\\b" + id + "\\s*\\(").test(text))
          calls.add(id);
      }
    }
    const title =
      (this.base.files[file] === undefined ? "新增" : this.current.files[file] === undefined ? "移除" : "调整") +
      (inbound ? "评测模块" : "独立评测脚本");
    return {
      type: "evaluation",
      title,
      signals,
      external: !inbound,
      consumes: [...calls].filter((s) => !restrictedLine(s)).slice(0, 12),
    };
  }
}

// For a long ordinary source change only describe declarations and calls.
// Never send arbitrary file contents, string literals, or configuration data.
export function outline(lines: string[]) {
  const result = new Set<string>();
  for (const line of lines) {
    if (restrictedLine(line) || /^\s*(?:#|\/\/|\*)/.test(line)) continue;
    const declaration = line.match(
      /^\s*(?:export\s+)?(?:async\s+)?(def|class|function|interface|type)\s+([a-z_]\w{0,60})/i,
    );
    if (declaration) result.add(declaration[1] + " " + declaration[2]);
    else {
      const call = line.match(
        /^\s*(?:(?:return|await|yield|const|let|var)\s+)*(?:\w+\s*=\s*)?([a-z_][\w.]{2,60})\s*\(/i,
      );
      if (call) result.add("call " + call[1]);
    }
    if (result.size >= 16) break;
  }
  return [...result];
}
