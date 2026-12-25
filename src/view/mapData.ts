import type { ReactNode } from "react";
import type { SourceRef } from "../model";
import type { LogicAction, LogicLayer } from "../projectLogic";
import type { moduleProjection } from "./moduleProjection";
import type { BusinessChange } from "../businessChanges";
import type { Review } from "./useReview";

export type MapModule = {
  position: number;
  id: string;
  title: string;
  summary: string;
  pending?: string;
  evidence: SourceRef[];
  steps: LogicAction[];
  files: string[];
  items: BusinessChange[];
  branches: BusinessChange[];
};
export type MapRelation = { from: string; to: string; label: string; index: number };
export type MapData = {
  modules: MapModule[];
  relations: MapRelation[];
  items: BusinessChange[];
  branches: BusinessChange[];
  unplaced: BusinessChange[];
};
export type ReviewStart = {
  moduleId?: string;
  scope?: "all" | "branches" | "unplaced";
  itemKey?: string;
  unread?: boolean;
};
type Shared = {
  data: MapData;
  review: Review;
  onModule: (id: string) => void;
  locateFile?: (file: string, line?: number) => void;
};
export type MapReviewProps = Shared & { start: ReviewStart };
export type MapPathProps = Shared & {
  current: MapModule;
  renderEvidence?: (refs: SourceRef[]) => ReactNode;
  onReview: (start: ReviewStart) => void;
  onWire: (index: number) => void;
  onDrill?: () => void;
  initialStep?: string;
  onStep?: (id?: string) => void;
};
export const changeTitle = (c: BusinessChange) => c.explanation?.title || c.fact?.summary || c.headline;
export const changeLine = (c: BusinessChange) => c.after?.line ?? c.before?.line ?? 1;
export const changeKind = { added: "新增", removed: "删除", edited: "修改", unavailable: "不可读" };
export const isUnread = (review: Review, c: BusinessChange) => ["new", "again"].includes(review.status(c));
// A specific change stays separate from the module's enduring responsibility.
export function latestChange(module: MapModule, review: Review) {
  const recent = module.items.reduce<BusinessChange | undefined>(
    (last, item) => (isUnread(review, item) && (!last || item.touched > last.touched) ? item : last),
    undefined,
  );
  return recent?.explanation?.what || recent?.fact?.caption || recent?.fact?.summary;
}
// Keep the projected indices for drill-down. Branch edges describe AI hypotheses,
// never replace them with dependencies between their endpoints.
export function mapData(
  model: ReturnType<typeof moduleProjection>,
  items: BusinessChange[],
  childAt?: (index: number) => LogicLayer | undefined,
): MapData {
  const { nodes, edges } = model.layer;
  const byIndex = new Map<number, MapModule>();
  const assigned = new Set<BusinessChange>();
  nodes.forEach((node, position) => {
    if (node.addition === "branch" || node.capability?.key === "unassigned") return;
    const local = model.items[position];
    local.forEach((c) => assigned.add(c));
    const source = model.sources[position];
    // A group can aggregate several unrelated flows. Never concatenate them into a sequence.
    const child =
      source.length === 1 && !model.index.get(node.capability?.key ?? "")?.group
        ? childAt?.(source[0])
        : undefined;
    byIndex.set(position, {
      position,
      id: node.capability?.key ?? node.id ?? "node/" + position,
      title: node.title,
      summary: node.rule,
      pending: node.pending,
      evidence: node.evidence,
      steps: child?.nodes ?? [],
      files: model.files[position],
      items: local,
      branches: [],
    });
  });
  const relations: MapRelation[] = [];
  const branches = new Set<BusinessChange>();
  edges.forEach((edge, index) => {
    const from = byIndex.get(edge.from),
      to = byIndex.get(edge.to);
    if (edge.integration === "branch") {
      for (const item of model.items[edge.to]) {
        branches.add(item);
        if (from && !from.branches.includes(item)) from.branches.push(item);
      }
    } else if (from && to) relations.push({ from: from.id, to: to.id, index, label: edge.label });
  });
  return {
    modules: [...byIndex.values()],
    items,
    relations,
    branches: [...branches],
    unplaced: items.filter((c) => !assigned.has(c)),
  };
}
