import { moduleFor, type RelationChange, type SourceStructure, type StructureLink } from "./architecture.ts";

interface RelationGroup {
  id: string;
  from: string;
  to: string;
  links: StructureLink[];
}

function groupRelations({ files, links }: SourceStructure, projectFile: (file: string) => string) {
  const indexed = new Set(files.map((file) => file.file));
  const groups = new Map<string, RelationGroup>();
  for (const link of links) {
    const target = link.target?.file;
    if (!target || link.unresolved || !indexed.has(target) || !indexed.has(link.source.file)) continue;
    const from = projectFile(link.source.file);
    const to = projectFile(target);
    if (from === to) continue;
    const id = JSON.stringify([from, to]);
    const group = groups.get(id);
    if (group) group.links.push(link);
    else groups.set(id, { id, from, to, links: [link] });
  }
  return groups;
}

function semanticKey(link: StructureLink) {
  return JSON.stringify([
    link.kind,
    link.source.file,
    link.target?.file,
    link.label,
    link.conditions,
    link.details,
  ]);
}

function leftover(first: StructureLink[], second: StructureLink[]) {
  const count = new Map<string, number>();
  for (const link of second) {
    const key = semanticKey(link);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  return first.filter((link) => {
    const key = semanticKey(link);
    const amount = count.get(key) ?? 0;
    if (amount) count.set(key, amount - 1);
    return !amount;
  });
}

export function relationChanges(before: SourceStructure, after: SourceStructure) {
  function compare(projectFile: (file: string) => string): RelationChange[] {
    const old = groupRelations(before, projectFile);
    const current = groupRelations(after, projectFile);
    const changes: RelationChange[] = [];
    for (const { id, from, to, links } of current.values()) {
      const original = old.get(id)?.links;
      if (!original) changes.push({ id, from, to, status: "added", previous: [] });
      else {
        const previous = leftover(original, links);
        if (previous.length || leftover(links, original).length)
          changes.push({ id, from, to, status: "edited", previous });
      }
    }
    for (const { id, from, to, links } of old.values()) {
      if (!current.has(id)) changes.push({ id, from, to, status: "removed", previous: links });
    }
    return changes;
  }
  return { modules: compare(moduleFor), files: compare((file) => file) };
}
