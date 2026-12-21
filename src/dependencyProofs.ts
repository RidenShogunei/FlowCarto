import type { StructureLink } from "./architecture";
export type Dependency = { from: string; to: string; line: number; target: number };
export function directCall({ kind }: StructureLink) {
  return kind === "call" || kind === "http" || kind === "render";
}
export function dependencyProofs(links: StructureLink[]) {
  const proofs = new Map<string, Dependency>();
  for (const link of links) {
    const { source, target } = link;
    if (!target || source.file === target.file || !directCall(link)) continue;
    const key = source.file + "\0" + target.file;
    if (!proofs.has(key))
      proofs.set(key, { from: source.file, to: target.file, line: source.line, target: target.line });
  }
  return [...proofs.values()];
}
