import { edgeTextWidth, type LayoutReason } from "../layoutDiagnostics";
import type { LogicLayer } from "../projectLogic";
import type { LogicLayout } from "./logicLayout";
import { resumeLanes } from "./wireRoute";

type Slot = { id: number; rank: number; v: number; prev: Slot[]; next: Slot[] };
type Point = { x: number; y: number };

// Assign every entry the first rank, every result the last. A path that
// skips a rank gets a real slot in that rank, so it cannot cross a card.
export function businessLayout(
  layer: LogicLayer,
  space: number,
  height: number,
  onFallback?: (reason: LayoutReason) => void,
): LogicLayout | undefined {
  if (layer.edges.some((e) => e.resume))
    return resumeLanes(layer, (body) => businessLayout(body, space, height, onFallback));
  const fallback = (reason: LayoutReason) => {
    onFallback?.(reason);
    return undefined;
  };
  const n = layer.nodes.length;
  if (n < 3) return fallback("small");
  if (n > 24) return fallback("large");
  if (!layer.nodes.every((n) => n.projectRole)) return fallback("role");
  if (!layer.edges.length) return fallback("empty");
  const incoming = layer.nodes.map(() => 0),
    next = layer.nodes.map(() => [] as number[]);
  for (const e of layer.edges) {
    if (!next[e.from] || !next[e.to]) return fallback("endpoint");
    incoming[e.to]++;
    next[e.from].push(e.to);
  }
  const order = incoming.flatMap((d, i) => (d === 0 ? [i] : []));
  const levels = layer.nodes.map(() => 0);
  for (const i of order)
    for (const to of next[i]) {
      levels[to] = Math.max(levels[to], levels[i] + 1);
      if (!--incoming[to]) order.push(to);
    }
  const last = Math.max(...levels);
  if (order.length !== n) return fallback("cycle");
  if (last < 1 || last > 8) return fallback("depth");
  for (let i = 0; i < n; i++) {
    if (layer.nodes[i].projectRole === "entry" && levels[i]) return fallback("entry");
    if (layer.nodes[i].projectRole === "outcome" && !next[i].length) levels[i] = last;
  }
  const ranks = Array.from({ length: last + 1 }, () => [] as Slot[]);
  function slot(id: number, rank: number): Slot {
    const s = { id, rank, prev: [], next: [], v: 0 };
    ranks[rank].push(s);
    return s;
  }
  const real = levels.map((r, i) => slot(i, r));
  const links = layer.edges.map(({ from, to }) => {
    const chain = [real[from]];
    for (let k = levels[from] + 1; k < levels[to]; k++) chain.push(slot(-1, k));
    chain.push(real[to]);
    for (let i = 1; i < chain.length; i++) {
      chain[i - 1].next.push(chain[i]);
      chain[i].prev.push(chain[i - 1]);
    }
    return chain;
  });
  if (ranks.some((r) => r.length > 10)) return fallback("width");
  const place = () => ranks.forEach((row) => row.forEach((s, i) => (s.v = i)));
  const avg = (slots: Slot[], fallback: number) =>
    slots.length ? slots.reduce((sum, t) => sum + t.v, 0) / slots.length : fallback;
  // Stable barycentric sweeps. Keep the ordering with fewest crossings.
  let min = Infinity,
    best = ranks.map((r) => [...r]);
  function score() {
    let cost = 0;
    for (const row of ranks)
      for (const a of row)
        for (const b of row) if (a.v < b.v) for (const x of a.next) for (const y of b.next) if (x.v > y.v) cost++;
    if (cost < min) {
      min = cost;
      best = ranks.map((r) => r.slice());
    }
  }
  place();
  score();
  for (let i = 0; i < 8; i++) {
    const dir = i % 2 ? "next" : "prev";
    for (const row of i % 2 ? ranks.slice().reverse() : ranks) {
      // Equal barycentres can strand a new branch behind a long wire.
      // Place a fan-out before a single wire, then let the next sweep move
      // its transit slot. Only a lower total crossing count wins.
      row.sort((a, b) => avg(a[dir], a.v) - avg(b[dir], b.v) || b[dir].length - a[dir].length);
      row.forEach((s, j) => (s.v = j));
    }
    score();
  }
  const columns = last + 1,
    across = Math.max(...best.map((r) => r.filter((s) => s.id >= 0).length));
  const vertical = space < Math.max(645, columns * 188) || (height >= 600 && space / height < 1.33);
  const margin = 18;
  const w = Math.max(
    158,
    Math.min(
      204,
      Math.floor(
        vertical ? (space - margin * 2 - (across - 1) * 32) / across : (space - margin * 2 - last * 62) / columns,
      ),
    ),
  );
  const h = 102;
  const breadth = vertical ? w : h,
    depth = vertical ? h : w;
  const band = Math.round(
    Math.max(
      vertical ? 56 : 46,
      Math.min(vertical ? 88 : 132, ((vertical ? height : space) - 2 * margin - columns * depth) / last),
    ),
  );
  const gap = vertical ? 32 : 23;
  const size = (s: Slot) => (s.id === -1 ? 14 : breadth);
  const spans = best.map((row) => row.reduce((a, s) => a + size(s), 0) + gap * (row.length - 1));
  const cross = Math.max(...spans) + margin * 2,
    along = columns * depth + last * band + margin * 2;
  best.forEach((row, k) => {
    let cursor = (cross - spans[k]) / 2;
    for (const s of row) {
      s.v = cursor + size(s) / 2;
      cursor += size(s) + gap;
    }
  });
  const point = (d: number, v: number): Point => (vertical ? { x: v, y: d } : { x: d, y: v });
  const at = (s: Slot) => margin + depth / 2 + s.rank * (depth + band);
  const nodes = real.map((s) => ({ id: s.id, w, h, ...point(at(s), s.v) }));
  const width = vertical ? cross : along,
    heightOut = vertical ? along : cross;
  const pos = (p: Point) => p.x.toFixed(1) + " " + p.y.toFixed(1);
  const port = (s: Slot, peers: Slot[], other: Slot) => {
    if (s.id < 0 || peers.length <= 1) return s.v;
    const rank = peers
      .slice()
      .sort((a, b) => a.v - b.v)
      .indexOf(other);
    return s.v + (rank - (peers.length - 1) / 2) * Math.min(28, (breadth - 30) / peers.length);
  };
  const reserved: { x: number; y: number; w: number }[] = [];
  const wires = links.map((chain, id) => {
    let path = "";
    const choices: Point[] = [];
    for (let i = 1; i < chain.length; i++) {
      const a = chain[i - 1],
        b = chain[i];
      const start = at(a) + depth / 2,
        end = at(b) - depth / 2;
      const u = port(a, a.next, b),
        v = port(b, b.prev, a),
        mid = (start + end) / 2;
      path +=
        (path ? " L" : "M") +
        pos(point(start, u)) +
        " C" +
        pos(point(mid, u)) +
        " " +
        pos(point(mid, v)) +
        " " +
        pos(point(end, v));
      if (b.id < 0) choices.unshift(point(at(b), b.v));
      choices.push(point(mid, (u + v) / 2));
    }
    const label = Math.min(154, Math.max(44, edgeTextWidth(layer.edges[id].label) + 14));
    let selected = choices[0],
      size = 14;
    const free = (p: Point, w: number) =>
      p.x >= w / 2 + 4 &&
      p.x + w / 2 <= width - 4 &&
      nodes.every((n) => Math.abs(p.y - n.y) > n.h / 2 + 14 || Math.abs(p.x - n.x) > (n.w + w) / 2 + 5) &&
      reserved.every((r) => Math.abs(r.y - p.y) > 24 || Math.abs(r.x - p.x) > (r.w + w) / 2 + 4);
    for (const width of [label, 14]) {
      const found = choices.find((p) => free(p, width));
      if (found) {
        selected = found;
        size = width;
        break;
      }
    }
    reserved.push({ ...selected, w: size });
    return { id, path, ...selected, w: size };
  });
  return { nodes, wires, width, height: heightOut };
}
