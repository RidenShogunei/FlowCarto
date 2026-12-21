import type { ArchitectureView } from "./architecture";
import type { ModelScopeSelection, SourceRef } from "./model";
import type { Revision } from "./session";
import { scopeMember } from "./agentSources";
import { pathScopeEmpty } from "./analysisScope";
import { classifyProject } from "./projectClassification";
import type { LogicAction, LogicLayer } from "./projectLogic";

export type LogicEvidence = SourceRef & { text: string };
export interface LogicPacket {
  evidence: LogicEvidence[];
  focus?: Pick<LogicAction, "title" | "role" | "input" | "rule" | "output">;
  prior?: LogicLayer;
  hints?: string[];
}
const byteLimit = 23000;
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const documentation = /(^|\/)(readme(?:\.\w+)?|package\.json|pyproject\.toml|cargo\.toml|go\.mod)$/i;

export function logicFiles(rev: Revision, data: ArchitectureView, selection: ModelScopeSelection) {
  const allowed = scopeMember(rev, selection.scope, selection.paths),
    classes = classifyProject(rev);
  const source = new Set(data.files.map((f) => f.file));
  const aux = new Set(data.auxiliary);
  const limited = selection.scope === "product" && pathScopeEmpty(selection.paths);
  return Object.keys(rev.files)
    .filter(
      (f) =>
        (source.has(f) || documentation.test(f)) &&
        allowed(f) &&
        (!limited || (classes.get(f)?.group === "product" && !aux.has(f))) &&
        rev.files[f].trim(),
    )
    .sort();
}

function excerpt(
  rev: Revision,
  file: string,
  lines: string[],
  start: number,
  last: number,
  cap: number,
): LogicEvidence {
  const text = lines
    .slice(start, last + 1)
    .map((s) => (s.length > cap ? s.slice(0, cap) + "…" : s))
    .join("\n")
    .trim();
  return { revision: rev.id, file, line: start + 1, endLine: last + 1, text };
}
/** For a zoom, follow the actual citations and their incoming and outgoing code. */
export function detailPacket(rev: Revision, data: ArchitectureView, files: string[], node: LogicAction) {
  const allowed = new Set(files),
    rows: LogicEvidence[] = [];
  const { evidence, title, role, input, rule, output } = node;
  const focus = { title, role, input, rule, output };
  const source = new Map<string, string[]>();
  const add = (ref: SourceRef, span: number) => {
    if (!allowed.has(ref.file) || (ref.revision != null && ref.revision !== rev.id)) return;
    const lines = source.get(ref.file) ?? rev.files[ref.file].split(/\r?\n/);
    source.set(ref.file, lines);
    if (
      ref.line < 1 ||
      ref.line > lines.length ||
      rows.some((e) => e.file === ref.file && e.line <= ref.line && e.endLine >= ref.line)
    )
      return;
    const start = Math.max(0, ref.line - 4),
      end = Math.min(lines.length - 1, ref.line + span);
    for (let i = start; i <= end; i += 6) {
      const row = excerpt(rev, ref.file, lines, i, Math.min(end, i + 5), 200);
      if (row.text && size(rows) + size(row) <= byteLimit) rows.push(row);
    }
  };
  for (const r of evidence) add(r, 8);
  const near = (r: SourceRef) =>
    evidence.some((e) => e.file === r.file && e.line - 5 <= r.line && r.line <= e.endLine + 30);
  for (const link of data.links) {
    if (!link.target || link.pending || link.unresolved || !["call", "http", "render"].includes(link.kind))
      continue;
    if (near(link.source)) {
      add(link.source, 4);
      add(link.target, 7);
    }
    if (near(link.target)) add(link.source, 6);
  }
  for (const r of evidence) add({ ...r, line: r.endLine + 10 }, 12);
  return { focus, evidence: rows };
}

export function packetText(packet: LogicPacket) {
  const { focus, prior, hints } = packet;
  const refs = (items: SourceRef[]) =>
    items.flatMap((r) => {
      const pos = packet.evidence.findIndex((e) => e.file === r.file && e.line === r.line);
      return pos < 0 ? [] : [pos + 1];
    });
  const outline = prior && {
    nodes: prior.nodes.map(({ title, role, rule, evidence }) => ({
      title,
      role,
      rule: rule.slice(0, 150),
      refs: refs(evidence),
    })),
    edges: prior.edges.map(({ from, to, kind, label, evidence }) => ({
      from: prior.nodes[from].title,
      to: prior.nodes[to].title,
      kind,
      label,
      refs: refs(evidence),
    })),
  };
  return JSON.stringify({
    focus,
    prior: outline,
    hints,
    evidence: packet.evidence.map((e, i) => [i + 1, e.file, e.line, e.text]),
  });
}
