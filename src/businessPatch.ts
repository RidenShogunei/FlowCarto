import { effectTarget } from "./capabilityDiscovery";
import type { BusinessAddition } from "./businessGrowth";
import type { BusinessChange, LocalQuestion } from "./businessChanges";
import { digest, restrictedLine } from "./businessEvidence";
import type { BusinessNode } from "./businessModel";
import { mapToReport } from "./changeStructure";
import type { ModelReport, SourceRef } from "./model";
import { owner, type collectStructures } from "./programSlices";
import { lineRanges, type Revision } from "./session";

type Index = ReturnType<typeof collectStructures>;
type Named = { id: string; title: string };
type Anchor = Named & { business: string; root: string; basis: string; ref: SourceRef; call?: SourceRef };
type Effect = Named & { from: string; via: string; ref: SourceRef };
export type PatchScope = { anchors: Anchor[]; effects: Effect[] };
export type PatchPlan = {
  anchor: string;
  when: string;
  steps: { title: string; detail: string; line: number }[];
  impacts: { id: string; reason: string }[];
};
export type BranchEvidence = {
  key: string;
  anchor: Anchor;
  when: string;
  impacts: (Named & { reason: string; via: string; ref: SourceRef })[];
};

const emptyLine = (line: string) => !line.trim() || /^(#|\/\/|\/\*)/.test(line.trim());
const rootId = (id: string) => id.split("/").slice(0, 2).join("/");
const contains = (a: SourceRef, b: SourceRef) => a.file === b.file && a.line <= b.line && a.endLine >= b.line;
const clean = (x: unknown, max: number) =>
  typeof x === "string" && !!x.trim() && x.length <= max && !/[\r\n\x00-\x1f]/.test(x) && !restrictedLine(x);

// The model chooses among local anchors. It cannot supply files, coordinates,
// call edges or arbitrary destinations. Recompute proofs on every revision.
export class PatchContext {
  private maps = new Map<string, ReturnType<typeof lineRanges>>();
  private nodes = new Map<string, BusinessNode>();
  constructor(
    private original: Revision,
    private current: Revision,
    private before: Index,
    private after: Index,
    private report: ModelReport,
  ) {
    for (const [path, task] of Object.entries(report.business!.tasks))
      for (const n of task.layer?.nodes ?? []) this.nodes.set(path + "/" + n.id, n);
  }

  private previous(at: SourceRef) {
    const { file } = at;
    const old = this.original.files[file],
      text = this.current.files[file];
    if (old === undefined || text === undefined) return;
    const fn = owner(this.after.nodes, at);
    if (!fn || fn.name === file) return;
    if (!this.maps.has(file)) this.maps.set(file, old === text ? [] : lineRanges(old, text));
    const ranges = this.maps.get(file)!;
    if (!ranges.length && old !== text) return;
    const start = mapToReport(ranges, fn.source.line, 1);
    const prev = owner(this.before.nodes, { file, line: start.line, endLine: start.line });
    if (!start.length || !prev || prev.name !== fn.name || prev.source.line !== start.line) return;
    return { fn: prev, near: mapToReport(ranges, at.line, 1).line };
  }

  forChange(item: BusinessChange, lines: string[]): PatchScope | undefined {
    const span = item.after;
    if (
      !span ||
      item.outline ||
      item.localReason ||
      item.kind === "unavailable" ||
      this.original.files[span.file] === undefined ||
      (item.fact?.isolated && item.before) ||
      !this.after.nodes.has(span.file)
    )
      return;
    // A diff often starts on the blank line before a new helper. Resolve
    // code lines, keeping offsets relative to the original untrimmed diff.
    // A single patch must not borrow a neighbour's evidence across functions.
    const first = lines.findIndex((l) => !emptyLine(l));
    if (first < 0) return;
    const at = { ...span, line: span.line + first };
    const current = owner(this.after.nodes, at);
    if (
      lines.some(
        (l, i) =>
          i > first &&
          !emptyLine(l) &&
          owner(this.after.nodes, { ...span, line: span.line + i })?.id !== current?.id,
      )
    )
      return;
    const sites: { at: SourceRef; call?: SourceRef }[] = [{ at }];
    // A new helper may have no old coordinates. Only a resolved caller can
    // connect it to the old map, even if it sits next to a well-known rule.
    if (current && current.name !== at.file && !this.previous(at)) {
      for (const e of this.after.links) {
        if (
          e.kind !== "call" ||
          e.flow?.uncertain ||
          !e.target ||
          e.target.file !== at.file ||
          owner(this.after.nodes, e.target)?.id !== current.id
        )
          continue;
        sites.push({ at: e.source, call: e.source });
        if (sites.length >= 6) break;
      }
    }
    const found = new Map<string, { value: Anchor; rank: number }>();
    function offer(
      id: string,
      n: BusinessNode,
      root: BusinessNode,
      ref: SourceRef,
      basis: string,
      rank: number,
      call?: SourceRef,
    ) {
      if ((found.get(id)?.rank ?? Infinity) <= rank) return;
      found.set(id, {
        rank,
        value: { id, title: n.title, business: root.title, root: rootId(id), basis, ref, call },
      });
    }
    const direct = new Set(item.direct.map((t) => t.id));
    for (const site of sites) {
      const old = this.previous(site.at);
      for (const [id, n] of this.nodes) {
        const root = this.nodes.get(rootId(id));
        if (!root || !clean(n.title, 100) || !clean(root.title, 100)) continue;
        for (const ref of n.evidence) {
          if (ref.file !== site.at.file) continue;
          if (
            !site.call &&
            direct.has(id) &&
            item.before &&
            ref.line <= item.before.endLine &&
            ref.endLine >= item.before.line &&
            item.before.revision === this.original.id
          )
            offer(id, n, root, ref, "原图规则依据", 0);
          if (!old || !contains(old.fn.source, ref) || owner(this.before.nodes, ref)?.id !== old.fn.id) continue;
          offer(
            id,
            n,
            root,
            ref,
            site.call ? "已解析的上游调用" : "同一函数内的原图依据",
            1 + Math.abs(old.near - ref.line),
            site.call,
          );
        }
      }
    }
    const nearby = [...found.values()]
      .sort((a, b) => a.rank - b.rank || b.value.id.length - a.value.id.length)
      .slice(0, 6)
      .map((x) => x.value);
    // A novel behaviour might not belong to any of the old sub-rules.
    // Offer the enclosing business too, using the same local proof.
    const anchors = nearby.slice();
    for (const hit of nearby) {
      if (anchors.some((a) => a.id === hit.root)) continue;
      anchors.push({ ...hit, id: hit.root, title: hit.business, basis: "同一业务内新增路径" });
    }
    if (!anchors.length) return;
    const effects: Effect[] = [];
    const links = this.report.business!.tasks.overview.layer!.links;
    // Breadth first across all candidate roots. Keep real handoffs and prefer
    // direct destinations before suggesting consequences one step further on.
    const queue = [...new Set(anchors.map((a) => a.root))].map((from) => ({ from, at: from, via: "" }));
    for (const { from, at, via } of queue) {
      for (const edge of links) {
        const to = effectTarget(edge, at.slice("overview/".length));
        if (!to) continue;
        const id = "overview/" + to,
          node = this.nodes.get(id),
          ref = edge.evidence[0] ?? node?.evidence[0];
        if (!node || !ref || from === id || !clean(edge.title, 100) || !clean(node.title, 100)) continue;
        if (effects.some((e) => e.id === id && e.from === from)) continue;
        effects.push({ id, title: node.title, from, via: via + edge.title, ref });
        if (effects.length === 12) return { anchors, effects };
        if (!via) queue.push({ from, at: id, via: edge.title + " → " + node.title + " → " });
      }
    }
    return { anchors, effects };
  }
}

export function graphInput(scope: PatchScope) {
  return {
    anchors: scope.anchors.map(({ id, title, root, business, basis }) => ({ id, title, root, business, basis })),
    downstream: scope.effects.map(({ from, id, title, via }) => ({ from, id, title, via })),
  };
}

// Accept changed-line offsets only. Model and cache are equally untrusted.
export function validatePatch(q: LocalQuestion, raw: unknown): PatchPlan | undefined {
  const scope = q.graph;
  if (!scope || !raw || typeof raw !== "object") return;
  const plan = raw as PatchPlan;
  const anchor = scope.anchors.find((a) => a.id === plan.anchor);
  if (
    !anchor ||
    !clean(plan.when, 100) ||
    !Array.isArray(plan.steps) ||
    !plan.steps.length ||
    plan.steps.length > 6 ||
    !Array.isArray(plan.impacts) ||
    plan.impacts.length > 6
  )
    return;
  const lines: string[] = JSON.parse(q.input).after;
  const steps: PatchPlan["steps"] = [];
  for (const s of plan.steps) {
    if (
      !s ||
      !clean(s.title, 42) ||
      !clean(s.detail, 180) ||
      !Number.isInteger(s.line) ||
      s.line < 1 ||
      s.line > lines.length
    )
      return;
    const line = lines[s.line - 1].trim();
    if (emptyLine(line) || /^[{};]+$/.test(line) || restrictedLine(line)) return;
    steps.push({ title: s.title.trim(), detail: s.detail.trim(), line: s.line });
  }
  const impacts: PatchPlan["impacts"] = [];
  for (const p of plan.impacts) {
    if (!p || !clean(p.reason, 180) || !scope.effects.some((e) => e.from === anchor.root && e.id === p.id))
      continue;
    if (!impacts.some((i) => i.id === p.id)) impacts.push({ id: p.id, reason: p.reason.trim() });
  }
  return { anchor: anchor.id, when: plan.when.trim(), steps, impacts };
}

export function projectPatch(item: BusinessChange, q: LocalQuestion): BusinessAddition | undefined {
  const note = item.explanation,
    plan = note?.patch,
    after = item.after;
  if (!plan || !after || !note?.added || !note.title || !q.graph) return;
  const anchor = q.graph.anchors.find((a) => a.id === plan.anchor);
  if (!anchor) return;
  const steps = plan.steps.map((s) => {
    const line = after.line + s.line - 1;
    return { title: s.title, detail: s.detail, refs: [{ ...after, line, endLine: line }] };
  });
  const impacts = plan.impacts.flatMap((p) => {
    const e = q.graph!.effects.find((e) => e.id === p.id && e.from === anchor.root);
    return e ? [{ id: e.id, title: e.title, via: e.via, reason: p.reason, ref: e.ref }] : [];
  });
  const entry = { ...after, line: Math.min(...steps.map((s) => s.refs[0].line)) };
  return {
    id: "addition-ai-" + digest(item.key).slice(0, 16),
    file: item.file,
    entry,
    title: note.title,
    summary: note.what,
    evaluation: false,
    independent: false,
    links: [],
    steps,
    reading: { title: note.title, what: note.what, risk: note.risk },
    branch: { key: item.key, anchor, when: plan.when, impacts },
  };
}
