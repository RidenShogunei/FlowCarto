import { logicChanges } from "./logicChanges";
import { LogicReview } from "./logicReview";
import { useEffect, useRef, useState, useId } from "react";
import { changeTitle, changeLine, isUnread, type MapPathProps, type MapRelation, type MapModule } from "./mapData";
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
type Tab = "logic" | "changes" | "branches" | "files";
export function MapPath({
  data,
  review,
  current,
  initialStep,
  onStep,
  onModule,
  onReview,
  locateFile,
  renderEvidence,
  onDrill,
  onWire,
}: MapPathProps) {
  const root = useRef<HTMLDivElement>(null),
    uid = useId();
  const [width, resize] = useState(0);
  const [tab, select] = useState<Tab>("logic");
  const [stepId, chooseStep] = useState(initialStep);
  const step = current.steps.find((s) => (s.id ?? s.title) === stepId) ?? current.steps[0];
  const refs = step?.evidence.length ? step.evidence : current.evidence;
  const sidebar = useRef<HTMLDivElement>(null);
  const reveal = (next: Tab) => {
    select(next);
    const pane = sidebar.current;
    if (!pane) return;
    pane.scrollTop = 0;
    if (pane.offsetTop > 0 && getComputedStyle(pane.parentElement!).flexDirection === "column")
      pane.scrollIntoView({ block: "start" });
  };
  const selectLogic = (id?: string) => {
    chooseStep(id);
    onStep?.(id);
    reveal("logic");
  };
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
  const card = (node: MapModule, pos: { x: number; y: number; w: number }, role: string) => (
    <button
      className="mp-node"
      data-current={node === current}
      style={{ left: pos.x, top: pos.y, width: pos.w }}
      title={node.title}
      disabled={node === current && !onDrill}
      onClick={() => (node === current ? onDrill?.() : onModule(node.id))}
    >
      <small>{role}</small>
      <strong>{node.title}</strong>
      <small>
        {node === current && onDrill
          ? current.steps.length
            ? "展开流程图 ↗"
            : "打开分组 ↗"
          : node.files.length + " 个文件"}
      </small>
    </button>
  );
  const groups = logicChanges(current.items, data.modules);
  const tabs = [
    ["logic", "源码依据", refs.length],
    ["files", "文件", current.files.length],
    ["changes", "变化", groups.length],
    ["branches", "AI 分支", current.branches.length],
  ] as const;
  return (
    <div className="mp">
      <div className="mp-main">
        <div className="mp-top">
          <h2>业务逻辑</h2>
          <select value={current.id} aria-label="切换模块" onChange={(e) => onModule(e.target.value)}>
            {data.modules.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
              </option>
            ))}
          </select>
        </div>
        <section className="mp-logic">
          <h2>{current.title}</h2>
          <p>{current.summary}</p>
          {current.pending && <p className="mp-pending">{current.pending}</p>}
          <div className="mp-top">
            <strong>{current.steps.length ? "业务步骤 · " + current.steps.length : "模块依据"}</strong>
            {onDrill && (
              <button className="mp-drill" onClick={onDrill}>
                {current.steps.length ? "展开流程图 ↗" : "打开分组 ↗"}
              </button>
            )}
          </div>
          {current.steps.length ? (
            current.steps.map((s, i) => {
              const first = s.evidence[0];
              return (
                <button
                  key={s.id ?? i}
                  className="mp-step"
                  aria-pressed={step === s && tab === "logic"}
                  onClick={() => selectLogic(s.id ?? s.title)}
                >
                  <strong>
                    {s.addition ? "新增 · " : ""}
                    {s.title}
                  </strong>
                  <span>{s.rule}</span>
                  {s.pending && <small className="mp-pending">{s.pending}</small>}
                  {first && (
                    <small>
                      {first.file} · L{first.line}　查看代码 ↗
                    </small>
                  )}
                </button>
              );
            })
          ) : (
            <>
              {!current.pending && !onDrill && <p>暂无已核对的下层步骤，可先查看源码。</p>}
              {current.evidence.length > 0 && (
                <button className="mp-ref" onClick={() => selectLogic()}>
                  查看源码依据 · {current.evidence.length} 处
                </button>
              )}
              {!current.evidence.length && current.files.length > 0 && (
                <button className="mp-ref" onClick={() => reveal("files")}>
                  查看模块文件
                </button>
              )}
            </>
          )}
        </section>
        <section className="mp-relations">
          <strong>上下游关系</strong>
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
                      <path
                        fill="none"
                        stroke={color}
                        strokeWidth="1.7"
                        markerEnd={"url(#" + uid + i + ")"}
                        d={d}
                      />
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
        </section>
      </div>
      <div className="mp-side" ref={sidebar}>
        <div className="mp-tabs">
          {tabs.map(([name, label, n]) => (
            <button key={name} aria-pressed={name === tab} onClick={() => select(name)}>
              {label}
              {name === "logic" ? "" : " " + n}
            </button>
          ))}
        </div>
        {tab === "logic" ? (
          <div className="mp-code" key={JSON.stringify([step?.id, step?.title, refs])}>
            <strong>{step?.title ?? current.title}</strong>
            {step && !step.evidence.length && <p>本步骤暂无直接依据，下方为模块引用。</p>}
            {refs.length ? (
              renderEvidence ? (
                renderEvidence(refs)
              ) : (
                refs.map((ref, i) => (
                  <button key={i} onClick={() => locateFile?.(ref.file, ref.line)}>
                    {ref.file} · L{ref.line} ↗
                  </button>
                ))
              )
            ) : (
              <>
                <p>暂无行级源码依据。</p>
                {current.files.map((file) => (
                  <button key={file} onClick={() => locateFile?.(file, 1)}>
                    {file} ↗
                  </button>
                ))}
              </>
            )}
          </div>
        ) : (
          <div className="mp-list" key={tab}>
            {tab === "files" ? (
              current.files.map((file) => (
                <button key={file} onClick={() => locateFile?.(file, 1)}>
                  {file} ↗
                </button>
              ))
            ) : tab === "changes" ? (
              <LogicReview
                groups={groups}
                review={review}
                evidence={(c) => (
                  <button onClick={() => open(c.key)}>
                    {changeTitle(c)} · {c.file} L{changeLine(c)} ↗
                  </button>
                )}
              />
            ) : (
              current.branches.map((c) => (
                <button key={c.key} onClick={() => open(c.key)}>
                  <strong>
                    {isUnread(review, c) ? "" : "✓ "}
                    {changeTitle(c)}
                  </strong>
                  <small>
                    AI 推断 · {c.file} L{changeLine(c)} ↗
                  </small>
                </button>
              ))
            )}
            {!tabs.find(([k]) => k === tab)?.[2] && <p>本模块暂无相关内容</p>}
          </div>
        )}
      </div>
    </div>
  );
}
