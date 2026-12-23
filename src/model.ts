import type { ArchitectureView, SourceStructure } from "./architecture";
import type { ModelProgress } from "./modelProgress";

export interface SourceRef {
  /** UTF-16 offsets, zero-based. A missing column means a line-only reference. */
  column?: number;
  endColumn?: number;
  revision?: number;
  file: string;
  line: number;
  endLine: number;
}

export interface RouteExit {
  kind: "return" | "raise";
  value: string;
  reasons: string[];
  source: SourceRef;
  proofs: SourceRef[];
  producer?: {
    expression: string;
    source: SourceRef;
    lookup?: { fields: string[]; query: SourceRef; result: SourceRef };
  };
}
export interface ProjectNode {
  id: string;
  kind: "route" | "function" | "stage" | "start" | "end" | "unknown";
  title: string;
  source: SourceRef;
  symbol?: string;
  implementation?: SourceRef;
  declarationOnly?: boolean;
  exits?: RouteExit[];
  implementationHash?: string;
}
export interface ProjectEdge {
  id: string;
  from: string;
  to: string;
  kind: "dispatch" | "call" | "binding" | "invoke" | "conditional" | "transition" | "unknown";
  label: string;
  conditions: string[];
  reasons?: string[];
  alternatives?: { key: string; text: string }[];
  data: string[];
  source: SourceRef;
  proofs: SourceRef[];
}
export interface ProjectGraph {
  routes: string[];
  nodes: ProjectNode[];
  edges: ProjectEdge[];
  notices: { text: string; source: SourceRef }[];
  data?: ProjectDataAccess[];
}
export interface ProjectDataAccess {
  owner: string;
  table: { id: string; name: string; source: SourceRef };
  operation: "select" | "insert" | "update";
  query: string;
  conditions: string[];
  source: SourceRef;
  proofs: SourceRef[];
}
export interface BusinessRoute {
  id: string;
  title: string;
  workflow: boolean;
  files: string[];
}
export type ProjectChange = "same" | "added" | "removed" | "condition" | "data" | "both";
export interface ProjectRelation {
  edge: ProjectEdge;
  change: ProjectChange;
  before?: ProjectEdge;
  reused?: string;
}
export interface ProjectView {
  routes: { id: string; title: string; workflow: boolean; removed: boolean }[];
  selected: string;
  nodes: ProjectNode[];
  previousNodes: ProjectNode[];
  relations: ProjectRelation[];
  detached: string[];
  notices: ProjectGraph["notices"];
  base?: number;
  previousEdges?: ProjectEdge[];
}

export interface Analysis {
  project?: ProjectGraph;
  pythonStructure?: SourceStructure;
  files: number;
  issues: { file: string; line: number; message: string }[];
}

export interface ChangedRange {
  oldStart: number;
  oldLength: number;
  newStart: number;
  newLength: number;
}

export interface ChangedFile {
  file: string;
  kind: "added" | "edited" | "deleted";
  ranges: ChangedRange[];
}

export interface RevisionGitIdentity {
  kind: "git" | "none";
  branch?: string;
  commit?: string;
  detached?: boolean;
  dirty: boolean;
}

export interface RevisionSummary {
  id: number;
  parent: number | null;
  comparedTo?: number;
  createdAt: number;
  status: "pending" | "ready" | "error" | "skipped";
  changes: ChangedFile[];
  error?: string;
  git?: RevisionGitIdentity;
}

export interface ViewState {
  title: string;
  fileCount: number;
  revisions: RevisionSummary[];
  latest: number | null;
  graphRevision: number | null;
  activeRevision: number | null;
  pinned: number | null;
  modelView?: ModelView;
  modelActivity?: ModelActivity;
  architecture?: ArchitectureView;
  notice?: string;
  liveGit?: RevisionGitIdentity;
}

export interface EvidenceExcerpt extends SourceRef {
  id: string;
  text: string;
}

export interface ModelContext {
  revision?: number;
  entries?: {
    title: string;
    kind: "http" | "page" | "script" | "manifest" | "function";
    source: SourceRef;
    method?: string;
    path?: string;
  }[];
  routes: { method: string; path: string; file: string }[];
  excerpts: EvidenceExcerpt[];
  file?: string;
}

export interface Explanation {
  title: string;
  detail: string;
  evidence: SourceRef[];
}

export interface ModelStep extends Explanation {
  id?: string;
  /** Static calls starting in the cited lines. Branches need not execute on every request. */
  calls?: {
    title: string;
    source: SourceRef;
    target: SourceRef;
    via?: { title: string; source: SourceRef; target: SourceRef };
  }[];
}

interface BusinessTransition extends Explanation {
  from: number;
  to: number;
}

export type SceneGroup = "product" | "development" | "test" | "example";
export type SceneRelationKind = "call" | "indirect" | "event" | "data" | "shared";
export interface SceneHop {
  source: SourceRef;
  target: SourceRef;
  label?: string;
}
export type SceneRelation =
  | { status: "pending"; kind?: SceneRelationKind; reason: string }
  | { status: "verified"; kind: "call" | "indirect" | "event"; hops: SceneHop[] }
  | { status: "verified"; kind: "shared"; name: string; hops: [SceneHop, SceneHop] }
  | {
      status: "verified";
      kind: "data";
      name: string;
      producer: SourceRef;
      consumer: SourceRef;
      definition?: SourceRef;
    };

export interface AnalysisCoverageView {
  status: "outline" | "gaps" | "grounded";
  modules: number;
  checked: number;
  paths: number;
  verifiedPaths: number;
  remainingTasks?: number;
  blocked: number;
  next?: string;
  nextPath?: { file: string; line: number };
  gaps: {
    module: string;
    reason: string;
    path?: { id: string; file: string; line: number };
    attempted?: { file: string; line: number }[];
  }[];
}

export interface AnalysisPathScope {
  include: string[];
  exclude: string[];
  /** Single files the user allowed later; they belong to the scope regardless of the rules or the scene group. */
  grant?: string[];
}

export interface AnalysisScopeSummary extends AnalysisPathScope {
  group: "product" | "all";
  /** Single files the user allowed beyond the include/exclude rules (the scope's grant list). */
  extended: string[];
  files: number;
  projectFiles: number;
}

export interface ScopePreview {
  revision: number;
  group: "product" | "all";
  paths: AnalysisPathScope;
  projectFiles: number;
  pathFiles: number;
  files: number;
  groupExcluded: number;
  /** One page of the selected files, filtered by query when one is given. */
  list: string[];
  listOffset: number;
  listTotal: number;
  listNext: number | null;
  query?: string;
  unmatched: string[];
}

export interface ScopeBrowseItem {
  path: string;
  directory: boolean;
  /** Readable project files at or below this path. */
  files: number;
  /** How many of those files the current selection covers. */
  selected: number;
}

export interface ScopeBrowse {
  revision: number;
  directory: string;
  items: ScopeBrowseItem[];
  offset: number;
  total: number;
  next: number | null;
}

export interface ModelScopeSelection {
  scope: "product" | "all";
  paths: AnalysisPathScope;
}

export interface ModelCoverage {
  analysis?: AnalysisCoverageView;
  /** Distinct files selected so far, including the in-flight business request. */
  prepared?: number;
  files: number;
  scopeFiles?: number;
  scopeRead?: number;
  read: number;
  unavailable: number;
  excluded: number;
  pending: number;
  complete: boolean;
  groups?: Partial<Record<SceneGroup, number>>;
}

export interface ModelFlow {
  id?: string;
  category?: "core" | "support" | "example" | "test" | "development";
  title: string;
  trigger?: string;
  input?: string;
  outcome?: string;
  group?: SceneGroup;
  purpose?: { reason: string; evidence: SourceRef[] };
  verification?: { entry: SourceRef; outcome?: SourceRef };
  generating?: boolean;
  summary?: string;
  steps: ModelStep[];
  transitions?: BusinessTransition[];
}

export type ProjectLogicRole = "entry" | "responsibility" | "outcome";
export type ProjectLogicNode = Explanation & { id: string; role: ProjectLogicRole; scenes: string[] };
export type ModuleRelation = "calls" | "delivers" | "evaluates" | "shares" | "continues";
export type ProjectLogicLink = Explanation & {
  id: string;
  from: string;
  to: string;
  resume?: true;
  relation?: ModuleRelation;
  resolved?: true;
};
export interface ModelProjectLogic {
  nodes: ProjectLogicNode[];
  links: ProjectLogicLink[];
}

export interface ProjectOverview {
  kind: string;
  name?: string;
  audience: string;
  purpose: string;
  evidence: SourceRef[];
  entries: { title: string; source: SourceRef; scene?: string }[];
}

export interface ModelReport {
  business?: import("./businessRun").BusinessState;
  overview?: ProjectOverview;
  generationId?: string;
  coverage?: ModelCoverage;
  scope?: AnalysisScopeSummary;
  flows: ModelFlow[];
  modules: Explanation[];
  project?: ModelProjectLogic;
  sceneLinks?: (BusinessTransition & { relation?: SceneRelation })[];
}

export type DraftStatus = "running" | "failed" | "cancelled" | "partial";

export interface ModelDiagnostics {
  reusedTasks?: number;
  startedAt: number;
  retryCount?: number;
  toolPhaseMs?: number;
  generationPhaseMs?: number;
  requestAt?: number;
  responseAt?: number;
  firstContentAt?: number;
  lastActivityAt?: number;
  toolAt?: number;
  stream?: boolean;
  rounds?: number;
  toolCalls?: number;
  usage?: { input: number; output: number; rounds: number };
}

export interface ModelDraft {
  taskId: string;
  sequence: number;
  revision: number;
  report: ModelReport;
  status: DraftStatus;
  scope?: "product" | "all";
  paths?: AnalysisPathScope;
  resumable?: boolean;
  pauseReason?:
    | "no-progress"
    | "service-stalled"
    | "service-interrupted"
    | "reloaded"
    | "round-budget"
    | "project-incomplete";
}

export interface ModelActivity {
  revision: number;
  progress: ModelProgress;
  error?: string;
}

export interface ModelProgressUpdate {
  activity?: ModelActivity;
}

export interface ModelView {
  fullSource?: boolean;
  localModules?: import("./businessGrowth").BusinessAddition[];
  automatic?: import("./liveBusiness").LiveDecision;
  evidenceReport?: import("./flowEvidence").EvidenceReport;
  liveChanges?: import("./businessChanges").BusinessChanges;
  draft?: ModelDraft;
  diagnostics?: ModelDiagnostics;
  classifications?: { file: string; group: SceneGroup; reason: string }[];
  available?: boolean;
  coverage?: ModelCoverage;
  /** Out-of-scope files the model asked to read, awaiting the user's decision. */
  scopeRequests?: { revision: number; files: string[] };
  /** A focused generation whose source lies outside the explicit scope, waiting for the user. */
  focusConsent?: { revision: number; focus: SourceRef } & ModelScopeSelection;
  /** The selection automatic follow-up generation reuses. */
  followScope?: ModelScopeSelection;
  target: number;
  endpoint?: string;
  model?: string;
  revision: number | null;
  following: boolean;
  running: number | null;
  activity?: ModelActivity;
  localError?: string;
  context?: ModelContext;
  report?: ModelReport;
  fallback?: { revision: number; report: ModelReport };
  error?: string;
}

export type EditorSection = "architecture" | "settings";

export interface ProjectLocation {
  tab: EditorSection;
}

export type ViewMessage =
  | {
      type: "architectureDesign";
      request: string;
      action: "read" | "save" | "import" | "export" | "reviews";
      patch?: import("./reviewStore").ReviewPatch[];
      revision?: string;
      design?: import("./designRules").Design;
    }
  | { type: "layoutReport"; report: import("./layoutDiagnostics").LayoutReport }
  | ({ type: "openEditor" } & ProjectLocation)
  | { type: "selectWorkspace" }
  | { type: "startArchitectureRound"; revision?: number }
  | { type: "decisionReview"; revision: number; key: string | number; target: number }
  | { type: "fullChangeSource"; target: number; enabled: boolean }
  | { type: "compareArchitecture"; revision: number; base: number | null; end: number | null }
  | { type: "workbenchTheme"; theme: string }
  | {
      type: "projectLogic";
      action: "start" | "stop" | "retry" | "refresh" | "expand" | "explain";
      generation?: string;
      revision: number;
      target: number;
      path?: string;
      node?: string;
      selection: ModelScopeSelection;
    }
  | {
      type: "architectureReading";
      action: "start" | "stop" | "retry" | "focus";
      revision: number;
      target: number;
      focus?: SourceRef;
      selection: ModelScopeSelection;
    }
  | { type: "modelConfigure" | "modelCancel" }
  | { type: "modelTab"; open: boolean; section?: EditorSection }
  | { type: "modelAuto"; target: number; enable: boolean; scope: "product" | "all"; paths: AnalysisPathScope }
  | {
      type: "modelRun";
      revision: number;
      target: number;
      focus?: SourceRef;
      scope?: "product" | "all";
      resume?: boolean;
      paths?: AnalysisPathScope;
      projectOverview?: boolean;
    }
  | {
      type: "modelScopePreview";
      request: number;
      revision: number;
      scope?: "product" | "all";
      paths?: AnalysisPathScope;
      offset?: number;
      query?: string;
    }
  | {
      type: "modelScopeBrowse";
      request: number;
      revision: number;
      scope?: "product" | "all";
      paths?: AnalysisPathScope;
      directory?: string;
      offset?: number;
    }
  | { type: "modelFocusDismiss" }
  | { type: "modelScopeDecision"; revision: number; file: string; allow: boolean }
  | { type: "modelFollow"; enable: boolean; revision: number; target: number; projectOverview?: boolean }
  | { type: "ready" | "live" | "rescan" }
  | { type: "history"; revision: number }
  | {
      type: "diff";
      revision: number;
      file?: string;
      base?: number;
      line?: number;
      against?: "parent" | "workspace" | "head" | "round";
    }
  | { type: "source"; revision: number; ref: SourceRef; selectRange?: boolean };
