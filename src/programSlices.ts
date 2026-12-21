import type { DataPort, StructureEntry, StructureLink } from "./architecture";
import type { SourceRef } from "./model";
import type { Revision } from "./session";

type SliceNode = { id: string; name: string; source: SourceRef };
type SliceEdge = {
  from: string;
  to: string;
  source: SourceRef;
  target: SourceRef;
  kind: "call" | "render" | "http";
  label: string;
  conditions?: string[];
  proofs?: SourceRef[];
};

export interface ProgramSlice {
  entry: { title: string; kind: StructureEntry["kind"]; source: SourceRef };
  nodes: SliceNode[];
  edges: SliceEdge[];
  outcome: { kind: "write" | "terminal"; title: string; source?: SourceRef };
  evidence: SourceRef[];
}

const executableLinks = new Set(["call", "render", "http"]);
const maxDepth = 10;
const maxPathsPerEntry = 3;
const maxTotalSlices = 120;
const maxEdgesPerEntry = 800;
const maxContextSlices = 12;
const maxContextBytes = 6 * 1024;
const lineCountCache = new WeakMap<Revision, Map<string, number>>();

function lineCount(revision: Revision, file: string) {
  let counts = lineCountCache.get(revision);
  if (!counts) lineCountCache.set(revision, (counts = new Map()));
  let count = counts.get(file);
  if (count === undefined) {
    const source = revision.files[file];
    if (source === undefined) return;
    count = source.split(/\r?\n/).length;
    counts.set(file, count);
  }
  return count;
}

function validRef(revision: Revision, scope: ReadonlySet<string>, ref: SourceRef | undefined) {
  if (!ref || !scope.has(ref.file) || ref.revision !== revision.id) return false;
  const lines = lineCount(revision, ref.file);
  return (
    Number.isSafeInteger(ref.line) &&
    Number.isSafeInteger(ref.endLine) &&
    ref.line >= 1 &&
    ref.endLine >= ref.line &&
    lines !== undefined &&
    ref.endLine <= lines
  );
}

function intersects(range: SourceRef, point: SourceRef) {
  return range.file === point.file && range.line <= point.line && point.line <= range.endLine;
}

function identity(ref: SourceRef) {
  return JSON.stringify([ref.file, ref.line, ref.endLine]);
}

export function collectStructures(revision: Revision, scope: ReadonlySet<string>) {
  const constructions: StructureLink[] = [];
  const commands = new Map<string, string>();
  const entries: StructureEntry[] = [];
  const nodes = new Map<string, SliceNode[]>();
  const links: StructureLink[] = [];
  const ports: DataPort[] = [];
  for (const index of Object.values(revision.indexes ?? {})) {
    if (!index || index.failed) continue;
    // Session only attaches a reused index after comparing all its language inputs.
    // Stale evidence retained inside a partial index belongs to an earlier index.
    const at = (ref: SourceRef | undefined): SourceRef | undefined => {
      if (!ref || ref.revision !== index.revision) return;
      const current = { ...ref, revision: revision.id };
      if (validRef(revision, scope, current)) return current;
    };
    const structure = index.structure;
    for (const file of structure.files) {
      if (!scope.has(file.file) || index.issues?.some((issue) => issue.file === file.file)) continue;
      const local: SliceNode[] = [];
      nodes.set(file.file, local);
      if (file.commandDescription) commands.set(file.file, file.commandDescription);
      const moduleSource = {
        file: file.file,
        line: 1,
        endLine: lineCount(revision, file.file) ?? 1,
        revision: revision.id,
      };
      for (const symbol of file.symbols) {
        const source = at(symbol.source);
        if (symbol.kind !== "function" || !source || source.file !== file.file) continue;
        local.push({ id: identity(source) + "\u0000" + symbol.name, name: symbol.name, source });
      }
      local.push({ id: identity(moduleSource) + "\u0000<module>", name: file.file, source: moduleSource });
      for (const request of file.requests ?? []) {
        const source = { file: file.file, line: request.line, endLine: request.endLine, revision: revision.id };
        if (validRef(revision, scope, source)) entries.push({ title: request.title, kind: "http", source });
      }
    }
    for (const entry of structure.entries) {
      const source = at(entry.source);
      if (!entry.pending && source) entries.push({ ...entry, source });
    }
    for (const link of structure.links) {
      if (link.pending || link.unresolved || !(link.kind === "construct" || executableLinks.has(link.kind)))
        continue;
      const source = at(link.source),
        target = at(link.target);
      if (!source || !target) continue;
      const proofs = link.proofs?.flatMap((proof) => {
        const ref = at(proof.ref);
        return ref ? [{ ...proof, ref }] : [];
      });
      // Constructor locations are useful for a module map, but do not
      // establish a call into any particular method or business rule.
      (link.kind === "construct" ? constructions : links).push({ ...link, source, target, proofs });
    }
    for (const port of structure.ports ?? []) {
      if (port.direction !== "write" || port.pending || !port.resource?.trim()) continue;
      const source = at(port.source),
        owner = at(port.owner);
      if (source && (!port.owner || owner) && (!port.definition || at(port.definition)))
        ports.push({ ...port, source, owner });
    }
  }
  return { entries, nodes, links, ports, constructions, commands };
}

export function owner(nodes: ReadonlyMap<string, SliceNode[]>, ref: SourceRef): SliceNode | undefined {
  let selected: SliceNode | undefined;
  for (const node of nodes.get(ref.file) ?? []) {
    if (!intersects(node.source, ref)) continue;
    if (!selected || node.source.endLine - node.source.line < selected.source.endLine - selected.source.line)
      selected = node;
  }
  return selected;
}

function edgeFor(link: StructureLink, nodes: ReadonlyMap<string, SliceNode[]>): SliceEdge | undefined {
  if (!link.target || link.source.revision === undefined || link.target.revision === undefined) return;
  const from = owner(nodes, link.source),
    to = owner(nodes, link.target);
  if (!from || !to || from.id === to.id) return;
  return {
    from: from.id,
    to: to.id,
    source: link.source,
    target: link.target,
    kind: link.kind as SliceEdge["kind"],
    label: link.label,
    conditions: link.conditions?.slice(0, 4),
    proofs: link.proofs
      ?.filter((proof) => proof.ref.revision === link.source.revision)
      .map((proof) => proof.ref)
      .slice(0, 4),
  };
}

function uniqueRefs(refs: readonly SourceRef[]) {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = JSON.stringify([ref.file, ref.line, ref.endLine, ref.revision]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Produces bounded, source-backed entry-to-effect slices from the language indexes.
 * These are candidates for model reading; they never claim runtime behavior.
 */
export function buildProgramSlices(revision: Revision, scopeFiles: readonly string[]): ProgramSlice[] {
  const scope = new Set(scopeFiles);
  const collected = collectStructures(revision, scope);
  const nodeById = new Map([...collected.nodes.values()].flat().map((node) => [node.id, node]));
  const outgoing = new Map<string, SliceEdge[]>();
  const edgeKeys = new Set<string>();
  for (const link of collected.links) {
    const edge = edgeFor(link, collected.nodes);
    if (!edge || !nodeById.has(edge.from) || !nodeById.has(edge.to)) continue;
    const key = JSON.stringify([
      edge.from,
      edge.to,
      edge.source.file,
      edge.source.line,
      edge.target.line,
      edge.kind,
    ]);
    if (edgeKeys.has(key)) continue;
    edgeKeys.add(key);
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  for (const list of outgoing.values())
    list.sort(
      (a, b) =>
        a.source.file.localeCompare(b.source.file) ||
        a.source.line - b.source.line ||
        a.target.file.localeCompare(b.target.file) ||
        a.target.line - b.target.line,
    );

  const writes = new Map<string, DataPort[]>();
  for (const port of collected.ports) {
    const node = owner(collected.nodes, port.owner ?? port.source);
    if (!node) continue;
    const items = writes.get(node.id) ?? [];
    items.push(port);
    writes.set(node.id, items);
  }

  const output: ProgramSlice[] = [];
  const seen = new Set<string>();
  // Visit one entry per file before taking more routes from the same controller.
  const counts = new Map<string, number>();
  const ordered = collected.entries
    .map((entry) => {
      const rank = counts.get(entry.source.file) ?? 0;
      counts.set(entry.source.file, rank + 1);
      return { entry, rank };
    })
    .sort((a, b) => a.rank - b.rank);
  for (const { entry } of ordered) {
    if (output.length >= maxTotalSlices) break;
    const start = owner(collected.nodes, entry.source);
    if (!start) continue;
    const stack: { node: SliceNode; nodes: SliceNode[]; edges: SliceEdge[] }[] = [
      { node: start, nodes: [start], edges: [] },
    ];
    const found: ProgramSlice[] = [];
    let expanded = 0;
    while (stack.length && found.length < maxPathsPerEntry && expanded < maxEdgesPerEntry) {
      const current = stack.shift()!;
      expanded++;
      const onEntryPath = (ref: SourceRef) =>
        current.edges.length > 0 || entry.kind !== "http" || intersects(entry.source, ref);
      const effects = (writes.get(current.node.id) ?? []).filter((port) => onEntryPath(port.source));
      if (effects.length) {
        for (const port of effects) {
          const evidence = uniqueRefs([
            entry.source,
            ...current.nodes.map((node) => node.source),
            ...current.edges.flatMap((edge) => [edge.source, edge.target, ...(edge.proofs ?? [])]),
            port.source,
          ]);
          found.push({
            entry: { title: entry.title, kind: entry.kind, source: entry.source },
            nodes: current.nodes,
            edges: current.edges,
            outcome: {
              kind: "write",
              title: [port.operation, port.resource ?? port.name].filter(Boolean).join(" · "),
              source: port.source,
            },
            evidence,
          });
          if (found.length >= maxPathsPerEntry) break;
        }
        continue;
      }
      const next = (outgoing.get(current.node.id) ?? []).filter(
        (edge) => onEntryPath(edge.source) && !current.nodes.some((node) => node.id === edge.to),
      );
      if (!next.length) {
        const evidence = uniqueRefs([
          entry.source,
          ...current.nodes.map((node) => node.source),
          ...current.edges.flatMap((edge) => [edge.source, edge.target, ...(edge.proofs ?? [])]),
        ]);
        found.push({
          entry: { title: entry.title, kind: entry.kind, source: entry.source },
          nodes: current.nodes,
          edges: current.edges,
          outcome: {
            kind: "terminal",
            title: "静态调用路径终点，业务结果待模型核实",
            source: current.node.source,
          },
          evidence,
        });
        continue;
      }
      if (current.edges.length >= maxDepth) continue;
      for (const edge of next.slice(0, 12)) {
        const target = nodeById.get(edge.to);
        if (target)
          stack.push({ node: target, nodes: [...current.nodes, target], edges: [...current.edges, edge] });
        if (expanded + stack.length >= maxEdgesPerEntry) break;
      }
    }
    for (const slice of found) {
      const key = JSON.stringify([
        identity(slice.entry.source),
        slice.entry.title,
        slice.nodes.map((node) => node.id),
        slice.outcome.kind,
        slice.outcome.source && identity(slice.outcome.source),
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      output.push(slice);
      if (output.length >= maxTotalSlices) break;
    }
  }
  return output;
}

/** Compact graph paths for each model turn, bounded independently of project size. */
export function programContext(slices: readonly ProgramSlice[]) {
  const chosen: unknown[] = [];
  let bytes = 2;
  for (const slice of slices) {
    if (chosen.length >= maxContextSlices) break;
    const item = {
      entry: slice.entry,
      path: slice.nodes.map((node, index) => {
        const edge = index > 0 ? slice.edges[index - 1] : undefined;
        return {
          name: node.name,
          source: node.source,
          ...(edge
            ? {
                via: {
                  kind: edge.kind,
                  label: edge.label,
                  source: edge.source,
                  target: edge.target,
                  conditions: edge.conditions,
                },
              }
            : {}),
        };
      }),
      outcome: slice.outcome,
    };
    const size = Buffer.byteLength(JSON.stringify(item)) + (chosen.length ? 1 : 0);
    if (bytes + size > maxContextBytes) continue;
    chosen.push(item);
    bytes += size;
  }
  return chosen;
}
