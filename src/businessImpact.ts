import { digest } from "./businessEvidence";
import type { BusinessChanges, LocalQuestion } from "./businessChanges";
import { codeFile, type StructureDelta } from "./changeStructure";
import type { ChangedRange, ModelReport, SourceRef } from "./model";
import { owner } from "./programSlices";
import type { Revision } from "./session";

type Index = StructureDelta["before"];
export type Impact = { mode: "local" | "overview" | "wait"; reason: string; review?: string; patchable?: boolean };
const local = (reason: string): Impact => ({ mode: "local", reason });
const overview = (reason: string): Impact => ({ mode: "overview", reason });
const wait = (reason: string): Impact => ({ mode: "wait", reason });
const minus = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x));

// Only a one-to-one, byte-equivalent relocation can cancel a delete/add.
// Paths remain part of the identity of every other declaration.
function uniqueBlobs(files: string[], r: Revision) {
  const byHash = new Map<string, string | null>();
  for (const file of files) {
    const key = file.slice(file.lastIndexOf(".")) + digest(r.files[file].replaceAll("\r\n", "\n"));
    byHash.set(key, byHash.has(key) ? null : file);
  }
  return byHash;
}

function topology(index: Index, scope: Set<string>, moves = new Map<string, string>()) {
  const path = (file: string) => moves.get(file) ?? file;
  const entries = new Set(
    index.entries
      .filter((e) => scope.has(e.source.file))
      .map((e) => JSON.stringify([path(e.source.file), e.kind, e.route ?? e.title])),
  );
  const calls = new Set<string>();
  const endpoint = (p: SourceRef) => {
    const fn = owner(index.nodes, p);
    return [path(p.file), fn?.name === p.file ? "" : fn?.name];
  };
  for (const e of index.links) {
    if (!e.target || e.flow?.uncertain || !scope.has(e.source.file) || !scope.has(e.target.file)) continue;
    calls.add(JSON.stringify([e.kind, endpoint(e.source), endpoint(e.target)]));
  }
  return { entries, calls };
}

// Walk verified reverse calls only. A nearby line, a downstream guess or
// several mentions of a single entry must not inflate the number of callers.
function sharedImpact(index: Index, scope: Set<string>, refs: SourceRef[], report: ModelReport) {
  const seeds = new Set<string>();
  for (const p of refs) {
    const fn = owner(index.nodes, p);
    if (fn && fn.name !== p.file) seeds.add(fn.id);
  }
  if (!seeds.size) return 0;
  const inbound = new Map<string, Set<string>>();
  for (const e of index.links) {
    if (!e.target || e.flow?.uncertain || !scope.has(e.source.file) || !scope.has(e.target.file)) continue;
    const caller = owner(index.nodes, e.source),
      callee = owner(index.nodes, e.target);
    if (!caller || !callee || caller.id === callee.id) continue;
    const ids = inbound.get(callee.id) ?? new Set<string>();
    ids.add(caller.id);
    inbound.set(callee.id, ids);
  }
  const seen = new Set(seeds),
    queue = [...seeds];
  for (let i = 0; i < queue.length; i++)
    for (const caller of inbound.get(queue[i]) ?? []) {
      if (!seen.has(caller)) {
        seen.add(caller);
        queue.push(caller);
      }
    }
  const upstream = (p: SourceRef) => {
    const id = owner(index.nodes, p)?.id;
    return id && seen.has(id) && !seeds.has(id) ? id : undefined;
  };
  const roots = new Set<string>(),
    callers = new Set<string>();
  for (const [path, task] of Object.entries(report.business!.tasks)) {
    for (const n of task.layer?.nodes ?? [])
      for (const ref of n.evidence) {
        const id = upstream(ref);
        if (id) {
          roots.add(path.split("/")[1] ?? n.id);
          callers.add(id);
        }
      }
  }
  const entries = new Set(
    index.entries
      .filter((e) => scope.has(e.source.file) && upstream(e.source))
      .map((e) => JSON.stringify([e.source.file, e.kind, e.route ?? e.title])),
  );
  return Math.max(entries.size, Math.min(roots.size, callers.size));
}

/** Compare the net edits to the completed map, never to just the preceding save.
 * These are conservative refresh triggers, not a semantic equivalence proof. */
export function businessImpact(
  base: Revision,
  current: Revision,
  report: ModelReport,
  delta: StructureDelta,
  before: Set<string>,
  after: Set<string>,
  state: BusinessChanges,
  ranges: (file: string) => ChangedRange[],
  questions: LocalQuestion[] = [],
): Impact {
  if (state.incomplete || state.index !== "ready") return wait("等待读取和索引完成");
  if (!after.size) return wait("等待范围内的源码");
  const old = uniqueBlobs(minus(before, after), base),
    added = uniqueBlobs(minus(after, before), current);
  const moves = new Map<string, string>();
  for (const [key, file] of old) {
    const to = added.get(key);
    if (file && to) moves.set(file, to);
  }
  const relocated = new Set([...moves.keys(), ...moves.values()]);
  const changed = [...new Set([...before, ...after])].filter(
    (f) => !relocated.has(f) && base.files[f] !== current.files[f],
  );
  if (!changed.length && !moves.size) return local("范围内的源码没有净变化");
  const a = topology(delta.before, before, moves),
    b = topology(delta.after, after);
  const removed = minus(a.entries, b.entries).length,
    created = minus(b.entries, a.entries).length;
  const links = minus(a.calls, b.calls).length + minus(b.calls, a.calls).length;
  if (removed) return overview("原有入口移除或替换 " + removed + " 个");
  if (created) return overview("识别到 " + created + " 个新入口");
  const modules = report.business?.tasks.overview?.layer;
  if (modules?.architecture) {
    const owners = new Map<string, Set<string>>();
    for (const node of modules.nodes)
      for (const file of node.capability?.files ?? []) {
        const normalized = moves.get(file) ?? file;
        const assigned = owners.get(normalized) ?? new Set<string>();
        assigned.add(node.id);
        owners.set(normalized, assigned);
      }
    const oldPaths = new Set([...before].map((file) => moves.get(file) ?? file));
    const boundaries = (index: Index, scope: Set<string>, rename: Map<string, string>) => {
      const result = new Set<string>();
      for (const edge of index.links) {
        if (!edge.target || edge.flow?.uncertain || !scope.has(edge.source.file) || !scope.has(edge.target.file))
          continue;
        const from = rename.get(edge.source.file) ?? edge.source.file;
        const to = rename.get(edge.target.file) ?? edge.target.file;
        if (from === to) continue;
        const a = owners.get(from),
          b = owners.get(to);
        const newFile = !oldPaths.has(from) || !oldPaths.has(to);
        if (!newFile && (!a?.size || !b?.size || [...a].some((id) => b.has(id)))) continue;
        result.add(JSON.stringify([a?.size === 1 ? [...a][0] : from, b?.size === 1 ? [...b][0] : to]));
      }
      return result;
    };
    const oldEdges = boundaries(delta.before, before, moves);
    const newEdges = boundaries(delta.after, after, new Map());
    const changedEdges = minus(oldEdges, newEdges).length + minus(newEdges, oldEdges).length;
    if (changedEdges) return overview("模块间或新增文件的已解析依赖变化 " + changedEdges + " 处");
  }
  if (!changed.length && !links) return local("文件内容与已解析调用未变，仅移动位置");
  // Use the full cached diff, independent of the display's change limit.
  const locations: SourceRef[] = [];
  const files = new Set<string>();
  const substantive = (lines: string[]) => lines.filter((line) => line.trim() && !/^\s*(#|\/\/)/.test(line));
  const size = (s: string) => substantive(s.split(/\r?\n/)).length;
  let mass = 0;
  for (const file of changed) {
    const left = base.files[file] ?? "",
      right = current.files[file] ?? "";
    if (left.replaceAll("\r\n", "\n") === right.replaceAll("\r\n", "\n")) continue;
    const parts = ranges(file);
    const x = left.split(/\r?\n/),
      y = right.split(/\r?\n/);
    if (!parts.length) {
      mass += Math.max(size(left), size(right));
      files.add(file);
      continue;
    }
    for (const { oldStart, oldLength, newStart, newLength } of parts) {
      const from = substantive(x.slice(oldStart - 1, oldStart - 1 + oldLength));
      const to = substantive(y.slice(newStart - 1, newStart - 1 + newLength));
      if (from.length === to.length && from.every((line, i) => line.trimEnd() === to[i].trimEnd())) continue;
      files.add(file);
      mass += Math.max(from.length, to.length);
      const p = { file, line: oldStart, endLine: oldStart };
      // An insertion at a declaration boundary belongs to neither neighbour.
      if (oldLength || (owner(delta.before.nodes, p)?.source.line ?? oldStart) < oldStart) locations.push(p);
    }
  }
  // Count every range, including unclassified ones, before reusing the map.
  // Multiple callers of an isolated predicate are an impact, not a new topology.
  if (
    !links &&
    !moves.size &&
    changed.length &&
    changed.every((file) => {
      const rows = state.items.filter((i) => i.file === file);
      return (
        rows.length > 0 &&
        rows.length === ranges(file).length &&
        rows.every((i) => i.fact?.isolated && !i.localReason && !i.clipped && !i.connections?.length)
      );
    })
  )
    return local("已核对规则变化，入口和已解析调用未变，沿用原图");
  // Only defer broad caller-count heuristics when every changed line is
  // covered by bounded local review. Entry or topology changes still win.
  const prompts = new Set(questions.filter((q) => q.graph).map((q) => q.key));
  const patchable =
    !moves.size &&
    links < 3 &&
    mass <= 80 &&
    prompts.size > 0 &&
    changed.every((file) => {
      const rows = state.items.filter((i) => i.file === file);
      return (
        rows.length > 0 &&
        rows.length === ranges(file).length &&
        rows.every((i) => !i.localReason && !i.outline && (prompts.has(i.key) || i.fact?.isolated))
      );
    });
  const shared = sharedImpact(delta.before, before, locations, report);
  if (shared >= 2) return { ...overview("改动经已解析调用影响 " + shared + " 个入口或业务职责"), patchable };
  const direct = new Set(
    state.items.filter((i) => files.has(i.file)).flatMap((item) => item.direct.map((t) => t.id.split("/")[1])),
  );
  const roots = report.business!.tasks.overview.layer!.nodes;
  if (direct.size >= 2 && direct.size >= roots.length * 0.4)
    return { ...overview("改动覆盖 " + direct.size + "/" + roots.length + " 个顶层业务节点的依据"), patchable };
  if (links >= 3 && links >= Math.max(a.calls.size, b.calls.size) * 0.3)
    return overview("已解析调用关系增减 " + links + " 处");
  // Catch a rewrite or a large independent module even without an entry or
  // a resolvable call. Count substantive lines, never raw file counts.
  if (mass >= 40) {
    const total = (files: Set<string>, revision: Revision) =>
      [...files].reduce((n, f) => n + size(revision.files[f]), 0);
    if (mass >= Math.max(total(after, current), total(before, base)) * 0.35)
      return overview("改动涉及约 " + mass + " 行实现，达到范围内源码的 35%");
  }
  return { ...local("沿用原图，核对局部差异和调用"), patchable };
}

export function impactScope(scope: { member: Set<string>; auxiliary: Map<string, string[]> }) {
  return new Set([...scope.member].filter((f) => codeFile.test(f) && !scope.auxiliary.has(f)));
}
