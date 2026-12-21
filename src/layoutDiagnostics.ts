// Shared identifiers keep webview telemetry independent of graph labels.
export const layoutReasons = {
  normal: "业务分层",
  small: "不足三个节点",
  large: "超过 24 个节点",
  role: "缺少业务角色",
  empty: "没有连线",
  endpoint: "端点无效",
  cycle: "存在环路",
  depth: "路径跨度超限",
  entry: "入口有上游",
  width: "单层超过 10 个位置",
  fixed: "沿用已显示的位置",
  components: "组件布局",
};

export type LayoutReason = keyof typeof layoutReasons;
export type LayoutReport = {
  reason: LayoutReason;
  nodes: number;
  edges: number;
  collapsed: number;
  elapsedMs: number;
};

// Accept only known reason codes and bounded integers from a webview.
export function readLayoutReport(input: unknown): LayoutReport | undefined {
  if (!input || typeof input !== "object") return;
  const { reason, nodes, edges, collapsed, elapsedMs } = input as LayoutReport;
  if (typeof reason !== "string" || !Object.hasOwn(layoutReasons, reason)) return;
  if (
    ![nodes, edges, collapsed, elapsedMs].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000) ||
    collapsed > edges
  )
    return;
  return { reason, nodes, edges, collapsed, elapsedMs };
}

// Deterministic in the browser and headless tests. Count code points, not
// UTF-16 units, so a single supplementary character cannot cost two slots.
export function edgeTextWidth(label: string) {
  let width = 0;
  for (const ch of label) width += /\s/.test(ch) ? 4 : ch.codePointAt(0)! < 128 ? 7 : 12;
  return width;
}
