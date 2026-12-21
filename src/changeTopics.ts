import type { BusinessChange, ChangeTarget } from "./businessChanges";
import type { Metadata } from "./changeClues";
import type { Revision } from "./session";

type Range = Revision["changes"][number]["ranges"][number];
type Edit = { id: number; previous?: Revision; range?: Range; line: number };

/** Walk the captured diffs backwards. A line insertion above an old hunk must
 * not make that hunk look new, including after the window is reopened. */
export function lastEdit(
  current: Revision,
  base: number,
  file: string,
  start: number,
  length: number,
  history?: (id: number) => Revision | undefined,
): Edit {
  let r = current,
    line = start;
  while (history && r.id > base && r.parent != null && r.parent >= base && r.parent < r.id) {
    const change = r.changes.find((c) => c.file === file);
    const previous = history(r.parent);
    if (!previous || previous.id !== r.parent) break;
    if (change) {
      if (!change.ranges.length) break;
      let delta = 0;
      for (const range of change.ranges) {
        const { newStart, newLength, oldLength } = range;
        if (newStart > line + length) break;
        const overlaps =
          length && newLength
            ? line < newStart + newLength && newStart < line + length
            : line <= newStart + newLength && newStart <= line + length;
        if (overlaps) return { id: r.id, previous, range, line: start + newStart - line };
        if (newStart + newLength <= line) delta += oldLength - newLength;
      }
      line += delta;
    }
    r = previous;
  }
  return { id: Math.max(base + 1, r.id), line: start };
}

type Hint = { field?: Metadata; symbol?: string };
const words = (text: string) => new Set(text.match(/[a-zA-Z_]\w{2,60}/g) ?? []);
const generic =
  /^(?:return|raise|throw|else|elif|none|null|true|false|const|import|from|self|this|error|input|output|result|count|limit|items|fields|type|status|data|list|dict|query|record|records|value|field|message|start|time|line|text|date|with|name|kind|default|unknown|append|select|join|where|then|when|case|distinct|group|order|table|error|json|format|split|args|kwargs)$/i;
function terms(item: BusinessChange, hint?: Hint) {
  const before = words(item.oldText),
    after = words(item.newText);
  const signals = new Set<string>();
  for (const w of [...after, ...before]) {
    if (w.length < 4 || generic.test(w) || before.has(w) === after.has(w)) continue;
    if (
      w.includes("_") ||
      /^[A-Z][A-Z0-9]+$/.test(w) ||
      /[a-z][A-Z]/.test(w) ||
      (item.newText + item.oldText).includes('"' + w + '"') ||
      (item.newText + item.oldText).includes("'" + w + "'")
    )
      signals.add(w);
  }
  // An edit inside a function can be part of a new call to that function.
  if (hint?.symbol && !generic.test(hint.symbol) && hint.symbol.length >= 5) signals.add("owner:" + hint.symbol);
  return { signals, before, after };
}
function naturalTitle(item: BusinessChange) {
  const s = item.newText;
  // Prefer concrete user-facing labels and short comments over filenames.
  const label = s.match(/[一-龥]{2,8}[：:]\s*([一-龥]{4,24})[（(，。；"']/);
  if (label) return { score: 6, text: label[1] };
  const comment = s.match(/(?:^|\n)\s*(?:#|\/\/)\s*([一-龥]{5,28})[。；，,;\n]/);
  if (comment) return { score: 5, text: comment[1] };
  const phrase = s.match(/["']([一-龥]{5,28})[，；。'"]/);
  if (phrase) return { score: 3, text: phrase[1] };
  return { score: 0, text: "" };
}

export function assignTopics(items: BusinessChange[], hints: Map<string, Hint>) {
  const all = items.map((item) => terms(item, hints.get(item.key)));
  const aliases = items.map((item) => hints.get(item.key)?.field?.names.filter((n) => n.length >= 3) ?? []);
  const matches = (i: number, j: number) => {
    const a = items[i],
      b = items[j],
      x = all[i],
      y = all[j];
    if (a.kind === "unavailable" || b.kind === "unavailable") return false;
    if (
      a.file === b.file &&
      a.fact?.predicate &&
      a.fact.predicate === b.fact?.predicate &&
      ((a.kind === "removed" && b.kind === "added") || (a.kind === "added" && b.kind === "removed"))
    )
      return true;
    if (a.attachment || b.attachment) return a.file === b.file;
    if (a.touched !== b.touched && a.file !== b.file) {
      const wired = (from: BusinessChange, to: BusinessChange) =>
        from.connections?.some(
          (c) =>
            c.target.file === to.file && (c.action === "added" ? to.after : to.before)?.line === c.target.line,
        );
      if (wired(a, b) || wired(b, a)) return true;
    }
    if (
      aliases[i].some((n) => b.newText.includes(n) || b.oldText.includes(n)) ||
      aliases[j].some((n) => a.newText.includes(n) || a.oldText.includes(n))
    )
      return true;
    if (a.touched !== b.touched) return false;
    for (const w of x.signals) {
      if (w.startsWith("owner:")) {
        if (y.signals.has(w.slice(6))) return true;
      } else if (y.signals.has(w) || y.signals.has("owner:" + w)) return true;
    }
    // A domain term in a quoted field and its implementation, e.g. a SQL
    // expression. Avoid ordinary syntax and words that survived unchanged.
    const introduced = (w: string, item: BusinessChange, terms: typeof x) =>
      terms.after.has(w) && (!terms.before.has(w) || item.newText.split(w).length > item.oldText.split(w).length);
    for (const w of y.signals) if (introduced(w, a, x)) return true;
    for (const w of x.signals) if (introduced(w, b, y)) return true;
    return false;
  };
  // A shared term is not transitive. In particular an import statement
  // mentioning ten symbols must not merge all their independent edits.
  const groups: number[][] = [];
  const order = items
    .map((_, i) => i)
    .sort(
      (a, b) =>
        aliases[b].length - aliases[a].length || naturalTitle(items[b]).score - naturalTitle(items[a]).score,
    );
  for (const i of order) {
    const family = groups.find((g) => matches(i, g[0]) && (aliases[g[0]].length || g.every((j) => matches(i, j))));
    if (family) family.push(i);
    else groups.push([i]);
  }
  for (const group of groups) {
    const members = group.map((i) => items[i]);
    const field = members.map((x) => hints.get(x.key)?.field).find(Boolean);
    const best = members.map(naturalTitle).sort((a, b) => b.score - a.score)[0];
    const at = bestTarget(members);
    const connection = members.flatMap((i) => i.connections ?? [])[0];
    const summary = connection
      ? (connection.action === "added" ? "新增调用" : "移除调用") +
        " · " +
        connection.caller +
        " → " +
        connection.callee
      : "";
    const first = members[0];
    const title = first.attachment
      ? first.attachment.title + " · " + first.file.split("/").at(-1)
      : field?.title ||
        best.text ||
        (at ? at.title + "相关改动" : summary || first.structure || "待核对 · " + first.file.split("/").at(-1));
    for (const item of members) {
      item.topic = first.key;
      item.headline = title;
    }
  }
}

export function candidates(item: BusinessChange) {
  const possible = item.possible.slice(),
    parent = item.explanation?.parent;
  if (parent && !possible.some((t) => t.id === parent) && item.explanation?.parentTitle)
    possible.push({
      id: parent,
      title: item.explanation.parentTitle,
      why: "AI 建议的上级，缺少源码关联",
      candidate: true,
    });
  return possible;
}
export function bestTarget(items: BusinessChange[]): ChangeTarget | undefined {
  const deepest = (list: ChangeTarget[]) =>
    list.sort((a, b) => b.id.split("/").length - a.id.split("/").length)[0];
  const direct = deepest(items.flatMap((i) => i.direct));
  if (direct) return direct;
  const possible = items.flatMap(candidates);
  if (
    items.length > 1 &&
    items[0].fact?.predicate &&
    items.every((i) => i.fact?.predicate === items[0].fact?.predicate)
  ) {
    // One side may reach the shared parent through a call while the other
    // cites a neighbouring rule. Never pick just one of the two siblings.
    const common = deepest(
      possible.filter((t) =>
        items.every((i) => i.possible.some((p) => p.candidate && (p.id === t.id || p.id.startsWith(t.id + "/")))),
      ),
    );
    if (common) return common;
  }
  const anchors = possible.filter((t) => t.candidate);
  const close = anchors.filter((t) => t.gap !== undefined && t.gap <= 2);
  return (
    deepest(anchors.filter((t) => t.reader)) ??
    deepest(close) ??
    deepest(anchors) ??
    deepest(possible.filter((t) => !t.why.startsWith("经入口调用"))) ??
    possible[0]
  );
}

// Quote only short, complete user-facing strings or comments that are
// already visible in this hunk. Do not synthesize intent from syntax.
export function localRuleText(item: BusinessChange) {
  const excerpt = (text: string) => {
    for (const line of text.split("\n")) {
      const value = line.match(
        /(?:["']|^\s*(?:#|\/\/)\s*)([一-龥][一-龥A-Za-z0-9 ，。；、：”“（）%]{6,110})(?:["']|$)/,
      )?.[1];
      if (value) return value;
    }
  };
  const before = excerpt(item.oldText),
    after = excerpt(item.newText);
  return before !== after ? { before, after } : undefined;
}

export function visibleFact(item: BusinessChange, recent = false) {
  return recent && item.recent ? item.recent.fact : item.fact;
}

export function factSummary(items: BusinessChange[], recent = false) {
  const facts = items.flatMap((i) => visibleFact(i, recent) ?? []);
  if (!facts.length) return;
  const removed = facts.find((f) => f.label === "移除拦截");
  const added = facts.find((f) => f.label === "新增记录" && f.predicate === removed?.predicate);
  if (removed && added) return removed.summary.replace("移除拦截 · ", "") + " · 移除拦截，另处新增记录";
  const first = facts[0];
  const action = first.caption && items.find((i) => visibleFact(i, recent) === first)?.direct[0]?.title;
  const title = action ? action + " · " + first.caption : first.summary;
  return title + (facts.length > 1 ? " 等 " + facts.length + " 处变化" : "");
}

export type Topic = {
  key: string;
  title: string;
  items: BusinessChange[];
  touched: number;
  anchor?: ChangeTarget;
  direct: ChangeTarget[];
  possible: ChangeTarget[];
  status: string;
  structure: string[];
};
export function topicsFor(items: BusinessChange[], recent = false): Topic[] {
  const latest = Math.max(...items.map((i) => i.touched));
  const buckets = new Map<string, BusinessChange[]>();
  for (const item of items) {
    if (recent && item.touched !== latest) continue;
    if (!buckets.has(item.topic)) buckets.set(item.topic, []);
    buckets.get(item.topic)!.push(item);
  }
  const unique = (targets: ChangeTarget[]) => Array.from(new Map(targets.map((t) => [t.id, t])).values());
  return Array.from(buckets, ([key, group]) => {
    const direct = unique(group.flatMap((i) => i.direct));
    const anchor = group[0].attachment?.external ? undefined : bestTarget(group);
    const possible = unique(group.flatMap(candidates)).filter((t) => !direct.some((d) => d.id === t.id));
    const structure = Array.from(
      new Set(
        group.flatMap((i) =>
          i.connections?.length
            ? i.connections.map(
                (c) => (c.action === "added" ? "新增" : "移除") + " " + c.caller + " → " + c.callee,
              )
            : i.structure
              ? [i.structure]
              : [],
        ),
      ),
    );
    const added = group.some(
      (i) =>
        i.explanation?.added ||
        (i.kind === "added" &&
          /^\s*(?:if\b|elif\b|case\b|(?:export )?(?:async )?(?:def|function|class)\s)/m.test(i.newText)),
    );
    const status = group[0].attachment?.external
      ? "辅助评测"
      : direct.length
        ? "直接改动"
        : group.some((i) => i.connections?.length)
          ? "调用变化"
          : group.some((i) => visibleFact(i, recent))
            ? anchor
              ? "归属待核对"
              : "规则尚未定位"
            : added
              ? "新增规则 · 待确认"
              : anchor
                ? "候选位置"
                : group.some((i) => i.kind === "added" && i.after?.line === 1)
                  ? "新增文件 · 未关联"
                  : "缺少关联依据";
    const ordered = group
      .slice()
      .sort(
        (a, b) =>
          b.touched - a.touched ||
          Number(b.direct.includes(anchor!) || b.possible.includes(anchor!)) -
            Number(a.direct.includes(anchor!) || a.possible.includes(anchor!)),
      );
    const ai = ordered.find((i) => i.explanation?.title)?.explanation;
    const title =
      factSummary(ordered, recent) ??
      (!recent &&
      ai?.title &&
      group.every((i) => i.headline.endsWith("相关改动") || i.headline.startsWith("待核对"))
        ? ai.title
        : ordered[0].headline);
    return {
      key,
      title,
      items: ordered,
      touched: ordered[0].touched,
      anchor,
      direct,
      possible,
      status,
      structure,
    };
  }).sort((a, b) => b.touched - a.touched || b.items.length - a.items.length);
}
