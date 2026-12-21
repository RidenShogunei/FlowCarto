import type { ArchitectureView, HistoryPoint, RemovedProcedure, RuleChange } from "./architecture";
import { dataLineage, handoffLabel } from "./dataLineage.ts";
import { compareRules, ruleLabel } from "./ruleChanges.ts";
import { architecturePaths, compareCalls, procedures } from "./architecturePaths.ts";
import { responsibilityMap } from "./responsibilityMap.ts";
import type { ChangedFile } from "./model";

/** Missing declarations belong to the earlier revision. Never link an old
 * caller to an unrelated declaration that happens to occupy its line now. */
function removed(before: ArchitectureView, after: ArchitectureView, edits: ChangedFile[]) {
  const touched = new Set(edits.map((edit) => edit.file));
  const current = new Map(after.files.map((f) => [f.file, f]));
  const rows: RemovedProcedure[] = [];
  for (const file of before.files) {
    if (!touched.has(file.file)) continue;
    const now = current.get(file.file);
    const names = new Set(now ? procedures(now).map((f) => f.name) : []);
    for (const fn of procedures(file)) {
      if (names.has(fn.name)) continue;
      rows.push({
        name: fn.name,
        source: { file: file.file, line: fn.line, endLine: fn.endLine, revision: before.revision },
        rule: fn.facts?.rule,
        paths: [],
      });
    }
  }
  return rows;
}

export function compareBehavior(before: ArchitectureView, after: ArchitectureView, edits: ChangedFile[]) {
  const rules = compareRules(before, after, edits, before.revision, after.revision);
  const { calls, inputs } = compareCalls(before, after, edits);
  return { rules, calls, inputs, removed: removed(before, after, edits) };
}

export function retiredPaths(before: ArchitectureView, rows: RemovedProcedure[]) {
  if (!rows.length) return;
  const rules: RuleChange[] = rows.map(({ name, source }) => ({ name, source, kind: "syntax" as const }));
  const lookup = new Map(rules.map((rule, i) => [rule, rows[i]]));
  const data = {
    ...before,
    round: { base: before.revision, startedAt: 0, rules, changes: [], relations: { modules: [], files: [] } },
  };
  const paths = architecturePaths(data, responsibilityMap(data));
  let remaining = 96;
  for (const { title, links, change } of paths.checks) {
    if (!remaining) break;
    const row = lookup.get(change);
    if (row && row.paths.length < 8) {
      row.paths.push({ title, links });
      remaining--;
    }
  }
}

/** Adjacent summaries contain no source bodies. Reopening a step uses the
 * same two-snapshot comparison as the live graph, including line references. */
export function summarizeStep(
  before: ArchitectureView,
  after: ArchitectureView,
  edits: ChangedFile[],
): HistoryPoint["delta"] {
  const { rules, removed, calls, inputs } = compareBehavior(before, after, edits);
  const labels: string[] = [];
  for (const row of rules)
    if (row.before && row.after)
      labels.push(row.name + " · " + ruleLabel(row.before) + " → " + ruleLabel(row.after));
  const flow = dataLineage(after, before, rules);
  if (flow)
    for (const h of [...flow.handoffs, ...flow.removed])
      if (h.change || h.reasons.length) {
        labels.push(
          (h.change === "removed"
            ? "移除交接 "
            : h.change === "added"
              ? "新增交接 "
              : h.reasons.length
                ? "数据影响待核对 "
                : "交接变化 ") + handoffLabel(h),
        );
      }
  for (const input of inputs) labels.push(input.label + " · " + input.before + " → " + input.after);
  for (const call of calls) labels.push((call.kind === "added" ? "接入 " : "移除调用 ") + call.label);
  for (const row of rules)
    if (row.kind === "added") labels.push("新增 " + row.name + (row.after ? " · " + ruleLabel(row.after) : ""));
  for (const row of removed) labels.push("移除 " + row.name);
  for (const row of rules) if (row.kind === "syntax") labels.push(row.name + " · 逻辑待核对");
  if (!labels.length) {
    if (!edits.length) labels.push("源码一致");
    else if (rules.length) labels.push("涉及的函数语法树未变");
    else
      labels.push(
        edits
          .slice(0, 2)
          .map((c) => c.file)
          .join("、") + " · 文件变化",
      );
  }
  const procedures = rules
    .filter((r) => r.kind !== "unchanged")
    .slice(0, 64)
    .map((row) => ({
      name: row.name,
      source: row.source,
      text:
        row.before && row.after
          ? ruleLabel(row.before) + " → " + ruleLabel(row.after)
          : row.kind === "added"
            ? "新增" + (row.after ? " · " + ruleLabel(row.after) : "")
            : "逻辑待核对",
    }));
  return {
    from: before.revision,
    files: edits.length,
    labels: labels.slice(0, 3),
    more: Math.max(0, labels.length - 3),
    procedures,
  };
}

/** Resolve the reading side through real entry paths, without manufacturing a
 * caller edge between unrelated services that exchange data. */
export function consumerEntries(view: ArchitectureView, lineage: NonNullable<ArchitectureView["lineage"]>) {
  if (!lineage.handoffs.length || (!view.entries.length && !view.files.some((f) => f.requests?.length))) return;
  const files = new Map(view.files.map((f) => [f.file, f]));
  const marked = new Map<string, RuleChange>();
  const consumers = new Map<RuleChange, typeof lineage.handoffs>();
  const changes = new Map<string, ChangedFile>();
  for (const h of lineage.handoffs) {
    const { owner, ownerName, source } = h.reader;
    if (!owner || !ownerName) continue;
    const fn = files.get(owner.file)?.procedures?.find((p) => p.line === owner.line && p.name === ownerName);
    if (!fn) continue;
    const key = JSON.stringify([owner.file, owner.line, ownerName]);
    const marker = marked.get(key) ?? { name: ownerName, source: owner, kind: "syntax" as const };
    marked.set(key, marker);
    const uses = consumers.get(marker) ?? [];
    uses.push(h);
    consumers.set(marker, uses);
    const edit: ChangedFile = changes.get(owner.file) ?? { file: owner.file, kind: "edited", ranges: [] };
    edit.ranges.push({
      oldLength: 0,
      oldStart: 1,
      newLength: 1,
      newStart: source.file === owner.file ? source.line : owner.line,
    });
    changes.set(owner.file, edit);
  }
  if (!marked.size) return;
  const data = {
    ...view,
    round: {
      base: view.revision,
      startedAt: 0,
      rules: [...marked.values()],
      changes: [...changes.values()],
      relations: { modules: [], files: [] },
    },
  };
  const paths = architecturePaths(data, responsibilityMap(data));
  if (paths.limited) lineage.limited = true;
  let remaining = 128;
  for (const c of paths.checks) {
    if (c.status === "bypassed") continue;
    for (const h of consumers.get(c.change) ?? []) {
      const req = files
        .get(c.entry.file)
        ?.requests?.find((p) => p.title === c.title && p.handler === c.entry.line);
      if (
        req &&
        !c.links.length &&
        h.reader.source.file === c.entry.file &&
        (h.reader.source.line < req.line || h.reader.source.line > req.endLine)
      )
        continue;
      if (!remaining) {
        lineage.limited = true;
        return;
      }
      const entries = (h.consumers ??= []);
      if (entries.some((e) => e.title === c.title && e.source.file === c.entry.file)) continue;
      entries.push({ title: c.title, source: c.entry, links: c.links });
      remaining--;
    }
  }
}
