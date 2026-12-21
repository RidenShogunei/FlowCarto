import type { ArchitectureView, StructureLink } from "./architecture";
import { pathScopeEmpty, scopeMembership } from "./analysisScope";
import type { ModelScopeSelection } from "./model";

/** The snapshot already knows the file names while a language worker may
 * still be serving symbols from the previous save. Never mix the two. */
export function liveSources(data: ArchitectureView, { scope, paths }: ModelScopeSelection) {
  const auxiliary = new Set(data.auxiliary);
  const selected = pathScopeEmpty(paths)
    ? (file: string) => scope === "all" || !auxiliary.has(file)
    : scopeMembership(paths, scope, (file) => !auxiliary.has(file));
  const changes = new Map((data.round?.changes ?? data.changes).map((c) => [c.file, c.kind]));
  const recent = new Set(data.changes.map((c) => c.file));
  const calls = new Map<string, StructureLink[]>();
  const errors = new Set(data.issues.map((issue) => issue.file));
  const available = (file: string) => !data.pending && !errors.has("") && !errors.has(file);
  const current = new Set(data.files.map((f) => f.file));
  let count = 0;
  for (const link of data.links) {
    if (
      link.kind !== "call" ||
      link.pending ||
      link.unresolved ||
      link.flow?.uncertain ||
      !link.target ||
      !current.has(link.target.file) ||
      !current.has(link.source.file) ||
      !available(link.source.file) ||
      !available(link.target.file)
    )
      continue;
    const group = calls.get(link.source.file) ?? [];
    group.push(link);
    calls.set(link.source.file, group);
    count++;
  }
  const rows = data.files
    .map(({ file, symbols }) => {
      const kind = changes.get(file);
      const included = selected(file);
      return {
        file,
        kind,
        included,
        available: available(file),
        symbols: available(file) ? symbols : [],
        calls: calls.get(file) ?? [],
        rank: (recent.has(file) ? 4 : 0) + (kind === "added" ? 2 : kind ? 1 : 0) + (included ? 8 : 0),
      };
    })
    .sort((a, b) => b.rank - a.rank || a.file.localeCompare(b.file));
  return {
    rows,
    count,
    included: rows.filter((r) => r.included).length,
    added: rows.filter((r) => r.kind === "added").length,
  };
}
