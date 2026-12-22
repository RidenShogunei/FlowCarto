import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BusinessChange } from "../businessChanges";
import { visibleFact } from "../changeTopics";
import type { drillScope } from "./changeScope";
import { ImpactNotes } from "./impactNotes";
import type { ReviewStatus, ReviewFilter } from "./reviewProgress";
import "./reviewBar.css";

const statusLabel: Record<ReviewStatus, string> = {
  new: "未读",
  again: "有更新",
  seen: "已看",
  confirmed: "已确认",
  todo: "待办",
};

const filterLabel: Record<ReviewFilter, string> = {
  all: "全部",
  changed: "有改动",
  unread: "未读",
  todo: "待办",
};

const kindLabel: Record<BusinessChange["kind"], string> = {
  added: "新增",
  removed: "删除",
  edited: "修改",
  unavailable: "不可读",
};

function shortFile(file: string) {
  const parts = file.split(/[/\\]/);
  return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : file;
}

function lineOf(item: BusinessChange) {
  return item.after?.line ?? item.before?.line ?? 1;
}

function summaryLine(item: BusinessChange) {
  const fact = visibleFact(item);
  return fact?.summary ?? item.explanation?.title ?? item.headline;
}

function detailBody(item: BusinessChange) {
  const fact = visibleFact(item);
  const parts: string[] = [];
  if (fact?.effect) parts.push(fact.effect);
  else if (item.explanation?.what) parts.push(item.explanation.what);
  if (item.explanation?.risk) parts.push(item.explanation.risk);
  else if (item.localReason) parts.push(item.localReason);
  return parts;
}

function moduleLine(item: BusinessChange) {
  return item.direct[0]?.title ?? item.explanation?.parentTitle ?? shortFile(item.file);
}

function matchesFilter(item: BusinessChange, filter: ReviewFilter, status: (i: BusinessChange) => ReviewStatus) {
  const s = status(item);
  switch (filter) {
    case "changed":
      return true;
    case "unread":
      return s === "new" || s === "again";
    case "todo":
      return s === "todo";
    default:
      return true;
  }
}

function shouldMarkSeenOnOpen(s: ReviewStatus) {
  return s !== "seen" && s !== "confirmed" && s !== "todo";
}

export function feedbackText(items: BusinessChange[], status: (i: BusinessChange) => ReviewStatus) {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    if (status(item) !== "todo") continue;
    const name = moduleLine(item);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(item.file + ":" + lineOf(item));
  }
  if (!groups.size) return "";
  return [
    "请逐项核对以下待处理改动，说明业务影响和修复建议，并列出需要回归的场景。",
    ...[...groups].map(([name, files]) => name + "\n" + files.map((f) => "  - " + f).join("\n")),
  ].join("\n\n");
}

async function copyText(text: string) {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* manual fallback */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.append(area);
    area.select();
    try {
      return document.execCommand("copy");
    } finally {
      area.remove();
    }
  } catch {
    return false;
  }
}

export function ReviewBar({
  items,
  status,
  mark,
  markAll,
  filter,
  setFilter,
  onFocus,
  focus,
  locateFile,
  scope,
  parentTitle,
}: {
  scope?: ReturnType<typeof drillScope>;
  parentTitle?: string;
  items: BusinessChange[];
  status: (item: BusinessChange) => ReviewStatus;
  mark: (item: BusinessChange, value: "new" | "seen" | "confirmed" | "todo") => void;
  markAll: () => void;
  filter: ReviewFilter;
  setFilter: (value: ReviewFilter) => void;
  focus?: BusinessChange;
  onFocus: (item: BusinessChange | undefined) => void;
  locateFile?: (file: string, line?: number) => void;
}) {
  const [fallback, setFallback] = useState("");
  const [copyHint, setCopyHint] = useState("");
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const counts = useMemo(() => {
    const tally = { new: 0, again: 0, seen: 0, confirmed: 0, todo: 0 };
    for (const item of items) tally[status(item)] += 1;
    return tally;
  }, [items, status]);

  const unreadTotal = counts.new + counts.again;

  const filtered = useMemo(() => items.filter((i) => matchesFilter(i, filter, status)), [items, filter, status]);

  const selected = focus;
  const [expanded, expand] = useState(false);
  const matches = scope?.rows.filter((x) => filtered.includes(x.item)) ?? [];
  const rows = expanded ? matches : matches.filter((r) => !r.exact).slice(0, 2);

  useEffect(
    () => () => {
      clearTimeout(copyTimer.current);
    },
    [],
  );

  const openItem = useCallback(
    (item: BusinessChange) => {
      onFocus(item);
      if (shouldMarkSeenOnOpen(status(item))) mark(item, "seen");
    },
    [mark, onFocus, status],
  );

  const closeDetail = useCallback(() => {
    onFocus(undefined);
  }, [onFocus]);

  useEffect(() => {
    if (!selected) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      closeDetail();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [selected, closeDetail]);

  const step = useCallback(
    (delta: number) => {
      if (!items.length) return;
      const index = selected ? items.findIndex((i) => i.key === selected.key) : -1;
      const next = index < 0 ? (delta > 0 ? 0 : items.length - 1) : (index + delta + items.length) % items.length;
      openItem(items[next]!);
    },
    [items, openItem, selected],
  );

  const nextUnread = useCallback(() => {
    if (!items.length) return;
    const start = selected ? items.findIndex((i) => i.key === selected.key) : -1;
    for (let offset = 1; offset <= items.length; offset += 1) {
      const item = items[(start + offset) % items.length]!;
      const s = status(item);
      if (s === "new" || s === "again") {
        openItem(item);
        return;
      }
    }
  }, [items, openItem, selected, status]);

  const onCopyFeedback = useCallback(async () => {
    const text = feedbackText(items, status);
    if (!text) return;
    clearTimeout(copyTimer.current);
    const ok = await copyText(text);
    setFallback(ok ? "" : text);
    setCopyHint(ok ? "已复制到剪贴板" : "复制失败，请手动全选下方文本");
    copyTimer.current = setTimeout(() => setCopyHint(""), 2800);
  }, [items, status]);

  const pickerValue = selected && filtered.includes(selected) ? selected.key : "";

  if (!items.length) {
    return (
      <div className="rb" role="region" aria-label="业务审阅">
        <p className="rb-empty">本轮暂无业务改动</p>
      </div>
    );
  }

  return (
    <div className="rb" role="region" aria-label="业务审阅">
      <div className="rb-head">
        <strong aria-label="审阅进度" title="查看改动不会自动确认">
          {scope ? "本层" : "人工审阅"} · 已看 {items.length - unreadTotal}/{items.length}
        </strong>
        <span className="rb-counts" aria-label="审阅统计">
          <span data-state="new">
            未读 {unreadTotal}
            {counts.again > 0 && <span data-state="again">（含 {counts.again} 处再改）</span>}
          </span>
          <span data-state="todo">待办 {counts.todo}</span>
          <span data-state="confirmed">已确认 {counts.confirmed}</span>
        </span>
        <select
          className="rb-filter"
          aria-label="筛选改动"
          value={filter}
          onChange={(e) => {
            closeDetail();
            setFilter(e.target.value as ReviewFilter);
          }}
        >
          {(Object.keys(filterLabel) as ReviewFilter[]).map((key) => (
            <option key={key} value={key}>
              {filterLabel[key]}
              {key === "unread" && unreadTotal ? ` (${unreadTotal})` : ""}
              {key === "todo" && counts.todo ? ` (${counts.todo})` : ""}
            </option>
          ))}
        </select>
        <div className="rb-pick">
          <select
            aria-label="选择改动"
            value={pickerValue}
            onChange={(e) => {
              const key = e.target.value;
              if (!key) {
                closeDetail();
                return;
              }
              const item = items.find((i) => i.key === key);
              if (item) openItem(item);
            }}
          >
            <option value="">
              选择一条改动…（{filtered.length}/{items.length}）
            </option>
            {filtered.map((item) => (
              <option key={item.key} value={item.key} data-state={status(item)}>
                [{statusLabel[status(item)]}] {kindLabel[item.kind]} · {summaryLine(item)} · {shortFile(item.file)}
              </option>
            ))}
          </select>
        </div>
        <div className="rb-nav">
          <button type="button" data-accent="true" disabled={!unreadTotal} onClick={nextUnread}>
            下一处未读
          </button>
          <button
            type="button"
            title="上一条改动（全部）"
            aria-label="上一条"
            disabled={!items.length}
            onClick={() => step(-1)}
          >
            ‹
          </button>
          <button
            type="button"
            title="下一条改动（全部）"
            aria-label="下一条"
            disabled={!items.length}
            onClick={() => step(1)}
          >
            ›
          </button>
          {unreadTotal > 0 && (
            <button type="button" onClick={() => markAll()}>
              {scope ? "本层标为已阅" : "全部标为已阅"}
            </button>
          )}
          <button type="button" disabled={!counts.todo} data-warn="true" onClick={onCopyFeedback}>
            复制待办反馈
          </button>
        </div>
        {copyHint && <span className="rb-copy-hint">{copyHint}</span>}
      </div>

      {scope && (
        <div className="rb-scope">
          <button className="rb-scope-toggle" aria-expanded={expanded} onClick={() => expand(!expanded)}>
            <b>{parentTitle}</b>
            <span>定位到步骤 {scope.exact} 处</span>
            {!!scope.other.length && <span>未定位到步骤 {scope.other.length} 处</span>}
            {!!(items.length - scope.exact - scope.other.length) && (
              <span>AI 定位 {items.length - scope.exact - scope.other.length} 处</span>
            )}
            <span>
              {expanded ? "收起" : "展开全部"} {expanded ? "⌃" : "⌄"}
            </span>
          </button>
          {(!selected || expanded) &&
            rows.map(({ item, label, detail }) => (
              <button type="button" key={item.key} className="rb-scope-row" onClick={() => openItem(item)}>
                <span>{label}</span>
                <b>{item.explanation?.title ?? summaryLine(item)}</b>
                <span>
                  {detail ?? item.explanation?.what ?? item.fact?.effect ?? item.structure ?? item.headline}
                </span>
                <code>
                  {shortFile(item.file)} · L{lineOf(item)} ›
                </code>
              </button>
            ))}
        </div>
      )}

      {selected && (
        <article key={selected.key} className="rb-detail" aria-label="改动摘要">
          <div className="rb-detail-head">
            <strong>{summaryLine(selected)}</strong>
            <span className="rb-badge" data-state={status(selected)}>
              {statusLabel[status(selected)]}
            </span>
            <span>{kindLabel[selected.kind]}</span>
            <button
              type="button"
              className="rb-loc"
              onClick={() => {
                if (shouldMarkSeenOnOpen(status(selected))) mark(selected, "seen");
                locateFile?.(selected.file, lineOf(selected));
              }}
            >
              {shortFile(selected.file)} · L{lineOf(selected)} ↗
            </button>
            <small>
              第 {items.indexOf(selected) + 1} / {items.length} 处
            </small>
            <button type="button" onClick={closeDetail}>
              收起
            </button>
          </div>
          <div className="rb-body">
            {(selected.oldText || selected.newText) && (
              <pre className="rb-diff">
                {selected.oldText && <span className="rb-old">− {selected.oldText}</span>}
                {selected.newText && <span>+ {selected.newText}</span>}
                {selected.clipped && "仅显示部分内容"}
              </pre>
            )}
            {detailBody(selected).map((row, i) => (
              <p key={i} className={i > 0 ? "rb-risk" : undefined}>
                {row}
              </p>
            ))}
            {!detailBody(selected).length && !selected.oldText && !selected.newText && (
              <p className="rb-risk">暂无补充说明，请打开源码位置核对差异。</p>
            )}
            <p className="rb-risk">所属位置 · {moduleLine(selected)}</p>
            <ImpactNotes item={selected} />
          </div>
          <div className="rb-actions" role="group" aria-label="审阅操作">
            <button type="button" className="rb-primary" onClick={() => mark(selected, "confirmed")}>
              确认无误
            </button>
            <button type="button" data-warn="true" onClick={() => mark(selected, "todo")}>
              标为待办
            </button>
            <button type="button" onClick={() => mark(selected, "new")}>
              标为未读
            </button>
            {shouldMarkSeenOnOpen(status(selected)) && (
              <button type="button" onClick={() => mark(selected, "seen")}>
                标为已阅
              </button>
            )}
          </div>
        </article>
      )}

      {fallback && (
        <>
          <button type="button" onClick={() => setFallback("")}>
            关闭复制文本
          </button>
          <textarea
            className="rb-fallback"
            readOnly
            aria-label="待办反馈文本"
            value={fallback}
            onFocus={(e) => e.currentTarget.select()}
          />
        </>
      )}
    </div>
  );
}
