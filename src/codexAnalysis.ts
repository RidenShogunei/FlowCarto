import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { SourceStructure } from "./architecture";
import type { ProjectGraph } from "./model";
import { scriptStructure } from "./scriptStructure";
import { isProjectMetadata, isScript, pythonSources, scanSources } from "./workspaceSources";
import { httpArchitecture } from "./httpArchitecture";

export type PythonSyntax = { version: number[]; trees: Record<string, unknown> };
export type PythonResult = {
  pythonStructure: SourceStructure;
  project: ProjectGraph;
  issues: { file: string; line: number }[];
};
export function parsePython(files: Record<string, string>, syntax?: Partial<PythonSyntax>) {
  const data = execFileSync(
    process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", join(__dirname, "analyzer", "analyze.py")],
    {
      cwd: __dirname,
      windowsHide: true,
      stdio: "pipe",
      input: JSON.stringify({ files, architectureOnly: true, syntax }),
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  return JSON.parse(data) as PythonResult & { parsed?: string[]; syntax?: PythonSyntax };
}

export type Snapshot = Awaited<ReturnType<typeof scanSources>>;
export function analyzeSnapshot(snapshot: Snapshot, scriptIndex = scriptStructure, pythonIndexFor = parsePython) {
  const all = Object.entries(snapshot.files);
  const script = scriptIndex(
    Object.fromEntries(all.filter(([f]) => isScript(f))),
    Object.fromEntries(all.filter(([f]) => isProjectMetadata(f))),
  );
  const graph: SourceStructure = { ...script };
  let pythonIndex: SourceStructure | undefined;
  const issues = script.issues.map(({ file, line }) => ({ file, line }));
  const python = pythonSources(snapshot.files);
  const warnings: string[] = snapshot.notice ? [snapshot.notice] : [];
  if (Object.keys(python).length) {
    try {
      const py = pythonIndexFor(python);
      pythonIndex = py.pythonStructure;
      graph.files = graph.files.concat(py.pythonStructure.files);
      graph.entries = graph.entries.concat(py.pythonStructure.entries);
      graph.links = graph.links.concat(
        py.pythonStructure.links,
        httpArchitecture(script.rewrites ?? [], snapshot.files, py.project),
      );
      issues.push(...py.issues.map(({ file, line }) => ({ file, line })));
    } catch {
      warnings.push("Python analysis unavailable. Check Python 3.11+ and the bundled analyzer.");
    }
  }
  const known = new Set(graph.files.map((item) => item.file));
  const calls = graph.links.filter((e) => ["call", "render", "construct", "http"].includes(e.kind));
  const resolved = calls.filter(
    (e) => e.target && !e.unresolved && !e.pending && known.has(e.source.file) && known.has(e.target.file),
  );
  return { graph, script, pythonIndex, known, warnings, issues, calls, resolved };
}
