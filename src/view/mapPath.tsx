import { useEffect, useRef, useState, useId } from "react";
import {
  changeTitle,
  changeLine,
  changeKind,
  isUnread,
  type MapPathProps,
  type MapRelation,
  type MapModule,
} from "./mapData";
import "./mapPath.css";

type Peer = { node: MapModule; links: MapRelation[] };
function pathLayout(width: number, up: Peer[], down: Peer[]) {
  const vertical = width < 580 && up.length <= 2 && down.length <= 2;
  const both = up.length > 0 && down.length > 0;
  const margin = 16,
    gap = 54,
    h = 100;
  const w = vertical ? Math.min(230, (width - 3 * margin) / 2) : Math.min(234, width * (both ? 0.22 : 0.29));
  const centerWidth = Math.min(255, width * (vertical ? 0.78 : both ? 0.28 : 0.32));
  const height = vertical
    ? 2 * margin + h + (Number(up.length > 0) + Number(down.length > 0)) * (h + gap)
    : Math.max(248, Math.max(up.length, down.length) * (h + gap));
  const cx = (width - centerWidth) / 2;
  const center = {
    x: vertical || both || (!up.length && !down.length) ? cx : up.length ? 2 * cx - margin : margin,
    y: vertical ? margin + (up.length ? h + gap : 0) : (height - h) / 2,
    w: centerWidth,
  };
  function place(group: Peer[], incoming: boolean) {
    return group.map(({ node, links }, i) => {
      const f = (i + 0.5) / group.length;
      const x = vertical
        ? width / 2 + (i - (group.length - 1) / 2) * (w + margin) - w / 2
        : incoming
          ? margin
          : width - margin - w;
      const y = vertical
        ? incoming
          ? margin
          : height - margin - h
        : (height - h) / 2 + (i - (group.length - 1) / 2) * (h + gap);
      const sx = vertical
        ? incoming
          ? x + w / 2
          : center.x + center.w * f
        : incoming
          ? x + w
          : center.x + center.w;
      const sy = vertical ? (incoming ? y : center.y) + h : incoming ? y + h / 2 : center.y + h * f;
      const ex = vertical ? (incoming ? center.x + center.w * f : x + w / 2) : incoming ? center.x : x;
      const ey = vertical ? (incoming ? center.y : y) : incoming ? center.y + h * f : y + h / 2;
      const bend = Math.min(45, Math.abs(ex - sx) * 0.45);
      const d = vertical
        ? "M" + sx + " " + sy + " C" + sx + " " + (sy + 28) + " " + ex + " " + (ey - 28) + " " + ex + " " + ey
        : "M" + sx + " " + sy + " C" + (sx + bend) + " " + sy + " " + (ex - bend) + " " + ey + " " + ex + " " + ey;
      const caption = vertical
        ? { x: x + w / 2, y: incoming ? y + h + 24 : y - 24 }
        : ex - sx < 148
          ? { x: x + w / 2, y: y - 13 }
          : { x: (ex + sx) / 2, y: y + h / 2 + (i < group.length / 2 ? -24 : 24) };
      return { node, links, incoming, x, y, w, d, caption };
    });
  }
  return { center, peers: [...place(up, true), ...place(down, false)], height };
}
type Tab = "changes" | "branches" | "files";
export function MapPath({
  data,
  review,
  current,
  onBack,
  onModule,
  onReview,
  locateFile,
  onDrill,
  onWire,
}: MapPathProps) {
  const root = useRef<HTMLDivElement>(null),
    uid = useId();
  const [width, resize] = useState(0);
  const [tab, select] = useState<Tab>("changes");
  const [choice, choose] = useState<{ peer: string; incoming: boolean }>();
  useEffect(() => {
    const observer = new ResizeObserver(([e]) => {
      if (e.contentRect.width) resize(Math.floor(e.contentRect.width));
    });
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);
  function peers(incoming: boolean) {
    return data.modules.flatMap((node) => {
      const links = data.relations.filter((r) =>
        incoming ? r.from === node.id && r.to === current.id : r.to === node.id && r.from === current.id,
      );
      return links.length ? [{ node, links }] : [];
    });
  }
  const up = peers(true),
    down = peers(false);
  const size = Math.max(width, up.length > 2 || down.length > 2 ? 600 : 280);
  const layout = pathLayout(size, up, down);
  const choices = layout.peers.find((p) => p.node.id === choice?.peer && p.incoming === choice.incoming)?.links;
  const open = (itemKey?: string) => onReview({ moduleId: current.id, itemKey });
  const unread = current.items.filter((c) => isUnread(review, c));
  const card = (node: MapModule, pos: { x: number; y: number; w: number }, role: string) => (
    <button
      className="mp-node"
      data-current={node === current}
      style={{ left: pos.x, top: pos.y, width: pos.w }}
      title={node.title}
      disabled={node === current && !node.items.length}
      onClick={() => (node === current ? open() : onModule(node.id))}
    >
      <small>{role}</small>
      <strong>{node.title}</strong>
      <small>{node.items.length} 处改动</small>
    </button>
  );
  const tabs = [
    ["changes", "改动", current.items.length],
    ["branches", "AI 分支", current.branches.length],
    ["files", "文件", current.files.length],
  ] as const;
  return (
    <div className="mp">
      <div className="mp-main">
        <div className="mp-top">
          <button onClick={onBack} aria-label="返回上一级">
            ←
          </button>
          <h2>模块路径</h2>
          <select value={current.id} aria-label="切换模块" onChange={(e) => onModule(e.target.value)}>
            {data.modules.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
              </option>
            ))}
          </select>
        </div>
        <p>
          {layout.peers.length ? "点击相邻模块沿路径探索，点击连线说明查看依据" : "当前模块暂无直接上下游关系"}
        </p>
        <div className="mp-board" ref={root}>
          <div className="mp-track" style={{ height: layout.height, width: size }}>
            <svg width={size} height={layout.height} aria-hidden="true">
              {layout.peers.map(({ d, incoming }, i) => {
                const color = incoming ? "var(--changed-wire)" : "var(--caution)";
                return (
                  <g key={i}>
                    <marker id={uid + i} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                      <path d="M0 0L6 3L0 6Z" fill={color} />
                    </marker>
                    <path fill="none" stroke={color} strokeWidth="1.7" markerEnd={"url(#" + uid + i + ")"} d={d} />
                  </g>
                );
              })}
            </svg>
            {layout.peers.map((p) => (
              <div key={p.links[0].index}>
                {card(p.node, p, p.incoming ? "上游" : "下游")}
                <button
                  className="mp-label"
                  title={p.links.map((l) => l.label).join(" / ")}
                  style={{ left: p.caption.x, top: p.caption.y, maxWidth: Math.min(p.w, 180) }}
                  onClick={() =>
                    p.links.length === 1
                      ? onWire(p.links[0].index)
                      : choose({ peer: p.node.id, incoming: p.incoming })
                  }
                >
                  {p.links.length > 1 ? p.links.length + " 条关系" : p.links[0].label.split(" · ").at(-1)}
                </button>
              </div>
            ))}
            {card(current, layout.center, "当前模块")}
          </div>
        </div>
        {choices && (
          <div className="mp-choices">
            {choices.map((r) => (
              <button
                key={r.index}
                onClick={() => {
                  onWire(r.index);
                  choose(undefined);
                }}
              >
                {r.label} ↗
              </button>
            ))}
            <button onClick={() => choose(undefined)}>收起</button>
          </div>
        )}
        {!!current.items.length && (
          <div className="mp-next">
            <strong>接着审阅</strong>
            <small>{unread.length} 处未读</small>
            {unread.slice(0, 2).map((c) => (
              <button key={c.key} onClick={() => open(c.key)}>
                <b>{changeTitle(c)}</b>
                <small>
                  {changeKind[c.kind]} · L{changeLine(c)} ↗
                </small>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="mp-side">
        <div className="mp-top">
          <code>MODULE　/　{String(data.modules.indexOf(current) + 1).padStart(2, "0")}</code>
          {onDrill && <button onClick={onDrill}>原图下钻 ↗</button>}
        </div>
        <h2>{current.title}</h2>
        <p>{current.summary}</p>
        <div className="mp-tabs">
          {tabs.map(([name, label, n]) => (
            <button key={name} aria-pressed={name === tab} onClick={() => select(name)}>
              {label} {n}
            </button>
          ))}
        </div>
        <div className="mp-list" key={tab}>
          {tab === "files"
            ? current.files.map((file) => (
                <button key={file} onClick={() => locateFile?.(file)}>
                  {file} ↗
                </button>
              ))
            : current[tab === "branches" ? "branches" : "items"].map((c) => (
                <button key={c.key} onClick={() => open(c.key)}>
                  <strong>
                    {isUnread(review, c) ? "" : "✓ "}
                    {changeTitle(c)}
                  </strong>
                  <small>
                    {tab === "branches" ? "AI 推断" : changeKind[c.kind]} · {c.file} L{changeLine(c)} ↗
                  </small>
                </button>
              ))}
          {!tabs.find(([k]) => k === tab)?.[2] && <p>本模块暂无相关内容</p>}
        </div>
      </div>
    </div>
  );
}
