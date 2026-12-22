import { EvidencePanel, evidenceFiles } from "./evidencePanel";
import { useState, type ComponentType } from "react";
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
  const [path, setPath] = useState(props.camera.scenario ?? "");
  const highlight = (s: string) => {
    props.camera.scenario = s;
    setPath(s);
  };
  const [panel, open] = useState<Panel>();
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
    } else if (sources[i].length) props.onNode(sources[i][0]);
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
  const list = current >= 0 ? items[current] : panel?.mode === "gaps" ? unplaced : changed;
  const badge = (n: LogicAction) => {
    if (related(position(n)))
      return picked?.site.file && files[position(n)].includes(picked.site.file) ? "调用与条件" : "相关实现";
    const focus = items[position(n)];
    if (focus.length) return focus.length + " 处修改";
    return originals(n)
      .map((x) => props.changeLabel?.(x))
      .find(Boolean);
  };
  const focusEdge = graph.edges.find((e) => e.label === "新增调用");
  return (
    <section className="am" aria-label="业务架构">
      <div className="am-head">
        {context && <button onClick={() => go(index.get(context)?.parent)}>‹ 返回上层</button>}
        <strong>
          {context ? index.get(context)?.title : "项目架构"} <small>{graph.nodes.length} 个模块</small>
        </strong>
        {!!paths.length && (
          <select
            value={pathIds ? path : ""}
            aria-label="点亮业务路径"
            onChange={(e) => highlight(e.target.value)}
          >
            <option value="">全部业务路径</option>
            {paths.map((p, i) => (
              <option key={i} value={p.title}>
                {p.title}
              </option>
            ))}
          </select>
        )}
        {!!changed.length && (
          <button className="am-news" onClick={() => open({ mode: "news" })}>
            本轮变化 {changed.length}
          </button>
        )}
        {!!mismatches.length && (
          <button className="am-warn" onClick={() => open({ mode: "constraints" })}>
            {mismatches.some((m) => m.verified) ? "依赖与约束冲突" : "依赖待复核"} {mismatches.length}
          </button>
        )}
        {!!gaps && (
          <button className="am-warn" onClick={() => open({ mode: "gaps" })}>
            待定位 {gaps}
          </button>
        )}
      </div>
      <EvidencePanel
        key={report?.revision}
        report={report}
        locate={locateFile}
        moduleName={(f) => {
          const i = owner(f);
          return i == null ? undefined : graph.nodes[i].title;
        }}
        select={(i) => choose(i == null || !report ? undefined : { revision: report.revision, index: i })}
      />
      {pathIds && (
        <div className="am-path">
          {pathIds.map((n, i) => (
            <button
              key={i}
              onClick={() => {
                props.review?.enter(
                  graph.nodes[n],
                  items[n],
                  !!index.get(graph.nodes[n].capability?.key ?? "")?.group || sources[n].some(props.childrenAt),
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
      {panel && (
        <div className="am-detail" role="region" aria-label="架构详情">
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
                      : "本轮逻辑变化"}
            </strong>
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
          {current >= 0 && files[current].map(fileLink)}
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
              const possible = [
                ...new Set([
                  ...(item.explanation?.patch?.impacts.map(
                    (t) => layer.nodes.find((n) => n.id === t.id)?.title ?? t.reason,
                  ) ?? []),
                  ...item.possible.filter((t) => !t.candidate).map((t) => t.title),
                ]),
              ];
              return (
                <article key={item.key}>
                  <button
                    onClick={() => {
                      props.review?.see(item);
                      locateFile?.(item.file, item.after?.line);
                    }}
                  >
                    {targets.join("、") || item.direct[0]?.title || "待定位"}　{item.file}{" "}
                    {item.after ? "· L" + item.after.line : ""} ↗
                  </button>
                  <div>{item.explanation?.what ?? item.fact?.summary ?? item.structure ?? item.headline}</div>
                  {!!possible.length && <small>可能影响　{possible.join("、")}</small>}
                  {item.explanation?.risk && <div>{item.explanation.risk}</div>}
                </article>
              );
            })}
        </div>
      )}
      <Plot
        {...props}
        layer={graph}
        reviewItems={(node) =>
          items[position(node)].length
            ? items[position(node)]
            : [...new Set(originals(node).flatMap((x) => props.reviewItems?.(x) ?? []))]
        }
        reviewContainer={(i) =>
          !!index.get(graph.nodes[i].capability?.key ?? "")?.group || sources[i].some(props.childrenAt)
        }
        scene={pathIds ? "path" : undefined}
        onNode={select}
        onWire={(i) => {
          const e = graph.edges[i];
          if (model.alternatives[i]?.length > 1) open({ mode: "choices", wire: i });
          else if (wires[i] >= 0) props.onWire(wires[i]);
          else open({ mode: "edge", label: e.when, ...e.evidence[0] });
        }}
        childrenAt={(i) => sources[i].some(props.childrenAt)}
        onContext={(i) => (i === undefined ? go(undefined) : select(i))}
        hasChange={hasChange}
        affected={(n) => !hasChange(n) && originals(n).some(props.affected)}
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
            item?.explanation?.what ??
            item?.fact?.summary ??
            originals(n)
              .map((x) => props.changeSummary?.(x))
              .find(Boolean) ??
            item?.headline
          );
        }}
      />
    </section>
  );
}
