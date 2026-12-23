import { useContext, useEffect, useRef, useState } from "react";
import type { BusinessChange } from "../businessChanges";
import type { ReviewPatch, ReviewValue } from "../reviewStore";
import { DesignChannel } from "./designBridge";
import { type ReviewFilter, reviewIndex, statusOf, versionOf, visitRecord } from "./reviewProgress";
import type { LogicAction } from "../projectLogic";

export type Review = ReturnType<typeof useReview>;
export function useReview(items: BusinessChange[]) {
  const channel = useContext(DesignChannel);
  const [records, setRecords] = useState(new Map<string, ReviewPatch>());
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [error, warn] = useState("");
  const [focusKey, select] = useState<string>();
  const focus = items.find((i) => i.key === focusKey);
  const onFocus = (item: BusinessChange | undefined) => select(item?.key);
  const serial = useRef(0);
  const queue = useRef(Promise.resolve());
  const active = !!items.length;
  function sync(patch?: ReviewPatch[]) {
    if (!channel) return;
    const request = ++serial.current;
    queue.current = queue.current.then(async () => {
      try {
        const entries = (await channel({ action: "reviews", patch })) as ReviewPatch[];
        if (request === serial.current) {
          setRecords(reviewIndex(entries));
          warn("");
        }
      } catch {
        warn("查看记录未同步，请检查工作区信任或本机存储。");
      }
    });
  }
  useEffect(() => {
    if (!active) {
      onFocus(undefined);
      setFilter("all");
      return;
    }
    const refresh = () => {
      if (!document.hidden) sync();
    };
    refresh();
    window.addEventListener("focus", refresh);
    const timer = setInterval(refresh, 8000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [channel, active]);
  function update(patch: ReviewPatch[]) {
    if (!patch.length) return;
    setRecords((prev) => {
      const next = new Map([...prev].filter(([k]) => k.includes(":")));
      for (const p of patch) {
        const slot = p.key + ":" + p.version;
        if (p.value === "new") next.delete(slot);
        else next.set(slot, p);
      }
      return reviewIndex([...next.values()]);
    });
    sync(patch);
  }
  const status = (i: BusinessChange) => statusOf(records, i);
  const entry = (item: BusinessChange, value: ReviewValue) => ({ key: item.key, value, version: versionOf(item) });
  const mark = (item: BusinessChange, value: ReviewValue) => update([entry(item, value)]);
  const unread = (item: BusinessChange) => ["new", "again"].includes(status(item));
  const see = (item: BusinessChange) => {
    if (unread(item)) mark(item, "seen");
  };
  function enter(n: LogicAction, list: BusinessChange[], container: boolean) {
    if (!list.length) return;
    if (container) {
      if (!visited(n, list)) update([visitRecord(n, list)]);
    } else see(list[0]);
  }
  function visited(n: LogicAction, list: BusinessChange[]) {
    if (!list.length) return false;
    const visit = visitRecord(n, list);
    return records.has(visit.key + ":" + visit.version);
  }
  return {
    items,
    filter,
    setFilter,
    status,
    mark,
    see,
    enter,
    visited,
    error,
    focus,
    onFocus,
    markAll: (list = items) => update(list.filter(unread).map((i) => entry(i, "seen"))),
  };
}
