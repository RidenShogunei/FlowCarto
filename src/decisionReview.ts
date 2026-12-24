import type { Revision } from "./session";
import type { Rule, StructureFile } from "./architecture";
import type { BusinessState } from "./businessRun";
import type { SourceRef } from "./model";
import { moves, type EvidenceSnapshot, type Finding } from "./flowEvidence";
import { selectDispatch } from "./dispatchSelection";
import { collectStructures, owner } from "./programSlices";
import { compareRules, guardDelta, ruleLabel } from "./ruleChanges";
import { digest, location } from "./businessEvidence";
import { credentialLiteral } from "./restrictedLine";

type Caller = {
  source: SourceRef;
  name: string;
  candidate: boolean;
  uncertain?: boolean;
  target: SourceRef;
  received?: boolean;
};
type Decision = {
  key: string;
  title: string;
  source: SourceRef;
  callers: Caller[];
  entries?: SourceRef[];
  origin: string;
  targets?: SourceRef[];
  decisionUses?: SourceRef[];
  change?: string;
  omitted?: boolean;
  prior?: SourceRef;
  status: string;
  explained?: string;
  note?: string;
  busy?: boolean;
  error?: string;
};
export type DecisionReview = {
  rows: Decision[];
  total: number;
  explained: number;
  omitted: number;
  page: number;
  pages: number;
  lost: string[];
  skipped: SourceRef[];
};
type Seeds = { rows: Decision[]; lost: string[]; skipped: SourceRef[] };
const at = (file: string, line: number, revision: number): SourceRef => ({ file, line, endLine: line, revision });
const identity = (...parts: unknown[]) => digest(JSON.stringify(parts)).slice(0, 24);
const callSite = (r: SourceRef) => [r.file, r.line, r.column].join("\0");
function structures(rev: Revision, files: Set<string>) {
  const out = new Map<string, StructureFile>();
  for (const ix of [rev.indexes?.python, rev.indexes?.script]) {
    if (!ix || ix.failed) continue;
    for (const file of ix.structure.files)
      if (files.has(file.file) && !ix.issues?.some((i) => i.file === file.file)) {
        // The Python index uses short method names. Qualify only in this
        // comparison view so a second class with the same method stays distinct.
        const classes = file.symbols.filter((s) => s.kind === "class" && s.source.revision === ix.revision);
        const procedures = classes.length
          ? file.procedures?.map((fn) => {
              const enclosing = classes
                .filter((s) => s.source.line <= fn.line && s.source.endLine >= fn.endLine)
                .sort((a, b) => a.source.line - b.source.line);
              return enclosing.length ? { ...fn, name: [...enclosing.map((s) => s.name), fn.name].join(".") } : fn;
            })
          : file.procedures;
        out.set(file.file, { ...file, procedures });
      }
  }
  return out;
}
function rules(f: StructureFile) {
  return (f.procedures ?? []).flatMap((fn) => {
    const list: Rule[] = [];
    const primary = fn.facts?.rule;
    if (primary?.kind === "guard") list.push(primary);
    for (const check of fn.facts?.checks ?? [])
      if (check.effect && !list.some((r) => r.line === check.line && r.parameter === check.parameter))
        list.push({ ...check, kind: "guard" });
    return list.map((rule) => ({ fn, rule }));
  });
}
const structure = (file: StructureFile) => ({ files: [file], entries: [], links: [] });

// An independent inventory, never an input to dependency or impact propagation.
export function decisionSeeds(
  rev: Revision,
  now: EvidenceSnapshot,
  base: Revision,
  before?: EvidenceSnapshot,
): Seeds {
  const files = new Set(Object.keys(now.hashes));
  const facts = collectStructures(rev, files);
  const current = structures(rev, files);
  const previous = before
    ? structures(base, new Set(Object.keys(before.hashes)))
    : new Map<string, StructureFile>();
  const move = before ? moves(before, now) : (x: string) => x;
  const old = new Map([...previous].map(([file, data]) => [move(file), data]));
  const lines = new Map<string, string[]>();
  const text = (r: SourceRef) => {
    if (!lines.has(r.file)) lines.set(r.file, rev.files[r.file]?.split(/\r?\n/) ?? []);
    return lines.get(r.file)![r.line - 1] ?? "";
  };
  const rows: Decision[] = [],
    lost: string[] = [];
  const { selected, omitted } = selectDispatch([...files], now.findings, facts.links);
  const incoming = new Map<string, Map<string, Caller>>();
  function connect(source: SourceRef, target: SourceRef, candidate: boolean, uncertain = false) {
    const key = location(target),
      sites = incoming.get(key) ?? new Map<string, Caller>();
    const fn = owner(facts.nodes, source);
    const name = fn?.name ?? source.file;
    if (!sites.has(callSite(source))) sites.set(callSite(source), { source, name, candidate, target, uncertain });
    incoming.set(key, sites);
  }
  for (const l of facts.links)
    if (l.kind === "call" && l.target) connect(l.source, l.target, false, !!l.flow?.uncertain);
  // Trace only verified upstream hops from each candidate's caller. Keep
  // this advisory path separate from the graph used by businessImpact.
  const roots = new Map<string, SourceRef[]>();
  for (const entry of facts.entries) {
    const fn = owner(facts.nodes, entry.source);
    if (fn) roots.set(fn.id, [...(roots.get(fn.id) ?? []), entry.source]);
  }
  function entryPoints(sites: Caller[]) {
    const seen = new Set<string>(),
      found = new Map<string, SourceRef>();
    const queue = sites.map((c) => c.source);
    for (let i = 0; i < queue.length && i < 256; i++) {
      const fn = owner(facts.nodes, queue[i]);
      if (!fn || seen.has(fn.id)) continue;
      seen.add(fn.id);
      for (const entry of roots.get(fn.id) ?? []) found.set(location(entry), entry);
      for (const upstream of incoming.get(location(fn.source))?.values() ?? [])
        if (!upstream.candidate && !upstream.uncertain && queue.length < 256) queue.push(upstream.source);
    }
    return [...found.values()];
  }
  const ruleByTarget = new Map<string, Decision>();
  for (const f of [...selected, ...omitted])
    if (f.kind === "call") for (const t of f.targets) connect(f.site, t, true);
  for (const [file, data] of current) {
    const prev = old.get(file);
    const changes =
      prev && base.files[prev.file] !== rev.files[file]
        ? compareRules(
            structure({ ...prev, file }),
            structure(data),
            [{ file, kind: "edited", ranges: [] }],
            base.id,
            rev.id,
          )
        : [];
    const counts = new Map<string, number>();
    const unique = (file: StructureFile) => {
      const map = new Map<string, number | undefined>();
      for (const { fn, rule } of rules(file)) {
        const key = JSON.stringify([fn.name, rule.parameter]);
        map.set(key, map.has(key) ? undefined : rule.line);
      }
      return map;
    };
    const earlier = prev && unique(prev),
      next = unique(data);
    for (const { fn, rule } of rules(data)) {
      const source = at(file, rule.line, rev.id);
      if (!text(source) || credentialLiteral(text(source))) continue;
      const anchor = at(file, fn.line, rev.id);
      const signature = JSON.stringify([prev?.file ?? file, fn.name, rule.parameter]);
      const ordinal = counts.get(signature) ?? 0;
      counts.set(signature, ordinal + 1);
      const diff = changes.find(
        (c) => c.kind === "rule" && c.source.line === fn.line && c.after?.line === rule.line,
      );
      const change = diff?.before && diff.after ? guardDelta(diff.before, diff.after) : undefined;
      const row: Decision = {
        key: identity(signature, ordinal),
        title: fn.name + " · " + ruleLabel(rule),
        source,
        callers: [...(incoming.get(location(anchor))?.values() ?? [])].sort(
          (a, b) => a.source.file.localeCompare(b.source.file) || a.source.line - b.source.line,
        ),
        origin: "本地判断",
        status: "待核对",
        change,
      };
      if (change) row.entries = entryPoints(row.callers);
      const key = JSON.stringify([fn.name, rule.parameter]);
      const prior = earlier?.get(key);
      if (prev && prior && next.get(key)) row.prior = at(prev.file, prior, base.id);
      rows.push(row);
      if (!ruleByTarget.has(location(anchor))) ruleByTarget.set(location(anchor), row);
    }
  }
  function candidate(f: Finding, over: boolean) {
    if (f.kind === "call" && !f.role && !f.assembled && f.targets.length === 1) return;
    const target = f.targets.length === 1 && ruleByTarget.get(location(f.targets[0]));
    if (target && f.kind === "call" && !f.decisionUses?.length) {
      if (over) target.omitted = true;
      return;
    }
    const title = f.consumer ?? f.labels?.join(" / ") ?? f.kind;
    rows.push({
      key: identity(f.site.file, title, f.site.line, f.site.column, f.kind, f.targets, f.signature),
      title,
      source: f.site,
      origin: f.decisionUses?.length ? "返回值参与后续判断 · 静态候选" : f.producer.name + " · 静态候选",
      decisionUses: f.decisionUses,
      targets: f.targets,
      callers: [],
      omitted: over,
      status: "待核对",
    });
  }
  for (const f of selected) candidate(f, false);
  for (const f of omitted) candidate(f, true);
  if (before) {
    for (const [file, prior] of old) {
      const data = current.get(file);
      if (!data) {
        if (
          !Object.hasOwn(rev.files, file) &&
          !rev.inventory?.byteLimitReached &&
          !rev.inventory?.unavailable.length &&
          rules(prior).length
        )
          lost.push(file + " · 原文件已不在当前源码，核对删除或迁移");
        continue;
      }
      if (rev.files[file] === base.files[prior.file]) continue;
      const seen = new Set(rules(data).map(({ fn, rule }) => JSON.stringify([fn.name, rule.parameter])));
      for (const { fn, rule } of rules(prior)) {
        if (seen.has(JSON.stringify([fn.name, rule.parameter]))) continue;
        const stillHere = data.procedures?.some((p) => p.name === fn.name);
        lost.push(
          file +
            " · " +
            fn.name +
            " · " +
            (stillHere ? "原判断未再识别，核对是否改写或删除" : "原函数已不在此文件，核对迁移或删除"),
        );
      }
    }
  }
  return { rows, lost: [...new Set(lost)], skipped: omitted.map((f) => f.site) };
}

type Match = { text: string; detail: boolean };
function explanations(state?: BusinessState) {
  const byLine = new Map<string, Match[]>();
  const sent = new Set<string>(),
    pairs = new Set<string>();
  for (const task of Object.values(state?.tasks ?? {})) {
    for (const key of task.sent?.pairs ?? []) pairs.add(key);
    for (const [file, nums] of Object.entries(task.sent?.rows ?? {}))
      for (const line of nums) sent.add(location({ file, line }));
    if (!task.layer) continue;
    for (const item of [...task.layer.nodes, ...task.layer.links]) {
      if (item.id?.startsWith("proof-")) continue;
      const text = item.title + " " + item.detail;
      // Merely pointing at an implementation or listing it for inspection
      // is not an explanation. Require a condition and a consequence.
      const detail =
        /(?:如果|当|若|超过|不足|否则|失败|成功|不满足|满足|通过|未|[<>=]|时|条件|允许|拒绝)/.test(text) &&
        /(?:返回|暂存|放行|拦截|拒绝|发送|执行|抛出|记录|继续|终止|进入|退出|提交|保存|转入|才|则|true|false)/i.test(
          text,
        );
      for (const r of item.evidence) {
        const key = location(r),
          items = byLine.get(key) ?? [];
        items.push({ text: item.title, detail });
        byLine.set(key, items);
      }
    }
  }
  return { byLine, sent, pairs };
}

export function reviewDecisions(
  seeds: Seeds,
  state?: BusinessState,
  stale = false,
  baseline?: BusinessState,
  requested = 0,
): DecisionReview {
  const old = explanations(baseline);
  const { byLine, sent, pairs } = explanations(stale ? undefined : state);
  let explained = 0;
  const rows = seeds.rows.map((row) => {
    const point = location(row.source);
    const matches = byLine.get(point) ?? [];
    const match = matches.find((m) => m.detail);
    const linked = row.callers.map((c) => ({
      ...c,
      received:
        c.candidate && state?.tasks.overview?.sent && !stale
          ? pairs.has(JSON.stringify([location(c.source), location(c.target)]))
          : undefined,
    }));
    const missing = row.callers.some((c) => !byLine.get(location(c.source))?.some((m) => m.detail));
    const missingUse = row.decisionUses?.some((r) => !byLine.get(location(r))?.some((m) => m.detail));
    const present = row.targets?.every((t) => pairs.has(JSON.stringify([point, location(t)]))) ?? sent.has(point);
    const previously = row.prior && old.byLine.get(location(row.prior))?.some((m) => m.detail);
    function coverage() {
      if (stale) return "原图依据待更新";
      if (!state?.tasks.overview) return "尚未建图";
      if (match && missingUse) return "后续判断待核对";
      if (match) return missing ? "部分调用未说明" : "已找到说明";
      if (matches.length) return "已引用，待核对";
      if (previously) return "原图有说明，本轮待核对";
      if (present) return "图中未解释";
      if (row.omitted) return "候选超出取样预算";
      return state.tasks.overview.sent ? "本轮未选入或后台晚到" : "旧图未记录取样";
    }
    const status = coverage();
    if (status === "已找到说明") explained++;

    const { prior, ...current } = row;
    return { ...current, callers: linked, status, explained: match?.text };
  });
  const rank = (row: Decision) =>
    row.change
      ? 0
      : row.status === "已找到说明"
        ? 4
        : row.decisionUses?.length || row.callers.length > 1
          ? 1
          : row.omitted
            ? 2
            : 3;
  rows.sort(
    (a, b) => rank(a) - rank(b) || a.source.file.localeCompare(b.source.file) || a.source.line - b.source.line,
  );
  const pages = Math.ceil(rows.length / 200);
  const page = Math.max(0, Math.min(pages - 1, requested));
  return {
    rows: rows.slice(page * 200, (page + 1) * 200),
    total: rows.length,
    page,
    pages,
    explained,
    omitted: seeds.skipped.length,
    skipped: seeds.skipped.slice(0, 50),
    lost: seeds.lost.slice(0, 50),
  };
}
