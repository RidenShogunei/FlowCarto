import { randomUUID } from "node:crypto";

export type ModelProgressEvent =
  | { phase: "waiting"; stream: boolean; retry: boolean }
  | { phase: "streaming"; characters: number }
  | { phase: "receiving"; bytes: number }
  | { phase: "validating" }
  | { phase: "reading"; message: string }
  | { phase: "generating"; message?: string }
  | { phase: "connected"; stream: boolean }
  | { phase: "working"; kind: "tool" | "provider" };

export type ModelProgressListener = (event: ModelProgressEvent) => void;

type Outcome = "done" | "failed" | "cancelled" | "partial";
export type ModelProgress = (
  | { phase: "preparing"; finishedAt?: undefined }
  | (ModelProgressEvent & { finishedAt?: undefined })
  | { phase: Outcome; finishedAt: number }
) & { startedAt: number };

export class ModelRequest {
  readonly id = randomUUID();
  private sequence = 0;
  private readonly abort = new AbortController();
  private readonly notify: () => void;
  progress: ModelProgress = { phase: "preparing", startedAt: Date.now() };

  constructor(notify: () => void) {
    this.notify = notify;
  }

  get signal() {
    return this.abort.signal;
  }
  get active() {
    return this.progress.finishedAt === undefined;
  }
  version() {
    return { taskId: this.id, sequence: ++this.sequence };
  }

  readonly update: ModelProgressListener = (event) => {
    if (!this.active) return;
    this.progress = { ...event, startedAt: this.progress.startedAt };
    this.notify();
  };

  finish(phase: Outcome) {
    if (this.active) this.progress = { phase, startedAt: this.progress.startedAt, finishedAt: Date.now() };
  }

  cancel() {
    if (!this.active) return;
    this.finish("cancelled");
    this.abort.abort();
  }
}
