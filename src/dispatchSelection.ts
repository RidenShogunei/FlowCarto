import type { StructureLink } from "./architecture";
import { directCall } from "./dependencyProofs";
import type { Finding } from "./flowEvidence";
import type { SourceRef } from "./model";

const BUDGET = 16;

function siteRefKey(r: SourceRef) {
  return JSON.stringify([r.file, r.line, r.column ?? null, r.endLine ?? r.line, r.endColumn ?? null]);
}

function findingKey(f: Finding) {
  return JSON.stringify([
    f.kind,
    f.consumer ?? "",
    f.producer.name,
    f.producer.rule,
    siteRefKey(f.site),
    ...f.targets.map(siteRefKey),
    f.signature ?? "",
    f.status,
  ]);
}

function edgeKey(source: SourceRef, target: SourceRef) {
  return JSON.stringify([source.file, source.line, target.file, target.line]);
}
type Edges = Map<string, StructureLink[]>;
function resolvedEdges(links: StructureLink[]) {
  const edges: Edges = new Map();
  for (const link of links) {
    // Argument flow may be unknown even when the index resolved the call.
    // Match the same endpoints as the direct-call packet, including those cases.
    if (!link.target || link.pending || link.unresolved || !directCall(link)) continue;
    const key = edgeKey(link.source, link.target);
    const group = edges.get(key) ?? [];
    group.push(link);
    edges.set(key, group);
  }
  return edges;
}
function inScope(f: Finding, allowed: Set<string>) {
  return [f.site, ...f.targets, ...f.conditions, ...f.support, ...f.conflicts, ...(f.decisionUses ?? [])].every(
    (r) => allowed.has(r.file),
  );
}

function typescript(f: Finding) {
  return f.producer.name === "TypeScript" || f.producer.rule === "resolved-signature";
}

function pycgDispatch(f: Finding) {
  return f.producer.name === "PyCG" && f.producer.rule === "dispatch";
}

function coveredByResolved(f: Finding, resolved: Edges) {
  const target = f.targets[0];
  const sameColumn = (a: SourceRef, b: SourceRef) => a.column == null || b.column == null || a.column === b.column;
  return resolved
    .get(edgeKey(f.site, target))
    ?.some((l) => sameColumn(f.site, l.source) && sameColumn(target, l.target!));
}

function eligibleDispatch(f: Finding, allowed: Set<string>, resolved: Edges) {
  if (!inScope(f, allowed)) return false;
  if (typescript(f)) return false;
  if (f.kind === "callback" || f.kind === "filter") return true;
  if (f.kind !== "call") return false;
  if (f.targets.length === 1 && f.labels?.[0]?.endsWith(".__init__")) return false;
  if (f.targets.length > 1) return true;
  if (f.status === "unknown" || !f.targets.length) return false;
  if (f.targets.length === 1 && pycgDispatch(f) && f.status === "candidate")
    return !coveredByResolved(f, resolved);
  return false;
}

function decisionRank(f: Finding) {
  let score = 0;
  if (f.conditions.length) score += 40;
  if (f.kind === "filter") score += 36;
  if (f.role === "condition" || f.role === "block") score += 60;
  else if (f.role === "write") score += 46;
  else if (f.role === "return") score += 22;
  if (f.support.length) score += 18;
  if (f.conflicts.length) score += 16;
  if (f.assembled) score += 28;
  if (f.targets.length > 1) score += 14;
  if (f.kind === "callback") score += 12;
  if (f.partial) score -= 4;
  return score;
}

function compareDispatchFindings(a: Finding, b: Finding) {
  return (
    Number(!!b.assembled) - Number(!!a.assembled) ||
    decisionRank(b) - decisionRank(a) ||
    b.conditions.length - a.conditions.length ||
    b.targets.length - a.targets.length ||
    a.site.file.localeCompare(b.site.file) ||
    (a.consumer ?? "").localeCompare(b.consumer ?? "") ||
    a.site.line - b.site.line ||
    findingKey(a).localeCompare(findingKey(b))
  );
}

export function dispatchPool(files: readonly string[], findings: Finding[], links: StructureLink[]) {
  if (!findings.length) return [];
  const allowed = new Set(files);
  const resolved = resolvedEdges(links);
  const eligible: Finding[] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    if (!eligibleDispatch(f, allowed, resolved)) continue;
    const key = findingKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    eligible.push(f);
  }
  return eligible;
}

// The first pass represents distinct outcomes and destination functions.
// The second offers each caller a turn before filling by evidence strength.
export function takeDispatch(pool: Finding[], budget: number) {
  const ranked = [...pool].sort(compareDispatchFindings);
  const picked = new Set<Finding>();
  const callers = new Set<string>(),
    outcomes = new Set<string>(),
    destinations = new Set<string>();
  // Two independent callers can use the same result to make different
  // decisions. Reserve at most a quarter of the budget for these pairs.
  const first = new Map<string, Finding>();
  const paired = new Set<string>();
  const reserve = Math.floor(budget / 4);
  const callerOf = (f: Finding) => f.site.file + "#" + (f.consumer?.split(":")[0] ?? "");
  function pick(f: Finding) {
    picked.add(f);
    callers.add(callerOf(f));
    outcomes.add(f.kind + ":" + (f.role ?? "ordinary") + ":" + f.status);
    for (const target of f.targets) destinations.add(siteRefKey(target));
  }
  for (const f of ranked) {
    if (picked.size + 2 > reserve) break;
    if (!f.decisionUses?.length || f.targets.length !== 1 || f.partial || f.conflicts.length) continue;
    const key = siteRefKey(f.targets[0]);
    if (paired.has(key)) continue;
    const other = first.get(key);
    if (!other) first.set(key, f);
    else if (callerOf(f) !== callerOf(other)) {
      pick(other);
      pick(f);
      paired.add(key);
    }
  }
  for (const pass of [0, 1, 2]) {
    for (const f of ranked) {
      if (picked.size >= budget) break;
      if (picked.has(f)) continue;
      const caller = callerOf(f);
      const outcome = f.kind + ":" + (f.role ?? "ordinary") + ":" + f.status;
      const targets = f.targets.map(siteRefKey);
      if (pass === 0 && outcomes.has(outcome) && targets.every((t) => destinations.has(t))) continue;
      if (pass === 1 && callers.has(caller)) continue;
      pick(f);
    }
  }
  return { selected: [...picked], omitted: ranked.filter((f) => !picked.has(f)) };
}
export function selectDispatch(files: readonly string[], findings: Finding[], links: StructureLink[]) {
  return takeDispatch(dispatchPool(files, findings, links), BUDGET);
}
