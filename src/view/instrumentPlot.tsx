import { layoutReasons, type LayoutReason, type LayoutReport } from "../layoutDiagnostics";
import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type LogicLayer, type LogicAction, type LogicWire } from "../projectLogic";
import { logicLayout, liveLogicLayout, projectLayout } from "./logicLayout";
import { machineLayout } from "./machineLayout";
import { Icon } from "./instruments";
import { businessRoutes, isolateRoute } from "./businessRoutes";
import type { BusinessChange } from "../businessChanges";
import { drillScope, signalAt } from "./changeScope";
import { ReviewBar } from "./reviewBar";
import { progress, relatedEdits, type NodeProgress } from "./reviewProgress";
import type { Review } from "./useReview";
import "./reviewNodes.css";
import { applyDesign } from "../designRules";
import { capabilities } from "./moduleProjection";
import { ArchitectureMap } from "./architectureMap";
import { RouteOverview } from "./routeOverview";

export type Camera = {
  x: number;
  y: number;
  zoom: number;
  deps?: boolean;
  slots?: Map<string, number>;
  projectSlots?: Map<string, number>;
  route?: string;
  group?: string;
  moduleId?: string;
  scenario?: string;
};
export const nameKey = (node: LogicAction) => node.id ?? node.title;
export const wireKey = (layer: LogicLayer, e: LogicWire) =>
  JSON.stringify([nameKey(layer.nodes[e.from]), nameKey(layer.nodes[e.to]), e.label, e.kind, e.resume]);
export type Housing = { layer: LogicLayer; index: number; path: string };
const portId = (path: string) => "part-" + path.replaceAll("/", "-");
const two = (i: number) => String(i + 1).padStart(2, "0");
const roles = { entry: "入口", responsibility: "核心职责", outcome: "结果" };
let moving: ReturnType<Document["startViewTransition"]> | undefined;
export function transition(change: () => void) {
  if (
    !document.startViewTransition ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    document.hidden
  ) {
    change();
    return;
  }
  moving?.skipTransition();
  const next = document.startViewTransition(() => flushSync(change));
  moving = next;
  void next.ready.catch(() => {});
  void next.finished.finally(() => {
    if (moving === next) moving = undefined;
  });
}

function Context({ shell, select }: { shell: Housing; select: (index?: number) => void }) {
  const { layer, index, path } = shell;
  const before = layer.edges.filter((e) => !e.resume && e.to === index).map((e) => e.from);
  const after = layer.edges
    .filter((e) => !e.resume && e.from === index)
    .map((e) => e.to)
    .filter((i) => !before.includes(i));
  const local = layer.nodes[index].addition === "local";
  const adjacent = before.length + after.length === 0;
  const item = (i: number, label: string) =>
    i == null || !layer.nodes[i] ? (
      <span />
    ) : (
      <button
        type="button"
        style={{ viewTransitionName: portId(path + "/" + i) }}
        title={layer.nodes[i].title}
        onClick={() => select(i)}
      >
        <small>{!local && layer.nodes[index].addition ? "关联" : label}</small>
        <span>{layer.nodes[i].title}</span>
      </button>
    );
  const group = (ids: number[], label: string) =>
    ids.length ? (
      <div className="pl-module-peers">
        {ids.map((i) => (
          <div key={i}>{item(i, label)}</div>
        ))}
      </div>
    ) : (
      <span />
    );
  return (
    <div className="pl-context">
      {local
        ? group(before, "调用方")
        : item(
            adjacent ? index - 1 : before[0],
            adjacent ? "同层" : before.length > 1 ? "上游 · " + before.length : "上游",
          )}
      <button type="button" className="pl-shell-title" onClick={() => select()} title="收起当前模块">
        <Icon name="box" />
        <b>{layer.nodes[index].title}</b>
        <Icon name="return" size={14} />
      </button>
      {local
        ? group(after, "调用目标")
        : item(
            adjacent ? index + 1 : after[0],
            adjacent ? "同层" : after.length > 1 ? "下游 · " + after.length : "下游",
          )}
    </div>
  );
}

export type PlotProps = Parameters<typeof ExpandedPlot>[0];
export function LogicPlot(props: PlotProps) {
  const { review, changes, locateFile } = props;
  if (!review || !changes?.items.length || (props.path === "project" && props.layer.architecture))
    return <PlotBody {...props} />;
  let parent = props.reviewParent;
  if (parent?.capability && props.design && props.projectLayer) {
    const id = parent.capability.key;
    const { modules } = applyDesign(props.design, capabilities(props.projectLayer));
    const match = modules.find((m) => m.id === id);
    if (match)
      parent = { ...parent, title: match.title, capability: { ...parent.capability, files: match.files } };
  }
  const scope = parent && drillScope(parent, props.layer, changes);
  const items = scope ? scope.rows.map((x) => x.item) : review.items;
  const focus = items.find((i) => i.key === review.focus?.key);
  return (
    <section className="review-graph">
      {!!items.length && (
        <ReviewBar
          {...review}
          items={items}
          focus={focus}
          markAll={() => review.markAll(items)}
          scope={scope}
          parentTitle={parent?.title}
          locateFile={locateFile}
        />
      )}
      {review.error && <small role="alert">{review.error}</small>}
      <PlotBody {...props} reviewItems={props.reviewItems ?? ((n) => relatedEdits(n, changes.items))} />
    </section>
  );
}

function reviewNodes(props: PlotProps) {
  const { review, layer, reviewItems } = props;
  if (!review || !reviewItems) return props;
  const sets = layer.nodes.map(reviewItems);
  const nodes = new Map(
    layer.nodes.map((n, i) => [n, progress(sets[i], review.status, review.visited(n, sets[i]), review.filter)]),
  );
  const focused = sets.findIndex(
    (list, i) =>
      list.some((item) => item.key === review.focus?.key) ||
      (!!review.focus && !!signalAt(layer.nodes[i], review.focus)),
  );
  return {
    ...props,
    selected: focused < 0 ? props.selected : nameKey(layer.nodes[focused]),
    nodeProgress: (n: LogicAction) => nodes.get(n),
    onNode: (i: number) => {
      if (review.focus && !sets[i].includes(review.focus) && !signalAt(layer.nodes[i], review.focus))
        review.onFocus(undefined);
      review.enter(layer.nodes[i], sets[i], (props.reviewContainer ?? props.childrenAt)(i));
      props.onNode(i);
    },
  };
}
function ReviewedPlot(props: PlotProps) {
  return <ExpandedPlot {...reviewNodes(props)} />;
}
function PlotBody(props: PlotProps) {
  const { layer, camera } = props;
  const routes = props.path === "project" ? businessRoutes(layer) : [];
  const [view, setView] = useState(camera.route);
  const subCamera = useRef(new Map<string, Camera>());
  if (props.path === "project" && layer.architecture) return <ArchitectureMap {...props} Plot={ReviewedPlot} />;
  if (!routes.length) return <ReviewedPlot {...props} />;
  const key = (i: number) => (i < 0 ? "other" : "entry/" + layer.nodes[i].title);
  const choose = (next?: string) => {
    camera.route = next;
    setView(next);
  };
  const current = routes.find((r) => key(r.entry) === view);
  const all = view === "all";
  const reviewed = reviewNodes(props);
  const selected = current && current.entry >= 0 ? layer.nodes[current.entry].title : "其他接入与新增";
  const active = current && isolateRoute(layer, current.ids);
  if (current && view && !subCamera.current.has(view)) subCamera.current.set(view, { x: 0, y: 0, zoom: 1 });
  return (
    <section className="br-frame">
      <div className="br-toolbar">
        <strong>{current ? selected : all ? "全部连线" : "全局业务 · " + routes.length + " 组"}</strong>
        {(current || all) && <button onClick={() => choose()}>返回业务总览</button>}
        {!all && <button onClick={() => choose("all")}>全部连线</button>}
      </div>
      {all ? (
        <ReviewedPlot key="all" {...props} />
      ) : current && active ? (
        <ReviewedPlot
          {...props}
          key={view}
          camera={subCamera.current.get(view!)!}
          layer={active.layer}
          hasChange={(item) =>
            "from" in item
              ? props.hasChange(layer.edges[active.wireIds[active.layer.edges.indexOf(item)]])
              : props.hasChange(item)
          }
          onNode={(i) => props.onNode(current.ids[i])}
          onWire={(i) => props.onWire(active.wireIds[i])}
          onContext={(i) => props.onContext(i === undefined ? undefined : current.ids[i])}
          childrenAt={(i) => props.childrenAt(current.ids[i])}
        />
      ) : (
        <RouteOverview
          layer={layer}
          routes={routes}
          inspect={reviewed.onNode}
          nodeProgress={reviewed.nodeProgress}
          open={(i) => choose(key(routes[i].entry))}
          hasChange={props.hasChange}
          affected={props.affected}
          summary={props.changeSummary}
          label={props.changeLabel}
          selected={props.selected}
        />
      )}
    </section>
  );
}

function ExpandedPlot({
  layer,
  selected,
  onNode,
  onWire,
  hasChange,
  affected,
  changeFocus,
  candidate,
  changeLabel,
  changeSummary,
  nodeProgress,
  center,
  camera,
  partial,
  path,
  shell,
  onContext,
  scene,
  childrenAt,
  onLayout,
}: {
  review?: Review;
  reviewParent?: LogicAction;
  projectLayer?: LogicLayer;
  childLayer?: (index: number) => LogicLayer | undefined;
  renderEvidence?: import("./mapData").MapPathProps["renderEvidence"];
  reviewItems?: (n: LogicAction) => BusinessChange[];
  reviewContainer?: (i: number) => boolean;
  nodeProgress?: (n: LogicAction) => NodeProgress | undefined;
  design?: import("../designRules").Design;
  supplement?: (revision: number, key: string | number) => void;
  evidenceReport?: import("../flowEvidence").EvidenceReport;
  changes?: import("../businessChanges").BusinessChanges;
  locateFile?: (file: string, line?: number) => void;
  onLayout?: (report: LayoutReport) => void;
  camera: Camera;
  partial: boolean;
  path: string;
  shell?: Housing;
  onContext: (index?: number) => void;
  layer: LogicLayer;
  selected?: string;
  onNode: (i: number) => void;
  onWire: (i: number) => void;
  hasChange: (item: LogicAction | LogicWire) => boolean;
  affected: (item: LogicAction) => boolean;
  changeFocus?: (node: LogicAction) => boolean;
  candidate?: (node: LogicAction) => boolean;
  changeLabel?: (node: LogicAction) => string | undefined;
  changeSummary?: (node: LogicAction) => string | undefined;
  center?: number;
  scene?: string;
  childrenAt: (index: number) => boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | undefined>(undefined);
  const [size, resize] = useState({ w: 840, h: 510 });
  const [zoom, magnify] = useState(camera.zoom);
  const [hover, setHover] = useState<number>();
  const [overWire, setWire] = useState<number>();
  const [deps, dependencies] = useState(camera.deps ?? !layer.edges.some((e) => e.kind !== "shared"));
  const recovered = useRef(false);
  const machine = path === "machine";
  const structural = machine || layer.nodes.some((n) => !n.addition && (!!n.part || n.icon));
  const compact = structural || path.startsWith("machine/");
  const filterDeps = path.startsWith("machine") && layer.edges.some((e) => e.kind === "shared");
  const edgeList = layer.edges
    .map((_, i) => i)
    .filter((i) => !filterDeps || deps || layer.edges[i].kind !== "shared");
  const graph = { ...layer, edges: edgeList.map((i) => layer.edges[i]) };
  const topology = JSON.stringify([
    graph.nodes.map((n) => [nameKey(n), n.projectRole]),
    graph.edges.map((e) => [e.from, e.to, e.label, e.resume]),
  ]);
  const space = size.w - 8,
    height = size.h - 12;
  const { drawing, report } = useMemo(() => {
    const started = performance.now();
    let reason: LayoutReason = "normal";
    const draw = () => {
      if (compact) {
        reason = "components";
        return machineLayout(graph, space, height);
      }
      if (!layer.architecture && camera.projectSlots && (space >= 640 || !partial)) {
        reason = "fixed";
        return projectLayout(graph, space, camera.projectSlots, height, !partial);
      }
      if (!layer.architecture && camera.slots) {
        reason = "fixed";
        return liveLogicLayout(graph, space, camera.slots);
      }
      return logicLayout(graph, space, true, height, (value) => {
        reason = value;
      });
    };
    const drawing = draw();
    const report: LayoutReport = {
      reason,
      elapsedMs: Math.round(performance.now() - started),
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      collapsed: drawing.wires.filter((w) => w.w === 14).length,
    };
    return { drawing, report };
  }, [camera, topology, space, height, partial, compact, graph.business]);
  const sent = useRef<LayoutReport | undefined>(undefined);
  useEffect(() => {
    if (!onLayout || !layer.business || sent.current === report) return;
    sent.current = report;
    onLayout(report);
  }, [report, onLayout, layer.business]);
  const reason = layoutReasons[report.reason];
  const hint = ["fixed", "components", "normal"].includes(report.reason) ? reason : "备用布局 · " + reason;
  const fit = Math.min(space / drawing.width, height / drawing.height);
  const auto = Math.min(1, Math.max(layer.architecture ? 0.96 : layer.business ? 0.83 : 0.9, fit));
  const minimum = Math.max(0.3, Math.min(0.8, fit));
  const scale = Math.min(1.75, Math.max(minimum, auto * zoom));
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  useLayoutEffect(() => {
    const el = box.current!;
    function measure() {
      const w = el.clientWidth,
        h = el.clientHeight;
      if (w > 0 && h > 0) resize((old) => (w === old.w && h === old.h ? old : { w, h }));
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = box.current!;
    if (size.w !== el.clientWidth || size.h !== el.clientHeight || !size.w) return;
    if (!recovered.current) {
      el.scrollTo(camera.x, camera.y);
      recovered.current = true;
    }
    camera.zoom = zoom;
  }, [size, zoom, camera]);
  // A rule can be outside the viewport in a narrow editor. Reveal it only
  // when the user selects it or resizes, leaving the camera alone on saves.
  const selectedIndex = layer.nodes.findIndex((n) => nameKey(n) === selected);
  useLayoutEffect(() => {
    if (!layer.business || selectedIndex < 0) return;
    const el = box.current!,
      block = el.querySelector<HTMLElement>('[data-id="' + selectedIndex + '"]');
    if (!block) return;
    const viewport = el.getBoundingClientRect(),
      rect = block.getBoundingClientRect();
    const adjust = (start: number, end: number, a: number, b: number) =>
      center || start < a || end > b ? (start + end - a - b) / 2 : 0;
    const dx = adjust(rect.left, rect.right, viewport.left, viewport.right);
    const dy = adjust(rect.top, rect.bottom, viewport.top, viewport.bottom);
    if (dx || dy) el.scrollBy(dx, dy);
  }, [size, selectedIndex, selected, layer.business, center]);
  const focus = hover ?? selectedIndex;
  const wire = overWire != null ? layer.edges[overWire] : layer.edges.find((e) => wireKey(layer, e) === selected);
  const inScene = (e: LogicWire) =>
    !!scene && layer.nodes[e.from].scenes?.includes(scene) && layer.nodes[e.to].scenes?.includes(scene);
  const reviewing = changeFocus && layer.nodes.some(changeFocus) ? changeFocus : undefined;
  const lit = (e: LogicWire) =>
    wire === e ||
    (reviewing
      ? reviewing(layer.nodes[e.from]) && reviewing(layer.nodes[e.to])
      : e.from === focus || e.to === focus);
  const related = (i: number) => graph.edges.some((e) => lit(e) && (e.from === i || e.to === i));
  const tone = (e: LogicWire) =>
    lit(e) || (focus === -1 && !wire && inScene(e)) ? "active" : !reviewing && hasChange(e) ? "changed" : "normal";
  const highlighted = scene && layer.nodes.some((n) => n.scenes?.includes(scene)) ? scene : undefined;
  const describe = (e: LogicWire) =>
    layer.nodes[e.from].title +
    (e.resume ? " · 用户继续 → " : e.integration === "shared" || e.relation === "shares" ? " · " : " → ") +
    layer.nodes[e.to].title +
    " · " +
    e.label;
  const detail =
    overWire != null && layer.edges[overWire]
      ? describe(layer.edges[overWire])
      : focus >= 0
        ? layer.nodes[focus]?.rule
        : undefined;
  return (
    <div
      className="pl-plot"
      data-machine={machine}
      data-business={!!layer.business}
      data-shell={!!shell}
      data-compact={compact}
      data-condensed={drawing.condensed || undefined}
      style={shell ? { viewTransitionName: portId(path) } : undefined}
    >
      {shell && <Context shell={shell} select={onContext} />}
      <div
        className="pl-scroll"
        ref={box}
        onScroll={(e) => {
          camera.x = e.currentTarget.scrollLeft;
          camera.y = e.currentTarget.scrollTop;
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || e.pointerType === "touch" || (e.target as Element).closest("button")) return;
          const el = e.currentTarget;
          drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
          el.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (drag.current && e.currentTarget.hasPointerCapture(e.pointerId)) {
            const d = drag.current;
            e.currentTarget.scrollTo(d.left + d.x - e.clientX, d.top + d.y - e.clientY);
          }
        }}
        onLostPointerCapture={() => {
          drag.current = undefined;
        }}
      >
        <div className="pl-fit" style={{ width: drawing.width * scale, height: drawing.height * scale }}>
          <div
            className="pl-inner"
            data-rows={drawing.rows}
            data-project={!layer.architecture && !!camera.projectSlots}
            data-horizontal={!!drawing.rows && !!drawing.headings}
            data-compact={!!drawing.rows && !!drawing.headings && drawing.width < 790}
            style={{ width: drawing.width, height: drawing.height, transform: "scale(" + scale + ")" }}
          >
            {drawing.headings?.map((heading) => (
              <span className="pl-column" key={heading.title} style={{ left: heading.x }}>
                {heading.title}
              </span>
            ))}
            <svg width={drawing.width} height={drawing.height} className="pl-lines" aria-hidden="true">
              <defs>
                <linearGradient id={id + "beam"} gradientUnits="userSpaceOnUse" x1="0" x2={drawing.width}>
                  <stop stopColor="var(--a,var(--accent))" />
                  <stop offset=".52" stopColor="var(--b,var(--accent))" />
                  <stop offset="1" stopColor="var(--c,var(--accent))" />
                </linearGradient>
                {["normal", "active", "changed", "resume"].map((c) => (
                  <marker
                    id={id + c}
                    key={c}
                    markerWidth="8"
                    markerHeight="8"
                    refX="8"
                    refY="4"
                    orient="auto"
                    markerUnits="userSpaceOnUse"
                  >
                    <path d="M0 0L8 4L0 8Z" className={"pl-end " + c} />
                  </marker>
                ))}
                <marker
                  id={id + "source"}
                  markerWidth="12"
                  markerHeight="12"
                  refX="6"
                  refY="6"
                  markerUnits="userSpaceOnUse"
                >
                  <circle cx="6" cy="6" r="3.4" fill="var(--paper)" stroke="var(--a)" strokeWidth="1.5" />
                </marker>
              </defs>
              {drawing.wires.map((w) => {
                const i = edgeList[w.id],
                  e = layer.edges[i],
                  c = tone(e);
                return (
                  <g
                    key={i}
                    data-tone={c}
                    data-kind={e.kind}
                    data-relation={e.relation}
                    data-resume={e.resume}
                    data-integration={e.integration}
                    opacity={c === "normal" && (reviewing || focus >= 0 || wire || highlighted) ? 0.24 : 1}
                  >
                    <path className="pl-pipe" d={w.path} fill="none" />
                    <path
                      d={w.path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth="12"
                      pointerEvents="stroke"
                      style={{ cursor: "pointer" }}
                      onClick={() => onWire(i)}
                      onPointerEnter={() => setWire(i)}
                      onPointerLeave={() => setWire(undefined)}
                    />
                    <path
                      d={w.path}
                      fill="none"
                      className={"pl-wire " + c}
                      style={
                        c === "normal" && !e.integration && !e.resume
                          ? { stroke: "url(#" + id + "beam)" }
                          : undefined
                      }
                      markerStart={"url(#" + id + "source)"}
                      markerEnd={
                        e.integration === "shared" || e.relation === "shares"
                          ? undefined
                          : "url(#" +
                            id +
                            (e.integration ? "changed" : e.resume && c === "normal" ? "resume" : c) +
                            ")"
                      }
                    />
                  </g>
                );
              })}
            </svg>
            {drawing.nodes.map((p) => {
              const n = layer.nodes[p.id],
                review = nodeProgress?.(n),
                impact = affected(n) && !review?.count,
                changed = !!review?.count || impact || hasChange(n),
                chosen = focus === p.id;
              const summary = changeSummary?.(n);
              const useChangeSummary = !n.rule && !!summary;
              const matched = highlighted && n.scenes?.includes(highlighted);
              const neighbor = related(p.id);
              const muted = reviewing
                ? !reviewing(n)
                : focus >= 0 || wire
                  ? !neighbor && !chosen
                  : !!highlighted && !matched;
              const ref = n.evidence[0],
                label =
                  layer.architecture && n.capability
                    ? n.role
                    : n.awaitingInput
                      ? "等待输入"
                      : n.projectRole
                        ? roles[n.projectRole]
                        : n.part === "flow"
                          ? "流程"
                          : n.part === "module"
                            ? "组件"
                            : n.part === "file"
                              ? "文件"
                              : n.part === "block"
                                ? "代码块"
                                : n.part === "call"
                                  ? "调用"
                                  : n.part === "symbol"
                                    ? "定义"
                                    : n.part === "statement"
                                      ? "语句"
                                      : "步骤";
              const icon =
                n.icon ?? (n.capability ? "box" : n.part === "call" ? "arrow" : n.part ? "code" : "branch");
              return (
                <div
                  className="pl-block"
                  data-id={p.id}
                  data-role={n.projectRole}
                  data-awaiting={n.awaitingInput || undefined}
                  data-addition={n.addition}
                  key={nameKey(n)}
                  data-active={chosen}
                  data-end={neighbor || !!matched}
                  data-dim={muted}
                  data-changed={changed}
                  data-impact={impact}
                  data-review={review?.tone}
                  data-review-dim={review?.dim || undefined}
                  data-todo={review?.todo || undefined}
                  style={{
                    viewTransitionName: portId(path + "/" + p.id),
                    width: p.w,
                    height: p.h,
                    left: p.x - p.w / 2,
                    top: p.y - p.h / 2,
                  }}
                >
                  <button
                    type="button"
                    className="pl-action"
                    title={
                      (n.returnTo !== undefined ? "回到已有调用" : n.terminal ? "查看源码" : "展开") +
                      " · " +
                      n.title +
                      "\n" +
                      (review?.text
                        ? review.text + (review.todo ? " · " + review.todo + " 待处理" : "") + "\n"
                        : "") +
                      (summary ? "本轮改动 · " + summary + "\n" : "") +
                      n.rule
                    }
                    aria-pressed={chosen}
                    onPointerEnter={() => setHover(p.id)}
                    onPointerLeave={() => setHover(undefined)}
                    onFocus={(e) => {
                      if (e.currentTarget.matches(":focus-visible")) setHover(p.id);
                    }}
                    onBlur={() => setHover(undefined)}
                    onClick={() => onNode(p.id)}
                  >
                    <span className="pl-node-cap">
                      <Icon name={icon} size={machine ? 19 : 14} />
                      {n.addition === "branch"
                        ? "AI 新增分支"
                        : n.addition === "module"
                          ? "新增逻辑"
                          : n.addition === "local"
                            ? "本地模块"
                            : n.addition === "optional"
                              ? "可选步骤 " + two(p.id)
                              : n.addition && n.part === "file" && n.projectRole !== "entry"
                                ? n.title.endsWith("__init__.py")
                                  ? "包定义"
                                  : "文件 " + two(p.id)
                                : machine
                                  ? "M-" + two(p.id)
                                  : label + " " + two(p.id)}
                      <Icon
                        name={n.returnTo !== undefined ? "return" : n.terminal ? "code" : "expand"}
                        size={14}
                      />
                    </span>
                    <strong>{n.title}</strong>
                    {layer.business ? (
                      <span className="pl-meaning" data-fact={useChangeSummary}>
                        {(useChangeSummary ? summary : n.rule) || "细节待核对"}
                      </span>
                    ) : machine ? (
                      <span className="pl-unit-info">
                        {n.count} 个文件
                        <i />
                        {n.scenes?.length ? n.scenes.length + " 条流程" : "源码索引"}
                      </span>
                    ) : (
                      <code>
                        {n.icon
                          ? n.output
                          : ref &&
                            ref.file.split("/").at(-1) +
                              " · L" +
                              ref.line +
                              (ref.endLine > ref.line ? "–" + ref.endLine : "")}
                        {childrenAt(p.id) ? "  ›" : ""}
                      </code>
                    )}
                    {review && review.count > 1 && review.read < review.count && (
                      <span className="rv-meter" aria-hidden="true">
                        <i style={{ width: (100 * review.read) / review.count + "%" }} />
                      </span>
                    )}
                    {changed && (
                      <em>
                        {review?.text ??
                          changeLabel?.(n) ??
                          (impact
                            ? candidate?.(n)
                              ? "候选位置"
                              : "可能影响"
                            : layer.business
                              ? "有改动"
                              : "变更")}
                      </em>
                    )}
                  </button>
                </div>
              );
            })}
            {drawing.wires.map((p) => {
              const i = edgeList[p.id],
                e = layer.edges[i],
                title = describe(e);
              return (
                <button
                  key={i}
                  type="button"
                  className={"pl-label " + tone(e)}
                  data-resume={e.resume}
                  data-integration={e.integration}
                  data-junction={!!layer.business && p.w <= 16}
                  aria-pressed={wire === e}
                  style={{ left: p.x, top: p.y, maxWidth: compact ? 16 : p.w }}
                  title={title}
                  aria-label={title}
                  onPointerEnter={() => setWire(i)}
                  onPointerLeave={() => setWire(undefined)}
                  onFocus={(e) => {
                    if (e.currentTarget.matches(":focus-visible")) setWire(i);
                  }}
                  onBlur={() => setWire(undefined)}
                  onClick={() => onWire(i)}
                >
                  <span>{e.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="pl-instrument-bar">
        {filterDeps && (
          <button
            type="button"
            className="pl-deps"
            aria-pressed={deps}
            title="同时显示类型、导入和导出的静态依赖"
            onClick={() => {
              camera.deps = !deps;
              dependencies(!deps);
            }}
          >
            <i />
            静态依赖
          </button>
        )}
        <span title={detail}>
          {detail ??
            (machine
              ? "选择组件查看内部结构"
              : layer.edges.length
                ? "点击连线查看依据"
                : layer.nodes.some((n) => n.part === "flow")
                  ? "选择流程查看本组件参与的步骤"
                  : layer.nodes.some((n) => n.icon)
                    ? "选择文件或组件查看实现"
                    : "按源码位置排列")}
        </span>
        <div className="pl-zoom">
          <button
            type="button"
            aria-label="缩小"
            disabled={scale <= minimum}
            onClick={() => magnify((scale - 0.1) / auto)}
          >
            −
          </button>
          <button
            type="button"
            title={hint + " · " + report.elapsedMs + " ms · 折叠标签 " + report.collapsed + " 个"}
            aria-label="恢复缩放"
            onClick={() => magnify(1 / auto)}
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            aria-label="放大"
            disabled={scale >= 1.75}
            onClick={() => magnify((scale + 0.1) / auto)}
          >
            ＋
          </button>
          <button
            type="button"
            title="适合窗口"
            aria-label="适合窗口"
            onClick={() => {
              magnify(Math.min(1, fit) / auto);
              box.current?.scrollTo(0, 0);
            }}
          >
            <Icon name="focus" />
          </button>
        </div>
      </div>
    </div>
  );
}
