import type { LogicLayer, LogicAction } from "../projectLogic";
import type { businessRoutes } from "./businessRoutes";
import "./routeOverview.css";

type Props = {
  layer: LogicLayer;
  routes: ReturnType<typeof businessRoutes>;
  inspect: (i: number) => void;
  open: (i: number) => void;
  hasChange: (n: LogicAction) => boolean;
  affected: (n: LogicAction) => boolean;
  summary?: (n: LogicAction) => string | undefined;
  label?: (n: LogicAction) => string | undefined;
  selected?: string;
  nodeProgress?: (n: LogicAction) => import("./reviewProgress").NodeProgress | undefined;
};

export function RouteOverview({
  layer,
  routes,
  inspect,
  open,
  hasChange,
  affected,
  summary,
  label,
  selected,
  nodeProgress,
}: Props) {
  const { nodes } = layer;
  const status = (i: number) =>
    nodes[i].addition ? "new" : hasChange(nodes[i]) ? "changed" : affected(nodes[i]) ? "impact" : undefined;
  const region = (indices: number[], hint: string) => {
    const primary =
      indices.find((i) => status(i) === "new" || status(i) === "changed") ??
      indices.find((i) => status(i)) ??
      indices[0];
    if (primary == null) return <span className="br-empty">{hint}</span>;
    const n = nodes[primary],
      mark = status(primary),
      change = mark && summary?.(n);
    const rest = indices.filter((i) => i !== primary).map((i) => nodes[i].title);
    return (
      <button
        type="button"
        className="br-node"
        data-mark={mark}
        data-review={nodeProgress?.(n)?.tone}
        data-review-dim={nodeProgress?.(n)?.dim || undefined}
        aria-pressed={!!selected && selected === (n.id ?? n.title)}
        title={[n.title, n.rule, ...(change ? ["本轮改动 · " + change] : []), ...rest].join("\n")}
        onClick={() => inspect(primary)}
      >
        <strong>{n.title}</strong>
        {mark && (
          <b>
            {nodeProgress?.(n)?.text ??
              (mark === "new" ? "新增" : (label?.(n) ?? (mark === "impact" ? "可能影响" : "有改动")))}
          </b>
        )}
        <small>
          {n.rule ||
            change ||
            (rest.length
              ? "另有 " + rest[0] + (rest.length > 1 ? " 等 " + rest.length + " 项" : "")
              : "细节待核对")}
        </small>
      </button>
    );
  };
  return (
    <div className="br-list" aria-label="按业务入口查看全局流程">
      <div className="br-head">
        <span>用户目标</span>
        <span>关键处理</span>
        <span>可见结果</span>
      </div>
      {routes.map(({ entry, ids, steps, results }, index) => {
        const changes = ids.filter((i) => status(i) === "changed" || status(i) === "new").length;
        const impacts = ids.filter((i) => status(i) === "impact").length;
        return (
          <div className="br-row" key={entry} data-changed={!!changes}>
            <button type="button" className="br-entry" onClick={() => open(index)}>
              <small>
                {String(index + 1).padStart(2, "0")}
                {changes ? " · " + changes + " 处改动" : impacts ? " · " + impacts + " 处可能影响" : ""}
              </small>
              <strong>{entry < 0 ? "其他接入与新增" : nodes[entry].title}</strong>
            </button>
            {region(steps, "查看接入位置")}
            {region(results, entry < 0 ? "待核对业务结果" : "查看结果分支")}
            <button type="button" className="br-open" onClick={() => open(index)}>
              看路径 ›
            </button>
          </div>
        );
      })}
    </div>
  );
}
