import type {
  AnalysisScopeSummary,
  ModelCoverage,
  ModelDiagnostics,
  ModelFlow,
  ModelReport,
  SourceRef,
} from "./model";
import type { ModelProfile } from "./modelCompletion";
import type { ModelProgressListener } from "./modelProgress";
import type { Revision } from "./session";
import { anchorKey, BusinessEvidence, digest, location, type Packet } from "./businessEvidence";
import { BusinessLookup, type LookupReceipt } from "./businessLookup";
import { reviewRetry } from "./reviewRetry";
import {
  askBusiness,
  BusinessConnectivityError,
  BusinessReferenceError,
  BusinessValidationError,
  messagesFor,
  parseBusiness,
  type BusinessAnswer,
  type BusinessLayer,
  type Focus,
} from "./businessModel";

// Only record identifiers actually sent. An analysis finishing later must
// never make the earlier model appear to have seen new relationships.
function receipt(p: Packet) {
  const pairs = (p.candidates ?? p.discovery?.alternatives ?? []).flatMap((c) =>
    c.targets.map((t) => JSON.stringify([location(p.lines.get(c.site)!), location(p.lines.get(t)!)])),
  );
  const rows: Record<string, number[]> = Object.create(null);
  for (const { file, line } of p.lines.values()) (rows[file] ??= []).push(line);
  return { pairs, rows };
}
type Checked = BusinessAnswer & {
  lookup?: LookupReceipt;
  sent?: ReturnType<typeof receipt>;
  fingerprint: string;
  stable?: string;
};
export type BusinessState = {
  version: 1;
  tasks: Record<string, Checked>;
  // Cache only. Unreached siblings from the preceding draft are candidates,
  // never current evidence, coverage or part of a report sent to the view.
  reserve?: Checked[];
  gaps: Record<string, string>;
  stalled?: Record<string, string>;
  supplemented?: string[];
  reading?: Record<string, LookupReceipt>;
  deferred?: string[];
  read: string[];
  omitted: number;
};
export function carryInputs(current: BusinessState, previous?: BusinessState): BusinessState {
  if (!previous?.tasks.overview || current === previous) return current;
  const known = new Set(Object.values(current.tasks).map((t) => t.stable ?? t.fingerprint));
  const reserve = Object.entries(previous.tasks).flatMap(([id, t]) =>
    id !== "overview" && !known.has(t.stable ?? t.fingerprint) ? [t] : [],
  );
  return reserve.length ? { ...current, reserve } : current;
}
type Task = { id: string; focus?: Focus };
const root = "overview";
const maxDepth = 7;
export function businessChild(parent: string, id: string) {
  return parent + "/" + id;
}
const keyOf = (task: Task) => (task.focus ? anchorKey(task.focus.node.inspect) : root);

// A newly added file sorting before a dependency renumbers every F-id.
// Canonicalize only the generated prefixes, never text inside source lines.
// File names, line numbers, goals, ancestor titles and source remain exact.
function branchKey(p: Packet, focus: Focus) {
  const ids = new Map<string, string>();
  const id = (s: string) =>
    s.replace(/^F\d+/, (key) => {
      if (!ids.has(key)) ids.set(key, "F" + (ids.size + 1));
      return ids.get(key)!;
    });
  const canonical = {
    ...p,
    text: p.text.split("\n").map(id).join("\n"),
    lines: new Map([...p.lines].map(([key, ref]) => [id(key), ref])),
    candidates: p.candidates?.map((c) => ({
      ...c,
      site: id(c.site),
      targets: c.targets.map(id),
      conditions: c.conditions.map(id),
      decisionUses: c.decisionUses?.map(id),
      support: c.support.map(id),
      conflicts: c.conflicts.map(id),
    })),
    decisions: p.decisions?.map((d) => ({ call: id(d.call), definition: id(d.definition) })),
  };
  return digest(JSON.stringify(messagesFor(canonical, focus)));
}

function flowOf(layer: BusinessLayer, id: string, focus: Focus): ModelFlow {
  const { node } = focus;
  const order = new Map(layer.nodes.map((n, i) => [n.id, i + 1]));
  return {
    id,
    category: "core",
    group: "product",
    title: node.title,
    trigger: node.detail,
    summary: node.detail,
    verification: { entry: node.evidence[0] },
    steps: layer.nodes.map(({ id, title, detail, evidence }) => ({ id, title, detail, evidence })),
    transitions: layer.links.map((e) => ({ ...e, from: order.get(e.from)!, to: order.get(e.to)! })),
  };
}

/** The queue is reconstructed from accepted layers, never from a model's "done".
 * Each task is committed atomically, so an interrupted sibling can resume independently. */
export class BusinessRun {
  private state: BusinessState = { version: 1, tasks: {}, gaps: {}, read: [], omitted: 0 };
  private evidence: BusinessEvidence;
  private read = new Set<string>();
  private generation = 0;
  private previous = new Map<string, Checked>();
  private stalled = new Map<string, string>();
  private supplemented = new Set<string>();
  private previousStalls = new Map<string, string>();
  constructor(
    private revision: Revision,
    files: string[],
    private generationId: string,
    private scope: AnalysisScopeSummary,
    previous?: BusinessState,
    private depth?: number,
    guidance = "",
  ) {
    this.evidence = new BusinessEvidence(revision, files, depth !== undefined, guidance);
    if (previous?.version !== 1) return;
    if (depth !== undefined) {
      this.supplemented = new Set(previous.supplemented);
      // A manual continuation keeps the missing-evidence diagnosis even
      // when it clears stalled fingerprints.
      for (const [id, reason] of Object.entries(previous.gaps))
        if (!previous.stalled?.[id] && reason.startsWith("缺少依据 · ")) this.supplemented.add(id);
    }
    for (const [id, key] of Object.entries(previous.stalled ?? {})) {
      if (previous.gaps[id]) this.previousStalls.set(key, previous.gaps[id]);
    }
    for (const task of [...(previous.reserve ?? []), ...Object.values(previous.tasks)]) {
      if (task.layer || task.leaf) {
        this.previous.set(task.fingerprint, task);
        if (task.stable) this.previous.set(task.stable, task);
      }
    }
  }
  private queue(restoring?: BusinessState) {
    const pending: Task[] = [{ id: root }],
      accepted: Task[] = [],
      waiting: Task[] = [],
      seen = new Set<string>();
    const gaps: Record<string, string> = {},
      covered = new Set<string>();
    const blocked: Task[] = [],
      deferred: string[] = [];
    while (pending.length) {
      const task = pending.shift()!,
        { id, focus } = task;
      const level = focus ? focus.ancestors.length + 1 : 0;
      const key = keyOf(task);
      if (seen.has(key)) continue;
      seen.add(key);
      const result = this.state.tasks[id];
      // A wide project can have more than 48 distinct tasks. Beyond the
      // original window, require new source locations, not permutations of
      // earlier anchors. Never evict an accepted sibling after a queue change.
      const points = focus?.node.inspect.map(location) ?? [];
      const repeated = seen.size > 48 && points.every((p) => covered.has(p));
      if (this.depth !== undefined && !result && level > this.depth && level <= maxDepth && !repeated) {
        deferred.push(id);
        continue;
      }
      if (level > maxDepth || (!result && !restoring?.tasks[id] && repeated)) {
        gaps[id] =
          level > maxDepth ? "已到第 7 层，仍有细节待确认。" : "待查位置与其他任务重合，缺少新的拆分依据。";
        blocked.push(task);
        continue;
      }
      for (const point of points) covered.add(point);
      if (!result) {
        waiting.push(task);
        if (this.state.gaps[id]) gaps[id] = this.state.gaps[id];
        continue;
      }
      accepted.push(task);
      if (level > 0 && result.leaf) continue;
      for (const node of result.layer?.nodes ?? []) {
        if (!node.inspect.length) continue;
        pending.push({
          id: businessChild(id, node.id),
          focus: { node, ancestors: focus ? [...focus.ancestors, focus.node] : [] },
        });
      }
    }
    return { accepted, waiting, blocked, gaps, deferred };
  }
  get resumable() {
    return this.read.size > 0 || !!this.state.tasks[root];
  }
  snapshot(): BusinessState {
    return {
      ...this.state,
      read: [...this.read],
      tasks: { ...this.state.tasks },
      gaps: { ...this.state.gaps },
      reading: this.state.reading && { ...this.state.reading },
      stalled: this.stalled.size ? Object.fromEntries(this.stalled) : undefined,
      supplemented: this.supplemented.size ? [...this.supplemented] : undefined,
    };
  }
  restore(saved: BusinessState) {
    if (saved.version !== 1) throw Error("不兼容的业务图检查点。");
    this.supplemented = new Set(saved.supplemented);
    const allowed = new Set(this.evidence.files);
    for (const f of saved.read) if (allowed.has(f)) this.read.add(f);
    for (let i = 0; i <= maxDepth; i++) {
      const pending = this.queue(saved).waiting.filter((t) => saved.tasks[t.id]);
      if (!pending.length) break;
      for (const task of pending) {
        const packet = this.prepare(task),
          item = saved.tasks[task.id];
        // Reconstruct the exact older evidence selection and prompt only
        // when a paused overview predates cross-turn analysis.
        if (this.fingerprint(packet, task) !== item.fingerprint || !this.valid(item, packet)) {
          if (
            !this.previousPackets(task).some(
              ({ fingerprint, packet }) => fingerprint === item.fingerprint && this.valid(item, packet),
            )
          )
            throw Error("业务图证据已变化。");
        }
        this.state.tasks[task.id] = this.reuse(item);
      }
    }
    this.state.reading = { ...saved.reading };
    this.state.gaps = { ...saved.gaps };
    this.state.omitted = saved.omitted;
    this.stalled = new Map(Object.entries(saved.stalled ?? {}));
  }
  // A local change inside a child can also occur in an overview sample.
  // Keep the parent only if every anchor and entry is still identical.
  reuseParent(base: Revision, previous: BusinessState) {
    const rootTask = previous.tasks.overview;
    if (!rootTask?.layer || !rootTask.overview) return;
    const packet = this.prepare({ id: root });
    if (!this.valid(rootTask, packet)) return;
    const assignments = rootTask.overview.assignments;
    if (
      packet.entries.some(({ file, line, label }, i) => {
        const entry = assignments[i];
        return entry.source.file !== file || entry.source.line !== line || entry.label !== label;
      })
    )
      return;
    const refs = [
      ...rootTask.layer.nodes.flatMap((n) => [...n.evidence, ...n.inspect]),
      ...rootTask.layer.links.flatMap((e) => e.evidence),
      ...assignments.map((a) => a.source),
    ];
    for (const { file, line } of refs) {
      if (base.files[file] === this.revision.files[file]) continue;
      const old = base.files[file]?.split("\n")[line - 1];
      if (old === undefined || old !== this.revision.files[file]?.split("\n")[line - 1]) return;
    }
    this.previous.set(this.fingerprint(packet, { id: root }), rootTask);
  }
  private prepare(t: Task, compact?: Packet) {
    const f = t.focus;
    return this.evidence.packet(
      f?.node.inspect,
      f?.ancestors.flatMap((n) => n.evidence),
      compact,
      false,
      f && this.supplemented.has(t.id)
        ? {
            files: f.node.capability?.files ?? f.ancestors.find((n) => n.capability)?.capability?.files ?? [],
            refs: f.node.evidence,
          }
        : undefined,
    );
  }
  private fingerprint(p: Packet, t: Task) {
    return digest(JSON.stringify(messagesFor(p, t.focus)));
  }
  private previousPackets(task: Task) {
    const f = task.focus;
    return (f ? ["2.9.0" as const] : ["2.9.1" as const, "2.9.0" as const, true]).map((version) => {
      const packet = this.evidence.packet(
        f?.node.inspect,
        f?.ancestors.flatMap((n) => n.evidence),
        undefined,
        version,
      );
      return { packet, fingerprint: digest(JSON.stringify(messagesFor(packet, f, undefined, false, version))) };
    });
  }
  private valid(item: Checked, p: Packet) {
    if (item.lookup) {
      const lookup = new BusinessLookup(this.evidence, this.revision.id);
      if (!lookup.restore(item.lookup)) return false;
      p = lookup.extend(p);
    }
    const points = new Set([...p.lines.values()].map(location));
    const valid = (r: SourceRef) => points.has(location(r)) && r.endLine === r.line;
    return item.layer
      ? item.layer.nodes.every((n) => n.evidence.length && [...n.evidence, ...n.inspect].every(valid)) &&
          item.layer.links.every((l) => l.evidence.length && l.evidence.every(valid)) &&
          (!item.overview ||
            (item.overview.assignments.length === p.entries.length &&
              item.overview.assignments.every((a) => !!a.node && valid(a.source))))
      : !!item.leaf;
  }
  private reuse(item: Checked) {
    const ref = (r: SourceRef) => ({ ...r, revision: this.revision.id });
    return {
      ...item,
      overview: item.overview && {
        ...item.overview,
        assignments: item.overview.assignments.map((a) => ({ ...a, source: ref(a.source) })),
      },
      layer: item.layer && {
        ...item.layer,
        nodes: item.layer.nodes.map((n) => ({ ...n, evidence: n.evidence.map(ref), inspect: n.inspect.map(ref) })),
        links: item.layer.links.map((l) => ({ ...l, evidence: l.evidence.map(ref) })),
      },
    };
  }
  // Resolve the entire reachable frontier before issuing another request.
  // A single changed sibling must not hide dozens of reusable branches until
  // its response arrives. Each child still needs the newly accepted parent.
  private restoreMatching(d: ModelDiagnostics, checked: Set<string>) {
    if (!this.previous.size) return;
    while (true) {
      let advanced = false;
      for (const task of this.queue().waiting) {
        if (checked.has(task.id)) continue;
        checked.add(task.id);
        let packet = this.prepare(task);
        if (!packet.lines.size) continue;
        let fingerprint = this.fingerprint(packet, task);
        const stable = task.focus ? branchKey(packet, task.focus) : undefined;
        let cached = this.previous.get(fingerprint) ?? (stable ? this.previous.get(stable) : undefined);
        if (!cached && task.focus) {
          for (const prior of this.previousPackets(task)) {
            const match = this.previous.get(prior.fingerprint);
            if (!match) continue;
            packet = prior.packet;
            fingerprint = prior.fingerprint;
            cached = match;
            break;
          }
        }
        if (!cached || !this.valid(cached, packet)) continue;
        this.state.tasks[task.id] = { ...this.reuse(cached), fingerprint, stable };
        delete this.state.gaps[task.id];
        this.stalled.delete(task.id);
        if (!task.focus) this.state.omitted = packet.omitted;
        for (const ref of packet.lines.values()) this.read.add(ref.file);
        if (cached.lookup)
          for (const f of Object.keys(cached.sent?.rows ?? {})) if (this.evidence.sourceLines(f)) this.read.add(f);
        d.reusedTasks = (d.reusedTasks ?? 0) + 1;
        advanced = true;
      }
      if (!advanced) break;
    }
  }
  coverage(): ModelCoverage {
    const { accepted, waiting, blocked, gaps, deferred } = this.queue(),
      overview = this.state.tasks[root]?.overview;
    const missing = overview?.assignments.filter((a) => !a.node) ?? [];
    const pending = [...waiting, ...blocked];
    const errors = pending
      .filter((t) => gaps[t.id])
      .map((t) => ({ module: t.focus?.node.title ?? "项目总览", reason: gaps[t.id] }));
    if (missing.length || this.state.omitted)
      errors.push({
        module: "入口覆盖",
        reason: "还有 " + (missing.length + this.state.omitted) + " 个入口未分配，需补充核对。",
      });
    const complete = !!overview && !waiting.length && !errors.length && !deferred.length;
    const files = this.evidence.files.length;
    return {
      files: this.scope.projectFiles,
      scopeFiles: files,
      scopeRead: this.read.size,
      read: this.read.size,
      unavailable: this.revision.inventory?.unavailable.length ?? 0,
      excluded: this.scope.projectFiles - this.scope.files,
      pending: Math.max(0, files - this.read.size),
      complete,
      analysis: {
        status: complete ? "grounded" : errors.length ? "gaps" : "outline",
        modules: files,
        checked: this.read.size,
        paths: accepted.length + pending.length,
        verifiedPaths: accepted.length,
        remainingTasks: waiting.length,
        blocked: errors.length,
        gaps: errors,
        next: waiting[0]?.focus?.node.title,
      },
    };
  }
  report(): ModelReport {
    const { accepted, gaps, deferred } = this.queue();
    const head = this.state.tasks[root],
      top = head?.layer,
      brief = head?.overview;
    const flows = accepted.flatMap(({ id, focus }) => {
      const layer = this.state.tasks[id]?.layer;
      return focus && !focus.ancestors.length && layer ? [flowOf(layer, id, focus)] : [];
    });
    const entries =
      brief?.assignments
        .filter((a) => a.node && a.node !== "aux")
        .map((a) => ({
          title: a.label,
          source: a.source,
          scene: businessChild(root, a.node),
        })) ?? [];
    if (!entries.length)
      for (const n of top?.nodes ?? [])
        if (n.role === "entry")
          entries.push({ title: n.title, source: n.evidence[0], scene: businessChild(root, n.id) });
    const overview = brief && {
      name: brief.name,
      kind: top?.architecture ? "项目架构" : "业务逻辑",
      purpose: brief.purpose,
      audience: brief.audience,
      entries,
      evidence: top?.nodes.flatMap((n) => n.evidence.slice(0, 1)) ?? [],
    };
    const project = top && {
      nodes: top.nodes.map((n) => ({
        id: n.id,
        role: n.role,
        title: n.title,
        detail: n.detail,
        evidence: n.evidence,
        scenes: flows.some((f) => f.id === businessChild(root, n.id)) ? [businessChild(root, n.id)] : [],
      })),
      links: top.links,
    };
    return {
      generationId: this.generationId,
      scope: this.scope,
      project,
      overview,
      flows,
      modules: [],
      coverage: this.coverage(),
      business: { ...this.snapshot(), gaps, deferred },
    };
  }
  async run(
    profile: ModelProfile,
    cancel: AbortSignal,
    progress: ModelProgressListener,
    publish: (r: ModelReport) => void,
    diagnostics: ((d: ModelDiagnostics) => void) | undefined,
    roundLimit: number,
    session?: import("./canvasSession").CanvasSession,
  ) {
    const token = ++this.generation;
    const d: ModelDiagnostics = { startedAt: Date.now(), rounds: 0, retryCount: 0 };
    const checked = new Set<string>();
    const preparedPackets = new Map<string, Packet>();
    const readers = new Map<string, BusinessLookup>();
    const following = new Set<string>();
    const fails = new Map<string, number>(),
      repair = new Set<string>();
    const current = () => {
      cancel.throwIfAborted();
      if (token !== this.generation) throw Error("分析已由新任务接替。");
    };
    const pause = (pauseReason: "round-budget" | "project-incomplete" | "no-progress") => ({
      report: this.report(),
      partial: true as const,
      pauseReason,
      diagnostics: { ...d },
    });
    while (true) {
      current();
      this.restoreMatching(d, checked);
      const pending = this.queue().waiting.sort((a, b) => (fails.get(a.id) ?? 0) - (fails.get(b.id) ?? 0));
      const task = pending.find((t) => (fails.get(t.id) ?? 0) < (repair.has(t.id) ? 3 : 2));
      if (!task) {
        if (!this.coverage().complete) return pause(pending.length ? "no-progress" : "project-incomplete");
        return { report: this.report(), partial: false as const, diagnostics: { ...d } };
      }
      const { id, focus } = task;
      const packet = preparedPackets.get(id) ?? this.prepare(task),
        fingerprint = this.fingerprint(packet, task);
      preparedPackets.set(id, packet);
      if (!packet.lines.size) {
        this.state.gaps[id] = "当前范围没有可核对的实现片段。";
        fails.set(id, 2);
        continue;
      }
      const stable = focus ? branchKey(packet, focus) : undefined;
      // An unrelated save must not pay for the same failed child again.
      // A deliberate continuation on this agent may try it again.
      const stalled = this.previousStalls.get(stable ?? fingerprint);
      if (stalled) {
        this.previousStalls.delete(stable ?? fingerprint);
        this.state.gaps[id] = stalled;
        this.stalled.set(id, stable ?? fingerprint);
        fails.set(id, 2);
        continue;
      }
      if (roundLimit > 0 && d.rounds! >= roundLimit) return pause("round-budget");
      const compact = (fails.get(id) ?? 0) >= 2;
      // The last packet may only contain evidence from the original packet.
      // A repaired answer must validate against the exact lines actually sent.
      let reader = readers.get(id);
      if (!reader) {
        reader = new BusinessLookup(this.evidence, this.revision.id);
        const pendingRead = this.state.reading?.[id];
        if (pendingRead && !reader.restore(pendingRead)) throw Error("补读依据已变化，请重新分析。");
        readers.set(id, reader);
      }
      const sent = reader.extend(compact ? this.prepare(task, packet) : packet);
      const isRead = following.delete(id);
      const message = isRead
        ? "正在补读 · " + (focus?.node.title ?? "业务总图") + " · 第 " + reader.count + " 批"
        : focus
          ? (this.state.gaps[id] ? "正在修正 · " : "正在核对 · ") + focus.node.title
          : this.state.gaps[id]
            ? "正在修正业务总图 · " + this.state.gaps[id]
            : "正在归纳全局业务、关键判断与结果";
      progress({ phase: "generating", message });
      // Show the packet as soon as it is prepared. It is not checkpointed
      // as a completed read until the provider has actually responded.
      if (!focus) this.state.omitted = packet.omitted;
      const prepared = new Set(this.read);
      for (const ref of sent.lines.values()) prepared.add(ref.file);
      const preview = this.report();
      preview.coverage!.prepared = prepared.size;
      d.rounds!++;
      if (fails.get(id) && !isRead) d.retryCount!++;
      diagnostics?.({ ...d });
      publish(preview);
      let result;
      try {
        const ask = () =>
          askBusiness(
            profile,
            cancel,
            (event) => {
              if (event.phase === "receiving" || event.phase === "streaming" || event.phase === "working")
                progress({ phase: "generating", message });
              else progress(event);
            },
            sent,
            focus,
            this.state.gaps[id],
            compact,
            session,
            reader,
          );
        result =
          this.depth === undefined
            ? await ask()
            : await reviewRetry(cancel, ask, (attempt) => {
                d.retryCount!++;
                d.rounds!++;
                diagnostics?.({ ...d });
                progress({
                  phase: "generating",
                  message: "模型暂未返回，自动重试 " + attempt + "/2 · " + (focus?.node.title ?? "业务总图"),
                });
              });
      } catch (error) {
        current();
        if (!focus) throw error;
        // Do not retry a broken provider for every queued node or spend the remaining budget.
        this.state.gaps[id] = "模型请求中断，继续时将从这里恢复。";
        throw error;
      }
      current();
      if (result.usage) {
        const usage = d.usage ?? { input: 0, output: 0, rounds: 0 };
        d.usage = {
          input: usage.input + result.usage.input,
          output: usage.output + result.usage.output,
          rounds: usage.rounds + 1,
        };
      }
      for (const ref of sent.lines.values()) this.read.add(ref.file);
      if (!focus) this.state.omitted = packet.omitted;
      try {
        const requested = reader.request(result.content);
        if (requested) {
          d.toolCalls = (d.toolCalls ?? 0) + requested;
          (this.state.reading ??= {})[id] = reader.receipt!;
          following.add(id);
          diagnostics?.({ ...d });
          continue;
        }
        const answer = parseBusiness(result.content, sent, focus);
        if (answer.missing) {
          if (focus && this.depth !== undefined && !fails.has(id)) {
            this.supplemented.add(id);
            preparedPackets.delete(id);
          }
          throw Error("缺少依据 · " + answer.missing);
        }
        this.state.tasks[id] = { ...answer, fingerprint, stable, sent: receipt(sent), lookup: reader.receipt };
        if (this.state.reading) delete this.state.reading[id];
        readers.delete(id);
        preparedPackets.delete(id);
        delete this.state.gaps[id];
        this.stalled.delete(id);
      } catch (error) {
        if (
          error instanceof BusinessValidationError &&
          (focus ||
            error instanceof BusinessConnectivityError ||
            (sent.interactive && error instanceof BusinessReferenceError))
        )
          repair.add(id);
        else repair.delete(id);
        const reason = error instanceof Error ? error.message : "结果无法核对。";
        this.state.gaps[id] = reason.slice(0, 220);
        const count = (fails.get(id) ?? 0) + 1;
        fails.set(id, count);
        if (count >= (repair.has(id) ? 3 : 2)) this.stalled.set(id, stable ?? fingerprint);
      }
      diagnostics?.({ ...d });
      publish(this.report());
    }
  }
}
