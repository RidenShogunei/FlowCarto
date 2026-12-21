import type { Revision } from "./session";
import type { SourceRef } from "./model";
import type { BusinessAddition } from "./businessGrowth";
import { digest, restrictedLine } from "./businessEvidence";
import { owner, type collectStructures } from "./programSlices";
import { classifyProject } from "./projectClassification";

type Index = ReturnType<typeof collectStructures>;
export type ModuleCall = {
  from: number;
  to: number;
  name: string;
  site: SourceRef;
  target: SourceRef;
  construct?: boolean;
};
export type SourceModule = {
  directory: string;
  files: SourceRef[];
  entries: SourceRef[];
  calls: ModuleCall[];
  external?: { site: SourceRef; target: SourceRef }[];
  localOnly: boolean;
};

const leaf = (file: string) => file.split("/").at(-1)!;
const folder = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));
const main = (file: string) => /^(?:__main__|main|index|cli)\./i.test(leaf(file));

// Only use short display strings declared by the program itself. A title
// supplies no evidence for a call, a business rule, or an execution order.
function description(text: string, command?: string) {
  if (command && command.length <= 64 && !restrictedLine(command) && !/[\r\n{}]/.test(command))
    return command.replace(/[。.]+$/, "");
  for (const line of text.split(/\r?\n/, 100)) {
    if (restrictedLine(line)) continue;
    const value = line.match(/\bArgumentParser\s*\(\s*description\s*=\s*["']([^"'{}\\]{2,64})["']/)?.[1];
    if (value && !restrictedLine(value)) return value;
  }
}

/** A package is visible even if it has no call site in the old model map.
 * Group implementation files by resolved calls within a package.
 * Package markers are available for inspection but are not executable steps. */
export function sourceModules(current: Revision, index: Index, candidates: string[], original?: Revision) {
  const result: BusinessAddition[] = [];
  if (candidates.length < 2) return result;
  const classification = classifyProject(current);
  const files = new Set(
    candidates.filter((f) => index.nodes.has(f) && classification.get(f)?.group === "product"),
  );
  const entries = index.entries.filter((e) => files.has(e.source.file)).map((e) => e.source);
  const packages = new Set([...files].filter((f) => main(f) || leaf(f) === "__init__.py").map(folder));
  const roots = new Map<string, string>();
  for (const file of files) {
    let dir = folder(file);
    while (dir && !packages.has(dir)) dir = folder(dir);
    roots.set(file, dir || folder(file));
  }
  const incoming = new Set<string>();
  const neighbours = new Map<string, Set<string>>();
  function connect(from: string, to: string) {
    const adjacent = neighbours.get(from) ?? new Set<string>();
    adjacent.add(to);
    neighbours.set(from, adjacent);
  }
  const dependencies = [...index.links, ...index.constructions];
  const calls = dependencies.filter((link) => {
    if (link.flow?.uncertain || !link.target) return false;
    const a = link.source.file,
      b = link.target.file;
    if (a === b || !files.has(b)) return false;
    if (!files.has(a) || roots.get(a) !== roots.get(b)) {
      if (classification.get(a)?.group === "product") incoming.add(b);
      return false;
    }
    connect(a, b);
    connect(b, a);
    return true;
  });
  // A package may dispatch commands dynamically. Keep its declared source
  // files together, but never turn directory membership into a call edge.
  const declared = new Map<string, string[]>();
  for (const file of files) {
    const dir = roots.get(file)!;
    if (!dir || !files.has(dir + "/__init__.py") || leaf(file) === "__init__.py") continue;
    if (!index.nodes.get(file)?.some((n) => n.name !== file) && !entries.some((e) => e.file === file)) continue;
    const list = declared.get(dir) ?? [];
    list.push(file);
    declared.set(dir, list);
  }
  for (const group of declared.values())
    if (group.length >= 3) {
      for (const f of group.slice(1)) {
        connect(group[0], f);
        connect(f, group[0]);
      }
    }
  const byFile = new Map<string, typeof calls>();
  for (const call of calls) {
    const list = byFile.get(call.source.file) ?? [];
    list.push(call);
    byFile.set(call.source.file, list);
  }
  const visited = new Set<string>();
  const removed =
    original &&
    new Set(
      Object.keys(original.files)
        .filter((f) => !Object.hasOwn(current.files, f))
        .map((f) => original.files[f]),
    );
  for (const first of [...neighbours.keys()].sort()) {
    if (visited.has(first)) continue;
    const members = new Set([first]);
    for (const f of members) {
      visited.add(f);
      for (const other of neighbours.get(f) ?? []) members.add(other);
    }
    if (removed && [...members].every((f) => removed.has(current.files[f]))) continue;
    const directory = roots.get(first)!;
    const starts = entries.filter((e) => members.has(e.file));
    const entryFiles = new Set(starts.map((e) => e.file));
    const sorted = [...members].sort(
      (a, b) =>
        Number(entryFiles.has(b)) - Number(entryFiles.has(a)) ||
        Number(main(b)) - Number(main(a)) ||
        a.localeCompare(b),
    );
    const positions = new Map(sorted.map((file, i) => [file, i]));
    const edges: ModuleCall[] = [];
    for (const link of sorted.flatMap((file) => byFile.get(file) ?? [])) {
      const site = link.source,
        target = link.target!;
      const from = positions.get(site.file),
        to = positions.get(target.file);
      if (from === undefined || to === undefined) continue;
      const name = link.kind === "construct" ? "创建 " + link.label : owner(index.nodes, target)?.name;
      edges.push({
        from,
        to,
        site,
        target,
        name: name && name !== target.file && !restrictedLine(name) ? name : "调用",
        construct: link.kind === "construct" || undefined,
      });
    }
    const steps = sorted.map((file, i) => {
      const entry = starts.find((e) => e.file === file);
      const symbols = (index.nodes.get(file) ?? []).filter((n) => n.name !== file && !restrictedLine(n.name));
      const at = entry ??
        edges.find((e) => e.to === i)?.target ??
        edges.find((e) => e.from === i)?.site ??
        symbols[0]?.source ?? { file, line: 1, endLine: 1, revision: current.id };
      const refs = [at, ...symbols.map((n) => n.source)].filter(
        (r, k, all) => all.findIndex((p) => p.line === r.line) === k,
      );
      const summary = entry && description(current.files[file], index.commands.get(file));
      const classes = edges.filter((e) => e.to === i && e.construct).map((e) => e.name.replace(/^创建 /, ""));
      const names = [
        ...new Set([...classes, ...symbols.map((n) => n.name).filter((n) => !n.startsWith("_"))]),
      ].slice(0, 4);
      const detail = summary ?? (entry ? "运行入口 · " : "") + (names.join("、") || "查看源码依据");
      return { title: file.slice(directory ? directory.length + 1 : 0), detail, refs: refs.slice(0, 8) };
    });
    const file = sorted[0],
      entry = steps[0].refs[0];
    const refs = steps.map((s) => s.refs[0]);
    const marker = directory + "/__init__.py";
    if (
      directory &&
      files.has(marker) &&
      !members.has(marker) &&
      !neighbours.has(marker) &&
      (sorted.some((f) => main(f)) || (declared.get(directory)?.length ?? 0) >= 3)
    )
      refs.push({ file: marker, line: 1, endLine: 1, revision: current.id });
    const name = leaf(directory) || leaf(file).replace(/\.\w+$/, "");
    const heading = /^[a-z]{2,4}$/.test(name) ? name.toUpperCase() : name;
    const cli = entryFiles.has(file) && description(current.files[file], index.commands.get(file));
    const title = cli
      ? cli.toLowerCase().includes(name.toLowerCase())
        ? cli
        : heading + " · " + cli
      : heading + " 模块";
    const independent =
      !!starts.length && !sorted.some((f) => incoming.has(f)) && !current.inventory?.byteLimitReached;
    const created = edges.filter((e) => e.construct).length;
    const summary =
      refs.length +
      " 个文件 · " +
      starts.length +
      " 个入口 · " +
      (edges.length - created) +
      " 处跨文件调用" +
      (created ? " · " + created + " 处实例化" : "");
    result.push({
      id: "addition-" + digest("module/" + file).slice(0, 16),
      file,
      entry,
      independent,
      evaluation: false,
      title,
      summary,
      links: [],
      steps,
      module: { directory, entries: starts, files: refs, calls: edges, localOnly: !original },
    });
  }
  if (!original) {
    const groups = new Map(result.flatMap((m) => m.module!.files.map((r) => [r.file, m.module!] as const)));
    for (const link of dependencies) {
      if (!link.target || link.flow?.uncertain) continue;
      const source = groups.get(link.source.file),
        target = groups.get(link.target.file);
      if (!source || !target || source === target) continue;
      (source.external ??= []).push({ site: link.source, target: link.target });
    }
  }
  return result;
}
