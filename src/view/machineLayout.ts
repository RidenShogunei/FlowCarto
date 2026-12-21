import type { LogicLayer } from "../projectLogic";
import type { LogicLayout } from "./logicLayout";

type Box = LogicLayout["nodes"][number];
type Point = { x: number; y: number };
const xy = (p: Point) => p.x + " " + p.y;
const blend = (a: Point, b: Point, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
function smooth(points: Point[]) {
  let path = "M" + xy(points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const near = (q: Point) => xy(blend(p, q, Math.min(0.46, 11 / Math.max(1, Math.hypot(p.x - q.x, p.y - q.y)))));
    path += " L" + near(points[i - 1]) + " Q" + xy(p) + " " + near(points[i + 1]);
  }
  return path + " L" + xy(points.at(-1)!);
}

// Use the two gutters next to a component for turns. Long edges run in a
// horizontal service lane above the row instead of crossing a third panel.
export function machineLayout(layer: LogicLayer, space: number, available: number): LogicLayout {
  const n = layer.nodes.length;
  const cols = Math.min(n, space >= 653 ? 3 : space >= 410 ? 2 : 1);
  const rows = Math.ceil(n / cols);
  const incoming = layer.nodes.map((_, id) => layer.edges.filter((e) => e.to === id).map((e) => e.from));
  const outgoing = layer.nodes.map((_, id) => layer.edges.filter((e) => e.from === id).map((e) => e.to));
  const ids = layer.nodes.map((_, i) => i);
  if (layer.edges.length)
    ids.sort((a, b) => {
      const rank = (i: number) =>
        !incoming[i].length && outgoing[i].length
          ? 0
          : incoming[i].length && outgoing[i].length
            ? 1
            : incoming[i].length
              ? 2
              : 3;
      return rank(a) - rank(b) || outgoing[a].length - outgoing[b].length || a - b;
    });
  // Prefer a disconnected component over a bridge in a vacant source slot.
  // This avoids forcing a bridge and its upstream into the same column.
  const sources = ids.filter((i) => !incoming[i].length && outgoing[i].length);
  if (sources.length && sources.length < rows) {
    const spare = ids.filter((i) => !incoming[i].length && !outgoing[i].length).slice(0, rows - sources.length);
    ids.splice(
      sources.length,
      ids.length,
      ...spare,
      ...ids.slice(sources.length).filter((i) => !spare.includes(i)),
    );
  }
  const columns: number[][] = Array.from({ length: cols }, () => []);
  const root = layer.nodes.every((n) => !!n.icon);
  if (!layer.edges.length) {
    ids.forEach((i, j) => columns[j % cols].push(i));
  } else {
    let start = 0;
    for (let col = 0; col < cols; col++) {
      const count = Math.ceil((n - start) / (cols - col));
      const items = ids.slice(start, start + count);
      const center = (id: number) => {
        const earlier = columns.flatMap((c) =>
          c.flatMap((v, k) => (incoming[id].includes(v) ? [(k + 0.5) / c.length] : [])),
        );
        return earlier.length ? earlier.reduce((a, b) => a + b, 0) / earlier.length : 2;
      };
      items.sort((a, b) => center(a) - center(b));
      columns[col].push(...items);
      start += count;
    }
  }
  const gap = layer.edges.length ? Math.max(42, Math.min(135, Math.round(space * 0.105))) : 20;
  const margin = cols === 1 ? 25 : 24;
  const w = Math.max(138, Math.min(root ? 252 : 226, Math.floor((space - 2 * margin - gap * (cols - 1)) / cols)));
  const tight = available < rows * 127 + 30;
  const pad = tight ? 18 : 29;
  const h = root
    ? Math.round(Math.max(86, Math.min(126, (available - 2 * pad - (rows - 1) * (tight ? 26 : 39)) / rows)))
    : 90;
  const pitch =
    h +
    Math.max(tight ? 26 : 34, Math.min(root ? 78 : 48, (available - 2 * pad - rows * h) / Math.max(rows - 1, 1)));
  const width = 2 * margin + cols * w + (cols - 1) * gap,
    height = 2 * pad + h + (rows - 1) * pitch;
  const nodes: Box[] = [],
    column: number[] = [];
  columns.forEach((items, col) =>
    items.forEach((id, i) => {
      const y = height / 2 + (i - (items.length - 1) / 2) * pitch;
      nodes[id] = {
        id,
        w,
        h,
        x: margin + w / 2 + col * (w + gap),
        y: layer.edges.length ? y : pad + h / 2 + i * pitch,
      };
      column[id] = col;
    }),
  );
  const port = (id: number, all: number[], other: number) => {
    const links = [...all].sort((a, b) => nodes[a].y - nodes[b].y);
    return nodes[id].y + ((links.indexOf(other) + 1) / (links.length + 1) - 0.5) * (h - 8);
  };
  const used: Point[] = [];
  const wires = layer.edges.map(({ from, to }, id) => {
    const a = nodes[from],
      b = nodes[to],
      diff = column[to] - column[from],
      sign = Math.sign(diff) || 1;
    const p = { x: a.x + (sign * w) / 2, y: port(from, outgoing[from], to) };
    const q = { x: b.x - (sign * w) / 2, y: port(to, incoming[to], from) };
    let path: string,
      label = blend(p, q, 0.5);
    if (Math.abs(diff) === 1) {
      const left = { x: p.x + sign * gap * 0.51, y: p.y },
        right = { x: q.x - sign * gap * 0.51, y: q.y };
      path = "M" + xy(p) + " C" + xy(left) + " " + xy(right) + " " + xy(q);
    } else if (diff === 0) {
      q.x = b.x + w / 2;
      const rail = p.x + 12 + (id % 3) * 3;
      path = smooth([p, { x: rail, y: p.y }, { x: rail, y: q.y }, q]);
      label = { x: rail, y: (p.y + q.y) / 2 };
    } else {
      const middle = columns[1].map((i) => nodes[i]);
      const slot = Math.max(0, Math.min(middle.length, Math.round((label.y - middle[0].y) / pitch + 0.5)));
      const y = Math.max(9, Math.min(height - 9, middle[0].y + (slot - 0.5) * pitch)) + ((id % 3) - 1) * 5;
      const x1 = p.x + sign * gap * 0.32,
        x2 = q.x - sign * gap * 0.32;
      path = smooth([p, { x: x1, y: p.y }, { x: x1, y }, { x: x2, y }, { x: x2, y: q.y }, q]);
      label.y = y;
    }
    if (Math.abs(diff) > 1) {
      for (const offset of [0, -22, 22, -44, 44]) {
        if (used.every((p) => Math.hypot(label.x + offset - p.x, label.y - p.y) > 17)) {
          label.x += offset;
          break;
        }
      }
    }
    used.push(label);
    return { id, path, ...label, w: gap - 8 };
  });
  return { width, height, nodes, wires };
}
