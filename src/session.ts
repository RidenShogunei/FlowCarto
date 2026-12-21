import { diffLines } from "diff";
import type { HistoryArchive } from "./historyArchive";
import type { ArchitectureView, HistoryPoint, SourceStructure } from "./architecture";
import { relationChanges } from "./relationChanges.ts";
import { compareBehavior, consumerEntries, retiredPaths, summarizeStep } from "./architectureHistory.ts";
import { dataLineage } from "./dataLineage.ts";
import { classifyProject } from "./projectClassification.ts";
import type { ProjectInventory } from "./projectSnapshot";
import {
  httpIndex,
  indexKinds,
  recordIndex,
  sameIndexInputs,
  viewArchitecture,
  type ArchitectureIndexes,
  type IndexKind,
  type IndexResult,
  type LanguageIndex,
} from "./liveArchitecture.ts";
import { sameGitIdentity } from "./gitSnapshotCli.ts";
import type {
  Analysis,
  ChangedFile,
  ChangedRange,
  RevisionGitIdentity,
  RevisionSummary,
  ViewState,
} from "./model";

export type Files = Record<string, string>;

export interface Revision extends RevisionSummary {
  files: Files;
  inventory?: ProjectInventory;
  analysis?: Analysis;
  indexes?: ArchitectureIndexes;
  comparisonIndexes?: ArchitectureIndexes;
  indexing?: Set<LanguageIndex>;
}

export function lineRanges(before: string, after: string): ChangedRange[] {
  const diff = diffLines(before, after, { maxEditLength: 1800 });
  if (!diff) return [];
  const ranges: ChangedRange[] = [];
  let current: ChangedRange | undefined;
  let oldLine = 1;
  let newLine = 1;
  for (const part of diff) {
    const size = part.count ?? 0;
    if (!part.removed && !part.added) {
      if (current) ranges.push(current);
      current = undefined;
      oldLine += size;
      newLine += size;
      continue;
    }
    current ??= { oldStart: oldLine, newStart: newLine, oldLength: 0, newLength: 0 };
    if (part.removed) {
      oldLine += size;
      current.oldLength += size;
    } else {
      newLine += size;
      current.newLength += size;
    }
  }
  if (current) ranges.push(current);
  return ranges;
}

function differences(before: Files, after: Files): ChangedFile[] {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return paths.flatMap((file) => {
    if (Object.hasOwn(before, file) && Object.hasOwn(after, file) && before[file] === after[file]) return [];
    const kind = !Object.hasOwn(before, file) ? "added" : !Object.hasOwn(after, file) ? "deleted" : "edited";
    return [
      {
        file,
        kind,
        ranges: lineRanges(
          Object.hasOwn(before, file) ? before[file] : "",
          Object.hasOwn(after, file) ? after[file] : "",
        ),
      },
    ];
  });
}

interface ArchitectureRound {
  revision: Revision;
  startedAt: number;
  structure: ArchitectureView;
  latest?: {
    id: number;
    changes: ChangedFile[];
    indexes?: ArchitectureIndexes;
    relations?: ReturnType<typeof relationChanges>;
    behavior?: ReturnType<typeof compareBehavior>;
    lineage?: ReturnType<typeof dataLineage>;
  };
}

interface CompletedIndex {
  revision: Revision;
  structure: ArchitectureView;
  checkpoint: boolean;
  adjacent?: { before: ArchitectureView; delta: HistoryPoint["delta"] };
}

function stableStructure(revision: Revision, view: ArchitectureView) {
  return (
    !view.pending &&
    !view.partial &&
    !revision.inventory?.byteLimitReached &&
    !revision.inventory?.unavailable.some((path) => path.endsWith("/")) &&
    !view.links.some((link) => link.pending) &&
    !view.entries.some((entry) => entry.pending)
  );
}

function unreadable(revision: Revision, file: string) {
  return revision.inventory?.unavailable.some(
    (path) => path === file || (path.endsWith("/") && file.startsWith(path)),
  );
}

export class Session {
  private readonly revisions = new Map<number, Revision>();
  private latest: Revision | undefined;
  private ready: Revision | undefined;
  private projectOrigin?: number;
  private round?: ArchitectureRound;
  private comparison?: ArchitectureRound;
  private readonly completed = new Map<number, CompletedIndex>();
  private readonly restored = new Set<number>();
  private restoredRound?: { base: number; startedAt: number };
  private truncated = false;
  private historyVersion?: HistoryArchive;
  // The extension holds model evidence once restore finishes. Protect that
  // same revision while rebuilding the journal and indexing the opening.
  private openingReport?: number;

  historySnapshot() {
    if (!this.round) return;
    return (this.historyVersion ??= {
      base: this.round.revision.id,
      startedAt: this.round.startedAt,
      truncated: this.truncated,
      points: this.ordered()
        .filter((p) => !p.revision.inventory?.unavailable.length)
        .map(({ revision: r, structure, checkpoint }) => ({
          id: r.id,
          createdAt: r.createdAt,
          git: r.git,
          files: r.files,
          structure,
          checkpoint,
        })),
    });
  }

  /** Restore complete static evidence only. No agents, jobs or untrusted project
   * code are started for these revisions. The live endpoint is indexed normally. */
  private restorePoints(history: HistoryArchive, opening: number, inventory?: ProjectInventory) {
    this.restoredRound = { base: history.base, startedAt: history.startedAt };
    this.truncated = !!history.truncated;
    const staged = new Session();
    staged.openingReport = this.openingReport = history.report;
    for (const p of history.points) {
      if (p.id >= opening) continue;
      const parent = staged.latest;
      const revision: Revision = {
        id: p.id,
        createdAt: p.createdAt,
        git: p.git,
        files: p.files,
        inventory,
        parent: parent?.id ?? null,
        changes: parent ? differences(parent.files, p.files) : [],
        status: "skipped",
      };
      const indexes: ArchitectureIndexes = {};
      for (const kind of indexKinds) {
        const belongs = (file: string) => kind !== "http" && file.endsWith(".py") === (kind === "python");
        const structure: SourceStructure = {
          files: p.structure.files.filter((f) => belongs(f.file)),
          entries: p.structure.entries.filter((e) => belongs(e.source.file)),
          ports: p.structure.ports?.filter((a) => belongs(a.source.file)),
          links: p.structure.links.filter((l) => (l.kind === "http" ? kind === "http" : belongs(l.source.file))),
        };
        indexes[kind] = recordIndex(revision, { structure, issues: [] });
      }
      revision.indexes = indexes;
      staged.revisions.set(p.id, revision);
      staged.latest = revision;
      const point = staged.completedPoint(revision);
      if (!point) throw Error("incomplete history");
      point.checkpoint = p.checkpoint;
      if (p.id === history.base)
        staged.round = { revision, structure: point.structure, startedAt: history.startedAt };
    }
    for (const [id, p] of staged.completed) {
      this.revisions.set(id, p.revision);
      this.completed.set(id, p);
      this.restored.add(id);
    }
    this.latest = staged.latest;
    this.round = staged.round;
  }

  private selectedRound() {
    return this.comparison ?? (this.pinned === null ? this.round : undefined);
  }

  firstProject() {
    return this.get(this.projectOrigin ?? null);
  }
  private pinned: number | null = null;
  get isLive() {
    return this.pinned === null;
  }
  private readonly evidence = new Set<number>();
  private readonly activeWork = new Map<number, number>();

  retain(...ids: number[]) {
    for (const id of ids) if (this.revisions.has(id)) this.evidence.add(id);
  }

  capture(
    files: Files,
    inventory?: ProjectInventory,
    git?: RevisionGitIdentity,
    opening?: Pick<Revision, "id" | "createdAt">,
    history?: HistoryArchive,
  ) {
    if (this.latest) this.openingReport = undefined;
    if (!this.latest && opening && history) {
      try {
        this.restorePoints(history, opening.id, inventory);
      } catch {
        this.restoredRound = undefined;
        this.truncated = true;
      }
    }
    const parent = this.latest;
    const changes = parent ? differences(parent.files, files) : [];
    const previousInventory = parent?.inventory;
    const sameInventory =
      previousInventory === inventory ||
      (!!inventory &&
        !!previousInventory &&
        inventory.gitFiltered === previousInventory.gitFiltered &&
        inventory.excluded === previousInventory.excluded &&
        inventory.byteLimitReached === previousInventory.byteLimitReached &&
        inventory.unavailable.length === previousInventory.unavailable.length &&
        inventory.unavailable.every((value, index) => previousInventory.unavailable[index] === value));
    if (parent && !history && changes.length === 0 && sameInventory && sameGitIdentity(parent.git, git))
      return undefined;
    const snapshot: Files = Object.assign(Object.create(null), files);
    for (const file of Object.keys(snapshot)) {
      if (parent && Object.hasOwn(parent.files, file) && parent.files[file] === snapshot[file])
        snapshot[file] = parent.files[file];
    }
    const revision: Revision = {
      id: opening && history ? opening.id : parent ? parent.id + 1 : (opening?.id ?? 0),
      parent: parent?.id ?? null,
      createdAt: (!parent || history) && opening ? opening.createdAt : Date.now(),
      status: "pending",
      files: Object.freeze(snapshot),
      inventory:
        inventory && Object.freeze({ ...inventory, unavailable: Object.freeze([...inventory.unavailable]) }),
      changes,
      git: git && Object.freeze({ ...git }),
      comparisonIndexes: parent && this.indexesAt(parent.id),
    };
    this.revisions.set(revision.id, revision);
    this.latest = revision;
    return revision;
  }

  finish(id: number, analysis: Analysis) {
    const revision = this.get(id);
    if (!revision) return;
    revision.analysis = analysis;
    if (analysis.issues.length) {
      const issue = analysis.issues[0];
      this.fail(id, issue.file ? `${issue.file}:${issue.line} · ${issue.message}` : issue.message);
      return;
    }
    revision.status = "ready";
    revision.error = undefined;
    if (analysis.project && this.projectOrigin === undefined) {
      this.projectOrigin = id;
      this.retain(id);
    }
    const previous = [...this.revisions.values()].filter((item) => item.id < id && item.status === "ready").at(-1);
    if (previous) {
      revision.comparedTo = previous.id;
    }
    if (!this.ready || revision.id > this.ready.id) this.ready = revision;
    this.prune();
  }

  fail(id: number, error: string) {
    const revision = this.get(id);
    if (!revision) return;
    revision.status = "error";
    revision.error = error;
    this.prune();
  }

  get(id: number | null) {
    return id === null ? undefined : this.revisions.get(id);
  }

  current() {
    return this.latest;
  }

  select(id: number | null) {
    if (id === null || this.revisions.has(id)) {
      this.pinned = id;
      this.comparison = undefined;
    }
  }

  active() {
    return this.get(this.pinned) ?? this.latest;
  }

  private indexOwner(kind: IndexKind, limit: number) {
    let owner: Revision | undefined;
    for (const revision of this.revisions.values()) {
      if (revision.id > limit) break;
      if (revision.indexes?.[kind]) owner = revision;
    }
    return owner;
  }

  indexAt(kind: IndexKind, limit: number) {
    return this.indexOwner(kind, limit)?.indexes?.[kind];
  }

  private indexesAt(id: number): ArchitectureIndexes {
    return Object.fromEntries(indexKinds.map((kind) => [kind, this.indexAt(kind, id)]));
  }

  architecture() {
    const active = this.active();
    if (!active) return;
    const previous = this.get(active.parent);
    const indexes = this.indexesAt(active.id);
    const view = viewArchitecture(
      active,
      indexes,
      (id) => this.get(id),
      previous && {
        revision: previous,
        indexes: (this.pinned === null ? active.comparisonIndexes : undefined) ?? this.indexesAt(previous.id),
      },
    );
    const classifications = classifyProject(active);
    view.auxiliary = view.files
      .filter(({ file }) => classifications.get(file)?.group !== "product")
      .map((item) => item.file);
    if (this.round)
      view.history = {
        points: this.historyPoints(),
        liveBase: this.round.revision.id,
        custom: !!this.comparison,
        restored: this.restored.size,
        truncated: this.truncated,
      };
    const round = this.selectedRound();
    if (round) {
      const { revision: base, startedAt, structure } = round;
      const current = this.roundChanges(round, active);
      const pending = !stableStructure(active, view);
      // Progress updates can republish one revision many times while an index is running.
      if (
        !pending &&
        (!current.relations || indexKinds.some((kind) => current.indexes?.[kind] !== indexes[kind]))
      ) {
        current.indexes = indexes;
        current.relations = current.changes.length ? relationChanges(structure, view) : { modules: [], files: [] };
        current.behavior = current.changes.length
          ? compareBehavior(structure, view, current.changes)
          : { rules: [], calls: [], removed: [], inputs: [] };
        current.lineage = dataLineage(view, structure, current.behavior.rules);
        if (current.lineage) consumerEntries(view, current.lineage);
        if (current.behavior.removed.length) {
          const groups = classifyProject(base);
          const auxiliary = structure.files
            .filter((f) => groups.get(f.file)?.group !== "product")
            .map((f) => f.file);
          retiredPaths({ ...structure, auxiliary }, current.behavior.removed);
        }
      }
      if (!pending) view.lineage = current.lineage;
      view.round = {
        base: base.id,
        startedAt,
        changes: current.changes,
        pending,
        ...(!pending && current.behavior),
        relations: pending ? { modules: [], files: [] } : current.relations!,
      };
    } else {
      view.lineage = dataLineage(view);
      if (view.lineage) consumerEntries(view, view.lineage);
    }
    return view;
  }

  private roundChanges(round: ArchitectureRound, revision: Revision) {
    if (round.latest?.id !== revision.id) {
      const base = round.revision;
      const changes =
        base === revision
          ? []
          : differences(base.files, revision.files).filter(
              (change) =>
                !unreadable(base, change.file) &&
                !unreadable(revision, change.file) &&
                !(change.kind === "deleted" && revision.inventory?.byteLimitReached),
            );
      round.latest = { id: revision.id, changes };
    }
    return round.latest;
  }

  private ordered() {
    return [...this.completed.values()].sort((a, b) => a.revision.id - b.revision.id);
  }

  private historyPoints(): HistoryPoint[] {
    const points = this.ordered();
    return points.map((point, i) => {
      const { revision, structure, checkpoint } = point;
      const prev = points[i - 1];
      if (prev && point.adjacent?.before !== prev.structure) {
        const edits =
          revision.parent === prev.revision.id
            ? revision.changes
            : differences(prev.revision.files, revision.files);
        point.adjacent = { before: prev.structure, delta: summarizeStep(prev.structure, structure, edits) };
      }
      return { id: revision.id, createdAt: revision.createdAt, checkpoint, delta: prev && point.adjacent?.delta };
    });
  }

  private completedPoint(revision: Revision) {
    const structure = viewArchitecture(revision, this.indexesAt(revision.id), (id) => this.get(id));
    if (!stableStructure(revision, structure)) return;
    const checkpoint = this.completed.get(revision.id)?.checkpoint ?? false;
    const point = { revision, structure, checkpoint };
    this.completed.set(revision.id, point);
    this.historyVersion = undefined;
    this.trimCompleted();
    return point;
  }

  // Keep a bounded, in-memory history of usable snapshots. A broken parse or
  // coalesced save never becomes a step with fabricated removals.
  private trimCompleted() {
    const points = this.ordered();
    const keep = new Set([
      this.openingReport,
      points[0]?.revision.id,
      this.round?.revision.id,
      this.comparison?.revision.id,
      this.pinned,
    ]);
    for (const { revision } of points.slice(0, -24))
      if (!keep.has(revision.id) && !this.activeWork.has(revision.id)) {
        this.completed.delete(revision.id);
        this.restored.delete(revision.id);
        this.historyVersion = undefined;
        this.truncated = true;
      }
  }

  private setRound(point: CompletedIndex) {
    point.checkpoint = true;
    this.historyVersion = undefined;
    this.comparison = undefined;
    this.round = { revision: point.revision, startedAt: Date.now(), structure: point.structure };
    return true;
  }

  compareArchitecture(revision: number, base: number | null, end: number | null) {
    if (!this.round || revision !== this.active()?.id) return false;
    if (base === null && end === null) {
      this.select(null);
      return true;
    }
    const start = base === null ? undefined : this.completed.get(base);
    const right = end === null ? this.latest : this.completed.get(end)?.revision;
    if (!start || !right || start.revision.id >= right.id || !this.get(start.revision.id) || !this.get(right.id))
      return false;
    this.pinned = end;
    this.comparison = {
      revision: start.revision,
      startedAt: start.revision.createdAt,
      structure: start.structure,
    };
    return true;
  }

  startArchitectureRound(revision = this.latest?.id) {
    if (this.pinned !== null || !this.latest?.indexes || revision !== this.latest.id) return false;
    const point = this.completedPoint(this.latest);
    return !!point && this.setRound(point);
  }

  architectureRoundDiff(revision: number, file: string, base?: number) {
    const round = this.selectedRound(),
      active = this.active();
    if (!round || !active || revision !== active.id || (base !== undefined && base !== round.revision.id)) return;
    const change = this.roundChanges(round, active).changes.find((item) => item.file === file);
    if (change) return { base: round.revision, change };
  }

  finishIndex(
    revision: Revision,
    kind: LanguageIndex,
    result: IndexResult,
    cached?: ArchitectureIndexes[LanguageIndex],
  ) {
    const indexes = (revision.indexes ??= {});
    revision.indexing?.delete(kind);
    indexes[kind] = recordIndex(revision, result, cached ?? this.indexAt(kind, revision.id));
    this.finishHttpIndex(revision);
  }

  reuseIndex(revision: Revision, kind: LanguageIndex) {
    const index = this.indexAt(kind, revision.id);
    const before = index && this.get(index.revision);
    if (
      !index ||
      !before ||
      this.restored.has(index.revision) ||
      index.failed ||
      !sameIndexInputs(kind, before.files, revision.files)
    )
      return false;
    (revision.indexes ??= {})[kind] = index;
    this.finishHttpIndex(revision);
    return true;
  }

  private finishHttpIndex(revision: Revision) {
    const indexes = revision.indexes!;
    if (indexes.python && indexes.script) {
      indexes.http = recordIndex(
        revision,
        httpIndex(revision, indexes.python, indexes.script),
        this.indexAt("http", revision.id),
      );
    }
    // Establish the opening point even when the workbench is hidden during the first saves.
    if (!revision.indexing?.size && this.get(revision.id)) {
      const point = this.completedPoint(revision);
      if (point && !this.round && (revision === this.latest || this.pinned !== revision.id)) {
        this.setRound(point);
        if (this.restoredRound?.base === revision.id) this.round!.startedAt = this.restoredRound.startedAt;
        this.restoredRound = undefined;
      }
    }
  }

  skip(revision: Revision) {
    if (revision.status === "pending") revision.status = "skipped";
    this.prune();
  }

  hold(revision: Revision) {
    const id = revision.id;
    this.activeWork.set(id, (this.activeWork.get(id) ?? 0) + 1);
    return () => {
      const count = this.activeWork.get(id) ?? 0;
      if (count <= 1) this.activeWork.delete(id);
      else this.activeWork.set(id, count - 1);
    };
  }

  selectGraph(limit?: number) {
    if (limit !== undefined)
      return [...this.revisions.values()].filter((item) => item.id <= limit && item.status === "ready").at(-1);
    const selected = this.get(this.pinned);
    // A raw revision can be selected before it has a graph of its own.
    return selected
      ? [...this.revisions.values()].filter((item) => item.id <= selected.id && item.status === "ready").at(-1)
      : this.ready;
  }

  private prune() {
    this.trimCompleted();
    const recent = [...this.revisions.values()].slice(-24);
    const keep = new Set([...this.evidence, ...this.activeWork.keys()]);
    for (const item of [
      ...recent,
      ...this.ordered().map((p) => p.revision),
      this.get(this.pinned),
      this.ready,
      this.selectGraph(),
      this.round?.revision,
    ]) {
      if (!item) continue;
      keep.add(item.id);
      if (item.parent !== null) keep.add(item.parent);
      if (item.comparedTo !== undefined) keep.add(item.comparedTo);
      for (const index of Object.values(item.comparisonIndexes ?? {}))
        if (index) {
          keep.add(index.revision);
          for (const id of index.evidence) keep.add(id);
        }
      for (const kind of indexKinds) {
        for (const limit of [item.id, item.parent]) {
          if (limit === null) continue;
          const owner = this.indexOwner(kind, limit);
          const index = owner?.indexes?.[kind];
          if (!owner || !index) continue;
          keep.add(owner.id);
          keep.add(index.revision);
          for (const id of index.evidence) keep.add(id);
        }
      }
    }
    for (const [id, item] of this.revisions) {
      if (!keep.has(id) && item.status !== "pending") this.revisions.delete(id);
    }
  }

  view(title: string, notice?: string): ViewState {
    const graph = this.selectGraph();
    const active = this.get(this.pinned) ?? this.latest;
    const recent = [...this.revisions.values()].slice(-24);
    const opening = this.evidence.has(0) ? this.get(0) : undefined;
    if (opening && !recent.includes(opening)) recent.unshift(opening);
    const pinned = this.get(this.pinned);
    if (pinned && !recent.includes(pinned)) recent.unshift(pinned);
    const revisions: RevisionSummary[] = recent.map((item) => ({
      id: item.id,
      parent: item.parent,
      comparedTo: item.comparedTo,
      createdAt: item.createdAt,
      status: item.status,
      changes: item.changes,
      error: item.error,
      git: item.git,
    }));
    return {
      title,
      fileCount: Object.keys(active?.files ?? {}).length,
      revisions,
      latest: this.latest?.id ?? null,
      graphRevision: graph?.id ?? null,
      activeRevision: active?.id ?? null,
      pinned: this.pinned,
      notice,
    };
  }
}
