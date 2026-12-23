import type { LogicLayer } from "../projectLogic";
import type { LogicLayout } from "./logicLayout";
import { route } from "./wireRoute";

// Long dependency chains can push an entire module off-screen. Try a
// bounded grid only when layered layouts no longer fit at reading size.
// Positions depend on topology, never on the state of a review or hover.
export function moduleLayout(layer: LogicLayer, space: number, height: number): LogicLayout | undefined {
  const count = layer.nodes.length;
  if (
    count < 6 ||
    count > 24 ||
    space < 440 ||
    !height ||
    layer.edges.length > count * 2 ||
    layer.edges.some((e) => e.from === e.to || !layer.nodes[e.from] || !layer.nodes[e.to])
  )
    return;
  const gapX = 46,
    gapY = 42;
  const cols = Array.from({ length: Math.min(count, 6) - 1 }, (_, i) => i + 2)
    .map((cols) => {
      const rows = Math.ceil(count / cols);
      const fit = Math.min(1.08, space / (cols * (184 + gapX)), height / (rows * (96 + gapY)));
      return { cols, rows, score: fit - (rows * cols - count) * 0.015 - Math.max(0, cols - rows - 1) * 0.065 };
    })
    .sort((a, b) => b.score - a.score)[0].cols;
  const rows = Math.ceil(count / cols);
  const dx = Math.max(216, Math.min(264, Math.floor(space / cols)));
  const dy = Math.max(132, Math.min(160, Math.floor(height / rows)));
  const w = dx - gapX,
    h = dy - gapY;
  const positions = layer.nodes.map((_, i) => i);
  const cost = () => {
    let sum = 0;
    for (const e of layer.edges) {
      const a = positions[e.from],
        b = positions[e.to];
      const x = (b % cols) - (a % cols),
        y = Math.floor(b / cols) - Math.floor(a / cols);
      // Short, forward handoffs are easiest to follow. A long link within
      // the same row or column needs an extra lane to avoid other cards.
      sum += Math.abs(x) + Math.abs(y) + (x < 0 ? 0.65 : 0) + (y < 0 ? 0.5 : 0);
      if (Math.abs(x) > 1 || Math.abs(y) > 1) sum += 1.65;
    }
    return sum;
  };
  const swap = (a: number, b: number) => {
    [positions[a], positions[b]] = [positions[b], positions[a]];
  };
  let best = cost();
  for (let pass = 0; pass < 5; pass++) {
    let changed = false;
    for (let i = 0; i < count; i++)
      for (let j = i + 1; j < count; j++) {
        swap(i, j);
        const score = cost();
        if (score < best - 0.01) {
          best = score;
          changed = true;
        } else swap(i, j);
      }
    if (!changed) break;
  }
  // A local minimum can run the entire graph backwards. Compare its
  // reflections so that the dominant direction reads left to right.
  for (const axis of ["x", "y"]) {
    const mirror = () => {
      for (let i = 0; i < count; i++) {
        const p = positions[i],
          r = Math.floor(p / cols),
          c = p % cols;
        positions[i] = axis === "x" ? r * cols + cols - 1 - c : (rows - 1 - r) * cols + c;
      }
    };
    mirror();
    const score = cost();
    if (score < best) best = score;
    else mirror();
  }
  const nodes = positions.map((pos, id) => ({
    id,
    w,
    h,
    x: ((pos % cols) + 0.5) * dx,
    y: (Math.floor(pos / cols) + 0.5) * dy,
  }));
  // Reserve distinct ports for all links on a side. Longer paths stay in
  // gutters, including the half gutter along the outside of the grid.
  const links = layer.edges.map(({ from, to }, id) => {
    const a = nodes[from],
      b = nodes[to];
    const x = Math.sign(b.x - a.x),
      y = Math.sign(b.y - a.y);
    const across = Math.abs(a.x - b.x) === dx,
      down = Math.abs(a.y - b.y) === dy;
    const horizontal = across || (!down && !x);
    const vertical = (down && !across) || (!across && !down && !y);
    const startX = horizontal || (!vertical && !!x);
    const endX = horizontal;
    const sideX = x || (a.x > dx ? -1 : 1),
      sideY = y || (a.y > dy ? -1 : 1);
    return {
      id,
      a,
      b,
      startX,
      endX,
      sx: startX ? sideX : 0,
      sy: startX ? 0 : sideY,
      tx: endX ? (x ? -x : sideX) : 0,
      ty: endX ? 0 : y ? -y : sideY,
    };
  });
  const ports = new Map<string, number[]>();
  for (const e of links) {
    for (const key of [
      [e.a.id, e.sx, e.sy],
      [e.b.id, e.tx, e.ty],
    ]) {
      const k = key.join("/");
      ports.set(k, [...(ports.get(k) ?? []), e.id]);
    }
  }
  const wires = links.map(({ id, a, b, startX, endX, sx, sy, tx, ty }) => {
    const port = (n: typeof a, x: number, y: number) => {
      const side = ports.get([n.id, x, y].join("/"))!;
      const offset =
        (side.indexOf(id) - (side.length - 1) / 2) * Math.min(18, (x ? h - 18 : w - 18) / side.length);
      return { x: n.x + (x ? (x * w) / 2 : offset), y: n.y + (y ? (y * h) / 2 : offset) };
    };
    const p = port(a, sx, sy),
      q = port(b, tx, ty);
    const shift = ((id % 3) - 1) * 5;
    const cx = a.x + (sx * dx) / 2 + shift,
      cy = (startX ? b.y + (ty * dy) / 2 : a.y + (sy * dy) / 2) + shift;
    const via =
      startX === endX
        ? startX
          ? [
              { x: cx, y: p.y },
              { x: cx, y: q.y },
            ]
          : [
              { x: p.x, y: cy },
              { x: q.x, y: cy },
            ]
        : [
            { x: cx, y: p.y },
            { x: cx, y: cy },
            { x: q.x, y: cy },
          ];
    // Put the focusable junction near the source, where ports are distinct.
    return { id, w: 14, x: p.x + sx * 18, y: p.y + sy * 17, path: route([p, ...via, q]) };
  });
  return { nodes, wires, width: dx * cols, height: dy * rows, condensed: true };
}
