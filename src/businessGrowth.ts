import type { BranchEvidence } from "./businessPatch";
import type { SourceRef } from "./model";
import { lineRanges, type Revision } from "./session";
import { owner, type collectStructures } from "./programSlices";
import { digest, restrictedLine } from "./businessEvidence";
import { codeFile, mapToReport } from "./changeStructure";
import { describeFlow, type FlowCall, type FlowStep } from "./growthSteps";
import { sourceModules, type SourceModule } from "./sourceModules";

type Index = ReturnType<typeof collectStructures>;
type Rule = { id: string; title: string; evidence: SourceRef[] };
export type Integration = {
  direction: "uses" | "invoked" | "shared";
  root: string;
  rootTitle: string;
  rule: string;
  title: string;
  site: SourceRef;
  target: SourceRef;
  callee: string;
  via?: SourceRef;
  optional?: boolean;
  step?: number;
};
export type BusinessAddition = {
  id: string;
  file: string;
  entry: SourceRef;
  title: string;
  summary: string;
  evaluation: boolean;
  independent: boolean;
  steps: FlowStep[];
  links: Integration[];
  pending?: boolean;
  module?: SourceModule;
  branch?: BranchEvidence;
  reading?: { what: string; risk: string; title?: string };
};

const rootOf = (key: string) => key.split("/").slice(0, 2).join("/");
const contains = (r: SourceRef, p: SourceRef) => r.file === p.file && r.line <= p.line && r.endLine >= p.line;
const usable = (index: Index, p: SourceRef) => {
  const fn = owner(index.nodes, p);
  return fn && fn.name !== p.file ? fn : undefined;
};

// Translate a current call to the old evidence. An inserted call can borrow its
// enclosing declaration's identity, but never the nearest unrelated line.
function anchorResolver(original: Revision, current: Revision, before: Index, after: Index, rules: Rule[]) {
  const maps = new Map<string, ReturnType<typeof lineRanges>>();
  const titles = new Map(rules.map((n) => [n.id, n.title]));
  function translate(p: SourceRef) {
    if (!Object.hasOwn(original.files, p.file)) return;
    const a = original.files[p.file],
      b = current.files[p.file];
    if (a === b) return p;
    if (!maps.has(p.file)) maps.set(p.file, lineRanges(a, b));
    const ranges = maps.get(p.file)!;
    if (!ranges.length) return;
    const mapped = mapToReport(ranges, p.line, 1);
    if (mapped.length) return { ...p, line: mapped.line, endLine: mapped.line };
  }
  function match(ref: SourceRef) {
    const hits = rules.filter((n) => n.evidence.some((r) => contains(r, ref)));
    if (!hits.length) return;
    // Only one lineage may claim a location. When siblings share it, stop
    // at their common parent instead of inventing a specific sub-rule.
    const path = hits[0].id.split("/");
    while (path.length > 1) {
      const rule = path.join("/"),
        root = rootOf(rule);
      if (hits.every((n) => n.id === rule || n.id.startsWith(rule + "/")) && titles.has(rule) && titles.has(root))
        return { root, rootTitle: titles.get(root)!, rule, title: titles.get(rule)! };
      path.pop();
    }
  }
  function declarations(at: SourceRef) {
    const p = translate(at),
      fn = usable(after, at);
    if (!p || !fn || fn.source.line !== at.line || usable(before, p)?.name !== fn.name) return [];
    const unique = new Map<string, { root: string; rootTitle: string; rule: string; title: string }>();
    for (const n of rules) {
      if (!n.evidence.some((e) => e.file === p.file && e.line === p.line)) continue;
      const root = rootOf(n.id);
      if (!titles.has(root)) continue;
      const previous = unique.get(root);
      if (previous && !previous.rule.startsWith(n.id + "/")) {
        if (!n.id.startsWith(previous.rule + "/"))
          unique.set(root, { root, rootTitle: titles.get(root)!, rule: root, title: titles.get(root)! });
        continue;
      }
      unique.set(root, { root, rootTitle: titles.get(root)!, rule: n.id, title: n.title });
    }
    return [...unique.values()];
  }
  function resolve(at: SourceRef, asCaller: boolean) {
    const fn = usable(after, at);
    const line = translate(at);
    if (line) {
      const hit = match(line);
      if (hit) return hit;
    }
    if (!fn) return;
    const decl = translate(fn.source);
    if (!decl || usable(before, decl)?.name !== fn.name) return;
    const exact = match(decl);
    if (exact || !asCaller) return exact;
    // The business map may cite a statement inside a caller rather than
    // its declaration. Require one unambiguous owner of the function.
    const old = usable(before, decl)!;
    const anchors = rules.flatMap((n) =>
      n.evidence.filter((e) => e.file === at.file && usable(before, e)?.id === old.id),
    );
    const hits = anchors.map(match).filter((h) => !!h);
    if (hits.length && hits.every((h) => h.rule === hits[0].rule)) return hits[0];
  }
  return { resolve, declarations };
}

// Use local entry reachability, not imports, to associate calls with a newly
// added branch. Cycles and uncalled helpers cannot create routes on the map.
function trace(
  after: Index,
  file: string,
  entry: SourceRef | undefined,
  seeds: SourceRef[],
  files = new Set([file]),
) {
  const edges = after.links.filter((e) => files.has(e.source.file) && e.target && !e.flow?.uncertain);
  const roots = new Set(seeds.map((p) => usable(after, p)?.id).filter(Boolean));
  const reached = new Map<string, { optional: boolean; via?: SourceRef }>();
  for (const id of roots) if (id) reached.set(id, { optional: false });
  const calls = new Map<Index["links"][number], FlowCall>();
  for (let depth = 0; depth < 10; depth++) {
    let changed = false;
    for (const edge of edges) {
      const at = edge.source,
        target = edge.target!;
      const parent = usable(after, at),
        fn = usable(after, target);
      const route = parent && reached.get(parent.id);
      if (!route && !(!parent && entry && at.file === file) && !(entry && contains(entry, at))) continue;
      if (!fn || restrictedLine(fn.name)) continue;
      const optional = !!route?.optional || !!edge.conditions?.length;
      const via = route?.via ?? (parent && route ? at : undefined);
      const earlier = calls.get(edge);
      if (earlier && (!earlier.optional || optional)) continue;
      calls.set(edge, { at, target, name: fn.name, optional, via });
      if (!files.has(target.file)) continue;
      const known = reached.get(fn.id);
      if (known && (!known.optional || optional)) continue;
      reached.set(fn.id, { optional, via });
      changed = true;
    }
    if (!changed) break;
  }
  return [...calls.values()].sort((a, b) => (a.via ?? a.at).line - (b.via ?? b.at).line || a.at.line - b.at.line);
}

export function businessAdditions(
  original: Revision,
  current: Revision,
  before: Index,
  after: Index,
  rules: Rule[],
  member: Set<string>,
  auxiliary: Map<string, string[]>,
) {
  const additions: BusinessAddition[] = [];
  const added = [...member].filter((file) => codeFile.test(file) && !Object.hasOwn(original.files, file));
  if (!added.length) return additions;
  const { resolve, declarations } = anchorResolver(original, current, before, after, rules);
  const available = (file: string) => {
    const index = current.indexes?.[file.endsWith(".py") ? "python" : "script"];
    const missing = current.inventory?.unavailable.some(
      (p) => p === file || (p.endsWith("/") && file.startsWith(p)),
    );
    return (
      !missing &&
      index &&
      !index.failed &&
      !index.issues.some((i) => !i.file || i.file === file) &&
      after.nodes.has(file)
    );
  };
  const modules = sourceModules(
    current,
    after,
    added.filter((file) => !auxiliary.has(file) && available(file)),
    original,
  );
  const grouped = new Map(modules.flatMap((m) => m.module!.files.map((r) => [r.file, m] as const)));
  const inboundCalls = after.links.filter(
    (e) =>
      e.target &&
      e.source.file !== e.target.file &&
      Object.hasOwn(original.files, e.source.file) &&
      !auxiliary.has(e.source.file) &&
      !e.flow?.uncertain &&
      available(e.source.file),
  );
  // Showing a file-level dependency is safe even for a dormant helper. A
  // bridge to an old business rule also requires function-level reachability.
  const reachable = new Map<string, Map<string, FlowCall>>();
  for (const group of modules) {
    const info = group.module!,
      files = new Set(info.files.map((r) => r.file));
    const incoming = inboundCalls.flatMap((e) => (files.has(e.target!.file) ? [e.target!] : []));
    const starts = info.entries.length ? info.entries : [undefined];
    for (const start of starts)
      for (const call of trace(after, start?.file ?? group.file, start, incoming, files)) {
        if (files.has(call.target.file)) continue;
        const bucket = reachable.get(call.at.file) ?? new Map<string, FlowCall>();
        const key = JSON.stringify([call.at.line, call.target.file, call.target.line]);
        if (!bucket.has(key) || !call.optional) bucket.set(key, call);
        reachable.set(call.at.file, bucket);
      }
  }
  for (const file of added) {
    if (!available(file)) continue;
    const evaluation = auxiliary.has(file);
    const entry = after.entries.find((e) => e.source.file === file)?.source;
    const inbound = inboundCalls.filter((e) => e.target?.file === file);
    const module = grouped.get(file);
    if (!entry && !inbound.length && !module) continue;
    const links: Integration[] = [];
    for (const edge of inbound) {
      const fn = usable(after, edge.target!),
        hit = resolve(edge.source, true);
      if (fn && hit && !restrictedLine(fn.name))
        links.push({
          ...hit,
          direction: "invoked",
          callee: fn.name,
          site: edge.source,
          target: edge.target!,
          optional: !!edge.conditions?.length,
        });
    }
    const calls = module
      ? [...(reachable.get(file)?.values() ?? [])]
      : trace(
          after,
          file,
          entry,
          inbound.map((e) => e.target!),
        );
    for (const { at, target, name, optional } of calls) {
      if (
        target.file === file ||
        !Object.hasOwn(original.files, target.file) ||
        auxiliary.has(target.file) ||
        !available(target.file)
      )
        continue;
      const owners = declarations(target);
      const proof = { site: at, target, callee: name, optional };
      if (owners.length) {
        for (const entry of owners)
          links.push({ ...entry, ...proof, direction: owners.length === 1 ? "uses" : "shared" });
        continue;
      }
      const hit = resolve(target, false);
      if (hit) {
        links.push({ ...hit, ...proof, direction: "uses" });
        continue;
      }
      // Same callee is evidence of reuse, never of an invocation between
      // the two callers. Require a surviving, mapped call site.
      const seen = new Set<string>();
      for (const shared of after.links) {
        if (
          shared.target?.file !== target.file ||
          shared.target.line !== target.line ||
          !Object.hasOwn(original.files, shared.source.file) ||
          auxiliary.has(shared.source.file) ||
          shared.flow?.uncertain ||
          !available(shared.source.file)
        )
          continue;
        const peer = resolve(shared.source, false);
        if (!peer || seen.has(peer.root)) continue;
        seen.add(peer.root);
        links.push({ ...peer, ...proof, direction: "shared", via: shared.source });
      }
    }
    if (module) {
      const step = module.steps.findIndex((s) => s.refs[0].file === file);
      for (const link of links) module.links.push({ ...link, step: step < 0 ? undefined : step });
      continue;
    }
    const start = entry ?? links.find((l) => l.direction === "invoked")?.target;
    if (!start || !links.length) continue;
    const flow = describeFlow(file, current.files[file], start, evaluation, calls, links);
    if (!flow) continue;
    additions.push({
      id: "addition-" + digest(file).slice(0, 16),
      file,
      entry: start,
      evaluation,
      independent: !!entry && !inbound.length && !current.inventory?.byteLimitReached,
      links,
      ...flow,
    });
  }
  return [
    ...modules,
    ...additions.sort(
      (a, b) =>
        Number(b.evaluation) - Number(a.evaluation) ||
        b.links.length - a.links.length ||
        a.file.localeCompare(b.file),
    ),
  ];
}
