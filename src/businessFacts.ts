import type { BranchCheck, Rule, RuleChange, StructureFile } from "./architecture";
import type { ChangedRange, SourceRef } from "./model";
import type { Revision } from "./session";
import { compareRules, guardDelta, ruleCondition, ruleLabel } from "./ruleChanges";

/** A local statement about a changed branch, independent of model availability.
 * Evidence belongs to the containing hunk. It never proves an endpoint result. */
export interface BusinessFact {
  label: string;
  caption?: string;
  summary: string;
  effect: string;
  before?: string;
  after?: string;
  predicate?: string;
  isolated: boolean;
}
export type Finding = { fact: BusinessFact; rule?: RuleChange };

const predicate = (r: Pick<Rule, "operator" | "parameter" | "value">) =>
  [r.parameter, r.operator, r.value].join(" ");

function prerequisites(check: BranchCheck, line?: string) {
  if (!check.qualified) return "";
  const fallback = "其余条件满足且 ";
  if (!line || !check.requirements?.length) return fallback;
  const bytes = Buffer.from(line);
  const terms = check.requirements.map(([a, b]) => bytes.subarray(a, b).toString());
  const parts: string[] = [];
  for (const term of terms) {
    const type = term.match(/^not isinstance\((\w+),\s*(\w+)\)$/);
    if (type) parts.push(type[1] + " 不属于 " + type[2]);
    else if (/^\w+(?:\.\w+)?$/.test(term)) parts.push(term + " 为真");
    else if (/^\w+(?:\.\w+)?\s*(?:==|!=)\s*["'][a-zA-Z_]{1,20}["']$/.test(term)) parts.push(term);
    else return fallback;
  }
  const context = parts.join("、");
  return context.length <= 120 ? context + " 且 " : fallback;
}

function fromRules(a: Rule, b: Rule, file: string, context = ""): BusinessFact {
  if (b.kind === "guard") {
    const before = predicate(a),
      after = predicate(b);
    const delta = guardDelta(a, b);
    let effect = delta?.replace(/^数值输入 /, "");
    if (
      effect &&
      b.parameter?.endsWith(" 数量") &&
      a.operator === ">" &&
      b.operator === ">" &&
      Number.isSafeInteger(+a.value) &&
      Number.isSafeInteger(+b.value) &&
      Math.abs(+a.value - +b.value) === 1
    ) {
      effect =
        b.parameter +
        "为 " +
        Math.max(+a.value, +b.value) +
        " 时，" +
        (+a.value < +b.value ? "不再进入该分支" : "开始进入该分支") +
        (b.effect ? "（" + b.effect + "）" : "");
    }
    const count =
      b.parameter?.endsWith(" 数量") &&
      a.operator === ">" &&
      b.operator === ">" &&
      [a, b].every((r) => Number.isSafeInteger(+r.value + 1) && +r.value >= 0);
    const caption = count ? "至少 " + (+a.value + 1) + " 项 → 至少 " + (+b.value + 1) + " 项" : undefined;
    return {
      label: delta ? "阈值变化" : "判断变化",
      isolated: true,
      before,
      after,
      caption,
      summary: before + " → " + (a.operator === b.operator ? b.value : after),
      effect: context + (effect ?? "新条件成立时" + (b.effect ?? "进入该分支") + "，实际输入需核对"),
    };
  }
  const when = ruleCondition(b, file);
  return {
    label: b.kind === "return" ? "返回变化" : "默认值变化",
    isolated: true,
    before: ruleLabel(a),
    after: ruleLabel(b),
    summary: when + "，" + a.value + " → " + b.value,
    effect: when + "，" + (b.kind === "return" ? "返回值" : "取值") + "由 " + a.value + " 变为 " + b.value,
  };
}

function indexed(r: Revision, file: string) {
  const index = r.indexes?.[file.endsWith(".py") ? "python" : "script"];
  if (!index || index.failed || index.issues?.some((i) => i.file === file)) return;
  return index.structure.files.find((f) => f.file === file);
}

function matches(ref: SourceRef, r: { line: number; endLine: number }) {
  return ref.line <= r.endLine && r.line <= ref.endLine;
}

function branch(check: BranchCheck, adding: boolean, text: string, at: SourceRef): BusinessFact {
  const action = check.effect!,
    test = predicate(check);
  const label =
    (adding ? "新增" : "移除") + (action === "抛出异常" ? "拦截" : action.startsWith("记录 ") ? "记录" : "返回");
  const message =
    action === "抛出异常" && text.match(/^\s*raise \w+\(["']([一-龥][一-龥A-Za-z0-9 ，。]{3,60})["']\)/m)?.[1];
  const summary = label + " · " + (message || test);
  const context = prerequisites(check, text.split("\n")[check.endLine - at.line]);
  const effect =
    context +
    test +
    " 时，" +
    (adding ? "此处会" : "此处不再") +
    action +
    (adding ? "" : "。后续结果仍取决于其他分支");
  return {
    label,
    summary,
    effect,
    predicate: test,
    isolated: at.line === check.line && at.endLine === check.branchEnd,
  };
}

// Match a single numeric token at the AST-certified position. This also works
// when a restored baseline predates branch metadata. No expression is executed.
function numberEdit(check: BranchCheck, left: string, right: string): BusinessFact | undefined {
  const n = check.number!;
  const bytes = Buffer.from(right);
  const prefix = bytes.subarray(0, n.start).toString(),
    suffix = bytes.subarray(n.end).toString();
  if (!left.startsWith(prefix) || !left.endsWith(suffix)) return;
  const previous = left.slice(prefix.length, left.length - suffix.length);
  const number = /^(?:0|[1-9]\d{0,14})(?:\.\d+)?$/;
  if (
    !number.test(previous) ||
    !number.test(bytes.subarray(n.start, n.end).toString()) ||
    Number(previous) === Number(check.value)
  )
    return;
  const next: Rule = { ...check, kind: "guard" };
  return fromRules({ ...next, value: previous }, next, "", prerequisites(check, right));
}

const structure = (f: StructureFile) => ({ files: [f], entries: [], links: [] });
type Hunk = { before?: SourceRef; after?: SourceRef; oldText: string; newText: string; clipped: boolean };

/** Compute the procedure comparison once per file, then attach only the fact
 * proved at the displayed source range. Ambiguous or partial edits stay diffs. */
export function fileFacts(base: Revision, current: Revision, file: string, ranges: ChangedRange[]) {
  const a = indexed(base, file),
    b = indexed(current, file);
  if (!a?.procedures || !b?.procedures) return;
  const changes = compareRules(
    structure(a),
    structure(b),
    [{ file, kind: "edited", ranges }],
    base.id,
    current.id,
  );
  const checks = (f: StructureFile) => f.procedures!.flatMap((fn) => fn.facts?.checks ?? []);
  const old = checks(a),
    now = checks(b);
  return (h: Hunk): Finding | undefined => {
    const { before, after, oldText, newText } = h;
    if (h.clipped || /含敏感行|\[敏感行已隐藏\]/.test(oldText + newText)) return;
    if (before && after) {
      const exact = changes.filter(
        (c) => c.kind === "rule" && c.before && c.after && matches(before, c.before) && matches(after, c.after),
      );
      if (exact.length === 1) {
        const rule = exact[0];
        const fact = fromRules(rule.before!, rule.after!, file);
        // The mask protects the procedure, not unrelated lines in a larger hunk.
        fact.isolated =
          before.line === before.endLine &&
          after.line === after.endLine &&
          changes.every((c) => c === rule || c.kind === "unchanged" || !matches(after, c.source));
        return { fact, rule };
      }
      if (before.line !== before.endLine || after.line !== after.endLine) return;
      const owners = changes.filter((c) => c.previous && matches(before, c.previous) && matches(after, c.source));
      if (owners.length !== 1 || owners[0].kind !== "syntax") return;
      for (const test of now)
        if (test.number?.line === after.line) {
          const fact = numberEdit(test, oldText, newText);
          if (fact) return { fact };
        }
    } else if (before || after) {
      const at = (after ?? before)!;
      const hits = (after ? now : old).filter(
        (c) => c.effect && c.line >= at.line && c.endLine <= at.endLine && c.action <= at.endLine,
      );
      if (hits.length === 1) return { fact: branch(hits[0], !!after, after ? newText : oldText, at) };
    }
  };
}
