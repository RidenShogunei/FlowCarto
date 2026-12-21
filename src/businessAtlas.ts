import type { ModelReport, SourceRef } from "./model";
import type { LogicAtlas, LogicLayer } from "./projectLogic";
import type { BusinessLayer } from "./businessModel";
import { awaitsInput, overviewLinks } from "./businessResume.ts";
import type { Revision } from "./session";

/** No paths sent by the model reach the webview. Both the root and the directory
 * point to the same materialized child, and only the host can attach source text. */
export function businessAtlas(
  report: ModelReport,
  revision: number,
  partial: boolean,
  snapshot?: Pick<Revision, "id" | "files">,
): LogicAtlas | undefined {
  const state = report.business;
  const top = state?.tasks.overview?.layer;
  if (!state || state.version !== 1 || !top) return;
  const files = new Set<string>();
  const routes: NonNullable<LogicAtlas["routes"]> = [];
  const layers: Record<string, LogicLayer> = {};
  const accepted = (refs: SourceRef[]) =>
    refs.filter((ref) => {
      if (ref.revision !== revision) return false;
      files.add(ref.file);
      return true;
    });
  const assemble = (key: string, path: string, layer: BusinessLayer, depth: number): boolean => {
    if (depth > 7) return false;
    const next: LogicLayer = {
      ...(layer.architecture ? { architecture: layer.architecture } : {}),
      title: layer.title,
      nodes: [],
      edges: [],
      business: true,
    };
    const positions = new Map<string, number>();
    layers[path] = next;
    for (const item of layer.nodes) {
      const evidence = accepted(item.evidence);
      if (!evidence.length) continue;
      const id = key + "/" + item.id,
        index = next.nodes.length,
        sub = path + "/" + index;
      const answer = state.tasks[id],
        child = answer?.layer;
      const open = !!child && assemble(id, sub, child, depth + 1);
      const pending = !open && !answer && !!item.inspect.length && partial;
      const business = {
        title: item.title,
        rule: item.detail,
        id,
        role: "",
        input: "",
        output: "",
        terminal: !open,
        evidence,
        capability: item.capability,
        projectRole: depth === 0 && !layer.architecture ? item.role : undefined,
        awaitingInput: awaitsInput(item),
        pending: pending
          ? state.deferred?.includes(id)
            ? "可按需继续拆解"
            : (state.gaps[id] ?? "正在核对具体规则")
          : undefined,
      };
      positions.set(item.id, index);
      next.nodes.push(business);
      if (depth === 0 && open)
        routes.push({ id, path: sub, title: item.title, category: "core", trigger: item.detail });
    }
    const links =
      !layer.architecture && (depth === 0 || layer.nodes.some(awaitsInput))
        ? overviewLinks(layer, snapshot?.id === revision ? snapshot : undefined)
        : layer.links;
    for (const edge of links) {
      const from = positions.get(edge.from),
        to = positions.get(edge.to),
        evidence = accepted(edge.evidence);
      if (from !== undefined && to !== undefined && from !== to && evidence.length)
        next.edges.push({
          from,
          to,
          relation: edge.relation,
          resolved: edge.resolved,
          kind: edge.resume
            ? "event"
            : edge.relation === "delivers"
              ? "data"
              : edge.relation === "shares"
                ? "shared"
                : edge.relation
                  ? "call"
                  : "condition",
          resume: edge.resume,
          label: edge.title,
          when: edge.detail,
          evidence,
        });
    }
    if (!next.nodes.length) {
      delete layers[path];
      return false;
    }
    return true;
  };
  if (!assemble("overview", "project", top, 0)) return;
  return {
    origin: "report",
    revision,
    partial,
    project: true,
    projectPending: false,
    generation: report.generationId,
    files: files.size,
    total: report.coverage?.scopeFiles ?? files.size,
    routes,
    layers,
    overview: report.overview,
    business: true,
  };
}
