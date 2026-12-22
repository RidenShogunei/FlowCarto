import type { BusinessChange, BusinessChanges } from "../businessChanges";
import type { LogicAction, LogicLayer } from "../projectLogic";
import { relatedEdits } from "./reviewProgress";

const within = (id: string, ancestor?: string) => !!ancestor && (id === ancestor || id.startsWith(ancestor + "/"));

// An AI association is useful for finding the right step. It never changes
// the source-backed set or the user's read and confirmation records.
export function signals(item: BusinessChange) {
  const result: { id: string; label: string; detail: string; step?: boolean }[] = [];
  const note = item.explanation;
  if (item.attachment?.external) return result;
  const skipped = new Set(note?.judgments?.filter((x) => x.status === "excluded").map((x) => x.id));
  for (const t of item.possible) {
    if (t.site && t.outcome) result.push({ id: t.id, label: "调用条件变化", detail: t.outcome });
  }
  for (const j of note?.judgments ?? []) {
    if (j.status === "excluded" || result.some((x) => x.id === j.id)) continue;
    result.push({
      id: j.id,
      step: j.status === "step",
      label: j.status === "step" ? "AI 定位" : "条件影响",
      detail: j.when ? j.when + " · " + j.reason : j.reason,
    });
  }
  if (note?.patch) {
    result.push({
      id: note.patch.anchor,
      label: "分支接入",
      step: true,
      detail: note.title ? "接入「" + note.title + "」" : note.patch.when,
    });
    for (const t of note.patch.impacts)
      if (!skipped.has(t.id) && !result.some((x) => x.id === t.id))
        result.push({ id: t.id, label: "分支影响", detail: t.reason });
  }
  return result;
}

export function signalAt(node: LogicAction, item: BusinessChange) {
  return signals(item).find((s) => within(s.id, node.id));
}

export function localRows(n: LogicAction, changes: BusinessChanges) {
  const files = new Set(n.capability?.files.map((f) => changes.moved?.[f] ?? f));
  const direct = new Set(relatedEdits(n, changes.items));
  return changes.items.filter((i) => files.has(i.file) || direct.has(i));
}

// Parent-only edits stay visible in a separate list. A file match must
// never light every step in that file or count as a verified step match.
export function drillScope(parent: LogicAction, layer: LogicLayer, changes: BusinessChanges) {
  const local = new Set(localRows(parent, changes));
  const exact = layer.nodes.map((n) => new Set(relatedEdits(n, changes.items)));
  const rows = changes.items.flatMap((item) => {
    const hit = exact.findIndex((list) => list.has(item));
    const signal = signalAt(parent, item);
    const suggested = layer.nodes.find((n) => signalAt(n, item)?.step);
    if (!local.has(item) && !signal && hit < 0 && !suggested) return [];
    const node = hit < 0 ? suggested : layer.nodes[hit];
    const label =
      hit >= 0 ? node!.title : suggested ? "AI 定位 · " + suggested.title : (signal?.label ?? "模块内改动");
    return [{ item, node, label, exact: hit >= 0, detail: hit < 0 ? signal?.detail : undefined }];
  });
  return { rows, exact: rows.filter((x) => x.exact).length, other: rows.filter((x) => !x.node) };
}
