import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { StructureLink } from "./architecture";
import { isScript, scanSources } from "./workspaceSources";
import { gitEnvironment, projectPathExcluded } from "./projectSnapshot";
import { analyzeSnapshot } from "./codexAnalysis";

function modifiedFiles(root: string) {
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.fsmonitor=false", ...args, "--", "."], {
      cwd: root,
      env: gitEnvironment(),
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      stdio: "pipe",
    })
      .split("\0")
      .filter(Boolean);
  const diff = ["diff", "--relative", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z"];
  const paths = [
    ...git(...diff),
    ...git(...diff, "--cached"),
    ...git("ls-files", "--others", "--exclude-standard", "-z"),
  ];
  return [
    ...new Set(paths.filter((file) => !projectPathExcluded(file) && (isScript(file) || file.endsWith(".py")))),
  ].sort();
}

function callers(links: StructureLink[], seeds: string[]) {
  const byTarget = new Map<string, StructureLink[]>();
  for (const edge of links) {
    const key = edge.target!.file;
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key)!.push(edge);
  }
  const selected: StructureLink[] = [];
  const files = new Set(seeds);
  for (const file of files) {
    for (const edge of byTarget.get(file) ?? []) {
      selected.push(edge);
      files.add(edge.source.file);
    }
  }
  return { files, selected };
}

async function inspect(args: string[]) {
  const [folder, mode, file] = args;
  if (
    !folder ||
    folder.startsWith("--") ||
    !(
      args.length === 1 ||
      (args.length === 2 && mode === "--changed") ||
      (args.length === 3 && mode === "--focus" && file)
    )
  )
    throw Error("Usage: node inspect.cjs <root> [--focus relative/file | --changed]");
  const root = resolve(folder);
  const focus = file?.replaceAll("\\", "/").replace(/^\.\//, "");
  const seeds = mode === "--changed" ? modifiedFiles(root) : focus ? [focus] : undefined;
  const snapshot = await scanSources(root, true);
  const { graph, known, warnings, issues, calls, resolved } = analyzeSnapshot(snapshot);
  const missing = seeds?.filter((f) => !known.has(f)) ?? [];
  if (focus && missing.length) throw Error("Focus file is absent, excluded or not indexed.");
  if (missing.length)
    warnings.push("Some changed files are missing from this snapshot. Inspect prior revisions separately.");
  const { files, selected } = seeds
    ? callers(
        resolved,
        seeds.filter((f) => known.has(f)),
      )
    : { files: known, selected: resolved };
  const entries = graph.entries.filter((e) => files.has(e.source.file));
  const limit = 150;
  return {
    mode: mode?.slice(2) ?? "overview",
    seeds: seeds?.slice(0, limit),
    missing: missing.slice(0, limit),
    warnings,
    issues: issues.slice(0, limit),
    unavailable: snapshot.unavailable.slice(0, limit),
    indexedFiles: known.size,
    unresolvedCallsInProject: calls.length - resolved.length,
    matchingFiles: files.size,
    matchingCalls: selected.length,
    truncated: [
      seeds?.length ?? 0,
      files.size,
      selected.length,
      entries.length,
      issues.length,
      snapshot.unavailable.length,
    ].some((n) => n > limit),
    files: [...files].slice(0, limit),
    entries: entries.slice(0, limit).map((e) => e.source),
    calls: selected
      .slice(0, limit)
      .map(({ source, target, kind, label }) => ({ source, target, kind, label: label.slice(0, 100) })),
  };
}

inspect(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.error(
      error.status != null ? "Git diff unavailable. Run inside a Git working tree or use --focus." : error.message,
    );
    process.exitCode = 1;
  });
