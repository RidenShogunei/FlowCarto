import { digest, restrictedLine } from "./businessEvidence";
import type { BusinessChanges } from "./businessChanges";
import type { LogicAtlas, LogicAction } from "./projectLogic";
import type { SourceRef } from "./model";
import type { Revision } from "./session";

export type RuleEdit = {
  ref: SourceRef;
  title: string;
  condition: string;
  previous: string;
  oldText: string;
  newText: string;
};
const operand = /^(?:\d+(?:\.\d+)?|[A-Za-z_$][\w$]*)$/;
const sensitive = (s: string) => restrictedLine(s) || /bearer\s+\S+|-----BEGIN|\b(?:key|token)\s*[:=]/i.test(s);

// Only accept a comparison with an unchanged surrounding statement. An insertion,
// a new invocation, a moved line, or a new branch must go through normal analysis.
function statement(s: string, python: boolean) {
  if (s.length > 240 || sensitive(s) || /["'\x60#]|\/\/|\/\*|\*\//.test(s)) return;
  // A module-level Python constant can change without moving any graph anchors.
  // Never infer its business effect from its identifier.
  const declaration = python && /^([A-Z][A-Z0-9_]*\s*=\s*)(-?\d+(?:\.\d+)?|True|False)(\s*)$/.exec(s);
  if (declaration)
    return {
      shape: JSON.stringify([declaration[1], declaration[3]]),
      lhs: declaration[1].trim(),
      op: "",
      rhs: declaration[2],
    };
  const literal =
    /^(\s*(?:return\s+|(?:export\s+)?const\s+[\w$]+\s*=\s*))(-?\d+(?:\.\d+)?|true|false|True|False)(\s*;?\s*)$/.exec(
      s,
    );
  if (literal)
    return { shape: JSON.stringify([literal[1], literal[3]]), lhs: literal[1].trim(), op: "", rhs: literal[2] };
  const match =
    /^(\s*(?:if\b|elif\b|while\b|return\b|else if\b).*?)([a-zA-Z_$][\w$]*(?:\.[\w$]+)*)\s*(>=|<=|===?|!==?|>|<)\s*([\w$.]+)(\s*(?:\)|:|;|$|&&|\|\|).*)$/.exec(
      s,
    );
  if (!match || !operand.test(match[4])) return;
  const [, prefix, lhs, op, rhs, suffix] = match;
  if (!/(?:^|[\s(&|!])$/.test(prefix) || !/[A-Za-z_$]/.test(lhs)) return;
  return { shape: JSON.stringify([prefix, lhs, suffix]), lhs, op, rhs };
}

// Include local numeric declarations as context, never evaluate expressions or
// substitute an arbitrary identifier. Retain the original spelling for review.
export function numericContext(lines: string[], text: string) {
  const names = new Set(text.match(/[a-zA-Z_$][\w$]*/g));
  return lines
    .filter((s) => {
      const m = /^(?:export\s+)?const\s+([\w$]+)\s*=\s*\d+(?:\.\d+)?\s*;?\s*$/.exec(s);
      return m && names.has(m[1]) && !sensitive(s);
    })
    .slice(0, 4);
}
export function ruleEdits(
  base: Pick<Revision, "files">,
  files: Revision["files"],
  revision: number,
): RuleEdit[] | undefined {
  if (Object.keys(files).length !== Object.keys(base.files).length) return;
  const edits: RuleEdit[] = [];
  for (const [file, old] of Object.entries(base.files)) {
    const current = files[file];
    if (old === current) continue;
    if (current === undefined || !/\.(?:[cm]?[jt]sx?|py)$/.test(file)) return;
    const a = old.split(/\r?\n/),
      b = current.split(/\r?\n/);
    if (a.length !== b.length) return;
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) continue;
      const left = statement(a[i], file.endsWith(".py")),
        right = statement(b[i], file.endsWith(".py"));
      if (!left || !right || left.shape !== right.shape || edits.length >= 12) return;
      if (
        left.op &&
        left.rhs !== right.rhs &&
        ![left.rhs, right.rhs].every((x) => /^\d/.test(x) || numericContext(a, x).length === 1)
      )
        return;
      const format = (x: typeof left) => {
        if (!x.op) return x.lhs + " " + x.rhs;
        const constants = numericContext(a, x.rhs);
        return (
          x.lhs +
          " " +
          x.op +
          " " +
          x.rhs +
          (constants.length ? "（声明值 " + constants[0].split("=")[1].replace(";", "").trim() + "）" : "")
        );
      };
      const condition = format(right),
        previous = format(left);
      if (condition === previous) return;
      edits.push({
        ref: { file, line: i + 1, endLine: i + 1, revision },
        condition,
        previous,
        title: left.op ? "判断条件调整" : left.lhs === "return" ? "返回值调整" : "常量调整",
        oldText: a[i],
        newText: b[i],
      });
    }
  }
  return edits;
}

function simpleCaption(previous: string, condition: string) {
  const left = /^(.+? = )(-?[\d.]+|True|False|true|false)$/.exec(previous);
  return left && condition.startsWith(left[1]) ? previous + " → " + condition.slice(left[1].length) : undefined;
}

export function localChanges(base: number, revision: number, edits: RuleEdit[]): BusinessChanges {
  return {
    base,
    revision,
    index: "building",
    incomplete: false,
    files: new Set(edits.map((e) => e.ref.file)).size,
    items: edits.map(({ ref, condition, previous, oldText, newText }) => ({
      key: digest(JSON.stringify([base, ref.file, ref.line])).slice(0, 20),
      reviewVersion: digest(JSON.stringify([revision, [oldText], [newText]])).slice(0, 20),
      topic: ref.file,
      file: ref.file,
      kind: "edited",
      headline: previous + " → " + condition,
      fact: {
        label: "规则变化",
        summary: previous + " → " + condition,
        caption: simpleCaption(previous, condition),
        before: previous,
        after: condition,
        effect: "",
        isolated: true,
      },
      touched: revision,
      before: { ...ref, revision: base },
      after: ref,
      oldText,
      newText,
      clipped: false,
      direct: [],
      possible: [],
    })),
  };
}

// A revision-labelled projection over the actual baseline. Only comparisons
// proven to stay on the same lines can enter this path. No model-supplied IDs
// may create a dependency or attach a rule to a guessed responsibility.
export function projectRules(base: LogicAtlas, revision: number, edits: RuleEdit[], changes?: BusinessChanges) {
  const atlas = structuredClone(base);
  atlas.revision = revision;
  const affected = new Set<RuleEdit>();
  const matches = (ref: SourceRef, e: RuleEdit) =>
    ref.file === e.ref.file && ref.line <= e.ref.line && ref.endLine >= e.ref.line;
  const describe = (e: RuleEdit) => {
    const note = changes?.items.find((it) => it.after && matches(it.after, e))?.explanation;
    return {
      title: note?.title || e.title,
      rule: "当前 " + e.condition + "。" + (note?.what || "原为 " + e.previous + "。"),
    };
  };
  const editFor = (refs: SourceRef[]) => {
    for (const r of refs) r.revision = revision;
    return edits.filter((e) => refs.some((r) => matches(r, e)));
  };
  for (const layer of Object.values(atlas.layers)) {
    for (const n of layer.nodes) {
      const hits = editFor(n.evidence);
      if (!hits.length || n.capability) continue;
      for (const e of hits) affected.add(e);
      n.rule = hits.map((e) => describe(e).rule).join(" ");
      if (n.terminal) n.title = describe(hits[0]).title;
      if (n.pending === "正在核对具体规则") n.pending = undefined;
      n.evidence.sort((a, b) => Number(matches(b, hits[0])) - Number(matches(a, hits[0])));
    }
    // Several different transitions may cite one guard. Its diff is
    // evidence for review, never a replacement for a transition's meaning.
    for (const edge of layer.edges) for (const ref of edge.evidence) ref.revision = revision;
  }
  for (const entry of atlas.overview?.entries ?? []) entry.source.revision = revision;
  for (const r of atlas.overview?.evidence ?? []) r.revision = revision;
  // The architecture view already lists all edits by file or under unplaced changes.
  // Keep its module count and positions stable. Older flow-only maps need a fallback.
  const extra: LogicAction[] = edits
    .filter((e) => !atlas.layers.project.architecture && !affected.has(e))
    .map((e) => ({
      ...describe(e),
      title: "独立规则 · " + describe(e).title,
      id: "local/" + e.ref.file + ":" + e.ref.line,
      role: "",
      input: "",
      output: "",
      terminal: true,
      projectRole: "responsibility",
      evidence: [e.ref],
    }));
  atlas.layers.project.nodes.push(...extra);
  atlas.files = new Set(
    Object.values(atlas.layers).flatMap((l) =>
      [...l.nodes, ...l.edges].flatMap((n) => n.evidence.map((r) => r.file)),
    ),
  ).size;
  return atlas;
}
