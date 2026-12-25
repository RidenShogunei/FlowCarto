import type { BusinessChange } from "../businessChanges";
import type { MapModule } from "./mapData";

const labels = ["架构", "逻辑", "待核对"] as const;
type Kind = (typeof labels)[number];
export type LogicChange = {
  key: string;
  kind: Kind;
  title: string;
  points: string[];
  items: BusinessChange[];
};

const distinct = (values: string[]) => [...new Set(values.filter(Boolean))];

// A location is evidence of an edit, not proof that a module gained a dependency.
// Use only changed connections for the architecture section. Never follow possible impacts.
export function logicChanges(items: BusinessChange[], modules: MapModule[] = []) {
  const files = new Map<string, MapModule | undefined>();
  for (const m of modules)
    for (const file of m.files) files.set(file, files.has(file) && files.get(file) !== m ? undefined : m);

  const groups = new Map<string, LogicChange>();
  for (const item of items) {
    const owner = files.get(item.file);
    const note = item.explanation;
    const links = item.connections ?? [];
    const targets = item.direct
      .filter((t) => !t.candidate)
      .sort((a, b) => b.id.split("/").length - a.id.split("/").length || a.id.localeCompare(b.id));
    const anchor = targets[0];
    const points = [];
    let kind: Kind, id: string, title: string;
    if (item.kind === "unavailable" || item.attachment?.external) {
      kind = "待核对";
      title = item.kind === "unavailable" ? "无法读取的文件" : "辅助评测";
      id = title;
    } else if (links.length) {
      const source = files.get(links[0].site.file);
      kind = links.some(
        (l) => l.kind === "http" || (source && files.get(l.target.file) && files.get(l.target.file) !== source),
      )
        ? "架构"
        : "逻辑";
      id = "links/" + (source?.id ?? anchor?.id ?? "unplaced");
      title = (source?.title ?? anchor?.title ?? "未定位模块") + "的调用关系";
      for (const link of links) {
        const to = files.get(link.target.file);
        const verb = { call: "调用", render: "渲染", http: "请求" }[link.kind];
        const target = to && to !== source ? to.title + " · " : "";
        points.push(
          (link.action === "added" ? "新增" : "移除") + verb + " · " + link.caller + " → " + target + link.callee,
        );
      }
    } else if (item.fact || note?.what || note?.patch) {
      kind = "逻辑";
      id = note?.patch?.anchor ?? anchor?.id ?? owner?.id ?? item.topic ?? item.key;
      title = anchor?.title ?? owner?.title ?? note?.title ?? item.fact?.summary ?? item.headline;
    } else {
      kind = "待核对";
      id = owner?.id ?? "uncertain";
      title = (owner ? owner.title + " · " : "") + "尚未识别出行为变化";
      if (item.structure) points.push(item.structure);
      else if (anchor?.title || owner) points.push("涉及 " + (anchor?.title ?? owner?.title));
    }
    if (item.fact) {
      points.push(item.fact.summary);
      if (item.fact.effect) points.push(item.fact.effect);
    }
    if (note?.patch)
      points.push("AI 推断 · " + note.patch.when + " → " + note.patch.steps.map((s) => s.title).join(" → "));
    if (note?.what) points.push("AI 解读 · " + note.what);
    if (note?.risk) points.push("可能影响 · " + note.risk);
    const key = JSON.stringify([kind, id]);
    const group: LogicChange = groups.get(key) ?? { key, kind, title, points: [], items: [] };
    group.items.push(item);
    group.points.push(...points);
    groups.set(key, group);
  }
  for (const group of groups.values()) group.points = distinct(group.points);
  return [...groups.values()].sort(
    (a, b) =>
      labels.indexOf(a.kind) - labels.indexOf(b.kind) ||
      b.items.length - a.items.length ||
      a.key.localeCompare(b.key),
  );
}

export function logicCounts(groups: LogicChange[]) {
  return labels
    .map((kind) => ({ kind, count: groups.filter((g) => g.kind === kind).length }))
    .filter((x) => x.count);
}
export function logicSummary(groups: LogicChange[]) {
  return (
    logicCounts(groups)
      .map(({ kind, count }) => kind + " " + count + " 项")
      .join(" · ") || "暂无变化"
  );
}
