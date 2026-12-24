import type { ArchitectureView, DataPort, SourceStructure, StructureLink } from "./architecture.ts";
import { relationChanges } from "./relationChanges.ts";
import { readableSummary } from "./responsibilityMap.ts";
import { httpArchitecture } from "./httpArchitecture.ts";
import type { Analysis, ProjectGraph, SourceRef } from "./model";
import type { Files, Revision } from "./session";
import { isProjectMetadata, isScript } from "./workspaceSources.ts";

export const indexKinds = ["python", "script", "http"] as const;
export type IndexKind = (typeof indexKinds)[number];
export type LanguageIndex = Exclude<IndexKind, "http">;
export interface IndexResult {
  structure: SourceStructure;
  issues: Analysis["issues"];
  project?: ProjectGraph;
  failed?: boolean;
}
export interface ArchitectureIndex extends IndexResult {
  revision: number;
  evidence: number[];
}
export type ArchitectureIndexes = Partial<Record<IndexKind, ArchitectureIndex>>;

export const emptyStructure: SourceStructure = { files: [], links: [], entries: [] };
export const emptyProject: ProjectGraph = { routes: [], nodes: [], edges: [], notices: [] };

export function sourceLanguage(file: string) {
  if (file.endsWith(".py")) return "Python";
  if (isScript(file)) return /\.[cm]?tsx?$/.test(file) ? "TypeScript" : "JavaScript";
}

export function indexInputsDisappeared(previous: Files, files: Files) {
  const source = Object.keys(previous).filter(sourceLanguage);
  if (source.length && !Object.keys(files).some(sourceLanguage)) return source;
  const hasDocuments = (file: string) =>
    isProjectMetadata(file) && !/(?:^|\/)(tsconfig|jsconfig)\.json$/i.test(file);
  if (!Object.keys(files).some((file) => sourceLanguage(file) || hasDocuments(file)))
    return Object.keys(previous).filter(hasDocuments);
  return [];
}

function relevant(kind: IndexKind, file: string) {
  return kind === "python"
    ? file.endsWith(".py")
    : isScript(file) || isProjectMetadata(file) || (kind === "http" && file.endsWith(".py"));
}

export function sameIndexInputs(kind: IndexKind, left: Files, right: Files) {
  return (
    left === right ||
    (Object.entries(left).every(([file, text]) => !relevant(kind, file) || right[file] === text) &&
      Object.keys(right).every((file) => !relevant(kind, file) || Object.hasOwn(left, file)))
  );
}

function refsOf(link: StructureLink) {
  return [link.source, ...(link.target ? [link.target] : []), ...(link.proofs ?? []).map((item) => item.ref)];
}

function relationship(link: StructureLink) {
  return JSON.stringify([link.kind, link.source.file, link.target?.file, link.target ? undefined : link.label]);
}

export function recordIndex(
  revision: Revision,
  result: IndexResult,
  previous?: ArchitectureIndex,
): ArchitectureIndex {
  const bad = new Set(result.issues.map((issue) => issue.file));
  const at = (ref: SourceRef): SourceRef => ({ ...ref, revision: revision.id });
  const { structure } = result;
  const files = structure.files
    .filter((file) => !bad.has(file.file))
    .map((file) => ({
      ...file,
      ...(file.summary ? { summary: readableSummary(file.summary) } : {}),
      symbols: file.symbols.map((symbol) => ({ ...symbol, source: at(symbol.source) })),
    }));
  const entries = structure.entries
    .filter((entry) => !bad.has(entry.source.file))
    .map((entry) => ({ ...entry, source: at(entry.source) }));
  const ports = structure.ports
    ?.filter((p) => !bad.has(p.source.file))
    .map((p) => ({
      ...p,
      source: at(p.source),
      owner: p.owner && at(p.owner),
      definition: p.definition && at(p.definition),
      proofs: p.proofs?.map((item) => ({ ...item, ref: at(item.ref) })),
      inputs: p.inputs?.map((item) => ({ ...item, ref: at(item.ref) })),
    }));
  const links: StructureLink[] = structure.links
    .filter((link) => refsOf(link).every((ref) => !bad.has(ref.file)))
    .map((link) => ({
      ...link,
      source: at(link.source),
      target: link.target && at(link.target),
      proofs: link.proofs?.map((item) => ({ ...item, ref: at(item.ref) })),
    }));
  const evidence = new Set<number>();
  function retain(ref: SourceRef) {
    if (ref.revision !== undefined) evidence.add(ref.revision);
  }
  if (previous && (result.failed || bad.size)) {
    const proven = new Set(links.map(relationship));
    for (const file of previous.structure.files) {
      if (Object.hasOwn(revision.files, file.file) && (result.failed || bad.has(file.file))) {
        files.push(file);
        file.symbols.forEach((symbol) => retain(symbol.source));
      }
    }
    for (const entry of previous.structure.entries) {
      if (Object.hasOwn(revision.files, entry.source.file) && (result.failed || bad.has(entry.source.file))) {
        entries.push({ ...entry, pending: true });
        retain(entry.source);
      }
    }
    // Missing relations in a partial index may depend on the unparsed source.
    for (const link of previous.structure.links) {
      const refs = refsOf(link);
      if (!proven.has(relationship(link)) && refs.every((ref) => Object.hasOwn(revision.files, ref.file))) {
        links.push({ ...link, pending: true });
        refs.forEach(retain);
      }
    }
  }
  return {
    ...result,
    revision: revision.id,
    evidence: [...evidence],
    structure: { ...structure, files, links, entries, ports },
  };
}

export function httpIndex(revision: Revision, python: ArchitectureIndex, script: ArchitectureIndex): IndexResult {
  const links = httpArchitecture(script.structure.rewrites ?? [], revision.files, python.project ?? emptyProject);
  return {
    ...(python.issues.length || script.issues.length ? { failed: true } : {}),
    issues: [],
    structure: { ...emptyStructure, links },
  };
}

function documents(files: Files) {
  return Object.entries(files)
    .filter(([file]) => isProjectMetadata(file) && !/(?:^|\/)(tsconfig|jsconfig)\.json$/i.test(file))
    .map(([file, text]) => {
      const lines = text.split(/\r?\n/);
      const headline = lines.findIndex((line) => /^#\s+\S/.test(line));
      return {
        title: headline < 0 ? file.split("/").at(-1)! : lines[headline].slice(1).trim().slice(0, 120),
        source: { file, line: Math.max(1, headline + 1), endLine: Math.max(1, headline + 1) },
      };
    });
}

type SnapshotLookup = (id: number) => Revision | undefined;

function structureAt(revision: Revision, indexes: ArchitectureIndexes, get: SnapshotLookup): ArchitectureView {
  const catalog = new Map(
    Object.keys(revision.files)
      .sort()
      .flatMap((file) => {
        const language = sourceLanguage(file);
        return language
          ? [[file, { file, language, symbols: [] }] as [string, SourceStructure["files"][number]]]
          : [];
      }),
  );
  const unavailable = new Set(revision.inventory?.unavailable);
  const evidenceIsCurrent = (ref: SourceRef) =>
    !unavailable.has(ref.file) &&
    (ref.revision === revision.id ||
      (ref.revision !== undefined && get(ref.revision)?.files[ref.file] === revision.files[ref.file]));
  const withinSnapshot = (ref: SourceRef) => Object.hasOwn(revision.files, ref.file);
  const links: StructureLink[] = [];
  const ports: DataPort[] = [];
  const entries: SourceStructure["entries"] = [];
  const issues: Analysis["issues"] = [];
  let pending = false;
  let partial = [...unavailable].some((file) => !!sourceLanguage(file));
  for (const kind of indexKinds) {
    const index = indexes[kind];
    if (
      kind !== "http" &&
      (revision.indexing?.has(kind) ||
        (!index &&
          Object.keys(revision.files).some((file) =>
            kind === "python" ? file.endsWith(".py") : isScript(file),
          )) ||
        (index && !sameIndexInputs(kind, get(index.revision)?.files ?? {}, revision.files)))
    )
      pending = true;
    if (!index) continue;
    for (const file of index.structure.files) if (catalog.has(file.file)) catalog.set(file.file, file);
    for (const p of index.structure.ports ?? []) {
      if (!withinSnapshot(p.source)) continue;
      const current = (r: SourceRef) => (r.revision === revision.id ? r : { ...r, revision: revision.id });
      ports.push({
        ...p,
        source: current(p.source),
        owner: p.owner && current(p.owner),
        definition: p.definition && current(p.definition),
        proofs: p.proofs?.map((item) => ({ ...item, ref: current(item.ref) })),
        inputs: p.inputs?.map((item) => ({ ...item, ref: current(item.ref) })),
      });
    }
    for (const link of index.structure.links) {
      const refs = refsOf(link);
      if (refs.every(withinSnapshot))
        links.push({ ...link, pending: link.pending || refs.some((ref) => !evidenceIsCurrent(ref)) });
    }
    for (const entry of index.structure.entries) {
      if (withinSnapshot(entry.source))
        entries.push({ ...entry, pending: entry.pending || !evidenceIsCurrent(entry.source) });
    }
    partial ||= !!index.failed || !!index.issues.length;
    // A diagnostic belongs to the snapshot that was actually parsed.
    issues.push(
      ...index.issues
        .filter(
          (issue) =>
            !issue.file ||
            (withinSnapshot({ file: issue.file, line: issue.line, endLine: issue.line }) &&
              get(index.revision)?.files[issue.file] === revision.files[issue.file]),
        )
        .map((issue) => ({ ...issue, revision: index.revision })),
    );
  }
  return {
    revision: revision.id,
    files: [...catalog.values()],
    links,
    entries,
    ...(ports.length && !pending && !partial ? { ports } : {}),
    changes: revision.changes,
    documents: documents(revision.files),
    notes: [],
    issues,
    pending,
    partial,
  };
}

export function viewArchitecture(
  revision: Revision,
  indexes: ArchitectureIndexes,
  get: SnapshotLookup,
  before?: { revision: Revision; indexes: ArchitectureIndexes },
): ArchitectureView {
  const view = structureAt(revision, indexes, get);
  if (before)
    view.relationChanges = {
      base: before.revision.id,
      ...relationChanges(structureAt(before.revision, before.indexes, get), view),
    };
  return view;
}
