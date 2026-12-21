import type { LogicLayer } from "../projectLogic";

// Path summaries express reachability. They do not create edges between
// siblings or treat a next-turn continuation as part of the current request.
export function businessRoutes(layer: LogicLayer) {
  const { nodes, edges } = layer;
  if (!layer.business || nodes.length < 10) return [];
  const entries = nodes.flatMap((n, i) => (n.projectRole === "entry" ? [i] : []));
  if (entries.length < 2) return [];
  const covered = new Set<number>();
  const routes = entries.map((entry) => {
    const reached = new Set([entry]);
    for (const i of reached) {
      covered.add(i);
      for (const e of edges)
        if (
          e.from === i &&
          !e.resume &&
          e.integration !== "impact" &&
          e.kind !== "shared" &&
          nodes[e.to]?.projectRole !== "entry"
        )
          reached.add(e.to);
    }
    const ids = [...reached];
    const results = ids.filter((i) => nodes[i].projectRole === "outcome");
    const steps = ids.filter((i) => i !== entry && nodes[i].projectRole !== "outcome");
    return { entry, ids, steps, results };
  });
  // Keep auxiliary/new branches discoverable even when no entry reaches them.
  const rest = nodes.flatMap((_, i) => (covered.has(i) ? [] : [i]));
  if (rest.length) routes.push({ entry: -1, ids: rest, steps: rest, results: [] });
  return routes;
}

export function isolateRoute(layer: LogicLayer, ids: number[]) {
  const indices = new Map(ids.map((n, i) => [n, i]));
  const wireIds: number[] = [];
  const edges = layer.edges.flatMap((e, i) => {
    const from = indices.get(e.from),
      to = indices.get(e.to);
    if (from === undefined || to === undefined) return [];
    wireIds.push(i);
    return [{ ...e, from, to }];
  });
  return { layer: { ...layer, nodes: ids.map((i) => layer.nodes[i]), edges }, wireIds };
}
