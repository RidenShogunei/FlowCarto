import { MapOverview } from "./mapOverview";
import { LayerContext } from "./layerContext";
import { MapPath } from "./mapPath";
import { MapReview } from "./mapReview";
import { logicChanges } from "./logicChanges";
import { mapData, type ReviewStart } from "./mapData";
import { ImpactNotes } from "./impactNotes";
import { signalAt, signals } from "./changeScope";
import { EvidencePanel, evidenceFiles } from "./evidencePanel";
import { useEffect, useState, useRef, type ComponentType } from "react";
import type { LogicAction, LogicWire } from "../projectLogic";
import { emptyDesign } from "../designRules";
import type { PlotProps } from "./instrumentPlot";
import { moduleProjection } from "./moduleProjection";
import "./architectureMap.css";

type Panel =
  | { mode: "news" | "gaps" | "constraints" }
  | { mode: "module"; id: string }
  | { mode: "choices"; wire: number }
  | { mode: "edge"; label: string; file?: string; line?: number };
export function ArchitectureMap({ Plot, ...props }: PlotProps & { Plot: ComponentType<PlotProps> }) {
  const { layer, changes, design, locateFile } = props;
  const [parent, inside] = useState(props.camera.group);
  const [showLayers, toggleLayers] = useState(false);
  const [path, setPath] = useState(props.camera.scenario ?? "");
  const highlight = (s: string) => {
    props.camera.scenario = s;
    setPath(s);
  };
  const [panel, open] = useState<Panel>();
  const container = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!panel) return;
    const close = (e: KeyboardEvent) => {
      if (
        container.current?.getClientRects().length &&
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        open(undefined);
      }
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [panel]);
  const model = moduleProjection(layer, design ?? emptyDesign(), changes, parent);
  const { context, index, mismatches, paths, items, wires, files, sources, unplaced, unresolved } = model;
  const pathIds = paths.find((p) => p.title === path)?.sequence;
  const root = layer.architecture!;
  const graph: import("../projectLogic").LogicLayer = {
    ...model.layer,
    nodes: model.layer.nodes.map((n, i) => ({ ...n, scenes: pathIds?.includes(i) ? ["path"] : [] })),
  };
  const report = props.evidenceReport;
  const [choice, choose] = useState<{ revision: number; index: number }>();
  const picked = report && choice?.revision === report.revision ? report.items[choice.index] : undefined;
  const activeFiles = picked ? evidenceFiles(picked) : [];
  function owner(file: string) {
    const matches = files.flatMap((group, i) => (group.includes(file) ? [i] : []));
    return matches.length === 1 ? matches[0] : undefined;
  }
  // A dotted, transient overlay. Never persist a candidate as a dependency.
  if (picked?.kind === "call" && picked.targets.length > 1) {
    const from = owner(picked.site.file);
    graph.edges = [...graph.edges];
    for (const target of picked.targets) {
      const to = owner(target.file);
      if (from == null || to == null || from === to || graph.edges.some((e) => e.from === from && e.to === to))
        continue;
      graph.edges.push({
        from,
        to,
        kind: "call",
        label: "可选实现",
        integration: "optional",
        when: "候选实现，运行时路径未知",
        evidence: [picked.site, target],
      });
    }
  }
  const related = (i: number) => files[i].some((f) => activeFiles.includes(f));
  const position = (n: LogicAction) => graph.nodes.indexOf(n);
  const originals = (n: LogicAction) => sources[position(n)].map((i) => layer.nodes[i]);
  function hasChange(n: LogicAction | LogicWire) {
    if ("from" in n) {
      return (
        model.alternatives[graph.edges.indexOf(n)]?.some(({ wire, original }) =>
          original < 0 ? wire.label === "新增调用" : props.hasChange(layer.edges[original]),
        ) ?? false
      );
    }
    return items[position(n)].length > 0 || originals(n).some(props.hasChange);
  }
  const go = (next?: string) => {
    props.camera.group = next;
    inside(next);
    highlight("");
    open(undefined);
  };
  const select = (i: number) => {
    const key = graph.nodes[i].capability?.key;
    if (key && index.get(key)?.group) {
      if ([...index.values()].some((m) => m.parent === key)) go(key);
      else open({ mode: "module", id: key });
    } else if (key && !sources[i].some(props.childrenAt) && relatedItems(i).length)
      open({ mode: "module", id: key });
    else if (sources[i].length) props.onNode(sources[i][0]);
    else if (key) open({ mode: "module", id: key });
  };
  const current = panel?.mode === "module" ? graph.nodes.findIndex((n) => n.capability?.key === panel.id) : -1;
  const changed = changes?.items ?? [];
  const pending = (index.get("unassigned")?.files ?? []).map((f) => changes?.moved?.[f] ?? f);
  const fileLink = (file: string) => (
    <button key={file} onClick={() => locateFile?.(file)}>
      {file} ↗ {model.hints.has(file) && <small>调用线索　{[...model.hints.get(file)!].join("、")}</small>}
    </button>
  );
  const gaps = root.uncertain + unresolved.length + unplaced.length + pending.length;
  function relatedItems(i: number) {
    return changed.filter(
      (item) => items[i].includes(item) || originals(graph.nodes[i]).some((n) => signalAt(n, item)),
    );
  }
  const list = current >= 0 ? relatedItems(current) : panel?.mode === "gaps" ? unplaced : changed;
  const effect = (node: LogicAction) => {
    for (const item of changed)
      for (const original of originals(node)) {
        const match = signalAt(original, item);
        if (match) return match;
      }
  };
  const badge = (n: LogicAction) => {
    if (related(position(n)))
      return picked?.site.file && files[position(n)].includes(picked.site.file) ? "调用与条件" : "相关实现";
    const focus = items[position(n)];
    if (focus.length) return focus.length + " 处修改";
    return effect(n)?.label;
  };
  const onWire = (i: number) => {
    const e = graph.edges[i];
    if (model.alternatives[i]?.length > 1) open({ mode: "choices", wire: i });
    else if (wires[i] >= 0) props.onWire(wires[i]);
    else open({ mode: "edge", label: e.when, ...e.evidence[0] });
  };
  const { review, camera } = props;
  const data = mapData(model, changed, props.childLayer);
  const [detailed, setDetailed] = useState(!!camera.detailed);
  const detail = (next: boolean) => {
    camera.detailed = next;
    setDetailed(next);
  };
  const [page, setPage] = useState(camera.moduleId);
  const [selected, setSelected] = useState(camera.moduleId);
  const [queue, reviewFrom] = useState<ReviewStart | undefined>(camera.inspection?.queue);
  const [inspecting, inspect] = useState<string | undefined>(camera.inspection?.moduleId);
  const full = detailed || !!picked || !review || !data.modules.length;
  const module = data.modules.find((m) => m.id === (inspecting ?? page));
  const reviewing = queue && (!inspecting || !module);
  const onModule = (id?: string) => {
    camera.moduleId = id;
    camera.inspection = undefined;
    camera.step = undefined;
    setPage(id);
    open(undefined);
    if (id) {
      setSelected(id);
      const m = data.modules.find((m) => m.id === id);
      if (m) review?.enter(graph.nodes[m.position], m.items, true);
    }
  };
  const onReview = (start: ReviewStart) => {
    if (
      start.itemKey &&
      !data.modules.find((m) => m.id === start.moduleId)?.items.some((c) => c.key === start.itemKey)
    )
      start = {
        scope: data.branches.some((c) => c.key === start.itemKey) ? "branches" : "all",
        itemKey: start.itemKey,
      };
    if (inspecting) onModule(inspecting);
    inspect(undefined);
    reviewFrom(start);
    open(undefined);
  };
  const back = () => {
    camera.inspection = undefined;
    if (picked) choose(undefined);
    else if (inspecting && module) inspect(undefined);
    else if (queue) {
      inspect(undefined);
      reviewFrom(undefined);
    } else if (detailed) detail(false);
    else if (module) onModule();
    else if (context) go(index.get(context)?.parent);
  };
  useEffect(() => {
    if (!(module || queue || detailed || context || picked) || panel || props.selected) return;
    const keydown = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        document.querySelector("dialog[open],.pl-theme[open]") ||
        (e.target as HTMLElement)?.closest?.("input,select,textarea") ||
        !container.current?.getClientRects().length
      )
        return;
      e.preventDefault();
      back();
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  });
  const top = () => {
    if (context) go(undefined);
    else highlight("");
    onModule();
    reviewFrom(undefined);
    inspect(undefined);
    detail(false);
    choose(undefined);
  };
  const tools = (
    <>
      {full && (context || detailed || picked) && (
        <button className="am-primary" title="返回上一级（Esc）" onClick={back}>
          ← 返回上一级
        </button>
      )}
      {full && review && !!data.modules.length && <button onClick={top}>架构总览</button>}
      {full && (
        <strong>
          {context ? index.get(context)?.title : "项目架构"} <small>{graph.nodes.length} 个节点</small>
        </strong>
      )}
      {full && graph.edges.some((edge) => edge.relation === "evaluates") && <small>评测关系用虚线箭头</small>}
      {!!paths.length && (
        <select value={pathIds ? path : ""} aria-label="点亮业务路径" onChange={(e) => highlight(e.target.value)}>
          <option value="">全部业务路径</option>
          {paths.map((p, i) => (
            <option key={i} value={p.title}>
              {p.title}
            </option>
          ))}
        </select>
      )}
      {full && !!changed.length && (
        <button className="am-news" onClick={() => open({ mode: "news" })}>
          改动明细 {changed.length}
        </button>
      )}
      {!!mismatches.length && (
        <button className="am-warn" onClick={() => open({ mode: "constraints" })}>
          {mismatches.some((m) => m.verified) ? "依赖与约束冲突" : "依赖待复核"} {mismatches.length}
        </button>
      )}
      {!!gaps && (
        <button className="am-warn" onClick={() => open({ mode: "gaps" })}>
          证据与归属缺口 {gaps}
        </button>
      )}
    </>
  );
  const focusEdge = graph.edges.find((e) => e.label === "新增调用");
  return (
    <section ref={container} className="am" data-full={full} aria-label="业务架构">
      {!full && review && (
        <>
          <div className="am-head am-top">
            {(module || queue || context) && (
              <button className="am-primary" title="返回上一级（Esc）" onClick={back}>
                ← {reviewing ? (module ? "返回业务逻辑" : "返回总览") : inspecting ? "返回审阅" : "返回上一级"}
              </button>
            )}
            {context || module || queue ? (
              <button className="am-home" onClick={top}>
                架构总览
              </button>
            ) : (
              <strong className="am-home">业务架构</strong>
            )}
            {context && <span>›　{index.get(context)?.title}</span>}
            {inspecting && module && <button onClick={back}>›　改动审阅</button>}
            {module && <span>›　{module.title}</span>}
            {reviewing && <b>›　改动审阅</b>}
            {!module && !queue && (paths.length > 0 || !!report || mismatches.length > 0 || !!gaps) && (
              <button
                className="am-layers"
                aria-expanded={showLayers}
                title="业务路径、实现路径和归属检查"
                onClick={() => toggleLayers(!showLayers)}
              >
                图层{pathIds ? " · 已筛选" : mismatches.some((x) => x.verified) ? " · 约束冲突" : ""}{" "}
                {showLayers ? "⌃" : "⌄"}
              </button>
            )}
            <div className="am-spacer" />
            {!module && !queue && <button onClick={() => detail(true)}>完整连线</button>}
            {!reviewing && !!changed.length && (
              <button
                className="am-review-link"
                onClick={() => onReview(module?.items.length ? { moduleId: module.id } : {})}
              >
                {module?.items.length ? "审阅本模块" : "查看变化"} ·
                {logicChanges(module?.items.length ? module.items : changed, data.modules).length} 项
              </button>
            )}
            {props.canvasTools}
          </div>
          {review.error && !reviewing && <small role="alert">{review.error}</small>}
        </>
      )}
      {(full || (!module && !queue)) && (
        <>
          {full && (
            <div className="am-head">
              {tools}
              <div className="am-spacer" />
              {props.canvasTools}
            </div>
          )}
          {showLayers && !full && <div className="am-head am-extras">{tools}</div>}
          {(showLayers || full) && (
            <EvidencePanel
              report={report}
              supplement={props.supplement}
              locate={locateFile}
              moduleName={(f) => {
                const i = owner(f);
                return i == null ? undefined : graph.nodes[i].title;
              }}
              select={(i) => choose(i == null || !report ? undefined : { revision: report.revision, index: i })}
            />
          )}
          {pathIds && (
            <div className="am-path">
              {pathIds.map((n, i) => (
                <button
                  key={i}
                  onClick={() => {
                    const target = data.modules.find((m) => m.position === n);
                    if (!full && target) {
                      onModule(target.id);
                      return;
                    }
                    props.review?.enter(
                      graph.nodes[n],
                      items[n],
                      !!index.get(graph.nodes[n].capability?.key ?? "")?.group ||
                        sources[n].some(props.childrenAt) ||
                        items[n].length > 0,
                    );
                    select(n);
                  }}
                >
                  {i > 0 ? "→  " : ""}
                  {graph.nodes[n].title}
                </button>
              ))}
              <button onClick={() => highlight("")}>收起路径 ×</button>
            </div>
          )}
          {focusEdge && !pathIds && (
            <button
              className="am-path am-news"
              onClick={() => open({ mode: "edge", label: focusEdge.when, ...focusEdge.evidence[0] })}
            >
              新增调用　{graph.nodes[focusEdge.from].title} → {graph.nodes[focusEdge.to].title}　查看依据 ↗
            </button>
          )}
        </>
      )}
      {panel && (
        <div key={current} className="am-detail" data-module={current >= 0} role="region" aria-label="架构详情">
          <div className="am-head">
            <strong>
              {current >= 0
                ? graph.nodes[current].title
                : panel.mode === "constraints"
                  ? "设计约束"
                  : panel.mode === "gaps"
                    ? "证据与归属缺口"
                    : panel.mode === "edge" || panel.mode === "choices"
                      ? "关系依据"
                      : "改动明细"}
            </strong>
            {current >= 0 &&
              sources[current].length === 1 &&
              !index.get(graph.nodes[current].capability?.key ?? "")?.group && (
                <button
                  onClick={() => {
                    open(undefined);
                    props.onNode(sources[current][0]);
                  }}
                >
                  原图依据
                </button>
              )}
            <button onClick={() => open(undefined)}>收起 ×</button>
          </div>
          {panel.mode === "choices" &&
            model.alternatives[panel.wire]?.map(({ wire, original }, i) => (
              <article key={i}>
                <strong>{wire.label}</strong>　{wire.when}
                {original >= 0 ? (
                  <button onClick={() => props.onWire(original)}>查看这条关系 ↗</button>
                ) : (
                  wire.evidence.map((r, j) => (
                    <button key={j} onClick={() => locateFile?.(r.file, r.line)}>
                      {r.file} · L{r.line} ↗
                    </button>
                  ))
                )}
              </article>
            ))}
          {panel.mode === "edge" && (
            <button onClick={() => panel.file && locateFile?.(panel.file, panel.line)}>{panel.label}</button>
          )}
          {panel.mode === "constraints" &&
            mismatches.map((m, i) => (
              <button key={i} onClick={() => locateFile?.(m.file, m.line)}>
                {m.verified ? "已解析到直接调用" : "索引待核对"}　{m.label}　{m.file} · L{m.line} ↗
              </button>
            ))}
          {current >= 0 && !list.length && files[current].map(fileLink)}
          {current >= 0 && !!list.length && (
            <div className="am-scope-title">{list.length} 处相关改动 · 暂无下层流程，先核对具体规则</div>
          )}
          {panel.mode === "gaps" && (
            <>
              <p>
                关系证据不足 {root.uncertain} 条 · 定义无法应用 {unresolved.length} 项 · 变化尚未定位{" "}
                {unplaced.length} 处 · 未分配文件 {pending.length} 个
              </p>
              {pending.map(fileLink)}
            </>
          )}
          {panel.mode === "news" && changes?.impact?.review && (
            <p>{changes.impact.review}。已保留原图，建议核对受影响模块。</p>
          )}
          {(current >= 0 || panel.mode === "news" || panel.mode === "gaps") &&
            list.map((item) => {
              const targets = graph.nodes.flatMap((n, i) => (items[i].includes(item) ? [n.title] : []));
              const possible = signals(item).flatMap((s) => {
                const target = layer.nodes.find((n) => n.id === s.id);
                return target ? [s.label + " · " + target.title + "　" + s.detail] : [];
              });
              return (
                <article key={item.key}>
                  {current >= 0 && props.review && (
                    <button
                      className="am-review"
                      onClick={() => {
                        open(undefined);
                        if (review && data.modules.length) {
                          detail(false);
                          choose(undefined);
                          onReview({
                            itemKey: item.key,
                            moduleId: data.modules.find((m) => m.position === current)?.id,
                          });
                        } else props.review?.onFocus(item);
                      }}
                    >
                      审阅差异 ›
                    </button>
                  )}
                  <button
                    onClick={() => {
                      props.review?.see(item);
                      locateFile?.(item.file, item.after?.line);
                    }}
                  >
                    {targets.join("、") || item.direct[0]?.title || "待定位"}　{item.file}{" "}
                    {item.after ? "· L" + item.after.line : ""} ↗
                  </button>
                  {item.explanation?.title && <strong>{item.explanation.title}</strong>}
                  <div>{item.explanation?.what ?? item.fact?.summary ?? item.structure ?? item.headline}</div>
                  {!item.explanation?.judgments?.length && !!possible.length && (
                    <small>{possible.join("、")}</small>
                  )}
                  <ImpactNotes item={item} />
                  {item.explanation?.risk && <div>{item.explanation.risk}</div>}
                </article>
              );
            })}
          {current >= 0 && !!list.length && (
            <details>
              <summary>查看模块文件 · {files[current].length}</summary>
              {files[current].map(fileLink)}
            </details>
          )}
        </div>
      )}
      {!full && review ? (
        <div className="am-fusion">
          {queue && (
            <div className="am-stage" hidden={!reviewing}>
              <MapReview
                key={JSON.stringify([queue, changes?.base])}
                data={data}
                start={queue}
                review={review}
                onModule={inspect}
                locateFile={locateFile}
              />
            </div>
          )}
          {module ? (
            <div className="am-stage" hidden={!!reviewing}>
              <LayerContext
                shell={{ layer: graph, index: module.position, path: "project" }}
                select={(index) => {
                  if (index === undefined) return back();
                  const peer = data.modules.find((m) => m.position === index);
                  if (peer) (inspecting ? inspect : onModule)(peer.id);
                }}
              />
              <MapPath
                key={module.id}
                current={module}
                renderEvidence={props.renderEvidence}
                data={data}
                review={review}
                onReview={onReview}
                initialStep={camera.step?.moduleId === module.id ? camera.step.id : undefined}
                onStep={(id) => {
                  camera.step = id ? { moduleId: module.id, id } : undefined;
                }}
                onWire={onWire}
                onModule={inspecting ? inspect : onModule}
                locateFile={locateFile}
                onDrill={
                  sources[module.position].some(props.childrenAt) || index.get(module.id)?.group
                    ? () => {
                        if (index.get(module.id)?.group) {
                          top();
                          go(module.id);
                        } else {
                          camera.inspection = queue && inspecting ? { queue, moduleId: inspecting } : undefined;
                          props.onNode(sources[module.position][0]);
                        }
                      }
                    : undefined
                }
              />
            </div>
          ) : (
            !queue && (
              <MapOverview
                data={data}
                changes={changes}
                selected={selected}
                review={review}
                onWire={onWire}
                highlighted={pathIds?.map((i) => data.modules.find((m) => m.position === i)?.id ?? "")}
                onFull={() => detail(true)}
                onModule={onModule}
                onReview={onReview}
              />
            )
          )}
        </div>
      ) : (
        <Plot
          {...props}
          layer={graph}
          reviewItems={(node) =>
            items[position(node)].length
              ? items[position(node)]
              : [...new Set(originals(node).flatMap((x) => props.reviewItems?.(x) ?? []))]
          }
          reviewContainer={(i) =>
            !!index.get(graph.nodes[i].capability?.key ?? "")?.group ||
            sources[i].some(props.childrenAt) ||
            items[i].length > 0
          }
          scene={pathIds ? "path" : undefined}
          onNode={select}
          onWire={onWire}
          childrenAt={(i) => sources[i].some(props.childrenAt)}
          onContext={(i) => (i === undefined ? go(undefined) : select(i))}
          hasChange={hasChange}
          affected={(n) => !hasChange(n) && !!effect(n)}
          changeFocus={
            picked
              ? (n) => related(position(n))
              : props.changeFocus
                ? (n) => originals(n).some(props.changeFocus!)
                : undefined
          }
          candidate={(n) => originals(n).some((x) => props.candidate?.(x))}
          changeLabel={badge}
          changeSummary={(n) => {
            const item = items[position(n)][0];
            return (
              item?.explanation?.title ??
              item?.fact?.summary ??
              item?.explanation?.what ??
              effect(n)?.detail ??
              originals(n)
                .map((x) => props.changeSummary?.(x))
                .find(Boolean) ??
              item?.headline
            );
          }}
        />
      )}
    </section>
  );
}
