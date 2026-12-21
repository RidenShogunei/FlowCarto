import { assessPath, touches, type EntryCheck } from "./ruleChanges.ts";
export { touches } from "./ruleChanges.ts";
import type {
  ArchitectureView,
  BusinessNote,
  CallArgument,
  InputChange,
  RuleChange,
  Procedure,
  StructureFile,
  StructureLink,
  SourceStructure,
} from "./architecture";
import type { ChangedFile, SourceRef } from "./model";
import { basename, type Responsibility, type ResponsibilityMap } from "./responsibilityMap.ts";

export interface StepTarget {
  group: Responsibility;
  source: SourceRef;
  name: string;
  changed: boolean;
  change?: RuleChange;
  note?: BusinessNote;
  output?: string;
}
export interface Stop extends StepTarget {
  // A single displayed stop may summarize multiple local calls in this module.
  via: StructureLink[];
  steps: StepTarget[];
}
export interface Route {
  id: string;
  title: string;
  aliases: string[];
  stops: Stop[];
  links: StructureLink[];
  output?: string;
  result?: SourceRef;
  impact: boolean;
  conditional: boolean;
  score: number;
}
type Unit = StepTarget & { edges: { link: StructureLink; to: Unit }[] };
type Start = {
  unit: Unit;
  line: number;
  endLine: number;
  title: string;
  aliases: string[];
  kind: string;
  initial?: StructureLink;
};

export function procedures(file: StructureFile): Procedure[] {
  return (
    file.procedures ??
    file.symbols
      .filter((s) => s.kind === "function")
      .map((s) => ({
        name: s.name,
        line: s.source.line,
        endLine: s.source.endLine,
      }))
  );
}
function asTarget(u: Unit): StepTarget {
  const { source, name, group, changed, change, output, note } = u;
  return { source, name, group, changed, change, output, note };
}
const place = (ref: SourceRef) => ref.file + ":" + ref.line;
const label = (g: Responsibility) => g.title.split(" · ")[0];
const identity = (stops: Stop[]) => stops.map((n) => n.group.id).join("|");

/** Only expand alternate paths through functions that may reach a change.
 * A shared intermediate function can be called twice with different inputs. */
function upstream(units: Unit[]) {
  const incoming = new Map<Unit, Set<Unit>>();
  for (const from of units)
    for (const { to } of from.edges) {
      const senders = incoming.get(to) ?? new Set<Unit>();
      senders.add(from);
      incoming.set(to, senders);
    }
  const reached = new Set(units.filter((u) => u.changed && u.change?.kind !== "unchanged"));
  const relays = new Set<Unit>();
  for (const node of reached)
    for (const caller of incoming.get(node) ?? []) {
      reached.add(caller);
      relays.add(caller);
    }
  return { reached, relays };
}

function trace(start: Start, { reached, relays }: ReturnType<typeof upstream>) {
  const { unit, line, endLine, title, aliases, initial } = start;
  const entryLinks = initial ? [initial] : [];
  const edges = unit.edges.filter((e) => e.link.source.line >= line && e.link.source.line <= endLine);
  const response = edges.find((e) => /^(事件流|JSON 响应|终端输出)$/.test(e.to.output ?? ""));
  const checks: EntryCheck[] = [];
  let limited = false;
  function relevant(target: StepTarget, links: StructureLink[], route?: Route) {
    if (!target.changed) return false;
    if (!target.change) return true;
    const names = route ? [...route.stops.flatMap((s) => s.steps.map((t) => t.name)).slice(1), target.name] : [];
    if (initial) names.unshift(unit.name);
    const verdict = assessPath(target.change, links, names);
    // The final call's current arguments alone cannot prove the old path
    // behaved identically when an upstream function also changed.
    if (route?.stops.some((s) => s.steps.some((t) => t.changed && t.change?.kind !== "unchanged"))) {
      if (verdict.status === "bypassed") verdict.status = "unknown";
      if (verdict.status !== "unchanged") {
        verdict.reason = "上游也有改动，需核对起点路径。按终点代码，" + verdict.reason;
        verdict.result = undefined;
      }
    }
    if (checks.length < 128)
      checks.push({ ...verdict, change: target.change, entry: unit.source, title, aliases, links });
    else limited = true;
    return verdict.status === "candidate" || verdict.status === "unknown";
  }
  const first = asTarget(unit);
  const base: Route = {
    id: JSON.stringify([unit.source.file, unit.name, title]),
    title,
    aliases,
    stops: [{ ...first, steps: [first], via: entryLinks }],
    links: entryLinks,
    impact: relevant(first, entryLinks),
    conditional: false,
    output: response?.to.output ?? unit.output,
    result: response?.to.source ?? (unit.output ? unit.source : undefined),
    score: 0,
  };
  const queue = [{ at: unit, route: base }],
    seen = new Set([unit]);
  let best = base,
    affected: Route | undefined,
    alternate: Route | undefined;
  // Breadth first, with explicit bounds for generated source and recursive code.
  // Never walk from one member of a module to another without a real call.
  for (let i = 0; i < queue.length && i < 2500; i++) {
    const { at, route } = queue[i];
    if (route.links.length >= 24) {
      if (relays.has(at)) limited = true;
      continue;
    }
    for (const { link, to } of at === unit ? edges : at.edges) {
      if (route.stops.some((s) => s.steps.some((t) => t.source === to.source))) {
        if (reached.has(to)) limited = true;
        continue;
      }
      if (queue.length >= 2500 || checks.length >= 128) {
        limited = true;
        break;
      }
      const hit = to.changed && relevant(to, [...route.links, link], route);
      const visited = seen.has(to);
      if (visited && !hit && !relays.has(to)) continue;
      const last = route.stops.at(-1)!;
      const same = last.group === to.group;
      if (!same && route.stops.length >= 5 && !reached.has(to)) continue;
      seen.add(to);
      const target = asTarget(to);
      const stop: Stop = same
        ? {
            ...last,
            steps: [...last.steps, target],
            changed: last.changed || to.changed,
            via: [...last.via, link],
          }
        : { ...target, steps: [target], via: [link] };
      const stops = same ? [...route.stops.slice(0, -1), stop] : [...route.stops, stop];
      const links = [...route.links, link];
      const groups = new Set(stops.map((n) => n.group));
      const cores = new Set(stops.filter((s) => s.group.layer === "core").map((n) => n.group)).size;
      const terminal = to.group.layer === "support";
      const sink = /连接|数据访问|存储|模型调用|数据库|缓存/.test(label(to.group)) ? 13 : terminal ? 3 : 0;
      const score =
        cores * 6 +
        groups.size * 2 +
        sink -
        (stops.length - groups.size) * 14 -
        links.length * 0.32 +
        (start.kind === "http" ? 3 : start.kind === "page" ? 2 : 0);
      const path: Route = {
        ...route,
        stops,
        links,
        score,
        impact: route.impact || hit,
        conditional: route.conditional || !!link.conditions?.length,
      };
      if (!path.output && same && stops.length === 1 && to.output) {
        path.output = to.output;
        path.result = to.source;
      }
      if (score > best.score) best = path;
      if (hit && (!affected || links.length < affected.links.length)) affected = path;
      if (!visited || relays.has(to)) queue.push({ at: to, route: path });
    }
  }
  const used = new Set(best.stops.map((s) => s.group));
  let priority = 0;
  for (const { route } of queue) {
    if (route.stops.length < 3) continue;
    const size = Math.max(
      0,
      ...route.stops.map((s) =>
        !used.has(s.group) && s.group.layer === "core"
          ? s.group.members.filter((m) => m.source.symbols.length).length
          : 0,
      ),
    );
    const weight = route.score + Math.min(size, 8) * 4;
    if (size >= 2 && weight > priority) {
      alternate = route;
      priority = weight;
    }
  }
  return { best, alternate, affected, checks, limited };
}

export function architecturePaths(data: ArchitectureView, map: ResponsibilityMap) {
  const files = new Map(data.files.map((f) => [f.file, f]));
  const changes = new Map(
    (data.pending || data.partial || data.round?.pending ? [] : (data.round?.changes ?? [])).map((c) => [
      c.file,
      c,
    ]),
  );
  const rules = new Map(
    (data.pending || data.partial || data.round?.pending ? [] : (data.round?.rules ?? [])).map((c) => [
      JSON.stringify([c.source.file, c.source.line, c.name]),
      c,
    ]),
  );
  const notes = new Map(
    (!data.pending && !data.partial && data.reading?.revision === data.revision ? data.reading.notes : []).map(
      (note) => [place(note.source), note],
    ),
  );
  const local = new Map<string, Unit[]>(),
    starts: Start[] = [];
  function make(file: string, p: Procedure): Unit {
    const group = map.byFile.get(file)!;
    const source = { file, line: p.line, endLine: p.endLine, revision: data.revision };
    const change = rules.get(JSON.stringify([file, p.line, p.name]));
    return {
      name: p.name,
      source,
      group,
      edges: [],
      output: p.output,
      change,
      note: notes.get(place(source)),
      changed: change ? change.kind !== "unchanged" : touches(changes.get(file), p.line, p.endLine),
    };
  }
  for (const f of data.files) {
    const group = map.byFile.get(f.file);
    if (!group || group.layer === "auxiliary") continue;
    const units = procedures(f)
      .map((p) => make(f.file, p))
      .sort((a, b) => a.source.endLine - a.source.line - (b.source.endLine - b.source.line));
    local.set(f.file, units);
  }
  function owner(ref: SourceRef, target = false, name?: string) {
    const list = local.get(ref.file);
    if (!list) return;
    if (name) {
      const fn = list.find((u) => u.name === name && u.source.line <= ref.line && u.source.endLine >= ref.endLine);
      if (fn) return fn;
    }
    return target
      ? (list.find((u) => u.source.line === ref.line) ??
          list.find((u) => u.source.line <= ref.line && u.source.endLine >= ref.endLine))
      : list.find((u) => u.source.line <= ref.line && u.source.endLine >= ref.endLine);
  }
  const roots = new Map<string, Unit>();
  for (const entry of data.entries) {
    if (entry.pending || !local.has(entry.source.file)) continue;
    const { source } = entry;
    if (entry.kind === "script") {
      const root = make(source.file, { name: entry.title, line: source.line, endLine: source.endLine });
      roots.set(place(source), root);
      local.get(source.file)!.push(root);
    }
  }
  const incoming = new Set<Unit>();
  for (const link of data.links) {
    if (!link.target || link.pending || link.unresolved || !["call", "render", "http"].includes(link.kind))
      continue;
    const from = owner(link.source, false, link.flow?.caller),
      to = owner(link.target, true, link.flow?.callee);
    if (!from || !to || from === to) continue;
    from.edges.push({ link, to });
    incoming.add(to);
  }
  function add(
    unit: Unit,
    title: string,
    kind: string,
    line = unit.source.line,
    endLine = unit.source.endLine,
    initial?: StructureLink,
  ) {
    const alias = starts.find((s) => s.unit === unit && s.line === line && s.endLine === endLine);
    if (alias) {
      if (alias.title !== title && !alias.aliases.includes(title)) {
        alias.aliases.push(title);
        if (title.includes(" /api/") && !alias.title.includes(" /api/"))
          [alias.title, alias.aliases[alias.aliases.length - 1]] = [title, alias.title];
      }
    } else starts.push({ unit, line, endLine, title, aliases: [], kind, initial });
  }
  for (const [file, list] of local) {
    const f = files.get(file)!;
    for (const req of f.requests ?? []) {
      const fn = list.find((u) => u.source.line === req.handler);
      if (fn) {
        const segment = { ...fn, changed: touches(changes.get(file), req.line, req.endLine) };
        const existing = starts.find(
          (s) => s.unit.source === fn.source && s.line === req.line && s.endLine === req.endLine,
        );
        add(existing?.unit ?? segment, req.title, "http", req.line, req.endLine);
      }
    }
    for (const entry of map.byFile.get(file)!.entries) {
      if (entry.pending || entry.source.file !== file) continue;
      const direct = roots.get(place(entry.source)) ?? owner(entry.source);
      const choices = direct ? [direct] : list.filter((u) => !incoming.has(u) && u.edges.length);
      for (let fn of choices.slice(0, 8)) {
        if (f.requests?.length && entry.kind === "script") continue;
        const start =
          fn.edges.length === 1 && fn === direct && entry.kind === "script" && fn.edges[0].to.source.file === file
            ? fn.edges[0]
            : undefined;
        if (start) fn = start.to;
        add(
          fn,
          entry.kind === "page" || entry.kind === "http" ? entry.title : label(fn.group),
          entry.kind,
          fn.source.line,
          fn.source.endLine,
          start?.link,
        );
      }
    }
  }
  if (!starts.length) {
    const all = [...local.values()].flat().filter((u) => u.edges.length);
    const free = all.filter((u) => !incoming.has(u));
    for (const fn of (free.length ? free : all).slice(0, 24)) add(fn, fn.name, "function");
  }
  const affectedFunctions = upstream([...local.values()].flat());
  const results = starts
    .slice(0, 120)
    .map((start) => trace(start, affectedFunctions))
    .sort((a, b) => b.best.score - a.best.score || a.best.title.localeCompare(b.best.title));
  const routes: Route[] = [];
  const addRoute = (r: Route) => {
    if (!routes.some((q) => q.id === r.id && identity(q.stops) === identity(r.stops))) routes.push(r);
  };
  // Different external entrances come first. Show aliases, alternate branches
  // and shorter paths separately without filling the first screen with copies.
  const origins = new Set<string>(),
    shapes = new Set<string>();
  for (const { best } of results) {
    const source = best.stops[0].source.file;
    const key = identity(best.stops);
    if (best.stops.length > 1 && (!origins.has(source) || !shapes.has(key)) && routes.length < 3) {
      addRoute(best);
      origins.add(source);
      shapes.add(key);
    }
  }
  const repeats = (r: Route) => Number(routes.some((p) => p.id === r.id));
  const extra = results
    .flatMap((r) => (r.alternate ? [r.alternate] : []))
    .sort((a, b) => repeats(a) - repeats(b) || b.score - a.score)
    .find(
      (r) =>
        !shapes.has(identity(r.stops)) &&
        r.stops.some(
          (n) => n.group.layer === "core" && !routes.some((p) => p.stops.some((s) => s.group === n.group)),
        ),
    );
  if (extra) routes.splice(extra.stops[0].group === routes[0]?.stops[0].group ? 0 : routes.length, 0, extra);
  const primary = routes.length;
  for (const { best, affected } of results) {
    if (affected && !best.impact) {
      const same = routes.findIndex((r) => r.id === affected.id && identity(r.stops) === identity(affected.stops));
      if (same >= 0) routes[same] = affected;
      else addRoute(affected);
    }
    addRoute(best);
  }
  return {
    routes,
    primary,
    limited: starts.length > 120 || results.some((r) => r.limited),
    checks: results.flatMap((r) => r.checks),
  };
}

export function changeText(c: ChangedFile, file?: StructureFile) {
  const affected = file ? procedures(file).filter((p) => touches(c, p.line, p.endLine)) : [];
  const names = [...new Set(affected.map((p) => p.name))];
  const plus = c.ranges.reduce((sum, r) => sum + r.newLength, 0);
  const minus = c.ranges.reduce((sum, r) => sum + r.oldLength, 0);
  return {
    names,
    plus,
    minus,
    label: names.length
      ? names.slice(0, 2).join("、") + (names.length > 2 ? " 等 " + names.length + " 处" : "")
      : basename(c.file),
  };
}

// Compare call sites by caller/callee identity, ignoring line movement. Keep
// declarations and old locations for removed calls, never send raw file bodies.
export function changedCalls(before: SourceStructure, after: SourceStructure, changes: ChangedFile[]) {
  return compareCalls(before, after, changes).calls;
}
function bindingText(slot: CallArgument) {
  if (slot.omitted) return "未传入";
  if (slot.from) return slot.from + (slot.fallback !== undefined ? "（空值取 " + slot.fallback + "）" : "");
  return slot.literal ?? "动态表达式";
}
export function compareCalls(before: SourceStructure, after: SourceStructure, changes: ChangedFile[]) {
  const changed = new Set(changes.map((c) => c.file));
  function collect(view: SourceStructure) {
    const files = new Map(view.files.map((f) => [f.file, procedures(f)]));
    const calls = new Map<
      string,
      { label: string; source: SourceRef; target: SourceRef; args?: CallArgument[] }[]
    >();
    for (const { source, target, pending, kind, unresolved, flow } of view.links) {
      if (!changed.has(source.file) || !target || kind !== "call" || unresolved || pending) continue;
      const from =
        flow?.caller ??
        files
          .get(source.file)
          ?.filter((p) => p.line <= source.line && p.endLine >= source.endLine)
          .sort((a, b) => b.line - a.line)[0]?.name;
      const to = flow?.callee ?? files.get(target.file)?.find((p) => p.line === target.line)?.name;
      if (!from || !to) continue;
      const id = JSON.stringify([source.file, from, target.file, to]);
      const group = calls.get(id) ?? [];
      group.push({
        label: from + " → " + to,
        source,
        target,
        args: flow?.uncertain ? undefined : flow?.arguments,
      });
      calls.set(id, group);
    }
    return calls;
  }
  const old = collect(before),
    now = collect(after);
  const diff = (a: typeof old, b: typeof old, kind: "added" | "removed") =>
    [...a].flatMap(([key, calls]) =>
      calls.slice(b.get(key)?.length ?? 0).map(({ source, target, label }) => ({ source, target, label, kind })),
    );
  const inputs: InputChange[] = [];
  for (const [key, next] of now) {
    const prev = old.get(key);
    // No positional pairing of repeated calls after a reorder.
    if (prev?.length !== 1 || next.length !== 1 || !prev[0].args || !next[0].args) continue;
    for (const slot of next[0].args) {
      const earlier = prev[0].args.find((p) => p.parameter === slot.parameter);
      if (!earlier || bindingText(earlier) === bindingText(slot)) continue;
      inputs.push({
        source: next[0].source,
        previous: prev[0].source,
        label: next[0].label + " · " + slot.parameter,
        before: bindingText(earlier),
        after: bindingText(slot),
      });
    }
  }
  return { inputs, calls: [...diff(now, old, "added"), ...diff(old, now, "removed")] };
}
