import type { ArchitectureView } from "./architecture";
import type { SourceRef } from "./model";
import type { LogicAction, LogicAtlas, LogicLayer, LogicWire } from "./projectLogic";
import type { Revision } from "./session";

export interface CodePart {
  start: number;
  end: number;
  title: string;
  children: CodePart[];
  definition?: boolean;
}
type Parser = (file: string, text: string) => CodePart[];
let script: Parser | undefined;
export function useScriptBlocks(parse: Parser) {
  script = parse;
}

const contains = (a: SourceRef, b: SourceRef) => a.file === b.file && a.line <= b.line && a.endLine >= b.endLine;
const exact = (a: SourceRef, b: SourceRef) => contains(a, b) && contains(b, a);
const first = (n: LogicAction) => n.evidence[0];
export const sourceKey = (r: SourceRef) => JSON.stringify([r.file, r.line, r.endLine]);
const signature = (n: LogicAction) => n.evidence.map(sourceKey).sort().join(";");
export const identity = (n: LogicAction) =>
  JSON.stringify([n.id ?? n.title, signature(n), n.target && sourceKey(n.target)]);
type Resolved = { patch: Partial<LogicAction>; child?: LogicLayer };

function python(lines: string[]): CodePart[] {
  const root: CodePart = { title: "", start: 0, end: lines.length, children: [] };
  const stack = [{ indent: -1, part: root }];
  lines.forEach((line, i) => {
    const title = line.trim();
    if (!title || title.startsWith("#")) return;
    const indent = line.search(/\S/);
    while (stack.at(-1)!.indent >= indent) stack.pop();
    const part: CodePart = {
      start: i + 1,
      end: i + 1,
      title: title.slice(0, 96),
      children: [],
      definition: /^(?:async\s+)?(?:def|class)\s+/.test(title),
    };
    for (const frame of stack) frame.part.end = i + 1;
    stack.at(-1)!.part.children.push(part);
    if (/:\s*(?:#.*)?$/.test(title)) stack.push({ indent, part });
  });
  return root.children;
}

function group(parts: CodePart[]): CodePart[] {
  if (parts.length <= 9) return parts;
  const width = Math.ceil(parts.length / 7),
    out: CodePart[] = [];
  for (let i = 0; i < parts.length; i += width) {
    const slice = parts.slice(i, i + width),
      head = slice[0],
      last = slice.at(-1)!;
    if (slice.length === 1) out.push(head);
    else out.push({ start: head.start, end: last.end, title: head.title.slice(0, 40) + " …", children: slice });
  }
  return out;
}
function inside(parts: CodePart[], ref: SourceRef, entry: boolean): CodePart[] {
  for (const part of parts) {
    if (part.start > ref.line || part.end < ref.endLine) continue;
    if (part.start === ref.line && (part.end === ref.endLine || (entry && part.definition))) return part.children;
    if (part.children.length) return inside(part.children, ref, entry);
    return [];
  }
  return parts.filter((p) => ref.line <= p.start && p.end <= ref.endLine);
}

function stepsFor(file: string, atlas: LogicAtlas, selected?: string): LogicLayer | undefined {
  const groups: LogicAction[] = [];
  const nodes: LogicAction[] = [],
    edges: LogicWire[] = [];
  for (const route of atlas.routes ?? []) {
    if (selected ? route.id !== selected : atlas.overview && route.category !== "core") continue;
    const layer = atlas.layers[route.path],
      local = new Map<number, number>();
    layer.nodes.forEach((step, i) => {
      const evidence = step.evidence.filter((r) => r.file === file);
      if (!evidence.length) return;
      const id = JSON.stringify([route.id, step.id ?? step.title]);
      local.set(i, nodes.length);
      nodes.push({ ...step, evidence, id, scenes: [route.id], role: route.title, output: route.title });
    });
    if (local.size) {
      const members = Array.from(local.values(), (index) => nodes[index]);
      groups.push({
        ...members[0],
        id: "flow:" + route.id,
        title: route.title,
        part: "flow",
        count: local.size,
        rule: route.output ?? route.trigger ?? members[0].rule,
        icon: "branch",
        output: local.size + " 个步骤 · " + file.split("/").at(-1),
        evidence: members.flatMap((m) => m.evidence),
      });
    }
    for (const edge of layer.edges) {
      const from = local.get(edge.from),
        to = local.get(edge.to);
      if (from != null && to != null) edges.push({ ...edge, from, to });
    }
  }
  if (groups.length > 1) return { title: file.split("/").at(-1)!, nodes: groups, edges: [] };
  if (nodes.length && nodes.length <= 16) return { title: file.split("/").at(-1)!, nodes, edges };
}

// Detail is computed from the immutable source snapshot. Local statements must
// narrow the range. Only an indexed, resolved call can enter another definition.
export class SourceDrill {
  private parsed = new Map<string, { parts: CodePart[]; lines: string[] }>();
  constructor(private revision: Revision) {}
  private read(file: string) {
    const known = this.parsed.get(file);
    if (known) return known;
    const text = this.revision.files[file],
      lines = text.split(/\r?\n/);
    const parts = file.endsWith(".py") ? python(lines) : (script?.(file, text) ?? []);
    if (this.parsed.size >= 12) this.parsed.delete(this.parsed.keys().next().value!);
    this.parsed.set(file, { parts, lines });
    return { parts, lines };
  }
  open(
    node: LogicAction,
    ancestors: LogicAction[],
    atlas: LogicAtlas,
    data: ArchitectureView,
    allowed: Set<string>,
  ): Resolved {
    const rev = this.revision.id;
    const valid = (r: SourceRef) =>
      allowed.has(r.file) &&
      (r.revision == null || r.revision === rev) &&
      Number.isSafeInteger(r.line) &&
      Number.isSafeInteger(r.endLine) &&
      r.line >= 1 &&
      r.endLine >= r.line &&
      r.endLine <= this.read(r.file).lines.length;
    const refs = node.evidence.filter(valid);
    const code = refs.slice(0, 10).map((ref) => {
      const lines = this.read(ref.file).lines.slice(ref.line - 1, Math.min(ref.line + 8, ref.endLine));
      return {
        ref,
        lines: lines.map((s) => (s.length > 300 ? s.slice(0, 300) + "…" : s)),
        clipped: ref.endLine - ref.line + 1 > lines.length || lines.some((s) => s.length > 300),
      };
    });
    const stop = (returnTo?: number): Resolved => ({ patch: { terminal: true, code, returnTo } });
    if (!refs.length) return stop();
    const cycle = ancestors.findIndex(
      (a) => a.part !== "module" && a.part !== "file" && a.part !== "flow" && signature(a) === signature(node),
    );
    if (cycle >= 0) return stop(cycle);
    if (node.part === "file" || node.part === "flow") {
      const steps = stepsFor(refs[0].file, atlas, node.part === "flow" ? node.scenes?.[0] : undefined);
      if (steps) return { patch: {}, child: steps };
    }
    const singleFile = new Set(refs.map((r) => r.file)).size === 1;
    const focus = node.target && valid(node.target) ? node.target : refs[0];
    const { parts, lines } = this.read(focus.file);
    const fileNode = node.part === "file";
    const range: SourceRef = { ...focus, revision: rev };
    if (fileNode) {
      range.line = 1;
      range.endLine = lines.length;
    } else if (!node.target && singleFile) {
      range.line = Math.min(...refs.map((r) => r.line));
      range.endLine = Math.max(...refs.map((r) => r.endLine));
    }
    const previous = [...ancestors, node];
    const findLoop = (target: SourceRef) =>
      previous.findIndex(
        (a) =>
          a.part !== "file" &&
          a.part !== "module" &&
          a.part !== "flow" &&
          ((a.target && exact(a.target, target)) ||
            a.evidence.some((r) => exact(r, target)) ||
            (!a.part &&
              a.evidence.every((r) => contains(target, r)) &&
              a.evidence.some((r) => r.line === target.line))),
      );
    if (node.target) {
      const loop = findLoop(node.target);
      if (loop >= 0 && loop < ancestors.length) return stop(loop);
    }
    const nodes: LogicAction[] = [];
    const child = (): Resolved => ({ patch: { code }, child: { title: node.title, nodes, edges: [] } });
    const make = (title: string, r: SourceRef, part: LogicAction["part"], rule: string): LogicAction => ({
      id: sourceKey(r),
      title,
      part,
      rule,
      role: "",
      input: "",
      output: "",
      evidence: [r],
    });
    if (!node.target && !singleFile) {
      for (const ref of refs)
        if (!nodes.some((n) => exact(first(n), ref))) {
          nodes.push(
            make(
              ref.file.split("/").at(-1)! + " · L" + ref.line,
              ref,
              "statement",
              this.read(ref.file).lines[ref.line - 1].trim(),
            ),
          );
        }
      return nodes.length > 1 ? child() : stop();
    }
    let local = fileNode ? parts : inside(parts, range, !node.part || !!node.target);
    if (!node.part && refs.length > 1 && (!local.length || range.endLine - range.line > 120)) {
      local = refs.map((r) => ({ start: r.line, end: r.endLine, title: lines[r.line - 1].trim(), children: [] }));
    }
    // Reduce long lists without losing a statement. Never wrap the same span again.
    const partsShown = group(local);
    for (const p of partsShown) {
      const r = { file: range.file, line: p.start, endLine: p.end, revision: rev };
      const definition =
        !node.part && p.start >= range.line && p.end > range.endLine && range.line === range.endLine;
      if (!definition && (!contains(range, r) || (!fileNode && !node.target && exact(range, r)))) continue;
      if (nodes.some((n) => exact(first(n), r))) continue;
      const item = make(
        p.title,
        r,
        p.definition ? "symbol" : p.children.length ? "block" : "statement",
        lines[p.start - 1].trim().slice(0, 300),
      );
      if (
        p.start === p.end &&
        !data.links.some(
          (l) =>
            l.target &&
            !l.unresolved &&
            !l.pending &&
            contains(r, l.source) &&
            ["call", "http", "render"].includes(l.kind) &&
            allowed.has(l.target.file),
        )
      ) {
        const line = lines[p.start - 1];
        item.terminal = true;
        item.code = [
          { ref: r, lines: [line.length > 300 ? line.slice(0, 300) + "…" : line], clipped: line.length > 300 },
        ];
      }
      nodes.push(item);
    }
    if (nodes.length) return child();
    const calls = data.links.filter(
      (l) =>
        !l.pending &&
        !l.unresolved &&
        l.target &&
        ["call", "http", "render"].includes(l.kind) &&
        (l.source.revision == null || l.source.revision === rev) &&
        contains(range, l.source) &&
        valid(l.target),
    );
    for (const call of calls) {
      const target = { ...call.target!, revision: rev };
      if (nodes.some((n) => n.target && exact(n.target, target))) continue;
      const loop = findLoop(target);
      if (loop >= 0 && calls.length === 1) return stop(loop);
      const item = make(call.label, target, "call", "来自 " + call.source.file + " · L" + call.source.line);
      if (loop >= 0) {
        item.terminal = true;
        item.returnTo = loop;
        item.code = code;
      } else item.target = target;
      nodes.push(item);
    }
    if (!nodes.length) return stop();
    return child();
  }
}
