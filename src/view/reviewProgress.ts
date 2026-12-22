import type { BusinessChange } from "../businessChanges";
import type { LogicAction } from "../projectLogic";
import type { ReviewPatch, ReviewValue } from "../reviewStore";
import { deterministicGroupId } from "../designRules";

export type ReviewStatus = ReviewValue | "again";
export type ReviewFilter = "all" | "changed" | "unread" | "todo";
export const versionOf = (item: BusinessChange) => item.reviewVersion ?? String(item.touched);
export function reviewIndex(entries: ReviewPatch[]) {
  const index = new Map<string, ReviewPatch>();
  for (const entry of entries) {
    index.set(entry.key, entry);
    index.set(entry.key + ":" + entry.version, entry);
  }
  return index;
}
export function statusOf(records: Map<string, ReviewPatch>, item: BusinessChange): ReviewStatus {
  const prior = records.get(item.key + ":" + versionOf(item)) ?? records.get(item.key);
  return !prior ? "new" : prior.version === versionOf(item) ? prior.value : "again";
}
export function relatedEdits(n: LogicAction, items: BusinessChange[]) {
  return items.filter(
    (item) =>
      item.direct.some((t) => n.id && (t.id === n.id || t.id.startsWith(n.id + "/"))) ||
      n.evidence.some((r) => {
        const ref = r.revision === item.after?.revision ? item.after : item.before;
        return ref && r.file === ref.file && r.line <= ref.endLine && ref.line <= r.endLine;
      }),
  );
}
export function visitRecord(n: LogicAction, items: BusinessChange[]): ReviewPatch {
  return {
    key: deterministicGroupId([n.capability?.key ?? n.id ?? n.title, ...items.map((i) => i.key)]),
    version: deterministicGroupId(items.map((i) => i.key + versionOf(i))),
    value: "seen",
  };
}
export function progress(
  items: BusinessChange[],
  status: (i: BusinessChange) => ReviewStatus,
  visited: boolean,
  filter: ReviewFilter,
) {
  const states = items.map(status);
  const unread = states.filter((v) => v === "new" || v === "again").length;
  const todo = states.filter((v) => v === "todo").length;
  const count = items.length,
    read = count - unread;
  const tone = !count
    ? undefined
    : states.includes("again")
      ? "again"
      : unread
        ? read
          ? "partial"
          : visited
            ? "visited"
            : "new"
        : todo
          ? "todo"
          : states.every((v) => v === "confirmed")
            ? "confirmed"
            : "seen";
  const amount = read + "/" + count;
  const text =
    tone === "again"
      ? count === 1
        ? "再次修改"
        : "更新 · " + amount
      : tone === "partial"
        ? "已看 " + amount
        : tone === "visited"
          ? "已进入 " + amount
          : tone === "new"
            ? count + " 处未读"
            : tone === "todo"
              ? todo + " 待处理"
              : tone === "confirmed"
                ? "✓ 已确认"
                : tone === "seen"
                  ? "已看 " + count + " 处"
                  : undefined;
  const dim = filter === "unread" ? !unread : filter === "todo" ? !todo : filter === "changed" ? !count : false;
  return { tone, text, dim, read, count, todo };
}
export type NodeProgress = ReturnType<typeof progress>;
