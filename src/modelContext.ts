import type { EvidenceExcerpt, ModelContext, SourceRef } from "./model";
import type { Revision } from "./session";
import { isScript } from "./workspaceSources";

const linesPerExcerpt = 20;
const maximumBytes = 24 * 1024;
type ModelEntry = NonNullable<ModelContext["entries"]>[number];
type AnchorMap = Map<string, number[]>;

function sourceFile(file: string) {
  return file.endsWith(".py") || isScript(file);
}

function addAnchor(anchors: AnchorMap, ref: SourceRef) {
  const lines = anchors.get(ref.file);
  if (lines) lines.push(ref.line);
  else anchors.set(ref.file, [ref.line]);
}

function* chunks(file: string, text: string, priority: number[]): Generator<Omit<EvidenceExcerpt, "id">> {
  const lines = text.split(/\r?\n/);
  const offsets = new Set(
    priority.map((line) => Math.floor((Math.max(1, line) - 1) / linesPerExcerpt) * linesPerExcerpt),
  );
  for (let offset = 0; offset < lines.length; offset += linesPerExcerpt) offsets.add(offset);
  for (const offset of offsets) {
    const part = lines.slice(offset, offset + linesPerExcerpt);
    while (part.length && !part.at(-1)?.trim()) part.pop();
    if (!part.length) continue;
    const excerpt = part.map((line) => (line.length > 320 ? line.slice(0, 319) + "…" : line)).join("\n");
    yield { file, line: offset + 1, endLine: offset + part.length, text: excerpt };
  }
}

function collectExcerpts(context: ModelContext, cursors: Generator<Omit<EvidenceExcerpt, "id">>[]) {
  let bytes = Buffer.byteLength(JSON.stringify(context));
  while (cursors.length && context.excerpts.length < 48 && bytes < maximumBytes - 100) {
    const more: typeof cursors = [];
    for (const cursor of cursors) {
      const next = cursor.next();
      if (next.done) continue;
      const excerpt = { id: "E" + (context.excerpts.length + 1), ...next.value };
      const added = Buffer.byteLength(JSON.stringify(excerpt)) + (context.excerpts.length ? 1 : 0);
      if (bytes + added <= maximumBytes) {
        context.excerpts.push(excerpt);
        bytes += added;
        if (context.excerpts.length === 48) break;
      }
      more.push(cursor);
    }
    cursors = more;
  }
  return context;
}

export function modelContextInputs(revision: Revision) {
  return [revision.indexes?.python, revision.indexes?.script, revision.analysis?.project] as const;
}

function snapshotSource(revision: Revision, ref: SourceRef) {
  return (
    sourceFile(ref.file) &&
    Object.hasOwn(revision.files, ref.file) &&
    !revision.inventory?.unavailable.includes(ref.file)
  );
}

export function validModelFocus(revision: Revision, ref: SourceRef) {
  if (
    !ref ||
    typeof ref.file !== "string" ||
    !snapshotSource(revision, ref) ||
    (ref.revision !== undefined && ref.revision !== revision.id) ||
    !Number.isSafeInteger(ref.line) ||
    !Number.isSafeInteger(ref.endLine) ||
    ref.line < 1 ||
    ref.endLine < ref.line
  )
    return false;
  return ref.endLine <= revision.files[ref.file].split(/\r?\n/).length;
}

function collectEntries(revision: Revision, focus: SourceRef | undefined, allowed: (file: string) => boolean) {
  const context: ModelContext & { entries: ModelEntry[] } = {
    revision: revision.id,
    entries: [],
    routes: [],
    excerpts: [],
  };
  const anchors: AnchorMap = new Map();
  const seen = new Set<string>();
  let metadataBytes = 0;
  function include(entry: ModelEntry) {
    if (!snapshotSource(revision, entry.source) || !allowed(entry.source.file)) return;
    const source = { ...entry.source, revision: revision.id };
    const key = JSON.stringify([entry.kind, entry.title, source.file, source.line]);
    if (seen.has(key)) return;
    seen.add(key);
    addAnchor(anchors, source);
    const item = { ...entry, source };
    const route =
      item.method && item.path ? { method: item.method, path: item.path, file: source.file } : undefined;
    const bytes =
      Buffer.byteLength(JSON.stringify(item)) + (route ? Buffer.byteLength(JSON.stringify(route)) + 2 : 1);
    if (context.entries.length >= 24 || metadataBytes + bytes > 3072) return;
    metadataBytes += bytes;
    context.entries.push(item);
    if (route) context.routes.push(route);
  }
  if (focus) {
    include({ kind: "function", title: "选中的源码", source: focus });
  }
  const [python, script, business] = modelContextInputs(revision);
  for (const index of [python, script]) {
    if (!index) continue;
    for (const entry of index.structure.entries) {
      if (entry.pending || (entry.source.revision !== undefined && entry.source.revision !== index.revision))
        continue;
      include({ kind: entry.kind, title: entry.title, source: entry.source });
    }
  }
  for (const node of (business ?? python?.project)?.nodes ?? []) {
    if (node.kind !== "route") continue;
    const route = /^(\S+) (\/\S*)$/.exec(node.title);
    if (!route) continue;
    include({ kind: "http", title: node.title, source: node.source, method: route[1], path: route[2] });
  }
  const related: AnchorMap = new Map();
  for (const index of [python, script]) {
    for (const link of index?.structure.links ?? []) {
      if (link.pending || !link.target || !["call", "render", "import"].includes(link.kind)) continue;
      if (anchors.has(link.source.file) && allowed(link.target.file)) addAnchor(related, link.target);
    }
  }
  return { context, anchors, related };
}

/** Builds the single-request context; `allowed` keeps every excerpt and entry inside an explicit scope. */
export function buildModelContext(
  revision: Revision,
  focus?: SourceRef,
  allowed: (file: string) => boolean = () => true,
): ModelContext {
  const selected = focus && validModelFocus(revision, focus) && allowed(focus.file) ? focus : undefined;
  const { context, anchors, related } = collectEntries(revision, selected, allowed);
  const changed = new Map(revision.changes.map((change) => [change.file, change]));
  const rank = (file: string) => {
    if (file === selected?.file) return 0;
    if (changed.has(file)) return 1;
    if (anchors.has(file)) return 2;
    return related.has(file) ? 3 : 4;
  };
  const cursors = Object.keys(revision.files)
    .filter((file) => sourceFile(file) && allowed(file))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((file) =>
      chunks(file, revision.files[file], [
        ...(file === selected?.file ? [selected.line] : []),
        ...(changed.get(file)?.ranges.map((range) => range.newStart) ?? []),
        ...(anchors.get(file) ?? []),
        ...(related.get(file) ?? []),
      ]),
    );
  // Take one excerpt per file each round to cover other modules after the priority files.
  return collectExcerpts(context, cursors);
}
