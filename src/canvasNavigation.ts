import type { CanvasFile } from "./canvasProtocol";

// Only the navigation index crosses between the paired webviews.
export type CanvasOutline = {
  project: string;
  revision: number;
  mapRevision?: number;
  partial?: boolean;
  modules: { id: string; title: string; summary: string; files: number }[];
  files: Pick<CanvasFile, "path" | "symbols" | "change">[];
};
export type CanvasDestination =
  | { kind: "overview" | "source" }
  | { kind: "module"; id: string }
  | { kind: "file"; file: string; line: number };

export function validDestination(outline: CanvasOutline, target: CanvasDestination) {
  if (target?.kind === "overview" || target?.kind === "source") return true;
  if (target?.kind === "module") return outline.modules.some((m) => m.id === target.id);
  return (
    target?.kind === "file" &&
    outline.files.some(
      (f) => f.path === target.file && (target.line === 1 || f.symbols.some((s) => s.line === target.line)),
    )
  );
}
