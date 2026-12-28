import { reviewChoices, type Judgment } from "./businessJudgment";
import type { ReviewPhase, ReviewTiming } from "./reviewClock";
import { PatchContext, graphInput, type PatchPlan, type PatchScope } from "./businessPatch";
import { fileFacts, type BusinessFact } from "./businessFacts";
import { assessPath } from "./ruleChanges";
import type { RuleChange, StructureLink } from "./architecture";
import { selectedFiles } from "./agentSources";
import { samePathScope, validPathScope } from "./analysisScope";
import { digest, restrictedLine } from "./businessEvidence";
import { credentialLiteral } from "./restrictedLine";
import type { BusinessNode } from "./businessModel";
import type { ModelReport, ModelScopeSelection, SourceRef } from "./model";
import { collectStructures, owner } from "./programSlices";
import { lineRanges, type Revision } from "./session";
import { ChangeClues, metadata, type Metadata } from "./changeClues";
import {
  StructureDelta,
  codeFile,
  mapToReport,
  reviewScope,
  outline,
  type Connection,
  type Attachment,
} from "./changeStructure";
import { businessAdditions, type BusinessAddition } from "./businessGrowth";
import { numericContext } from "./canvasRules";
import { assignTopics, lastEdit } from "./changeTopics";
import { dependencyProofs, type Dependency } from "./dependencyProofs";
import { effectTarget } from "./capabilityDiscovery";
import { businessImpact, impactScope, type Impact } from "./businessImpact";

export type ChangeTarget = {
  id: string;
  title: string;
  why: string;
  candidate?: boolean;
  gap?: number;
  reader?: boolean;
  site?: SourceRef;
  business?: string;
  outcome?: string;
};
type SkippedCall = { title: string; why: string; site: SourceRef };
type Trace = { rule: RuleChange; skipped: SkippedCall[]; current: Revision };
export type BusinessChange = {
  key: string;
  file: string;
  kind: "added" | "removed" | "edited" | "unavailable";
  touched: number;
  reviewVersion?: string;
  topic: string;
  headline: string;
  structure?: string;
  attachment?: Attachment;
  connections?: Connection[];
  localReason?: string;
  outline?: boolean;
  fact?: BusinessFact;
  skipped?: SkippedCall[];
  recent?: {
    fact?: BusinessFact;
    base: number;
    before?: SourceRef;
    after?: SourceRef;
    oldText: string;
    newText: string;
    clipped: boolean;
  };
  before?: SourceRef;
  after?: SourceRef;
  oldText: string;
  newText: string;
  clipped: boolean;
  direct: ChangeTarget[];
  possible: ChangeTarget[];
  explanation?: {
    what: string;
    risk: string;
    title?: string;
    parent?: string;
    parentTitle?: string;
    added?: boolean;
    patch?: PatchPlan;
    judgments?: Judgment[];
  };
};
export type BusinessChanges = {
  dependencies?: Dependency[];
  moved?: Record<string, string>;
  impact?: Impact;
  base: number;
  revision: number;
  items: BusinessChange[];
  files: number;
  incomplete: boolean;
  round?: BusinessChanges;
  additions?: BusinessAddition[];
  index?: "building" | "partial" | "ready";
  scan?: { waiting: number; error?: string };
  progress?: {
    done: number;
    total: number;
    active: string[];
    queued?: number;
    superseded?: number;
    failed: string[];
    since?: number;
    timeout?: boolean;
    error?: string;
    phase?: ReviewPhase;
    lastBatch?: ReviewTiming;
  };
  status?: "waiting" | "reading" | "done" | "failed";
};
export type LocalQuestion = { key: string; input: string; hash: string; legacyHash?: string; graph?: PatchScope };
type NodeEntry = { id: string; node: BusinessNode };
type Index = ReturnType<typeof collectStructures>;

export function selectionOf(report: ModelReport): ModelScopeSelection | undefined {
  const scope = report.scope;
  const paths = scope && validPathScope({ ...scope, grant: scope.grant ?? scope.extended });
  if (scope && paths && (scope.group === "product" || scope.group === "all")) return { scope: scope.group, paths };
}
export function sameSelection(report: ModelReport, current: ModelScopeSelection) {
  const scope = selectionOf(report);
  return !!scope && scope.scope === current.scope && samePathScope(scope.paths, current.paths);
}

const contains = (ref: SourceRef, file: string, begin: number, end: number) =>
  ref.file === file && ref.line <= end && ref.endLine >= begin;
const inside = (outer: string, child: string) => child === outer || child.startsWith(outer + "/");
function preview(lines: string[], start: number, length: number) {
  return lines
    .slice(start - 1, start - 1 + Math.min(length, 8))
    .map((s) => (credentialLiteral(s) ? "[凭据值已隐藏]" : s.slice(0, 240)))
    .join("\n");
}
// A declaration-only outline cannot describe a changed rule inside a long
// function. Keep bounded, ordered samples in that case, including both ends.
function sampleChange(lines: string[]) {
  const block = lines.join("\n");
  return block.length <= 1800 ? lines : [block.slice(0, 900), "…", block.slice(-900)];
}
function enclosing(index: Index, file: string, line: number) {
  const point = { file, line, endLine: line };
  const symbol = owner(index.nodes, point);
  return symbol && symbol.name !== file ? symbol : undefined;
}

/** The graph stays bound to the last completed business analysis. Every save is
 * compared to that immutable snapshot, never to coordinates from the prior save. */
export class BusinessBaseline {
  private readonly index: Index;
  private readonly clues: ChangeClues;
  private readonly nodes: NodeEntry[] = [];
  private readonly callers = new Map<string, StructureLink[]>();
  private readonly allowed: Set<string>;
  private readonly diffs = new WeakMap<
    Revision,
    Map<string, { source: string; ranges: ReturnType<typeof lineRanges> }>
  >();
  private readonly locations = new Map<string, { direct: ChangeTarget[]; possible: ChangeTarget[] }>();
  readonly selection: ModelScopeSelection;
  constructor(
    readonly revision: Revision,
    readonly report: ModelReport,
  ) {
    this.selection = selectionOf(report)!;
    this.allowed = selectedFiles(revision, this.selection.scope, this.selection.paths);
    this.index = collectStructures(revision, this.allowed);
    this.clues = new ChangeClues(revision, this.index, this.allowed);
    for (const [path, task] of Object.entries(report.business!.tasks)) {
      for (const node of task.layer?.nodes ?? []) this.nodes.push({ id: path + "/" + node.id, node });
    }
    for (const edge of this.index.links) {
      if (!edge.target) continue;
      const callee = enclosing(this.index, edge.target.file, edge.target.line);
      if (!callee) continue;
      const sites = this.callers.get(callee.id) ?? [];
      sites.push(edge);
      this.callers.set(callee.id, sites);
    }
  }
  // A save usually touches one file. Reuse the previous line diff for each
  // unchanged file, even when a later index refresh enriches the same snapshot.
  private ranges(base: Revision, file: string, source: string) {
    let cache = this.diffs.get(base);
    if (!cache) {
      cache = new Map();
      this.diffs.set(base, cache);
    }
    const old = cache.get(file);
    if (old?.source === source) return old.ranges;
    const ranges = lineRanges(base.files[file] ?? "", source);
    cache.set(file, { source, ranges });
    return ranges;
  }
  private targets(file: string, start: number, length: number, field?: Metadata) {
    // These locations depend only on the immutable report. Never cache
    // candidates supplied later by the live call graph.
    const key = JSON.stringify([file, start, length, field]);
    let hit = this.locations.get(key);
    if (!hit) {
      hit = this.resolve(file, start, length, field);
      if (this.locations.size >= 540) this.locations.delete(this.locations.keys().next().value!);
      this.locations.set(key, hit);
    }
    return { direct: hit.direct, possible: hit.possible.slice() };
  }
  private resolve(file: string, start: number, length: number, field?: Metadata, trace?: Trace) {
    const direct = new Map<string, ChangeTarget>(),
      possible = new Map<string, ChangeTarget>();
    const end = start + length - 1;
    const hit = (ref: SourceRef) => length > 0 && contains(ref, file, start, end);
    const add = (table: Map<string, ChangeTarget>, e: NodeEntry, why: string, candidate = false, gap?: number) => {
      if (!table.has(e.id) || (candidate && !table.get(e.id)?.candidate))
        table.set(e.id, { id: e.id, title: e.node.title, why, candidate, gap });
    };
    const functions = new Map<string, string>();
    for (const fn of this.index.nodes.get(file) ?? []) {
      if (fn.name === file) continue;
      // For insertions only use functions that enclose both sides of the gap.
      const intersects = length ? hit(fn.source) : fn.source.line < start && start <= fn.source.endLine;
      if (intersects) functions.set(fn.id, fn.name);
    }
    for (const e of this.nodes) {
      if (e.node.evidence.some(hit)) add(direct, e, "改动覆盖规则依据");
    }
    // Link evidence also contains both endpoints. Only its first location
    // denotes the actual handoff.
    for (const [path, task] of Object.entries(this.report.business!.tasks)) {
      for (const edge of task.layer?.links ?? []) {
        if (!edge.evidence[0] || !hit(edge.evidence[0])) continue;
        const a = this.nodes.find((e) => e.id === path + "/" + edge.from);
        const b = this.nodes.find((e) => e.id === path + "/" + edge.to);
        if (a && b && !direct.has(a.id) && !direct.has(b.id)) add(direct, a, "交接条件 · " + edge.title);
      }
    }
    // Prefer the most specific rule. Its ancestors are lit separately by the UI.
    const leaves = [...direct.values()].filter(
      (a) => ![...direct.keys()].some((b) => a.id !== b && inside(a.id, b)),
    );
    const nearest = (path: string, line: number, ids: Set<string>, why: string) => {
      const bodies = this.index.nodes.get(path)?.filter((n) => ids.has(n.id)) ?? [];
      const candidates = this.nodes
        .flatMap((e) => {
          // A reference can be inside a local helper declared in the reader.
          const near = e.node.evidence.filter(
            (r) => r.file === path && bodies.some((n) => contains(n.source, path, r.line, r.line)),
          );
          return near.length
            ? [
                {
                  e,
                  d: Math.min(...near.map((r) => Math.abs(line - r.line))),
                  nested: !near.some((r) => ids.has(enclosing(this.index, path, r.line)?.id ?? "")),
                },
              ]
            : [];
        })
        .sort((a, b) => a.d - b.d || b.e.id.split("/").length - a.e.id.split("/").length);
      const primary = candidates[0];
      if (primary?.nested) {
        // Sibling outcomes in an inner helper cannot identify an outer
        // caller. Keep their common enclosing business step when available.
        const common = candidates.find((c) => candidates.every((other) => inside(c.e.id, other.e.id)));
        if (!common) return false;
        add(possible, common.e, why + " · " + path.split("/").at(-1) + ":" + line, true, common.d);
        return true;
      }
      for (const { e, d } of candidates.slice(0, 2)) {
        if (d > candidates[0].d + 1) break;
        add(possible, e, why + " · " + path.split("/").at(-1) + ":" + line, true, d);
      }
      return candidates.length > 0;
    };
    const seeds = new Map<string, string>();
    const consumers = new Set<string>();
    if (!leaves.length) {
      if (functions.size) nearest(file, start, new Set(functions.keys()), "同一函数内的邻近规则");
      const indirect = field
        ? this.clues.schema(file, field)
        : !functions.size
          ? this.clues.constant(file, start)
          : [...functions.values()].slice(0, 6).flatMap((name) => this.clues.dispatch(file, name));
      for (const { at, why } of indirect) {
        consumers.add(at.file);
        const fn = enclosing(this.index, at.file, at.line);
        if (!fn) continue;
        const found = nearest(at.file, at.line, new Set([fn.id]), why);
        if (!found) seeds.set(fn.id, why + " · " + at.file.split("/").at(-1) + ":" + at.line);
      }
    }
    // Only mark business evidence on actual reverse call sites, not all
    // entries that happen to share a downstream component.
    const visited = new Set<string>(),
      queue = [...functions.keys(), ...seeds.keys()].map((id) => ({ id, depth: 0, via: seeds.get(id) }));
    for (let i = 0; i < queue.length && visited.size < 96; i++) {
      const { id, depth, via } = queue[i];
      if (visited.has(id) || depth >= 5) continue;
      visited.add(id);
      for (const link of (this.callers.get(id) ?? []).slice(0, 48)) {
        const at = link.source,
          caller = enclosing(this.index, at.file, at.line);
        // A fixed input can exclude this call site only. A second call from
        // the same business entry is still traversed independently.
        const check =
          trace &&
          !depth &&
          link.target?.file === file &&
          link.target.line === trace.rule.previous?.line &&
          (at.file === file || this.revision.files[at.file] === trace.current.files[at.file])
            ? assessPath(trace.rule, [link], [trace.rule.name])
            : undefined;
        if (check?.status === "bypassed" && trace) {
          const node = this.nodes.find((e) =>
            e.node.evidence.some((r) => contains(r, at.file, at.line, at.endLine)),
          );
          trace.skipped.push({
            title: node?.node.title ?? caller?.name ?? link.label,
            why: check.reason,
            site: at,
          });
          continue;
        }
        const outcome = check?.status === "candidate" ? check.reason : undefined;
        const route = via && caller ? via + " → " + caller.name : undefined;
        const matched =
          !leaves.length &&
          caller &&
          depth < 4 &&
          (route || !possible.size) &&
          (!field || caller.source.endLine - caller.source.line < 120) &&
          nearest(at.file, at.line, new Set([caller.id]), route ?? "上游函数 " + caller.name);
        const requests = this.index.entries.filter(
          (x) => x.kind === "http" && contains(x.source, at.file, at.line, at.endLine),
        );
        for (const request of requests) {
          const mapped = this.report.business!.tasks.overview.overview?.assignments.find(
            (a) => a.source.file === at.file && a.source.line === request.source.line && a.label === request.title,
          );
          const entry = mapped && this.nodes.find((e) => e.id === "overview/" + mapped.node);
          if (!entry) continue;
          const earlier = possible.get(entry.id);
          const labels = earlier?.why.startsWith("经入口调用") ? earlier.why.split(" · ") : ["经入口调用"];
          if (!labels.includes(request.title)) labels.push(request.title);
          possible.set(entry.id, {
            id: entry.id,
            title: entry.node.title,
            site: at,
            outcome,
            why: labels.join(" · "),
          });
        }
        for (const e of this.nodes) {
          const exact = e.node.evidence.some((r) => contains(r, at.file, at.line, at.endLine));
          const earlier = possible.get(e.id);
          if (exact && (!earlier || !earlier.site)) {
            possible.set(e.id, {
              ...earlier,
              id: e.id,
              title: e.node.title,
              site: at,
              outcome,
              why: "上游调用 · " + at.file.split("/").at(-1) + ":" + at.line,
            });
          } else if (
            !earlier &&
            !requests.length &&
            e.node.evidence.some((r) => r.file === at.file && r.line === caller?.source.line)
          ) {
            add(possible, e, "同一上游函数 · " + at.file.split("/").at(-1) + ":" + at.line);
          }
        }
        if (requests.length) continue;
        if (caller) queue.push({ id: caller.id, depth: depth + 1, via: matched ? undefined : route });
      }
    }
    for (const { id } of leaves) {
      // Climb through a parent only for a single, unambiguous hand-off.
      let source = id;
      while (source.includes("/")) {
        const cut = source.lastIndexOf("/"),
          path = source.slice(0, cut),
          key = source.slice(cut + 1);
        const outgoing = this.report.business!.tasks[path]?.layer?.links.filter((e) => effectTarget(e, key)) ?? [];
        if (source !== id && outgoing.length !== 1) break;
        for (const edge of outgoing) {
          const target = this.nodes.find((e) => e.id === path + "/" + effectTarget(edge, key));
          if (target)
            add(possible, target, (edge.relation ? "可能受影响的使用方 · " : "下游分支 · ") + edge.title);
        }
        source = path;
      }
    }
    if (field)
      for (const e of this.nodes) {
        const target = possible.get(e.id);
        if (target?.candidate && e.node.evidence.some((r) => consumers.has(r.file))) target.reader = true;
      }
    return {
      direct: leaves,
      possible: [...possible.values()]
        .filter((e) => !leaves.some((d) => inside(e.id, d.id)))
        .sort((a, b) => Number(!!b.reader) - Number(!!a.reader) || Number(!!b.candidate) - Number(!!a.candidate)),
    };
  }

  compare(
    current: Revision,
    history?: (id: number) => Revision | undefined,
    base = this.revision,
    fullSource = false,
  ) {
    const items: BusinessChange[] = [],
      questions: LocalQuestion[] = [];
    if (base === current) {
      const state: BusinessChanges = {
        base: base.id,
        revision: current.id,
        files: 0,
        items,
        index: "ready",
        incomplete: false,
      };
      return { state, questions };
    }
    const previousScope = reviewScope(base, this.selection, this.revision);
    const currentScope = reviewScope(current, this.selection, this.revision);
    const { member, auxiliary } = currentScope;
    const rules = this.nodes.map((n) => ({ id: n.id, title: n.node.title, evidence: n.node.evidence }));
    const delta = new StructureDelta(this.revision, base, current, previousScope.member, member, rules);
    const patches = new PatchContext(this.revision, current, this.index, delta.after, this.report);
    const missing = current.inventory?.unavailable ?? [];
    const hints = new Map<string, { field?: Metadata; symbol?: string }>();
    let files = 0;
    const last = new Set(current.changes.map((c) => c.file));
    const paths = Array.from(new Set([...previousScope.member, ...member])).sort(
      (a, b) => Number(last.has(b)) - Number(last.has(a)),
    );
    for (const file of paths) {
      const a = Object.hasOwn(base.files, file) ? base.files[file] : undefined;
      const b = Object.hasOwn(current.files, file) ? current.files[file] : undefined;
      if (
        a === b ||
        (a !== undefined && !previousScope.member.has(file)) ||
        (b !== undefined && !member.has(file))
      )
        continue;
      const schema =
        file.endsWith(".json") && a !== undefined && b !== undefined && this.clues.schemaReaders(file).length > 0;
      if (!schema && !codeFile.test(file)) continue;
      let counted = false;
      const unavailable =
        missing.some((p) => file === p || (p.endsWith("/") && file.startsWith(p))) ||
        (b === undefined && !!current.inventory?.byteLimitReached);
      const signals = auxiliary.get(file) ?? previousScope.auxiliary.get(file);
      const attachment = signals && !unavailable ? delta.attachment(file, signals) : undefined;
      const original = this.revision.files[file] ?? "";
      const mapping = base !== this.revision && original !== (a ?? "") ? lineRanges(original, a ?? "") : undefined;
      const oldLines = a?.split(/\r?\n/) ?? [],
        newLines = b?.split(/\r?\n/) ?? [];
      const ranges = unavailable ? [] : this.ranges(base, file, b ?? "");
      const coarse = !ranges.length;
      const facts = !coarse && !schema && !attachment ? fileFacts(base, current, file, ranges) : undefined;
      const whole = { oldStart: 1, newStart: 1, oldLength: oldLines.length, newLength: newLines.length };
      for (const r of coarse ? [whole] : ranges) {
        const { oldStart: os, newStart: ns, oldLength: ol, newLength: nl } = r;
        const field = schema && !unavailable ? metadata(oldLines, newLines, os, ol, ns, nl) : undefined;
        if (schema && !field) continue;
        if (!counted) {
          files++;
          counted = true;
        }
        const before = ol ? { file, line: os, endLine: os + ol - 1, revision: base.id } : undefined;
        const after = nl ? { file, line: ns, endLine: ns + nl - 1, revision: current.id } : undefined;
        const mapped = mapping ? mapToReport(mapping, os, ol) : { line: os, length: ol };
        const targets =
          unavailable || !Object.hasOwn(this.revision.files, file) || mapping?.length === 0 || coarse
            ? { direct: [], possible: [] }
            : this.targets(file, mapped.line, mapped.length, field);
        // File membership is useful when locating a change, but it cannot prove
        // which rule changed or promote a guess to a direct semantic hit.
        if (!targets.direct.length && !unavailable) {
          const candidates = this.nodes.filter((n) => n.node.capability?.files.includes(file));
          if (candidates.length === 1 && !targets.possible.some((t) => t.id === candidates[0].id)) {
            const { id, node } = candidates[0];
            targets.possible.push({ id, title: node.title, why: "所属模块，具体规则待核对", candidate: true });
          }
        }
        const connections = unavailable ? [] : delta.forRange(file, r);
        if (!unavailable && !field && !attachment?.external && !targets.direct.length) {
          for (const t of delta.callers(file, r)) {
            if (!targets.possible.some((x) => x.id === t.id)) targets.possible.push(t);
          }
          for (const c of connections) {
            if (c.rule && !targets.possible.some((x) => x.id === c.rule!.id))
              targets.possible.push({
                ...c.rule,
                why: (c.action === "added" ? "新增调用" : "移除调用") + " · " + c.caller + " → " + c.callee,
              });
          }
        }
        const oldText = unavailable ? "" : preview(oldLines, os, ol),
          newText = preview(newLines, ns, nl);
        // Offsets on the new side drift as unrelated code is inserted above.
        const key = digest(JSON.stringify([base.id, file, os])).slice(0, 20);
        const edit = lastEdit(current, base.id, file, ns, nl, history);
        const item: BusinessChange = {
          key,
          file,
          kind: unavailable ? "unavailable" : !ol ? "added" : !nl ? "removed" : "edited",
          touched: edit.id,
          // Hash full hunks, not clipped previews or shifting line numbers. Revision
          // numbers alone can recur when a project is indexed from scratch.
          reviewVersion: digest(
            JSON.stringify([edit.id, oldLines.slice(os - 1, os - 1 + ol), newLines.slice(ns - 1, ns - 1 + nl)]),
          ).slice(0, 20),
          topic: key,
          headline: "",
          attachment,
          connections,
          before,
          after,
          oldText,
          newText,
          ...targets,
          clipped:
            coarse ||
            ol > 8 ||
            nl > 8 ||
            [oldLines.slice(os - 1, os - 1 + ol), newLines.slice(ns - 1, ns - 1 + nl)].some((side) =>
              side.some((s) => s.length > 240),
            ),
        };
        if (edit.previous && edit.range && !unavailable && !schema) {
          const prev = edit.previous,
            { oldStart, oldLength, newLength } = edit.range;
          const prior = prev.files[file]?.split(/\r?\n/) ?? [];
          item.recent = {
            base: prev.id,
            before: oldLength
              ? { file, line: oldStart, endLine: oldStart + oldLength - 1, revision: prev.id }
              : undefined,
            after: newLength
              ? { file, line: edit.line, endLine: edit.line + newLength - 1, revision: current.id }
              : undefined,
            oldText: preview(prior, oldStart, oldLength),
            newText: preview(newLines, edit.line, newLength),
            clipped: oldLength > 8 || newLength > 8,
          };
        }
        if (!unavailable && !schema) {
          if (a === undefined || b === undefined)
            item.structure = (b === undefined ? "移除源文件 " : "新增源文件 ") + file.split("/").at(-1);
          else if (
            /^\s*(?:from\s+\S+\s+import|import\s+|export\s+.*from\s+|.*=\s*require\()/m.test(
              oldText + "\n" + newText,
            )
          )
            item.structure = "模块引用有调整";
        }
        if (attachment) item.structure = attachment.title;
        hints.set(key, { field, symbol: enclosing(this.index, file, mapped.line)?.name });
        items.push(item);
        if (unavailable || schema || (attachment && this.selection.scope !== "all" && !fullSource)) {
          item.localReason = unavailable
            ? "文件暂不可读"
            : schema
              ? "字段元数据仅在本机核对"
              : "评测工具仅在本机识别";
          continue;
        }
        const include = (line: string) => fullSource || !credentialLiteral(line);
        const previous = oldLines.slice(os - 1, os - 1 + ol).filter(include),
          updated = newLines.slice(ns - 1, ns - 1 + nl).filter(include);
        const masked = previous.length !== ol || updated.length !== nl;
        if (masked && ((ol && !previous.some((s) => s.trim())) || (nl && !updated.some((s) => s.trim())))) {
          item.localReason = "仅含凭据值，可选择原样发送改动";
          continue;
        }
        const finding = !masked && facts?.(item);
        if (finding) {
          item.fact = finding.fact;
          if (
            finding.rule &&
            finding.fact.isolated &&
            base === this.revision &&
            ranges.length === 1 &&
            item.direct.length
          ) {
            const skipped: SkippedCall[] = [];
            item.possible = this.resolve(file, os, ol, field, { rule: finding.rule, skipped, current }).possible;
            if (skipped.length) item.skipped = skipped;
          }
        }
        if (!masked && item.recent && edit.previous && edit.range) {
          const recent = edit.previous === base ? facts : fileFacts(edit.previous, current, file, [edit.range]);
          item.recent.fact = recent?.(item.recent)?.fact;
        }
        if (item.fact || item.recent?.fact) {
          const withRoot = (t: ChangeTarget) => ({
            ...t,
            business: this.nodes.find((n) => n.id === t.id.split("/").slice(0, 2).join("/"))?.node.title,
          });
          item.direct = item.direct.map(withRoot);
          item.possible = item.possible.map(withRoot);
        }
        const length = previous.join("\n").length + updated.join("\n").length;
        const large = coarse || ol > 32 || nl > 32 || length > 3200;
        const summarize = large && !fullSource;
        const beforeNames = summarize ? outline(previous) : [],
          afterNames = summarize ? outline(updated) : [];
        const namesOnly =
          summarize &&
          (!ol || beforeNames.length) &&
          (!nl || afterNames.length) &&
          JSON.stringify(beforeNames) !== JSON.stringify(afterNames);
        const sampled = !namesOnly && length > (fullSource ? 12000 : 3200);
        const left = namesOnly ? beforeNames : sampled ? sampleChange(previous) : previous,
          right = namesOnly ? afterNames : sampled ? sampleChange(updated) : updated;
        if (namesOnly) item.outline = true;
        const context = large
          ? []
          : [...oldLines.slice(Math.max(0, os - 4), os - 1), ...oldLines.slice(os - 1 + ol, os + ol + 2)]
              .filter(include)
              .map((l) => l.slice(0, 200));
        const candidates = item.possible.length
          ? item.possible.slice(0, 8).map((t) => ({ id: t.id, title: t.title, why: t.why }))
          : !item.direct.length
            ? this.nodes
                .filter((e) => e.id.split("/").length === 2 && !restrictedLine(e.node.title))
                .slice(0, 12)
                .map((e) => ({ id: e.id, title: e.node.title, why: "仅供选择上级，未发现引用" }))
            : [];
        const constants = large || masked ? [] : numericContext(oldLines, oldText + " " + newText);
        const graph =
          !large && !masked && !attachment && !missing.length && !current.inventory?.byteLimitReached
            ? patches.forChange(item, updated)
            : undefined;
        const request = {
          file,
          before: left,
          after: right,
          ...(masked && { omittedCredentialLines: true }),
          ...(sampled && { sampled: true }),
          ...(attachment && { auxiliary: "evaluation" }),
          outline: item.outline,
          context,
          graph: graph && graphInput(graph),
          ...(constants.length ? { previousDeclarations: constants } : {}),
          direct: item.direct.slice(0, 5).map((t) => t.title),
          candidates,
        };
        const review =
          large || masked || attachment || missing.length || current.inventory?.byteLimitReached
            ? []
            : reviewChoices(item, graph);
        const input = JSON.stringify(review.length ? { ...request, review } : request);
        questions.push({
          key,
          input,
          hash: digest(input),
          legacyHash: review.length ? digest(JSON.stringify(request)) : undefined,
          graph,
        });
      }
    }
    assignTopics(items, hints);
    const byKey = new Map(items.map((it) => [it.key, it]));
    questions.sort(
      (a, b) =>
        byKey.get(b.key)!.touched - byKey.get(a.key)!.touched ||
        byKey.get(a.key)!.topic.localeCompare(byKey.get(b.key)!.topic),
    );
    const indexes = Array.from(
      new Set(items.map((i) => (i.file.endsWith(".py") ? "python" : i.file.endsWith(".json") ? null : "script"))),
    ).flatMap((k) => (k ? [current.indexes?.[k]] : []));
    const state: BusinessChanges = {
      base: base.id,
      revision: current.id,
      files,
      items,
      index: indexes.some((i) => !i)
        ? "building"
        : indexes.some((i) => i?.failed || i?.issues.length)
          ? "partial"
          : "ready",
      incomplete: !!missing.length || !!current.inventory?.byteLimitReached,
    };
    if (
      this.report.business?.tasks.overview?.layer?.architecture &&
      state.index === "ready" &&
      !state.incomplete
    ) {
      state.dependencies = dependencyProofs(delta.after.links);
      const sources = new Map<string, string[]>();
      for (const file of member)
        if (!this.allowed.has(file) && current.files[file]) {
          const value = current.files[file];
          sources.set(value, [...(sources.get(value) ?? []), file]);
        }
      const pairs = [...this.allowed]
        .filter((f) => !member.has(f) && sources.get(this.revision.files[f])?.length === 1)
        .map((f) => [f, sources.get(this.revision.files[f])![0]]);
      const moved = new Map<string, number>();
      for (const [, f] of pairs) moved.set(f, (moved.get(f) ?? 0) + 1);
      state.moved = Object.fromEntries(pairs.filter(([, f]) => moved.get(f) === 1));
    }
    if (base === this.revision && current.indexes) {
      state.additions = businessAdditions(base, current, delta.before, delta.after, rules, member, auxiliary);
      state.impact = businessImpact(
        base,
        current,
        this.report,
        delta,
        impactScope(previousScope),
        impactScope(currentScope),
        state,
        (file) => this.ranges(base, file, current.files[file] ?? ""),
        questions,
      );
      if (this.report.business?.tasks.overview?.layer?.architecture && state.impact.mode === "overview") {
        state.impact = {
          mode: "local",
          reason: state.impact.reason + "，沿用架构并局部核对",
          review: state.impact.reason,
        };
      }
    }
    return { state, questions };
  }
}
