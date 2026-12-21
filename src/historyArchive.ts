import type {
  BusinessNote,
  DataPort,
  SourceStructure,
  StructureEntry,
  StructureFile,
  StructureLink,
} from "./architecture";
import type { RevisionGitIdentity, SourceRef } from "./model";
import type { Files } from "./session";
import { validAtlas, type LogicAtlas } from "./projectLogic.ts";
import { validScenes, type SceneMap } from "./sceneMap.ts";
import { projectPathExcluded } from "./projectSnapshot.ts";

export interface RecordedPoint {
  id: number;
  createdAt: number;
  git?: RevisionGitIdentity;
  checkpoint: boolean;
  files: Files;
  structure: SourceStructure;
}
export interface ReadingArchive {
  identity: string;
  notes: Map<number, BusinessNote[]>;
  scenes?: Map<number, SceneMap>;
  graphs?: Map<number, LogicAtlas>;
}
export interface HistoryArchive {
  // The active business report can be older than both the round and recent history.
  report?: number;
  points: RecordedPoint[];
  base: number;
  startedAt: number;
  truncated?: boolean;
  readings?: ReadingArchive;
}
type Delta = [string, string | null][];
interface PackedPoint {
  id: number;
  createdAt: number;
  git?: RevisionGitIdentity;
  checkpoint: boolean;
  files: Delta;
  structure: Delta;
  notes?: BusinessNote[];
  scenes?: SceneMap;
  graph?: LogicAtlas;
}
export interface PackedHistory {
  format: 1;
  items: PackedPoint[];
  base: number;
  startedAt: number;
  truncated?: boolean;
  identity?: string;
}
type Slice = [StructureFile, StructureLink[], StructureEntry[], DataPort[]];

export function sameHistoryBranch(a?: RevisionGitIdentity, b?: RevisionGitIdentity) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "none") return true;
  if (a.detached || b.detached) return !!a.detached && !!b.detached && !!a.commit && a.commit === b.commit;
  return !!a.branch && a.branch === b.branch;
}

// Reused indexes can contain references to much older captures. Persist
// syntax and locations only. Restore every reference at its own endpoint.
const parts = new WeakMap<SourceStructure, Files>();
function partition(view: SourceStructure, previous: Files) {
  const existing = parts.get(view);
  if (existing) return existing;
  const grouped = new Map<string, Slice>();
  for (const f of view.files) grouped.set(f.file, [f, [], [], []]);
  for (const l of view.links) grouped.get(l.source.file)?.[1].push(l);
  for (const e of view.entries) grouped.get(e.source.file)?.[2].push(e);
  for (const p of view.ports ?? []) grouped.get(p.source.file)?.[3].push(p);
  const result: Files = Object.create(null);
  for (const [name, slice] of grouped) {
    // Only SourceRef.revision is transient. Payloads may have a "revision" field too.
    const encoded = JSON.stringify(slice, (key, v) =>
      key === "revision" && typeof v === "number" ? undefined : v,
    );
    // Adjacent revisions typically share almost every file. Keep one copy
    // of those strings while the completed views are alive.
    result[name] = previous[name] === encoded ? previous[name] : encoded;
  }
  parts.set(view, result);
  return result;
}

function diff(from: Files, to: Files) {
  const result: Delta = [];
  for (const file of Object.keys(from)) if (!Object.hasOwn(to, file)) result.push([file, null]);
  for (const [file, text] of Object.entries(to))
    if (!Object.hasOwn(from, file) || from[file] !== text) result.push([file, text]);
  return result;
}

export function packHistory(
  history: HistoryArchive,
  files: Files,
  git: RevisionGitIdentity | undefined,
  budget: number,
  report?: number,
) {
  const points = history.points.filter((p) => sameHistoryBranch(p.git, git));
  if (!points.length || budget < 256) return;
  const archive: PackedHistory = {
    format: 1,
    base: history.base,
    startedAt: history.startedAt,
    items: [],
    identity: history.readings?.identity,
    truncated: history.truncated,
  };
  // Budget the round baseline and opening before filling in recent steps.
  const order = new Set([
    points.find((p) => p.id === history.base),
    points.find((p) => p.id === report),
    points[0],
    ...points.slice().reverse(),
  ]);
  let left = budget - Buffer.byteLength(JSON.stringify(archive)) - 64;
  let source = files,
    structure: Files = Object.create(null);
  for (const p of order) {
    if (!p) continue;
    if (archive.items.length >= 28) {
      archive.truncated = true;
      break;
    }
    const next = partition(p.structure, structure);
    const item: PackedPoint = {
      id: p.id,
      createdAt: p.createdAt,
      git: p.git,
      checkpoint: p.checkpoint,
      files: diff(source, p.files),
      structure: diff(structure, next),
      notes: history.readings?.notes.get(p.id),
      scenes: history.readings?.scenes?.get(p.id),
      graph: history.readings?.graphs?.get(p.id),
    };
    let bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > left && item.notes) {
      delete item.notes;
      bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    }
    if (bytes > left && item.scenes) {
      delete item.scenes;
      bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    }
    if (bytes > left && item.graph) {
      delete item.graph;
      archive.truncated = true;
      bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    }
    if (bytes > left) {
      archive.truncated = true;
      continue;
    }
    left -= bytes;
    archive.items.push(item);
    source = p.files;
    structure = next;
  }
  if (!archive.items.length) return;
  if (!archive.items.some((p) => p.id === archive.base)) {
    const first = archive.items.reduce((a, b) => (a.id < b.id ? a : b));
    archive.base = first.id;
    archive.startedAt = first.createdAt;
    first.checkpoint = true;
  }
  return archive;
}

function apply(from: Files, delta: Delta) {
  const result: Files = Object.assign(Object.create(null), from);
  if (!Array.isArray(delta)) throw Error("history delta");
  for (const [file, value] of delta) {
    if (projectPathExcluded(file) || !(value === null || typeof value === "string")) throw Error("history path");
    if (value === null) delete result[file];
    else result[file] = value;
  }
  return Object.freeze(result);
}

type ParsedFiles = Map<string, { encoded: string; slice: Slice }>;
function unpackStructure(slices: Files, files: Files, cache: ParsedFiles) {
  const view: SourceStructure = { files: [], links: [], entries: [], ports: [] };
  const valid = (r: SourceRef) =>
    r &&
    Object.hasOwn(files, r.file) &&
    Number.isSafeInteger(r.line) &&
    r.line > 0 &&
    Number.isSafeInteger(r.endLine) &&
    r.endLine >= r.line;
  for (const [path, encoded] of Object.entries(slices)) {
    const previous = cache.get(path);
    const slice: Slice = previous?.encoded === encoded ? previous.slice : JSON.parse(encoded);
    cache.set(path, { encoded, slice });
    // Check targets against each endpoint even when the syntax is identical.
    const [file, links, entries, ports] = slice;
    if (
      !Object.hasOwn(files, path) ||
      file.file !== path ||
      !Array.isArray(file.symbols) ||
      !Array.isArray(links) ||
      !Array.isArray(entries) ||
      !Array.isArray(ports) ||
      file.symbols.some((s) => !valid(s.source)) ||
      file.procedures?.some((p) => !p.name || !p.line || p.endLine < p.line) ||
      links.some(
        (l) => !valid(l.source) || (l.target && !valid(l.target)) || l.proofs?.some((p) => !valid(p.ref)),
      ) ||
      entries.some((e) => !valid(e.source)) ||
      ports.some(
        (p) =>
          !valid(p.source) ||
          (p.owner && !valid(p.owner)) ||
          (p.definition && !valid(p.definition)) ||
          p.inputs?.some((i) => !valid(i.ref)) ||
          p.proofs?.some((i) => !valid(i.ref)),
      )
    )
      throw Error("history structure");
    view.files.push(file);
    view.links.push(...links);
    view.entries.push(...entries);
    view.ports!.push(...ports);
  }
  return view;
}

export function unpackHistory(
  packed: PackedHistory | undefined,
  files: Files,
  git: RevisionGitIdentity,
  id: number,
): HistoryArchive | undefined {
  if (
    !packed ||
    packed.format !== 1 ||
    !Array.isArray(packed.items) ||
    !packed.items.length ||
    packed.items.length > 28 ||
    !Number.isFinite(packed.startedAt)
  )
    return;
  let source = files,
    structure: Files = Object.create(null);
  const points: RecordedPoint[] = [],
    ids = new Set<number>(),
    notes = new Map<number, BusinessNote[]>();
  const parsed: ParsedFiles = new Map(),
    scenes = new Map<number, SceneMap>(),
    graphs = new Map<number, LogicAtlas>();
  for (const item of packed.items) {
    if (
      !Number.isSafeInteger(item.id) ||
      item.id < 0 ||
      item.id > id ||
      ids.has(item.id) ||
      !Number.isFinite(item.createdAt) ||
      !sameHistoryBranch(item.git, git)
    )
      return;
    ids.add(item.id);
    source = apply(source, item.files);
    structure = apply(structure, item.structure);
    if (
      item.id === id &&
      (Object.keys(source).length !== Object.keys(files).length ||
        Object.keys(source).some((k) => source[k] !== files[k]))
    )
      return;
    const view = unpackStructure(structure, source, parsed);
    points.push({
      id: item.id,
      createdAt: item.createdAt,
      git: item.git,
      checkpoint: !!item.checkpoint,
      files: source,
      structure: view,
    });
    if (item.graph) {
      try {
        if (validAtlas(item.graph, source, item.id)) graphs.set(item.id, item.graph);
      } catch {
        /* Invalid optional layers must not make saved sources unusable. */
      }
    }
    if (item.scenes) {
      try {
        if (validScenes(item.scenes, view, item.id)) scenes.set(item.id, item.scenes);
      } catch {
        /* Ignore malformed optional scene metadata. */
      }
    }
    if (Array.isArray(item.notes)) {
      const known = (r: SourceRef) =>
        r && r.revision === item.id && Object.hasOwn(source, r.file) && Number.isSafeInteger(r.line) && r.line > 0;
      notes.set(
        item.id,
        item.notes
          .filter(
            (n) =>
              known(n?.source) &&
              Array.isArray(n.evidence) &&
              n.evidence.every(known) &&
              typeof n.title === "string",
          )
          .slice(0, 256),
      );
    }
  }
  if (!ids.has(packed.base)) return;
  return {
    base: packed.base,
    startedAt: packed.startedAt,
    points: points.sort((a, b) => a.id - b.id),
    truncated: !!packed.truncated,
    readings: packed.identity ? { identity: packed.identity, notes, scenes, graphs } : undefined,
  };
}
