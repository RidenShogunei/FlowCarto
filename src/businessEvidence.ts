import { dispatchPool, selectDispatch, takeDispatch } from "./dispatchSelection";
import { evidenceByRevision, distinctSites, type Finding } from "./flowEvidence";
import { credentialLiteral, restrictedLine } from "./restrictedLine";
export { restrictedLine } from "./restrictedLine";
import { classifyProject, evaluationPath, serviceFolders } from "./projectClassification";
import { dependencyProofs, directCall } from "./dependencyProofs";
import { createHash } from "node:crypto";
import { collectStructures, owner } from "./programSlices";
import type { Revision } from "./session";
import type { SourceRef } from "./model";

type Point = { file: string; line: number };
type Pick = Point & { score: number; text: string };
type DispatchCandidate = {
  kind: string;
  status: string;
  site: string;
  targets: string[];
  conditions: string[];
  decisionUses?: string[];
  support: string[];
  conflicts: string[];
  partial: boolean;
  producer?: string;
};
export const resultUseGuidance =
  "decisionUses 是调用返回值可能影响的后续判断，conditions 是调用前提。结合源码核对变量改写、放行和中止条件，分别引用调用和后续判断的位置。多个入口共用关键判断时，在图中说明各自的结果。";

export type Packet = {
  unsampled?: string[];
  dependencies?: import("./capabilityDiscovery").Dependency[];
  discovery?: {
    files: { id: string; purpose?: string }[];
    calls: [string, string][];
    writes: string[];
    alternatives?: DispatchCandidate[];
    guidance?: string;
  };
  candidates?: DispatchCandidate[];
  text: string;
  lines: Map<string, SourceRef>;
  entries: { id: string; label: string; file: string; line: number }[];
  omitted: number;
  interactive?: boolean;
  decisions?: { call: string; definition: string }[];
};
const sourceFile = /\.(?:py|[cm]?[jt]sx?)$/i;
const docFile = /(?:^|\/)readme(?:\.(?:md|rst|txt))?$/i;
const returning =
  /^(?:return\b|yield\b|raise\b|throw\b)|\b(?:respond|send|emit|save|write|publish|dispatch|reject|resolve)\w*\s*\(/i;
const deciding = /^(?:if\b|elif\b|else\b|except\b|case\b|switch\b|match\b|catch\b|for\b|while\b)/;
const definition =
  /^(?:(?:export|public|async|default|static)\s+)*(?:def|class|function|interface)\s+\w+|^(?:export )?const \w+\s*=\s*(?:async )?\(/;
const userSignal = /[一-龥]{4,}|["'](?:status|error|message|result|success|reason|action|type)["']\s*:/;
export const location = (r: Point) => r.file + "\0" + r.line;
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const anchorKey = (refs: Point[]) =>
  Array.from(new Set(refs.map(location)))
    .sort()
    .join("\n");

/** A bounded view of exactly the selected snapshot. Pointers are only valid in the
 * packet that supplied them. Text searches can select context, never create edges. */
export class BusinessEvidence {
  readonly files: string[];
  private serviceFolders: Set<string>;
  private ids = new Map<string, string>();
  private content = new Map<string, string[]>();
  private facts: ReturnType<typeof collectStructures>;
  private calls = new Map<string, Point[]>();
  private callers = new Map<string, Point[]>();
  private dispatch: Finding[];
  private localPool?: { findings: Finding[]; pool: Finding[] };
  private score = new Map<string, number>();
  constructor(
    private revision: Revision,
    files: readonly string[],
    private interactive = false,
    private guidance = "",
  ) {
    const candidates = files
      .filter((f) => sourceFile.test(f) || docFile.test(f) || /(^|\/)(?:package\.json|pyproject\.toml)$/i.test(f))
      .sort();
    // Test fixtures can declare real-looking routes. Do not assign them to
    // production responsibilities just because they are detected as entries.
    const groups = interactive ? classifyProject(revision) : undefined;
    this.serviceFolders = serviceFolders(revision, candidates);
    const primary = groups
      ? candidates.filter((f) => {
          const group = groups.get(f)?.group;
          return group !== "test" && group !== "example";
        })
      : candidates;
    this.files = primary.some((f) => sourceFile.test(f) && groups?.get(f)?.group === "product")
      ? primary
      : candidates;
    this.facts = collectStructures(revision, new Set(this.files));
    // Freeze the overview. Newly started drills may use a later scoped snapshot.
    this.dispatch = selectDispatch(
      this.files,
      evidenceByRevision.get(revision)?.findings ?? [],
      this.facts.links,
    ).selected;
    const weight = (p: Point, n: number) =>
      this.score.set(location(p), Math.max(this.score.get(location(p)) ?? 0, n));
    for (const [i, f] of this.files.entries()) {
      this.ids.set(f, "F" + (i + 1));
      this.content.set(f, revision.files[f].split(/\r?\n/));
      for (const fn of this.facts.nodes.get(f) ?? []) {
        if (fn.name === f) continue;
        weight(fn.source, 48);
      }
    }
    for (const { source, kind } of this.facts.entries) {
      weight(source, kind === "script" ? 88 : 110);
      for (let i = 1; i <= Math.min(7, source.endLine - source.line); i++)
        weight({ ...source, line: source.line + i }, 73);
      if (kind === "http" && source.line > 1) weight({ ...source, line: source.line - 1 }, 91);
    }
    const connect = (table: Map<string, Point[]>, p: Point, q: Point) => {
      const key = location(p),
        set = table.get(key) ?? [];
      if (set.length < 90) set.push(q);
      table.set(key, set);
    };
    for (const link of this.facts.links) {
      if (!link.target) continue;
      const a = link.source,
        b = link.target;
      weight(a, a.file === b.file ? 58 : 65);
      weight(b, 64);
      connect(this.calls, a, b);
      const source = owner(this.facts.nodes, a)?.source,
        target = owner(this.facts.nodes, b)?.source ?? b;
      if (source) connect(this.calls, source, b);
      connect(this.callers, target, a);
    }
    for (const port of this.facts.ports) weight(port.source, 79);
  }
  fileId(file: string) {
    return this.ids.get(file);
  }
  sourceLines(file: string): readonly string[] | undefined {
    return sourceFile.test(file) ? this.content.get(file) : undefined;
  }
  private nearFocus(f: Finding, focus: SourceRef[], owners: Set<string>) {
    if (
      focus.some(
        (p) =>
          location(p) === location(f.site) ||
          [...f.targets, ...(f.decisionUses ?? [])].some((t) => location(p) === location(t)),
      )
    )
      return true;
    const siteOwner = this.owner(f.site)?.id;
    if (siteOwner && owners.has(siteOwner)) return true;
    for (const target of f.targets) {
      const targetOwner = this.owner(target)?.id;
      if (targetOwner && owners.has(targetOwner)) return true;
    }
    return false;
  }
  private localDispatch(focus: SourceRef[]) {
    const findings = evidenceByRevision.get(this.revision)?.findings;
    if (!findings?.length) return [];
    const owners = new Set(focus.flatMap((p) => this.owner(p)?.id ?? []));
    if (this.localPool?.findings !== findings)
      this.localPool = { findings, pool: dispatchPool(this.files, findings, this.facts.links) };
    const { pool } = this.localPool;
    return takeDispatch(
      pool.filter((f) => this.nearFocus(f, focus, owners)),
      10,
    ).selected;
  }
  private dispatchRows(dispatch: Finding[], refs: Map<string, SourceRef>) {
    const selected = (refsIn: SourceRef[]) =>
      distinctSites(refsIn)
        .map((r) => this.id(r))
        .filter((k) => refs.has(k));
    return dispatch.flatMap((f) => {
      const site = this.id(f.site),
        targets = selected(f.targets);
      if (!refs.has(site) || !targets.length || targets.length !== f.targets.length) return [];
      const decisionUses = f.decisionUses && selected(f.decisionUses);
      const conditions = selected(f.conditions),
        support = selected(f.support),
        conflicts = selected(f.conflicts);
      return [
        {
          kind: f.kind,
          status: f.status,
          site,
          targets,
          conditions,
          ...(decisionUses?.length ? { decisionUses } : {}),
          support,
          conflicts,
          partial:
            !!f.partial ||
            (decisionUses?.length ?? 0) < (f.decisionUses?.length ?? 0) ||
            distinctSites([...f.conditions, ...f.support, ...f.conflicts]).some((r) => !refs.has(this.id(r))),
          producer: f.producer.name,
        },
      ];
    });
  }
  private id(p: Point) {
    return this.ids.get(p.file) + ":" + p.line;
  }
  private owner(p: Point) {
    const point = { file: p.file, line: p.line, endLine: p.line };
    const parent = owner(this.facts.nodes, point);
    return parent?.name === p.file ? undefined : parent;
  }
  packet(
    focus: SourceRef[] = [],
    ancestors: SourceRef[] = [],
    compact?: Packet,
    legacy: boolean | "2.9.0" | "2.9.1" = false,
    supplement?: { files: string[]; refs: SourceRef[] },
  ): Packet {
    const local = focus.length > 0;
    const decisions: { call: string; definition: string }[] = [];
    const weights = new Map<string, number>();
    const weight = (p: Point, n: number) => weights.set(location(p), Math.max(weights.get(location(p)) ?? 0, n));
    const marked = new Set<string>();
    const mark = (p: Point, n: number) => {
      const fn = this.owner(p),
        src = fn?.source;
      const len = this.content.get(p.file)?.length ?? 0;
      if (!len) return;
      weight(p, n + 50);
      for (let j = Math.max(1, p.line - 5); j <= Math.min(len, p.line + 7); j++)
        weight({ file: p.file, line: j }, n + 12);
      if (!src || marked.has(fn!.id)) return;
      marked.add(fn!.id);
      weight(src, n + 30);
      for (let j = src.line; j <= src.endLine && j < src.line + 2200; j++) weight({ file: p.file, line: j }, n);
    };
    const neighbors = (p: Point, n: number) => {
      const base = this.owner(p)?.source ?? p;
      for (const q of (this.calls.get(location(base)) ?? []).slice(0, 32)) mark(q, n);
      for (const q of (this.callers.get(location(base)) ?? []).slice(0, 12)) mark(q, n - 9);
    };
    if (local) {
      for (const p of focus) mark(p, 105);
      // A variable rewritten just before it enters the focused receiver can
      // point at a small but decisive guard. Only follow resolved call sites.
      const targets = new Set(focus.map((p) => this.owner(p)?.id).filter(Boolean));
      for (const link of this.facts.links) {
        if (link.kind !== "call" || !link.target || !targets.has(this.owner(link.target)?.id)) continue;
        const { file, line } = link.source,
          lines = this.content.get(file);
        if (!lines) continue;
        const call = lines.slice(line - 1, link.source.endLine).join(" ");
        for (let i = line - 1; i >= Math.max(1, line - 8); i--) {
          const assignment = /^\s*(?:(?:const|let|var)\s+)?(\w+)\s*=\s*[\w.]+\((.+)/.exec(lines[i - 1]);
          if (!assignment) continue;
          const variable = new RegExp("\\b" + assignment[1] + "\\b");
          if (
            !variable.test(call) ||
            !variable.test(assignment[2]) ||
            lines.slice(i, line - 1).some((s) => s.trim().startsWith(assignment[1] + " ="))
          )
            continue;
          const at = { file, line: i },
            receiver = this.calls.get(location(at))?.[0];
          const fn = receiver && this.owner(receiver);
          if (!fn || fn.source.endLine - fn.source.line > 140) continue;
          const body = this.content.get(fn.source.file)!.slice(fn.source.line - 1, fn.source.endLine);
          if (body.filter((s) => /^\s*(?:raise|throw)\b/.test(s)).length < 2) continue;
          const definition = this.id(fn.source);
          if (decisions.length < 4 && !decisions.some((p) => p.definition === definition)) {
            decisions.push({ call: this.id(at), definition });
            weight(at, 240);
            mark(fn.source, 190);
          }
        }
      }
      for (const p of focus) neighbors(p, 60);
      for (const p of ancestors.slice(-8)) weight(p, 88);
      if (supplement) {
        // A missing implementation may be behind a wrapper or live in a
        // different file of the same module. Re-rank within the existing
        // file allowlist and input budget. No inferred edges are created.
        for (const ref of supplement.refs.slice(0, 12)) mark(ref, 94);
        const nearby = new Set([...focus, ...supplement.refs].map((p) => p.file));
        for (const p of focus) {
          const key = location(this.owner(p)?.source ?? p);
          for (const next of [...(this.calls.get(key) ?? []), ...(this.callers.get(key) ?? [])].slice(0, 8)) {
            nearby.add(next.file);
            neighbors(next, 84);
          }
        }
        for (const file of [...new Set([...supplement.files, ...nearby])]) {
          const lines = this.content.get(file);
          if (!lines) continue;
          for (let i = 0; i < lines.length; i++) {
            if (!definition.test(lines[i].trim())) continue;
            // Keep signatures and their short bodies together where possible.
            for (let j = i; j < Math.min(i + 5, lines.length); j++)
              weight({ file, line: j + 1 }, j === i ? 102 : 80);
          }
        }
      }
    } else {
      // Forward from the actual receiver. Include the owner of every observed effect,
      // and its callers, even when a route has no statically resolved edge.
      for (const e of this.facts.entries) {
        for (const q of this.calls.get(location(e.source)) ?? []) weight(q, 81);
      }
      for (const port of this.facts.ports) {
        const owner = this.owner(port.source);
        if (owner) {
          weight(owner.source, 72);
          for (const q of this.callers.get(location(owner.source)) ?? []) weight(q, 70);
        }
      }
    }
    const activeDispatch = legacy ? [] : local ? this.localDispatch(focus) : this.dispatch;
    if (local) for (const f of activeDispatch) for (const target of f.targets) mark(target, 84);
    for (const f of activeDispatch) {
      if (f.decisionUses?.length) {
        // Keep a complete witness together even inside long orchestration functions.
        for (const ref of [f.site, ...f.targets, f.decisionUses[0]]) weight(ref, 360);
        for (const ref of f.decisionUses.slice(1)) weight(ref, 170);
      }
      for (const ref of distinctSites([f.site, ...f.targets, ...f.conflicts, ...f.conditions, ...f.support]).slice(
        0,
        18,
      ))
        weight(ref, local ? 130 : 125);
    }
    // Reserve real entry lines before spending the overview budget on neighbours.
    // Local drill-downs retain their own focus. Keep historical fingerprints intact.
    const entriesFirst = new Set(!local && !legacy ? this.facts.entries.map((e) => location(e.source)) : []);
    const byFile: Pick[][] = [];
    for (const [file, lines] of this.content) {
      const isCode = sourceFile.test(file),
        doc = docFile.test(file);
      const picks: Pick[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = i + 1,
          p = { file, line },
          raw = lines[i].trim(),
          key = location(p);
        if (
          !raw ||
          (legacy && legacy !== "2.9.1" ? restrictedLine(raw) : credentialLiteral(raw)) ||
          raw.length > 1500 ||
          /^(?:[)}\];,]+|\/\/# sourceMappingURL.*)$/.test(raw)
        )
          continue;
        const bonus = weights.get(key) ?? 0;
        if (!isCode && (local || line > (doc ? 35 : 60))) continue;
        if (!isCode && !doc && !/main|entry|command|script|description|displayName|name|title/.test(raw)) continue;
        let score = this.score.get(key) ?? 0;
        if (!isCode) score = doc && line <= 8 ? 72 : 34;
        else {
          if (definition.test(raw)) score = Math.max(score, 55);
          if (
            /^(?:async )?def \w*(?:events|request|handler|validate|execute|process|save)\w*\(/.test(raw) ||
            /^(?:for |if ).*(?:events?\(|result|state|pending)|\.(?:save|emit|send)\w*\(/.test(raw)
          )
            score = Math.max(score, 86);
          if (returning.test(raw)) score = Math.max(score, 39);
          // Pair waiting results with the state carried into the next turn.
          // These lines are context, never inferred graph edges.
          if (
            !local &&
            legacy !== true &&
            !/^(?:#|\/\/|\/\*)/.test(raw) &&
            (/\b(?:draft|pending)\w*\s*(?:\.|["']?\s*[:=])|\.\s*(?:draft|pending)\w*\b/i.test(raw) ||
              /\b(?:load|read|query|save|restore|store|get|update)\w*\(\s*\w*(?:session|conversation|thread)\w*\b/i.test(
                raw,
              ))
          )
            score = Math.max(score, 91);
          if (deciding.test(raw)) score = Math.max(score, 43);
          if (userSignal.test(raw)) score = Math.max(score, 48);
          if (/^(?:raise|throw)\b/.test(raw) && userSignal.test(raw)) score = Math.max(score, 64);
          if (line < 4) score = Math.max(score, 20);
          if (local && !bonus) continue;
          if (local && bonus && deciding.test(raw)) score += 9;
          if (this.interactive && local && bonus && /(?:\|\||&&|\bor\b|\band\b)/.test(raw)) score += 12;
        }
        if (!bonus && score === 0 && !entriesFirst.has(key)) continue;
        const text = raw.length > 235 ? raw.slice(0, 232) + "…" : raw;
        picks.push({ file, line, score: bonus + score, text });
      }
      if (picks.length) {
        picks.sort((a, b) => b.score - a.score || a.line - b.line);
        byFile.push(picks);
      }
    }
    // Interleave high-value lines across files. A long controller cannot displace
    // all small modules, and route evidence takes precedence over file size.
    const ranked = byFile.flatMap((group) =>
      group.map((p, i) => ({ ...p, score: p.score - Math.min(32, Math.floor(i / 3)) })),
    );

    let budget = this.interactive
      ? local
        ? compact
          ? 6400
          : 14000
        : 32000
      : local
        ? compact
          ? 10000
          : 38000
        : 59000;
    if (this.interactive) {
      // Preserve declared entries and guard sites, favour product code over test infrastructure.
      for (const p of ranked) {
        if (/^(?:if\b|elif\b|else if\b).*(?:return\b|throw\b|raise\b|reject\()/.test(p.text))
          p.score += local ? 15 : 7;
      }
    }
    if (!local && !legacy) {
      // Reserve a useful sample per file even for shared libraries with no CLI or HTTP root.
      const first = new Set(
        byFile.flatMap((group) =>
          group
            .filter((p) => !/^\s*(?:import\b|from\b|#|\/\/)/.test(p.text))
            .slice(0, 2)
            .map(location),
        ),
      );
      for (const p of ranked) {
        if (first.has(location(p))) p.score += 98;
        if (
          this.serviceFolders.has(p.file.slice(0, p.file.lastIndexOf("/") + 1)) &&
          /(?:\/api\/|\.\w+\.\w+\(|route\(|def |\.listen\()/.test(p.text)
        )
          p.score += 32;
      }
    }
    ranked.sort(
      (a, b) =>
        Number(entriesFirst.has(location(b))) - Number(entriesFirst.has(location(a))) ||
        b.score - a.score ||
        a.line - b.line ||
        a.file.localeCompare(b.file),
    );
    const chosen = new Map<string, Pick[]>(),
      refs = new Map<string, SourceRef>();
    for (const p of ranked) {
      if (compact && !compact.lines.has(this.id(p))) continue;
      const set = chosen.get(p.file) ?? [];
      const cost = p.text.length + 14 + (set.length ? 0 : p.file.length + 14);
      if (cost > budget) continue;
      budget -= cost;
      set.push(p);
      chosen.set(p.file, set);
      if (budget < 20) break;
    }
    const rows: string[] = [];
    for (const file of this.files) {
      const set = chosen.get(file);
      if (!set) continue;
      rows.push(this.ids.get(file) + " " + file);
      for (const p of set.sort((a, b) => a.line - b.line)) {
        const id = this.id(p);
        rows.push(id + " " + p.text);
        refs.set(id, { file, line: p.line, endLine: p.line, revision: this.revision.id });
      }
    }
    const entries = this.facts.entries
      .filter((e) => refs.has(this.id(e.source)))
      .map((e) => ({
        id: this.id(e.source),
        file: e.source.file,
        line: e.source.line,
        label: e.title.slice(0, 100),
      }));
    const visible = decisions.filter((d) => refs.has(d.call) && refs.has(d.definition));
    const discovery: Packet["discovery"] =
      local || legacy
        ? undefined
        : {
            files: [...chosen.keys()]
              .filter((f) => sourceFile.test(f))
              .map((file) => ({
                id: this.ids.get(file)!,
                purpose: evaluationPath(file) ? "评测候选" : undefined,
              })),
            calls: [],
            writes: this.facts.ports
              .map((p) => this.id(p.source))
              .filter((id) => refs.has(id))
              .slice(0, 60),
            guidance: this.guidance.trim() || undefined,
          };
    if (discovery && this.dispatch.length) discovery.alternatives = this.dispatchRows(this.dispatch, refs);
    if (discovery)
      for (const link of this.facts.links) {
        if (!link.target || !directCall(link) || link.source.file === link.target.file) continue;
        const from = this.id(link.source),
          to = this.id(link.target);
        if (refs.has(from) && refs.has(to)) discovery.calls.push([from, to]);
        if (discovery.calls.length === 100) break;
      }
    const candidates =
      local && activeDispatch.length
        ? this.dispatchRows(activeDispatch, refs).filter(
            (c) =>
              !compact ||
              compact.candidates?.some((old) => old.site === c.site && old.targets.join() === c.targets.join()),
          )
        : undefined;
    return {
      unsampled: discovery ? this.files.filter((f) => sourceFile.test(f) && !chosen.has(f)) : undefined,
      dependencies: discovery ? dependencyProofs(this.facts.links) : undefined,
      discovery,
      candidates: candidates?.length ? candidates : undefined,
      interactive: this.interactive,
      text: rows.join("\n"),
      lines: refs,
      entries,
      omitted: this.facts.entries.length - entries.length,
      decisions: visible.length ? visible : undefined,
    };
  }
}
