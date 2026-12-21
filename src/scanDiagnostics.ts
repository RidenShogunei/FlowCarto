import type { ReviewTiming } from "./reviewClock";
import type { OutputChannel } from "vscode";

export type CaptureReason =
  | "open"
  | "watch-change"
  | "watch-create"
  | "watch-delete"
  | "save"
  | "settings"
  | "rescan"
  | "unstable"
  | "recovery"
  | "git"
  | "compare";
export interface ScanEvent {
  stage:
    | "snapshot"
    | "verify-empty"
    | "python-index"
    | "script-index"
    | "business-index"
    | "cache"
    | "business-diff"
    | "business-review"
    | "business-layout";
  outcome: "captured" | "unchanged" | "retry" | "failed" | "reused" | "ready" | "cancelled" | "partial";
  revision?: number;
  reasons?: readonly CaptureReason[];
  elapsedMs: number;
  changedPaths?: number;
  ranges?: number;
  facts?: number;
  branches?: number;
  skipped?: number;
  reviewed?: number;
  cacheHits?: number;
  review?: ReviewTiming;
  layout?: import("./layoutDiagnostics").LayoutReport;
  parseMs?: number;
  programMs?: number;
  walkMs?: number;
  queueMs?: number;
  readAttempts?: number;
  parsedFiles?: number;
  keptFiles?: number;
  excluded?: number;
  unavailable?: number;
  error?: string;
}

// Only fixed event fields, counts and known failure codes enter the export.
export function scanErrorCode(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" &&
    /^(ENOENT|EACCES|EPERM|EBUSY|ETIMEDOUT|GIT_INVENTORY|EMPTY_INVENTORY|EMPTY_PENDING)$/.test(code)
    ? code
    : "STAGE_FAILED";
}

export class ScanDiagnostics {
  private readonly recent: string[] = [];
  constructor(private readonly channel: Pick<OutputChannel, "appendLine">) {}

  record(event: ScanEvent) {
    const line = JSON.stringify({ time: new Date().toISOString(), ...event });
    this.channel.appendLine(line);
    this.recent.push(line);
    if (this.recent.length > 300) this.recent.shift();
  }

  exportText() {
    return this.recent.join("\n") + "\n";
  }
}
