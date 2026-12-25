import { useEffect, useId, useRef, useState } from "react";
import { logicChanges, logicCounts } from "./logicChanges";
import { isUnread, latestChange, type MapData, type ReviewStart } from "./mapData";
import type { Review } from "./useReview";
import type { BusinessChanges } from "../businessChanges";
import "./mapOverview.css";

const icons = [
  <>
    <path d="M4 6h28L21 19v10l-6 3V19Z M10 13h16M25 24h8m-4-4v8" />
  </>,
  <>
    <circle cx="15" cy="15" r="11" />
    <path d="m23 23 9 9M8 15h4l3-6 3 11 2-5h3" />
  </>,
  <>
    <path d="m2 10 16-8 16 8-16 8ZM2 17l16 8 16-8M2 24l16 8 16-8" />
  </>,
  <>
    <path d="M4 5h28v21H16l-8 6v-6H4Z M9 16h4l3-6 4 11 3-5h4" />
  </>,
  <>
    <ellipse cx="18" cy="8" rx="13" ry="5" />
    <path d="M5 8v20a13 5 0 0 0 26 0V8M5 18a13 5 0 0 0 26 0" />
  </>,
  <>
    <path d="M4 31h28M7 26V15h4v11m5 0V4h4v22m5 0V10h4v16" />
  </>,
];

type Props = {
  data: MapData;
  review: Review;
  changes?: BusinessChanges;
  selected?: string;
  onModule: (id: string) => void;
  onReview: (start: ReviewStart) => void;
  onWire: (i: number) => void;
  onFull: () => void;
  highlighted?: string[];
};
function OverviewGraph({ data, review, onModule, selected, highlighted, onWire }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const uid = useId();
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([e]) => {
      if (e.contentRect.width) setWidth(Math.floor(e.contentRect.width));
    });
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);
  const { modules, relations } = data;
  const cols = Math.min(modules.length || 1, width < 330 ? 1 : width < 620 ? 2 : 3);
  const gap = width < 620 ? 24 : 42,
    h = width < 620 ? 132 : 144,
    w = (width - gap * (cols - 1)) / cols;
  const positions = modules.map((m, i) => {
    const row = Math.floor(i / cols),
      col = row % 2 ? cols - 1 - (i % cols) : i % cols;
    return { m, row, col, x: col * (w + gap), y: 36 + row * (h + 58) };
  });
  const byId = new Map(positions.map((p) => [p.m.id, p]));
  const rows = Math.ceil(modules.length / cols);
  const kinds = new Set<string>();
  return (
    <div ref={root} className="mo-graph" style={{ height: rows * (h + 58) - 12 }}>
      <svg aria-hidden="true" width="100%" height="100%">
        {width > 0 &&
          relations.map(({ from, to, index, label }) => {
            const a = byId.get(from)!,
              b = byId.get(to)!;
            const key = JSON.stringify([from, to].sort());
            if (kinds.has(key)) return null;
            kinds.add(key);
            const both = relations.some((e) => e.from === to && e.to === from);
            const dx = b.col - a.col,
              dy = b.row - a.row;
            const active = highlighted
              ? [from, to].every((s) => highlighted.includes(s))
              : from === selected || to === selected;
            const color = active ? "var(--accent)" : "var(--muted)";
            const id = uid + "arrow" + index;
            let d: string,
              caption = false,
              cy = 0;
            const cx = (a.x + b.x + w) / 2;
            if (dy === 0 && Math.abs(dx) === 1)
              d = "M" + (a.x + (dx > 0 ? w : 0)) + " " + (a.y + h / 2) + " h" + dx * gap;
            else if (dx === 0 && Math.abs(dy) === 1) {
              d = "M" + cx + " " + (a.y + (dy > 0 ? h : 0)) + " v" + dy * 58;
              cy = (a.y + b.y + h) / 2;
              caption = true;
            } else if (Math.abs(dx) === 2 && !dy) {
              cy = a.y - 22;
              d =
                "M" +
                (a.x + w / 2) +
                " " +
                a.y +
                " v-12 q0 -10 " +
                5 * dx +
                " -10 H" +
                (b.x + w / 2 - 5 * dx) +
                " q" +
                5 * dx +
                " 0 " +
                5 * dx +
                " 10 v12";
              caption = true;
            } else return null;
            const text = label.split(" · ").at(-1)!;
            return (
              <g key={key} onClick={() => onWire(index)}>
                <marker
                  id={id}
                  markerWidth="8"
                  markerHeight="8"
                  refX="7"
                  refY="4"
                  orient="auto-start-reverse"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M0 0L8 4L0 8Z" fill={color} />
                </marker>
                <path d={d} stroke="transparent" strokeWidth="16" fill="none">
                  <title>{label}</title>
                </path>
                <path
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={active ? 2 : 1.4}
                  markerEnd={"url(#" + id + ")"}
                  markerStart={both ? "url(#" + id + ")" : undefined}
                />
                {caption && width > 460 && (
                  <text x={cx} y={cy + 4} fill={color} textAnchor="middle">
                    {text.length > 10 ? text.slice(0, 9) + "…" : text}
                  </text>
                )}
              </g>
            );
          })}
      </svg>
      {positions.map(({ m, x, y }, i) => {
        const recent = latestChange(m, review);
        const unread = logicChanges(m.items, data.modules).filter((g) =>
          g.items.some((c) => isUnread(review, c)),
        ).length;
        return (
          <button
            key={m.id}
            className="mo-node"
            aria-current={m.id === selected}
            data-unread={unread > 0}
            data-dim={!!highlighted && !highlighted.includes(m.id)}
            title={[m.title, m.summary, recent].filter(Boolean).join(" · ")}
            onClick={() => onModule(m.id)}
            style={{ width: width ? w : "100%", height: h, left: x, top: y }}
          >
            <span>
              <svg
                width="28"
                height="28"
                viewBox="0 0 36 36"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
                strokeLinecap="round"
              >
                {icons[i % icons.length]}
              </svg>
              {m.items.length ? (
                <em title={m.items.length + " 处改动"}>{unread ? unread + " 未读" : "已读"}</em>
              ) : (
                <code>{m.steps.length ? m.steps.length + " 个步骤" : m.files.length + " 个文件"}</code>
              )}
            </span>
            <strong>{m.title}</strong>
            <span className="mo-summary">
              <small>{m.summary}</small>
              {recent && <small className="mo-update">{recent}</small>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function MapOverview(props: Props) {
  const { data, review, changes, onReview, onFull } = props;
  const { modules, relations, items, branches, unplaced } = data;
  const [showStats, toggleStats] = useState(false);
  const expanded = !!items.length && showStats;
  const groups = logicChanges(items, modules);
  const sorted = modules
    .map((m) => ({ m, count: logicChanges(m.items, modules).length }))
    .sort((a, b) => b.count - a.count);
  const unread = groups.filter((g) => g.items.some((c) => isUnread(review, c))).length;
  const counts = logicCounts(groups);
  return (
    <div className="mo-home" data-expanded={expanded}>
      <div className="mo-main">
        <div className="mo-title">
          <span>
            {modules.length} 个主模块<span className="mo-hint"> · 点击模块查看业务逻辑与源码</span>
          </span>
          {!!items.length && (
            <button className="mo-toggle" aria-expanded={expanded} onClick={() => toggleStats(!expanded)}>
              {expanded ? "收起概览" : "变化概览"}
              {unread > 0 && " · " + unread + " 未读"}
            </button>
          )}
        </div>
        <OverviewGraph {...props} />
        <div className="mo-key">
          <span>→ 单向关系　↔ 双向关系</span>
          {!!relations.length && <button onClick={onFull}>查看全部 {relations.length} 条关系 ↗</button>}
        </div>
        {(!!branches.length || !!unplaced.length) && (
          <div className="mo-links">
            {!!branches.length && (
              <button onClick={() => onReview({ scope: "branches" })}>
                审阅 AI 分支 <b>{logicChanges(branches, modules).length}</b> ↗
              </button>
            )}
            {!!unplaced.length && (
              <button onClick={() => onReview({ scope: "unplaced" })}>
                审阅待定位改动 <b>{logicChanges(unplaced, modules).length}</b> ↗
              </button>
            )}
          </div>
        )}
      </div>
      {expanded && (
        <div className="mo-stats">
          <div className="mo-key">
            <code>{changes && "R" + changes.base + " → R" + changes.revision}</code>变化概览
          </div>
          <div className="mo-total">
            <b>{groups.length}</b> 项审阅主题
          </div>
          <div className="mo-mix">
            {counts.map(({ kind, count }) => (
              <i key={kind} data-kind={kind} style={{ flex: count }} />
            ))}
          </div>
          <div className="mo-types">
            {counts.map(({ kind, count }) => (
              <span key={kind}>
                <i data-kind={kind} />
                {kind} {count}
              </span>
            ))}
          </div>
          <h3>
            模块改动<small>含跨模块关联</small>
          </h3>
          {sorted
            .filter((entry) => entry.count > 0)
            .map(({ m, count }) => (
              <button className="mo-stat" key={m.id} onClick={() => props.onModule(m.id)}>
                <span>
                  {m.title}
                  <b>{count}</b>
                </span>
                <i>
                  <i style={{ width: (100 * count) / (groups.length || 1) + "%" }} />
                </i>
              </button>
            ))}
          <h3>
            审阅进度
            <small>
              已看 {groups.length - unread} / {groups.length} 项
            </small>
          </h3>
          <button className="mo-action" disabled={!items.length} onClick={() => onReview({})}>
            审阅逻辑与架构 <span>→</span>
          </button>
          <button className="mo-action" disabled={!unread} onClick={() => onReview({ unread: true })}>
            只看未读 · {unread}
            <span>→</span>
          </button>
        </div>
      )}
    </div>
  );
}
