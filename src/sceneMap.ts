import type { ArchitectureView, SourceStructure, StructureFile } from "./architecture";
import type { ModelReport, SourceRef } from "./model";
import { procedures } from "./architecturePaths.ts";
import type { EntryCheck } from "./ruleChanges";

/** Identity for cross-view navigation. Old line numbers are for old source only. */
export interface Place {
  source: SourceRef;
  name: string;
  branch?: string;
  unique: boolean;
}
export interface SceneStep {
  index: number;
  title: string;
  place: Place;
}
export interface SceneItem {
  id: string;
  index: number;
  title: string;
  entry?: Place;
  steps: SceneStep[];
}
export interface SceneMap {
  revision: number;
  generation: string;
  draft: boolean;
  items: SceneItem[];
}
export interface SceneHit {
  scene: SceneItem;
  step?: SceneStep;
}
export interface SceneImpact {
  checks: EntryCheck[];
  changes: NonNullable<NonNullable<ArchitectureView["round"]>["rules"]>;
  transfers: string[];
  removed: SourceRef[];
  affected: boolean;
}

const filesOf = new WeakMap<SourceStructure, Map<string, StructureFile>>();
function fileOf(data: SourceStructure, file: string) {
  let keys = filesOf.get(data);
  if (!keys) {
    keys = new Map(data.files.map((f) => [f.file, f]));
    filesOf.set(data, keys);
  }
  return keys.get(file);
}
export const pendingView = (data: ArchitectureView) => !!(data.pending || data.partial || data.round?.pending);
const within = (ref: SourceRef, p: { line: number; endLine: number }) =>
  ref.line >= p.line && ref.endLine <= p.endLine;

export function placeAt(data: ArchitectureView, ref?: SourceRef, branch?: string): Place | undefined {
  if (
    !ref ||
    pendingView(data) ||
    (ref.revision !== undefined && ref.revision !== data.revision) ||
    !Number.isSafeInteger(ref.line) ||
    !Number.isSafeInteger(ref.endLine) ||
    ref.line < 1 ||
    ref.endLine < ref.line
  )
    return;
  const file = fileOf(data, ref.file);
  if (!file) return;
  const list = procedures(file);
  const owners = list.filter((p) => within(ref, p)).sort((a, b) => a.endLine - a.line - (b.endLine - b.line));
  const fn = owners[0];
  if (!fn || list.filter((p) => p.line === fn.line).length !== 1) return;
  const requests = file.requests?.filter((r) => r.handler === fn.line) ?? [];
  const paths = requests.filter((r) => (branch ? r.title === branch : within(ref, r)));
  if (branch && requests.length && paths.length !== 1) return;
  const route = paths.length === 1 ? paths[0].title : requests.length === 1 ? requests[0].title : undefined;
  return {
    name: fn.name,
    unique: list.filter((p) => p.name === fn.name).length === 1,
    branch: route,
    source: { file: ref.file, line: fn.line, endLine: fn.endLine, revision: data.revision },
  };
}

export function resolvePlace(data: ArchitectureView, place?: Place): Place | undefined {
  if (!place || pendingView(data)) return;
  const { source, name, branch } = place;
  const file = fileOf(data, source.file);
  if (!file) return;
  const same = source.revision === data.revision;
  if (!same && !place.unique) return;
  const matches = procedures(file).filter((p) => p.name === name && (!same || p.line === source.line));
  if (matches.length !== 1) return;
  const fn = matches[0];
  const current = placeAt(data, { file: source.file, line: fn.line, endLine: fn.endLine }, branch);
  if (!current || current.name !== name || (branch && branch !== current.branch)) return;
  // A general handler from an earlier version cannot silently select a new branch.
  if (!same && !branch && current.branch) return;
  return current;
}

export function samePlace(a?: Place, b?: Place) {
  return (
    !!a &&
    !!b &&
    a.source.file === b.source.file &&
    a.source.line === b.source.line &&
    a.source.revision === b.source.revision &&
    a.name === b.name &&
    a.branch === b.branch
  );
}

export function collectScenes(data: ArchitectureView, report: ModelReport, draft = false): SceneMap | undefined {
  if (pendingView(data)) return;
  const items: SceneItem[] = [];
  for (const [index, flow] of report.flows.entries()) {
    if ((flow.group && flow.group !== "product") || !flow.title) continue;
    const steps: SceneStep[] = [];
    for (const [i, step] of flow.steps.entries()) {
      if (!step.title || !step.evidence.length) continue;
      const anchors = step.evidence.map((ref) => placeAt(data, ref));
      const place = anchors[0];
      if (place && anchors.every((a) => samePlace(a, place))) steps.push({ index: i, title: step.title, place });
    }
    let entry = placeAt(data, flow.verification?.entry);
    if (entry && !entry.branch) {
      const related = steps.filter(
        (s) =>
          s.place.source.file === entry!.source.file &&
          s.place.source.line === entry!.source.line &&
          s.place.branch,
      );
      if (related.length && related.every((s) => s.place.branch === related[0].place.branch))
        entry = related[0].place;
    }
    if (entry || steps.length)
      items.push({ id: flow.id ?? "scene:" + (index + 1), index, title: flow.title, entry, steps });
  }
  if (items.length)
    return { revision: data.revision, generation: report.generationId ?? "previous-report", draft, items };
}

/** Re-resolve saved names and routes without carrying over claims about the output. */
export function availableScenes(data: ArchitectureView, saved?: SceneMap): SceneItem[] {
  if (!saved || saved.revision > data.revision || pendingView(data)) return [];
  return saved.items.flatMap((scene) => {
    const entry = resolvePlace(data, scene.entry);
    const steps = scene.steps.flatMap((step) => {
      const place = resolvePlace(data, step.place);
      return place ? [{ ...step, place }] : [];
    });
    if (!entry && !steps.length) return [];
    return [{ ...scene, entry, steps }];
  });
}

// Never choose the first scene just because two flows share a helper.
export function scenesAt(items: SceneItem[], place?: Place, entry?: Place): SceneHit[] {
  if (!place) return [];
  const matches: SceneHit[] = [];
  for (const scene of items) {
    const steps = scene.steps.filter((s) => samePlace(s.place, place));
    if (steps.length) matches.push(...steps.map((step) => ({ scene, step })));
    else if (samePlace(scene.entry, place)) matches.push({ scene });
  }
  const scoped = entry && matches.filter((h) => samePlace(h.scene.entry, entry));
  return scoped?.length ? scoped : entry ? matches.filter((m) => !m.scene.entry) : matches;
}

function at(p: Place, ref: SourceRef) {
  return p.source.file === ref.file && p.source.line === ref.line && p.source.revision === ref.revision;
}
export function impactOf(
  data: ArchitectureView,
  scene: SceneItem,
  checks: EntryCheck[],
  previous?: SceneItem,
): SceneImpact {
  const none: SceneImpact = { checks: [], changes: [], transfers: [], removed: [], affected: false };
  if (!data.round || pendingView(data)) return none;
  const { entry } = scene;
  const refs = scene.steps.map((s) => s.place);
  if (entry) refs.push(entry);
  const reaches = (source: SourceRef, title: string) => {
    if (!entry || !at(entry, source)) return false;
    if (entry.branch) return title === entry.branch;
    return !fileOf(data, source.file)?.requests?.some((r) => r.handler === source.line);
  };
  const paths = checks.filter((c) => c.status !== "unchanged" && reaches(c.entry, c.title));
  const seen = (ref: SourceRef) =>
    refs.some((p) => at(p, ref) && !fileOf(data, ref.file)?.requests?.some((r) => r.handler === ref.line));
  const changes = (data.round.rules ?? []).filter(
    (r) =>
      r.kind !== "unchanged" &&
      (paths.some((c) => c.change === r) ||
        (seen(r.source) && (!entry || at(entry, r.source) || !checks.some((c) => c.change === r)))),
  );
  const transfers = (data.lineage?.handoffs ?? [])
    .filter(
      (h) =>
        h.reasons.length &&
        ((h.reader.owner && seen(h.reader.owner)) ||
          (h.writer.owner && seen(h.writer.owner)) ||
          h.consumers?.some((c) => reaches(c.source, c.title))),
    )
    .map((h) => h.id);
  const old = previous ? [...previous.steps.map((s) => s.place), ...(previous.entry ? [previous.entry] : [])] : [];
  const removed = (data.round.removed ?? [])
    .filter((r) => old.some((p) => at(p, r.source) && p.name === r.name))
    .map((r) => r.source);
  const affected = !!(
    removed.length ||
    transfers.length ||
    changes.some((r) => {
      const calls = paths.filter((c) => c.change === r);
      return !calls.length || calls.some((c) => c.status !== "bypassed");
    })
  );
  return { checks: paths, changes, transfers, removed, affected };
}

export function validScenes(map: SceneMap, structure: SourceStructure, revision: number) {
  const data: ArchitectureView = { ...structure, revision, changes: [], notes: [], issues: [], documents: [] };
  const valid = (p: Place) => {
    if (!p?.source || p.source.revision !== revision) return false;
    const check = placeAt(data, p.source, p.branch);
    return samePlace(check, p) && check?.unique === p.unique;
  };
  return (
    map.revision === revision &&
    typeof map.generation === "string" &&
    typeof map.draft === "boolean" &&
    Array.isArray(map.items) &&
    map.items.every(
      (item) =>
        typeof item.id === "string" &&
        typeof item.title === "string" &&
        Number.isSafeInteger(item.index) &&
        (!item.entry || valid(item.entry)) &&
        Array.isArray(item.steps) &&
        item.steps.every((s) => typeof s.title === "string" && Number.isSafeInteger(s.index) && valid(s.place)),
    )
  );
}
