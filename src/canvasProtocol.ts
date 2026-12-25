import type { SourceRef } from "./model";

export type CanvasFile = {
  path: string;
  entry: boolean;
  symbols: { name: string; line: number; endLine: number }[];
  change?: "新增" | "修改" | "删除";
};
export type CanvasCall = { source: SourceRef; target: SourceRef; label: string };
export type IndexStats = {
  scriptTiming?: import("./scriptStructure").ScriptTiming;
  parsed: string[];
  reused: number;
  baselineParsed: string[];
  error?: string;
};
export type CanvasSnapshot = {
  index?: IndexStats;
  project: string;
  revision: number;
  time: number;
  files: CanvasFile[];
  calls: CanvasCall[];
  warnings: string[];
  indexing?: boolean;
};
export type BusinessView = {
  evidenceReport?: import("./flowEvidence").EvidenceReport;
  fullSource?: boolean;
  session?: "ready" | "delta" | "single";
  retryBuild?: boolean;
  sourceIssue?: string;
  architectureRefresh?: {
    revision: number;
    phase: "waiting" | "queued" | "building" | "retained" | "superseded";
    reason: string;
  };
  paused?: boolean;
  restored?: boolean;
  imported?: boolean;
  cacheError?: string;
  cachedAt?: number;
  enabled: boolean;
  previousModel?: boolean;
  busy?: string;
  error?: string;
  rounds: number;
  verified: number;
  tasks: number;
  atlas?: import("./projectLogic").LogicAtlas;
  changes?: import("./businessChanges").BusinessChanges;
  gaps?: string[];
  files?: number;
  total?: number;
  localBase?: number;
  deferred?: number;
  depth?: number;
  retries?: number;
};
export type CanvasUpdate = {
  rescan?: "reading" | number;
  polling?: boolean;
  indexError?: string;
  modelLabel?: string;
  business?: BusinessView;
  snapshot?: CanvasSnapshot;
  error?: string;
  serial: number;
};
export type FileText = { current?: string; original?: string; matchingRevision?: number };
