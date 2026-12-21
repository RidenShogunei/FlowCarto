import type { Procedure, Rule, RuleChange, SourceStructure, StructureLink } from "./architecture";
import type { ChangedFile, SourceRef } from "./model";

export function touches(change: ChangedFile | undefined, line: number, endLine: number) {
  return (
    !!change &&
    (change.kind === "added" ||
      change.ranges.some((r) =>
        r.newLength
          ? r.newStart <= endLine && r.newStart + r.newLength > line
          : r.newStart > line && r.newStart <= endLine,
      ))
  );
}

/** Only compare unambiguous declarations. Line shifts are not identities. */
function byName(list: Procedure[]) {
  const map = new Map<string, Procedure | undefined>();
  for (const fn of list) map.set(fn.name, map.has(fn.name) ? undefined : fn);
  return map;
}

export function compareRules(
  before: SourceStructure,
  after: SourceStructure,
  changes: ChangedFile[],
  base: number,
  revision: number,
): RuleChange[] {
  const oldFiles = new Map(before.files.map((f) => [f.file, f]));
  const edits = new Map(changes.map((c) => [c.file, c]));
  const result: RuleChange[] = [];
  for (const file of after.files) {
    const edit = edits.get(file.file);
    if (!edit || !file.procedures?.length) continue;
    const old = byName(oldFiles.get(file.file)?.procedures ?? []),
      now = byName(file.procedures);
    const ref = (fn: Procedure, id: number): SourceRef => ({
      file: file.file,
      line: fn.line,
      endLine: fn.endLine,
      revision: id,
    });
    for (const fn of file.procedures) {
      const prev = now.get(fn.name) && old.get(fn.name);
      const a = prev?.facts,
        b = fn.facts;
      if (!touches(edit, fn.line, fn.endLine) && !(a && b && a.hash !== b.hash)) continue;
      const row: RuleChange = {
        name: fn.name,
        source: ref(fn, revision),
        previous: prev && ref(prev, base),
        kind: old.has(fn.name) ? "syntax" : "added",
      };
      if (row.kind === "added") row.after = b?.rule;
      if (a && b) {
        if (a.hash === b.hash) row.kind = "unchanged";
        else if (
          a.mask &&
          a.mask === b.mask &&
          a.rule &&
          b.rule &&
          a.rule.kind === b.rule.kind &&
          a.rule.parameter === b.rule.parameter &&
          (a.rule.operator !== b.rule.operator || a.rule.value !== b.rule.value)
        ) {
          row.kind = "rule";
          row.before = a.rule;
          row.after = b.rule;
        } else
          for (const exit of a.exits ?? []) {
            const next = b.exits?.find((n) => n.mask === exit.mask);
            if (next && exit.rule.value !== next.rule.value) {
              row.kind = "rule";
              row.before = exit.rule;
              row.after = next.rule;
              break;
            }
          }
      }
      result.push(row);
    }
  }
  return result;
}

export type Assessment = {
  status: "candidate" | "bypassed" | "unknown" | "unchanged";
  reason: string;
};
export type EntryCheck = Assessment & {
  title: string;
  entry: SourceRef;
  aliases: string[];
  change: RuleChange;
  links: StructureLink[];
  hops: Transfer[];
  result?: string;
};

export function ruleLabel(rule: Rule) {
  if (rule.kind === "return") return (rule.when ? ruleCondition(rule, "") : "") + "返回 " + rule.value;
  if (rule.kind === "guard")
    return [rule.parameter, rule.operator, rule.value].join(" ") + (rule.effect ? " 时" + rule.effect : "");
  return rule.parameter + " 默认取 " + rule.value;
}

export function ruleCondition(rule: Rule, file: string) {
  if (rule.when) {
    const { parameter, operator, value, negated } = rule.when;
    return [parameter, operator, value].join(" ") + (negated ? " 不成立时" : " 成立时");
  }
  const arg = rule.parameter;
  if (rule.kind === "default") return arg + (file.endsWith(".py") ? " 未传入时" : " 未传入或为 undefined 时");
  if (rule.kind === "coalesce")
    return arg + (file.endsWith(".py") ? " 为 None 时" : " 为空（null 或 undefined）时");
  if (rule.kind === "guard") return "新旧条件判断结果不同时";
  return "执行到该返回语句时";
}

const numeric = /^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/;
function test(n: number, rule: Pick<Rule, "operator" | "value">) {
  if (!numeric.test(rule.value)) return;
  const limit = Number(rule.value);
  switch (rule.operator) {
    case "<":
      return n < limit;
    case "<=":
      return n <= limit;
    case ">":
      return n > limit;
    case ">=":
      return n >= limit;
    case "===":
    case "==":
      return n === limit;
    case "!==":
    case "!=":
      return n !== limit;
  }
}

const absent = (value?: string) => value === "undefined" || value === "null" || value === "None";

function flip(a: Rule, b: Rule, now: boolean) {
  const before = now ? a.otherwise : a.effect,
    after = now ? b.effect : b.otherwise;
  return (
    "判断由" +
    (now ? "不成立变为成立" : "成立变为不成立") +
    (before && after
      ? "，" + before + " → " + after
      : after
        ? "，可能" + after
        : before
          ? "，不再由此分支" + before
          : "")
  );
}

/** For monotone numeric thresholds show the interval on which the branch flips. */
export function guardDelta(a: Rule, b: Rule) {
  if (a.kind !== "guard" || b.kind !== "guard" || !numeric.test(a.value) || !numeric.test(b.value)) return;
  const lower = ["<", "<="],
    upper = [">", ">="];
  const op = a.operator!,
    next = b.operator!;
  const less = lower.includes(op);
  if (!(less ? lower : upper).includes(op) || !(less ? lower : upper).includes(next)) return;
  const x = Number(a.value),
    y = Number(b.value),
    p = a.parameter!;
  if (x === y) {
    if (op === next) return;
    return p + " = " + b.value + " 时，" + flip(a, b, !!test(y, b));
  }
  const [left, right] = x < y ? [a, b] : [b, a];
  const lo = left.operator!.includes("=") === less ? "<" : "≤";
  const hi = right.operator!.includes("=") === less ? "≤" : "<";
  return (
    "数值输入 " +
    left.value +
    " " +
    lo +
    " " +
    p +
    " " +
    hi +
    " " +
    right.value +
    " 时，" +
    flip(a, b, x < y === less)
  );
}

type Binding = { value?: string; raw?: string; omitted?: boolean; initialized: boolean };
export interface Transfer {
  name: string;
  source: SourceRef;
  target: SourceRef;
  inputs: string[];
  gates: string[];
  returned: boolean;
}

/** Each hop gets a fresh environment. Never recover a value from a display label
 * (it may be shortened, shadowed, or from an entirely different scope). */
function propagate(links: StructureLink[], names: string[]) {
  let env = new Map<string, Binding>(),
    blocked: string | undefined;
  const hops: Transfer[] = [];
  for (const [i, link] of links.entries()) {
    const next = new Map<string, Binding>();
    const { source, target, flow } = link;
    if (!target) break;
    const step: Transfer = {
      name: names[i] ?? link.label,
      source,
      target,
      inputs: [],
      gates: [],
      returned: !!flow?.returned,
    };
    hops.push(step);
    if (!flow || flow.uncertain || link.kind !== "call" || link.pending || link.unresolved) {
      step.inputs.push("参数映射待核对");
      env = next;
      continue;
    }
    const python = target.file.endsWith(".py");
    for (const gate of flow.gates ?? []) {
      const input = env.get(gate.parameter)?.value;
      const match = input !== undefined && numeric.test(input) ? test(Number(input), gate) : undefined;
      const text = [gate.parameter, gate.operator, gate.value].join(" ");
      const condition = gate.negated ? "非 (" + text + ")" : text;
      const pass = match === undefined ? undefined : match !== !!gate.negated;
      step.gates.push(condition + (pass === undefined ? " · 待核对" : pass ? " · 成立" : " · 不成立"));
      if (pass === false)
        blocked ??= gate.parameter + " = " + input + "，不满足 " + condition + "，不会执行这次调用";
    }
    for (const slot of flow.arguments) {
      const { from, parameter, omitted, defaultValue } = slot;
      let raw = from ? env.get(from)?.value : omitted && !python ? "undefined" : slot.literal;
      if (slot.fallback !== undefined && absent(raw)) raw = slot.fallback;
      const initialized = !!omitted || (!python && raw === "undefined");
      const value = initialized && defaultValue !== undefined ? (defaultValue ?? undefined) : raw;
      next.set(parameter, { value, raw, omitted, initialized });
      const origin = from
        ? from + (slot.fallback !== undefined ? "（空值取 " + slot.fallback + "）" : "")
        : omitted
          ? "未传入"
          : (slot.literal ?? "动态值");
      step.inputs.push(parameter + " ← " + origin + (origin !== value ? " · " + (value ?? "值待核对") : ""));
    }
    env = next;
  }
  return { env, blocked, hops };
}

export function assessPath(change: RuleChange, links: StructureLink[], names: string[]) {
  const { env, blocked, hops } = propagate(links, names);
  const verdict = assess(change, env, blocked);
  const boundary = [...hops].reverse().find((h) => !h.returned);
  const result =
    verdict.status === "candidate" && hops.length
      ? boundary
        ? boundary.source.file + " L" + boundary.source.line + " 未直接返回调用结果，入口输出需核对"
        : "这条路径逐层返回调用结果，入口输出可能随之变化"
      : undefined;
  return { ...verdict, hops, result };
}

function assess(change: RuleChange, env: Map<string, Binding>, blocked?: string): Assessment {
  if (change.kind === "unchanged") return { status: "unchanged", reason: "函数语法树一致，未发现可执行语句变化" };
  if (blocked) return { status: "bypassed", reason: blocked };
  const a = change.before,
    b = change.after;
  if (!a || !b)
    return {
      status: "unknown",
      reason: change.kind === "added" ? "新增声明，需核对调用条件" : "逻辑有改动，具体输入与输出待核对",
    };
  const condition = guardDelta(a, b) ?? ruleCondition(b, change.source.file) + "，结果可能变化";
  if (b.kind === "return") {
    const when = b.when;
    const value = when && b.direct ? env.get(when.parameter)?.value : undefined;
    const taken = value !== undefined && numeric.test(value) && when ? test(Number(value), when) : undefined;
    if (when && taken !== undefined && taken === !!when.negated) {
      return { status: "bypassed", reason: when.parameter + " = " + value + "，未走到改动的返回分支" };
    }
    return {
      status: "candidate",
      reason:
        ruleCondition(b, change.source.file) +
        "，返回值 " +
        a.value +
        " → " +
        b.value +
        (when && taken === undefined ? "。实际输入待核对" : ""),
    };
  }
  const slot = b.direct && b.parameter ? env.get(b.parameter) : undefined;
  if (!slot) return { status: "candidate", reason: condition + "。参数映射待核对" };
  const value = slot.value;
  if ((b.kind === "default" && slot.initialized) || (b.kind === "coalesce" && absent(value))) {
    const why = slot.omitted ? "未传 " + b.parameter : b.parameter + " = " + (slot.raw ?? value);
    return { status: "candidate", reason: why + "，默认值由 " + a.value + " 变为 " + b.value };
  }
  const label = b.parameter + " = " + value;
  if (b.kind === "guard" && value !== undefined && numeric.test(value)) {
    const old = test(Number(value), a),
      now = test(Number(value), b);
    if (old !== undefined && now !== undefined) {
      if (old === now) return { status: "bypassed", reason: label + "，这次调用的判断结果不变" };
      return { status: "candidate", reason: label + "，" + flip(a, b, now) };
    }
  }
  if (value !== undefined && (b.kind === "coalesce" || b.kind === "default")) {
    return { status: "bypassed", reason: label + "，这次调用不使用默认值" };
  }
  return { status: "candidate", reason: condition + "。实际输入待核对" };
}
