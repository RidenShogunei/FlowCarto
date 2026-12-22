import { moduleLayout } from "./moduleLayout";
import { resumeLanes, route } from "./wireRoute";
import { edgeTextWidth, type LayoutReason } from "../layoutDiagnostics";
import { businessLayout } from "./businessLayout";
import { Graph, layout } from "@dagrejs/dagre";
import type { LogicLayer } from "../projectLogic";

type Point = { x: number; y: number };
type NodeBox = Point & { w: number; h: number; id: number };
type WireLabel = Point & { w: number; id: number; path: string };
export interface LogicLayout {
  nodes: NodeBox[];
  wires: WireLabel[];
  width: number;
  height: number;
  headings?: { title: string; x: number }[];
  rows?: number;
  condensed?: boolean;
}

function candidate(
  layer: LogicLayer,
  space: number,
  code: boolean,
  dir: string,
  dense = false,
  close = false,
): LogicLayout {
  const g = new Graph({ multigraph: true });
  const w = dense ? 166 : space < 480 ? 164 : layer.architecture && !close ? 196 : 186,
    h = close ? 84 : layer.architecture ? 110 : code ? 102 : 78;
  const connected = new Set(layer.edges.flatMap((e) => [e.from, e.to]));
  g.setGraph({
    rankdir: dir,
    nodesep: close ? 14 : dense ? 20 : 32,
    ranksep: close ? 22 : dense ? 30 : dir === "TB" ? 46 : 32,
    edgesep: close ? 14 : dense ? 18 : 24,
    marginx: close ? 6 : 12,
    marginy: close ? 6 : 12,
    ranker: "network-simplex",
  });
  for (const id of connected) g.setNode(String(id), { width: w, height: h });
  layer.edges.forEach((e, index) =>
    g.setEdge(
      String(e.from),
      String(e.to),
      {
        width: dense ? 14 : Math.min(149, Math.max(62, edgeTextWidth(e.label) + 20)),
        height: dense ? 14 : close ? 19 : 26,
        labelpos: "c",
        labeloffset: 2,
      },
      String(index),
    ),
  );
  const nodes: NodeBox[] = [],
    wires: WireLabel[] = [];
  let width = 0,
    height = 0;
  if (connected.size) {
    layout(g);
    for (const id of connected) {
      const { x, y } = g.node(String(id));
      nodes.push({ id, x, y, w, h });
    }
    for (const edge of g.edges()) {
      const { points, width: w, x, y } = g.edge(edge);
      wires.push({ id: Number(edge.name), x: x!, y: y!, w, path: route(points) });
    }
    width = g.graph().width ?? 0;
    height = g.graph().height ?? 0;
  }
  const lone = layer.nodes.map((_, i) => i).filter((i) => !connected.has(i));
  if (lone.length) {
    const gap = 16,
      cols = Math.max(1, Math.min(4, lone.length, Math.floor((space - 10) / (w + gap))));
    width = Math.max(width, cols * (w + gap) + 6);
    const y0 = height + 14 + h / 2;
    lone.forEach((id, i) => {
      const n = Math.min(cols, lone.length - Math.floor(i / cols) * cols);
      nodes.push({
        id,
        w,
        h,
        x: width / 2 + ((i % cols) - (n - 1) / 2) * (w + gap),
        y: y0 + Math.floor(i / cols) * (h + gap),
      });
    });
    height += Math.ceil(lone.length / cols) * (h + gap) + 12;
  }
  return {
    condensed: close,
    nodes: nodes.sort((a, b) => a.id - b.id),
    wires,
    width: Math.ceil(width),
    height: Math.ceil(height),
  };
}

/** Fold a path with a common exit. Only use this when all shortcuts come
 * from the last row, so that no connector crosses an intervening action. */
function commonExit(layer: LogicLayer, space: number, code: boolean): LogicLayout | undefined {
  const n = layer.nodes.length;
  if (n < 5 || n > 10 || space < 696 || layer.edges.length < n) return;
  const cols = (n - 1) % 3 === 0 ? 3 : (n - 1) % 2 === 0 ? 2 : 0;
  if (!cols) return;
  const exits = layer.nodes.flatMap((_, i) => (layer.edges.some((e) => e.from === i) ? [] : [i]));
  if (exits.length !== 1) return;
  const end = exits[0],
    incoming = layer.edges.filter((e) => e.to === end);
  if (incoming.length !== cols || new Set(incoming.map((e) => e.from)).size !== cols) return;
  const body = { ...layer, edges: layer.edges.filter((e) => e.to !== end) };
  const start = layer.nodes.findIndex((_, i) => i !== end && !body.edges.some((e) => e.to === i));
  const order: number[] = [];
  for (let i = start; i >= 0 && !order.includes(i); i = body.edges.find((e) => e.from === i)?.to ?? -1)
    order.push(i);
  if (
    order.length !== n - 1 ||
    body.edges.length !== n - 2 ||
    incoming.some((e) => !order.slice(-cols).includes(e.from))
  )
    return;
  const w = 180,
    h = code ? 102 : 78,
    gap = 130,
    step = h + 76,
    width = cols * w + (cols - 1) * gap + 24;
  const nodes = order.map((id, i) => {
    const r = Math.floor(i / cols),
      c = r % 2 ? cols - 1 - (i % cols) : i % cols;
    return { id, w, h, x: 12 + w / 2 + c * (w + gap), y: 12 + h / 2 + r * step };
  });
  const exit = { id: end, w, h, x: width / 2, y: nodes.at(-1)!.y + step + 14 };
  nodes.push(exit);
  const wires = layer.edges.map((e, id) => {
    const a = nodes.find((p) => p.id === e.from)!,
      b = nodes.find((p) => p.id === e.to)!;
    const across = a.y === b.y;
    const dx = across ? (Math.sign(b.x - a.x) * w) / 2 : 0;
    const from = { x: a.x + dx, y: a.y + (across ? 0 : h / 2) };
    const to = {
      x: b.x - dx + (b.id === end ? Math.sign(a.x - b.x) * w * 0.35 : 0),
      y: b.y - (across ? 0 : h / 2),
    };
    return {
      id,
      x: (from.x + to.x) / 2,
      y: (from.y + to.y) / 2,
      w: across ? gap - 26 : 160,
      path: route([from, to]),
    };
  });
  return { nodes, wires, width, height: exit.y + h / 2 + 12 };
}

function chain(layer: LogicLayer, space: number, code: boolean): LogicLayout | undefined {
  if (layer.nodes.length < 3 || layer.edges.length !== layer.nodes.length - 1) return;
  const start = layer.nodes.findIndex((_, i) => !layer.edges.some((e) => e.to === i));
  const order: number[] = [];
  for (let i = start; i >= 0 && !order.includes(i); i = layer.edges.find((e) => e.from === i)?.to ?? -1)
    order.push(i);
  if (order.length !== layer.nodes.length) return;
  const w = space < 550 ? 158 : 184,
    h = code ? 104 : 82,
    gap = space < 550 ? 104 : 136;
  const count = Math.min(3, order.length, Math.max(1, Math.floor((space + gap - 16) / (gap + w))));
  const nodes = order.map((id, i) => {
    const row = Math.floor(i / count),
      col = row % 2 ? count - 1 - (i % count) : i % count;
    return { id, x: 12 + w / 2 + col * (gap + w), y: 12 + h / 2 + row * (h + 76), w, h };
  });
  const wires = layer.edges.map((e, id) => {
    const a = nodes.find((b) => b.id === e.from)!,
      b = nodes.find((c) => c.id === e.to)!;
    const x = (a.x + b.x) / 2,
      y = (a.y + b.y) / 2;
    const dx = (Math.sign(b.x - a.x) * w) / 2,
      dy = (Math.sign(b.y - a.y) * h) / 2;
    return {
      x,
      y,
      id,
      w: Math.min(dx ? gap - 26 : w - 20, edgeTextWidth(e.label) + 24),
      path: route([
        { x: a.x + dx, y: a.y + dy },
        { x: b.x - dx, y: b.y - dy },
      ]),
    };
  });
  return { nodes, wires, width: count * (gap + w) - gap + 24, height: nodes.at(-1)!.y + h / 2 + 12 };
}

export function logicLayout(
  layer: LogicLayer,
  space: number,
  code: boolean,
  height?: number,
  onFallback?: (reason: LayoutReason) => void,
): LogicLayout {
  if (layer.edges.some((e) => e.resume))
    return resumeLanes(layer, (body) => logicLayout(body, space, code, height, onFallback));
  if (layer.business && height && !layer.architecture) {
    const ordered = businessLayout(layer, space, height, onFallback);
    if (ordered) return ordered;
  }
  const path = !layer.architecture && (chain(layer, space, code) ?? commonExit(layer, space, code));
  if (path) return path;
  const down = candidate(layer, space, code, "TB");
  if (!layer.edges.length)
    return layer.architecture && height && down.height > height
      ? candidate(layer, space, code, "TB", false, true)
      : down;
  const right = candidate(layer, space, code, "LR");
  if (layer.business && height) {
    const fit = (g: LogicLayout) => Math.min(space / g.width, height / g.height);
    const best = fit(right) >= fit(down) ? right : down;
    if (fit(best) >= 0.94) return best;
    if (layer.architecture) {
      const choices = ["LR", "TB"].flatMap((dir) => [
        candidate(layer, space, code, dir, false, true),
        candidate(layer, space, code, dir, true, true),
      ]);
      // Keep labels whenever they fit. Dropping to junctions should buy
      // enough room to materially improve the legibility of the cards.
      const quality = (g: LogicLayout) => Math.min(1, fit(g)) * (g.wires.some((w) => w.w <= 14) ? 0.87 : 1);
      const layered = choices.reduce((a, b) => (quality(a) >= quality(b) ? a : b), best);
      if (fit(layered) >= 0.91) return layered;
      const grid = moduleLayout(layer, space, height);
      return grid && quality(grid) > quality(layered) * 1.06 ? grid : layered;
    }
    // Labels need not force another row of nodes. Keep their hover, click and
    // accessible names even when they are collapsed into junction markers.
    const compact = [candidate(layer, space, code, "LR", true), candidate(layer, space, code, "TB", true)].sort(
      (a, b) => fit(b) - fit(a),
    )[0];
    return fit(compact) > fit(best) * 1.12 ? compact : best;
  }
  const score = (g: LogicLayout) => Math.min(space / g.width, Math.max(480, space * 0.65) / g.height);
  return score(right) > score(down) * 1.06 ? right : down;
}

/** Keep published steps in their slots while a model appends evidence and links. */
export function liveLogicLayout(layer: LogicLayer, space: number, slots: Map<string, number>): LogicLayout {
  dropStaleSlots(
    slots,
    layer.nodes.map((node) => node.id ?? node.title),
  );
  const card = Math.min(212, Math.max(148, space - 48)),
    height = 82;
  const gap = 106,
    rowHeight = 158,
    margin = 20;
  const columns = Math.max(1, Math.min(4, Math.floor((space + gap - 2 * margin) / (card + gap))));
  const nodes = layer.nodes.map((node, id) => {
    const key = node.id ?? node.title;
    if (!slots.has(key)) slots.set(key, slots.size);
    const slot = slots.get(key)!;
    const row = Math.floor(slot / columns);
    const col = row % 2 ? columns - 1 - (slot % columns) : slot % columns;
    return {
      id,
      x: margin + card / 2 + col * (card + gap),
      y: margin + height / 2 + row * rowHeight,
      w: card,
      h: height,
    };
  });
  const right = Math.max(0, ...nodes.map((n) => n.x + card / 2));
  let width = right + margin;
  let bypasses = 0;
  const wires = layer.edges.map((edge, id) => {
    const a = nodes[edge.from],
      b = nodes[edge.to];
    const dx = b.x - a.x,
      dy = b.y - a.y;
    if ((!dy && Math.abs(dx) === card + gap) || (!dx && Math.abs(dy) === rowHeight)) {
      const endX = (Math.sign(dx) * card) / 2,
        endY = (Math.sign(dy) * height) / 2;
      return {
        id,
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        w: dx ? gap - 12 : card,
        path: route([
          { x: a.x + endX, y: a.y + endY },
          { x: b.x - endX, y: b.y - endY },
        ]),
      };
    }
    const lane = right + 42 + 20 * bypasses++;
    const ay = a.y + height / 2 + 16,
      by = b.y - height / 2 - 12;
    width = Math.max(width, lane + margin);
    return {
      id,
      x: lane,
      y: (ay + by) / 2,
      w: 68,
      path: route([
        { x: a.x, y: a.y + height / 2 },
        { x: a.x, y: ay },
        { x: lane, y: ay },
        { x: lane, y: by },
        { x: b.x, y: by },
        { x: b.x, y: b.y - height / 2 },
      ]),
    };
  });
  return { nodes, wires, width, height: Math.max(0, ...nodes.map((n) => n.y + height / 2)) + margin };
}

// A repaired graph can replace every node under the original generation ID.
// Keep coordinates on append, but never reserve rows for removed nodes.
function dropStaleSlots(slots: Map<string, number>, keys: string[]) {
  const present = new Set(keys);
  if ([...slots.keys()].some((key) => !present.has(key))) slots.clear();
}

/** Only group real, disjoint entry -> responsibility -> outcome paths.
 * Shared responsibilities, branches and cycles keep the full graph. */
export function independentProjectRows(layer: LogicLayer) {
  const starts = layer.nodes.flatMap((node, i) => (node.projectRole === "entry" ? [i] : []));
  if (!starts.length || starts.length * 3 !== layer.nodes.length || layer.edges.length !== 2 * starts.length)
    return;
  const next = new Map(layer.edges.map((edge) => [edge.from, edge.to]));
  const rows: number[][] = [];
  const used = new Set<number>();
  for (const start of starts) {
    const core = next.get(start);
    if (core === undefined || used.has(core) || layer.nodes[core]?.projectRole !== "responsibility") return;
    const end = next.get(core);
    if (end === undefined || used.has(end) || layer.nodes[end]?.projectRole !== "outcome") return;
    used.add(core);
    used.add(end);
    rows.push([start, core, end]);
  }
  return rows;
}

/** Place responsibilities between project boundaries, with stable rows per role. */
export function projectLayout(
  layer: LogicLayer,
  space: number,
  slots: Map<string, number>,
  height = 600,
  settled = true,
): LogicLayout {
  if (layer.edges.some((e) => e.resume))
    return resumeLanes(layer, (body) => projectLayout(body, space, slots, height, settled));
  const columns = [
    { role: "entry", title: "入口" },
    { role: "responsibility", title: "核心职责" },
    { role: "outcome", title: "结果" },
  ] as const;
  const keys = layer.nodes.map((node) => node.projectRole + "/" + (node.id ?? node.title));
  dropStaleSlots(slots, keys);
  const rows = settled ? independentProjectRows(layer) : undefined;
  if (rows) {
    const stacked = space < 515;
    const compact = !stacked && space < 790;
    const gap = compact ? 38 : Math.max(70, Math.min(138, Math.floor(space * 0.13)));
    const w = stacked ? Math.max(140, space - 24) : Math.floor((space - 24 - gap * 2) / 3);
    const minPitch = layer.nodes.some((node) => Array.from(node.title).length * 14 > w - 26)
      ? 92
      : compact
        ? 72
        : 80;
    const pitch = stacked ? 124 : Math.max(minPitch, Math.min(112, Math.floor((height - 30) / rows.length)));
    const h = stacked ? 84 : pitch - 14;
    const nodes: NodeBox[] = [];
    rows.forEach((ids, i) =>
      ids.forEach((id, col) => {
        const x = 12 + w / 2 + (stacked ? 0 : col * (w + gap));
        const y = h / 2 + (stacked ? 10 + i * (3 * pitch + 12) + col * pitch : 32 + i * pitch);
        nodes[id] = { id, x, y, w, h };
      }),
    );
    const wires = layer.edges.map((e, id) => {
      const a = nodes[e.from],
        b = nodes[e.to];
      const dx = stacked ? 0 : w / 2,
        dy = stacked ? h / 2 : 0;
      return {
        id,
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        w: stacked ? w - 30 : gap - 6,
        path: route([
          { x: a.x + dx, y: a.y + dy },
          { x: b.x - dx, y: b.y - dy },
        ]),
      };
    });
    return {
      nodes,
      wires,
      width: space,
      height: Math.max(...nodes.map((n) => n.y + h / 2)) + 10,
      rows: rows.length,
      headings: stacked ? undefined : columns.map(({ title }, i) => ({ title, x: 12 + i * (w + gap) })),
    };
  }
  const margin = 14,
    cardWidth = Math.min(236, Math.floor((space - 172) / 3)),
    cardHeight = 88,
    rowPitch = 116;
  const placed = columns.map(({ role }) =>
    layer.nodes.flatMap((node, id) => (node.projectRole === role ? [id] : [])),
  );
  const gap = Math.min(128, (space - 3 * cardWidth - margin - 28) / 2);
  const centers = columns.map((_, i) => margin + cardWidth / 2 + i * (cardWidth + gap));
  const nodes = placed
    .flatMap((items, column) =>
      items.map((id) => {
        const key = keys[id];
        if (!slots.has(key))
          slots.set(key, [...slots.keys()].filter((item) => item.startsWith(columns[column].role + "/")).length);
        return { id, x: centers[column], y: 88 + slots.get(key)! * rowPitch, w: cardWidth, h: cardHeight };
      }),
    )
    .sort((a, b) => a.id - b.id);
  const bottom = Math.max(120, ...nodes.map((node) => node.y + node.h / 2));
  const wires = layer.edges.map((edge, id) => {
    const a = nodes[edge.from],
      b = nodes[edge.to],
      sign = Math.sign(b.x - a.x);
    if (!sign && Math.abs(b.y - a.y) === rowPitch) {
      const offset = (Math.sign(b.y - a.y) * cardHeight) / 2;
      return {
        id,
        x: a.x,
        y: (a.y + b.y) / 2,
        w: cardWidth - 24,
        path: route([
          { x: a.x, y: a.y + offset },
          { x: b.x, y: b.y - offset },
        ]),
      };
    }
    if (sign && Math.abs(b.x - a.x) < cardWidth + gap + 1) {
      const from = { x: a.x + (sign * a.w) / 2, y: a.y },
        to = { x: b.x - (sign * b.w) / 2, y: b.y };
      const x = (from.x + to.x) / 2;
      const d =
        "M" + from.x + " " + from.y + " C" + x + " " + from.y + " " + x + " " + to.y + " " + to.x + " " + to.y;
      return { id, path: d, x, y: (a.y + b.y) / 2, w: gap - 12 };
    }
    const from = { x: a.x + a.w / 2, y: a.y },
      to = { x: b.x + (sign > 0 ? -b.w / 2 : b.w / 2), y: b.y };
    const edgeX = from.x + 20,
      toX = to.x + (sign > 0 ? -20 : 20),
      y = sign ? bottom + 25 : (from.y + to.y) / 2;
    const points = [from, { x: edgeX, y: from.y }, { x: edgeX, y }, { x: toX, y }, { x: toX, y: to.y }, to];
    return { id, path: route(points), x: (edgeX + toX) / 2, y, w: 95 };
  });
  return {
    nodes,
    wires,
    width: Math.ceil(centers[2] + cardWidth / 2 + 28),
    height: bottom + 55,
    headings: columns.map(({ title }, i) => ({ title, x: centers[i] - cardWidth / 2 })),
  };
}
