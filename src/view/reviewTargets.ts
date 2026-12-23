import type { BusinessChange, BusinessChanges, ChangeTarget } from "../businessChanges";
import type { LogicAtlas } from "../projectLogic";

// Model ids can be recycled. Re-bind a retained diff to a newer map only
// where the title is unique or the new evidence actually touches the edit.
export function reviewTargets(atlas: LogicAtlas, full: BusinessChanges) {
  if (atlas.revision === full.base) return full;
  const nodes = Object.values(atlas.layers)
    .flatMap((l) => l.nodes)
    .filter((n) => n.id);
  const match = (target: ChangeTarget) => {
    const candidates = nodes.filter((n) => n.title === target.title);
    if (candidates.length !== 1) return [];
    return [{ ...target, id: candidates[0].id! }];
  };
  function mapItem(item: BusinessChange): BusinessChange {
    const direct = item.direct.flatMap(match);
    const after = item.after;
    if (after && atlas.revision === full.revision) {
      for (const n of nodes) {
        if (direct.some((t) => t.id === n.id)) continue;
        if (n.evidence.some((r) => r.file === after.file && r.line <= after.endLine && r.endLine >= after.line))
          direct.push({ id: n.id!, title: n.title, why: "当前图的源码依据覆盖这处改动" });
      }
    }
    const possible = item.possible.flatMap(match);
    const note = item.explanation;
    const parent = note?.parentTitle && nodes.filter((n) => n.title === note.parentTitle);
    return {
      ...item,
      direct,
      possible,
      explanation: note && {
        ...note,
        patch: undefined,
        judgments: undefined,
        parent: parent && parent.length === 1 ? parent[0].id : undefined,
      },
    };
  }
  const byTitle = (title: string, rootOnly = false) => {
    const found = (rootOnly ? atlas.layers.project.nodes : nodes).filter((n) => n.title === title);
    return found.length === 1 ? found[0] : undefined;
  };
  const remap = (x: BusinessChanges) => ({
    ...x,
    items: x.items.map(mapItem),
    additions: x.additions?.flatMap((a) => {
      if (
        byTitle(a.title, true)?.evidence.some(
          (e) => e.file === a.file && e.line <= a.entry.endLine && e.endLine >= a.entry.line,
        )
      )
        return [];
      const links = a.links.flatMap((link) => {
        const root = byTitle(link.rootTitle, true)?.id;
        return root ? [{ ...link, root, rule: byTitle(link.title)?.id ?? root }] : [];
      });
      const plan = a.branch;
      if (!plan) return [{ ...a, links }];
      const root = byTitle(plan.anchor.business, true)?.id;
      if (!root) return [];
      const child = byTitle(plan.anchor.title)?.id;
      const anchor = { ...plan.anchor, root, id: child?.startsWith(root + "/") ? child : root };
      const impacts = plan.impacts.flatMap((effect) => {
        const id = byTitle(effect.title, true)?.id;
        return id ? [{ ...effect, id }] : [];
      });
      return [{ ...a, links, branch: { ...plan, anchor, impacts } }];
    }),
  });
  return { ...remap(full), round: full.round && remap(full.round) };
}
