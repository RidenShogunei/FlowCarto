import type { StructureLink } from "./architecture";
export type Dependency = {
  from: string;
  to: string;
  line: number;
  target: number;
  column?: number;
  targetColumn?: number;
};
export function directCall({ kind }: StructureLink) {
  return kind === "call" || kind === "http" || kind === "render";
}
export function dependencyProofs(links: StructureLink[]) {
  const proofs = new Map<string, Dependency>();
  for (const link of links) {
    const { source, target } = link;
    if (!target || source.file === target.file || !directCall(link) || link.unresolved || link.pending) continue;
    const key = JSON.stringify([source.file, source.line, source.column, target.file, target.line, target.column]);
    if (!proofs.has(key))
      proofs.set(key, {
        from: source.file,
        to: target.file,
        line: source.line,
        target: target.line,
        ...(source.column == null ? {} : { column: source.column }),
        ...(target.column == null ? {} : { targetColumn: target.column }),
      });
  }
  return [...proofs.values()];
}
