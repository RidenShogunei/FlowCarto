import { edgeTextWidth } from "../layoutDiagnostics";
import type { LogicLayer } from "../projectLogic";
import type { LogicLayout } from "./logicLayout";

type Point = { x: number; y: number };

export function route(points: Point[]) {
  const at = (p: Point) => p.x.toFixed(1) + " " + p.y.toFixed(1);
  let d = "M" + at(points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const step = (q: Point) => {
      const dx = q.x - p.x,
        dy = q.y - p.y,
        r = Math.min(0.42, 12 / (Math.hypot(dx, dy) || 1));
      return at({ x: p.x + dx * r, y: p.y + dy * r });
    };
    d += " L" + step(points[i - 1]) + " Q" + at(p) + " " + step(points[i + 1]);
  }
  return d + " L" + at(points.at(-1)!);
}

// User-driven continuations belong to the next turn. Compute the current
// turn's ranks and coordinates first, then route back outside the cards.
export function resumeLanes(layer: LogicLayer, draw: (body: LogicLayer) => LogicLayout): LogicLayout;
export function resumeLanes(
  layer: LogicLayer,
  draw: (body: LogicLayer) => LogicLayout | undefined,
): LogicLayout | undefined;
export function resumeLanes(layer: LogicLayer, draw: (body: LogicLayer) => LogicLayout | undefined) {
  const forward = layer.edges.flatMap((e, id) => (e.resume ? [] : [id]));
  const layout = draw({ ...layer, edges: forward.map((id) => layer.edges[id]) });
  if (!layout) return;
  const { nodes, width, height } = layout;
  const wires = layout.wires.map((w) => ({ ...w, id: forward[w.id] }));
  const cards = new Map(nodes.map((n) => [n.id, n]));
  let across = 0,
    down = 0;
  for (const [id, edge] of layer.edges.entries()) {
    if (!edge.resume) continue;
    const a = cards.get(edge.from),
      b = cards.get(edge.to);
    if (!a || !b) continue;
    const w = Math.min(166, Math.max(72, edgeTextWidth(edge.label) + 20));
    const y = height + 11 + down++ * 32;
    const vertical = a.y - b.y > Math.abs(a.x - b.x);
    if (vertical) {
      const x = width + 14 + across++ * 20;
      const start = Math.max(a.x - a.w / 2 + 12, Math.min(a.x, x - w - 12));
      wires.push({
        id,
        w,
        x: Math.min(x - w / 2 - 4, (start + x) / 2),
        y,
        path: route([
          { x: start, y: a.y + a.h / 2 },
          { x: start, y },
          { x, y },
          { x, y: 7 },
          { x: b.x, y: 7 },
          { x: b.x, y: b.y - b.h / 2 },
        ]),
      });
      continue;
    }
    // A result or an input may have siblings below it. Go around their
    // outer edge instead of crossing the sibling to reach the bottom lane.
    const leg = (n: typeof a, side: number) => {
      const blocked = nodes.some((p) => p.y > n.y && Math.abs(p.x - n.x) < p.w / 2 + 6);
      if (!blocked)
        return [
          { x: n.x, y: n.y + n.h / 2 },
          { x: n.x, y },
        ];
      const x = side > 0 ? width - 6 : 6;
      return [
        { x: n.x + (side * n.w) / 2, y: n.y },
        { x, y: n.y },
        { x, y },
      ];
    };
    const right = leg(a, 1),
      left = leg(b, -1);
    wires.push({
      id,
      w,
      x: (right.at(-1)!.x + left.at(-1)!.x) / 2,
      y,
      path: route([...right, ...left.reverse()]),
    });
  }
  return {
    ...layout,
    wires: wires.sort((a, b) => a.id - b.id),
    width: width + across * 20,
    height: height + down * 32,
  };
}
