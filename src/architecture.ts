import type { ChangedFile, Explanation, SourceRef } from "./model";

export interface StructureSymbol {
  name: string;
  kind: "function" | "class" | "type" | "value";
  source: SourceRef;
}
export interface StructureFile {
  file: string;
  language: "Python" | "JavaScript" | "TypeScript";
  symbols: StructureSymbol[];
  summary?: string;
  commandDescription?: string;
  procedures?: Procedure[];
  requests?: { title: string; line: number; endLine: number; handler: number }[];
}
/** A single syntactic rule with an AST fingerprint of everything except its literal or comparison. */
export interface Rule {
  kind: "default" | "coalesce" | "guard" | "return";
  parameter?: string;
  operator?: string;
  value: string;
  line: number;
  endLine: number;
  effect?: string;
  otherwise?: string;
  when?: CallGate;
  direct?: boolean;
}
export interface BranchCheck {
  line: number;
  endLine: number;
  action: number;
  branchEnd?: number;
  parameter: string;
  operator: string;
  value: string;
  qualified: boolean;
  effect?: string;
  requirements?: [number, number][];
  number?: { line: number; start: number; end: number };
}
export interface ProcedureFacts {
  checks?: BranchCheck[];
  hash: string;
  mask?: string;
  rule?: Rule;
  exits?: { rule: Rule; mask: string }[];
}
export interface RuleChange {
  name: string;
  kind: "rule" | "syntax" | "unchanged" | "added";
  source: SourceRef;
  previous?: SourceRef;
  before?: Rule;
  after?: Rule;
}
export interface Procedure {
  facts?: ProcedureFacts;
  name: string;
  line: number;
  endLine: number;
  output?: string;
}
/** Source-backed argument facts, separate from the shortened text shown on a wire. */
export interface CallArgument {
  parameter: string;
  literal?: string;
  from?: string;
  fallback?: string;
  omitted?: boolean;
  // null denotes an initializer whose value cannot be resolved locally.
  defaultValue?: string | null;
}
export interface CallGate {
  parameter: string;
  operator: string;
  value: string;
  negated?: boolean;
}
export interface CallFlow {
  caller?: string;
  callee?: string;
  arguments: CallArgument[];
  gates?: CallGate[];
  returned?: boolean;
  uncertain?: boolean;
}
export interface StructureLink {
  flow?: CallFlow;
  source: SourceRef;
  target?: SourceRef;
  kind: "import" | "type" | "export" | "call" | "render" | "http" | "construct";
  label: string;
  conditions?: string[];
  details?: string[];
  proofs?: { label: string; ref: SourceRef }[];
  unresolved?: boolean;
  pending?: boolean;
}
export interface StructureEntry {
  title: string;
  kind: "http" | "page" | "script" | "manifest";
  source: SourceRef;
  route?: string;
  pending?: boolean;
}
export interface HttpRewrite {
  source: string;
  destination: string;
  evidence: SourceRef;
}

/** Local, AST-derived endpoints. Resource identity is a resolved declaration,
 * never a display name or an assumption about a running service. */
export interface DataPort {
  kind: "table" | "event" | "store" | "queue";
  direction: "write" | "read";
  operation: string;
  resource?: string;
  column?: number;
  name: string;
  channel?: string;
  definition?: SourceRef;
  owner?: SourceRef;
  ownerColumn?: number;
  ownerName?: string;
  source: SourceRef;
  fields?: string[];
  conditions?: string[];
  proofs?: { label: string; ref: SourceRef }[];
  inputs?: {
    ref: SourceRef;
    column?: number;
    field?: string;
    label: string;
    reads?: string[];
    parameter?: boolean;
  }[];
  fingerprint: string;
  fieldHashes?: Record<string, string>;
  pending?: string;
}
export interface DataHandoff {
  id: string;
  writer: DataPort;
  reader: DataPort;
  fields: string[];
  change?: "added" | "edited" | "removed";
  previous?: { writer: DataPort; reader: DataPort };
  reasons: string[];
  origins: SourceRef[];
  upstream: string[];
  transfers: { id: string; read: string[]; field?: string }[];
  consumers?: { title: string; source: SourceRef; links: StructureLink[] }[];
}
export interface DataLineage {
  handoffs: DataHandoff[];
  pending: { port: DataPort; reason: string }[];
  removed: DataHandoff[];
  limited: boolean;
}
export interface SourceStructure {
  ports?: DataPort[];
  files: StructureFile[];
  links: StructureLink[];
  entries: StructureEntry[];
  rewrites?: HttpRewrite[];
}
export interface BusinessNote extends Explanation {
  source: SourceRef;
  origin: "report" | "draft" | "reading";
  input?: string;
  output?: string;
}
export interface ArchitectureReading {
  logic?: import("./projectLogic").LogicState;
  scenes?: import("./sceneMap").SceneMap;
  revision: number;
  notes: BusinessNote[];
  baseline?: BusinessNote[];
  enabled: boolean;
  busy: boolean;
  missing: number;
  error?: string;
}
export interface InputChange {
  label: string;
  before: string;
  after: string;
  previous: SourceRef;
  source: SourceRef;
}
export interface HistoryPoint {
  id: number;
  createdAt: number;
  checkpoint: boolean;
  delta?: {
    from: number;
    files: number;
    labels: string[];
    more: number;
    procedures: { name: string; source: SourceRef; text: string }[];
  };
}
export interface RemovedProcedure {
  name: string;
  source: SourceRef;
  rule?: Rule;
  paths: { title: string; links: StructureLink[] }[];
}
export interface ArchitectureView extends SourceStructure {
  lineage?: DataLineage;
  history?: {
    points: HistoryPoint[];
    custom: boolean;
    liveBase: number;
    restored?: number;
    truncated?: boolean;
    storage?: string;
  };
  reading?: ArchitectureReading;
  revision: number;
  auxiliary?: string[];
  round?: {
    base: number;
    startedAt: number;
    changes: ChangedFile[];
    rules?: RuleChange[];
    removed?: RemovedProcedure[];
    inputs?: InputChange[];
    calls?: { kind: "added" | "removed"; label: string; source: SourceRef; target: SourceRef }[];
    relations: { modules: RelationChange[]; files: RelationChange[] };
    pending?: boolean;
  };
  pending?: boolean;
  partial?: boolean;
  changes: ChangedFile[];
  notes: string[];
  issues: { file: string; line: number; message: string; revision?: number }[];
  documents: { title: string; source: SourceRef }[];
  relationChanges?: {
    base: number;
    modules: RelationChange[];
    files: RelationChange[];
  };
}

export interface RelationChange {
  id: string;
  from: string;
  to: string;
  status: "added" | "edited" | "removed";
  previous: StructureLink[];
}

const ROOT_MODULE = ".";

export function moduleFor(file: string) {
  const separator = file.indexOf("/");
  return separator < 0 ? ROOT_MODULE : file.slice(0, separator);
}
