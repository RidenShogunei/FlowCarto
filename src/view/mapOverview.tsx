import { useEffect, useId, useRef, useState } from "react";
import { changeKind, isUnread, type MapData, type ReviewStart } from "./mapData";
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
    h = width < 620 ? 114 : 126,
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
        const count = m.items.length,
          unread = m.items.filter((c) => isUnread(review, c)).length;
        return (
          <button
            key={m.id}
            className="mo-node"
            aria-current={m.id === selected}
            data-dim={!!highlighted && !highlighted.includes(m.id)}
            title={m.title + " · " + m.summary}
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
              <code>M{String(i + 1).padStart(2, "0")}</code>
            </span>
            <strong>{m.title}</strong>
            <span>
              {count && unread < count
                ? unread
                  ? unread + " 处未读"
                  : "✓ 已看 " + count + " 处"
                : count + " 处改动"}
              {!!m.branches.length && <em>AI +{m.branches.length}</em>}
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
  const sorted = [...modules].sort((a, b) => b.items.length - a.items.length);
  const unread = items.filter((x) => isUnread(review, x)).length;
  const counts = (Object.keys(changeKind) as (keyof typeof changeKind)[])
    .map((kind) => ({ kind, count: items.filter((c) => c.kind === kind).length }))
    .filter((x) => x.count);
  return (
    <div className="mo-home">
      <div className="mo-main">
        <div className="mo-title">
          <h2>业务架构</h2>
          <span>{modules.length} 个主模块 · 点击模块展开上下游</span>
        </div>
        <OverviewGraph {...props} selected={props.selected ?? sorted[0]?.id} />
        <div className="mo-key">
          <span>→ 单向关系　↔ 双向关系</span>
          <button onClick={onFull}>查看全部 {relations.length} 条主模块关系 ↗</button>
        </div>
        <div className="mo-links">
          <button disabled={!branches.length} onClick={() => onReview({ scope: "branches" })}>
            <b>{branches.length}</b> AI 分支 <small>关联改动</small> ↗
          </button>
          <button disabled={!unplaced.length} onClick={() => onReview({ scope: "unplaced" })}>
            <b>{unplaced.length}</b> 待定位改动 ↗
          </button>
        </div>
      </div>
      <div className="mo-stats">
        <div className="mo-key">
          <code>{changes && "R" + changes.base + " → R" + changes.revision}</code>改动分布
        </div>
        <div className="mo-total">
          <b>{items.length}</b> 处改动　<b>{changes?.files ?? 0}</b> 个文件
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
              {changeKind[kind]} {count}
            </span>
          ))}
        </div>
        <h3>
          模块改动<small>含跨模块关联</small>
        </h3>
        {sorted.map((m) => (
          <button
            className="mo-stat"
            key={m.id}
            onClick={() => (m.items.length ? onReview({ moduleId: m.id }) : props.onModule(m.id))}
          >
            <span>
              {m.title}
              <b>{m.items.length}</b>
            </span>
            <i>
              <i style={{ width: (100 * m.items.length) / (items.length || 1) + "%" }} />
            </i>
          </button>
        ))}
        <h3>
          审阅进度
          <small>
            已看 {items.length - unread} / {items.length}
          </small>
        </h3>
        <button className="mo-action" disabled={!items.length} onClick={() => onReview({})}>
          全部改动 <span>→</span>
        </button>
        <button className="mo-action" disabled={!unread} onClick={() => onReview({ unread: true })}>
          只看未读 · {unread}
          <span>→</span>
        </button>
      </div>
    </div>
  );
}
