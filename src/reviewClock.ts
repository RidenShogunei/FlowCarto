import type { ModelProgressEvent } from "./modelProgress";

// Durations are disjoint. CLI replies are timestamped when the first completed
// message arrives, not the first generated token on the provider's server.
export type ReviewPhase = "prepare" | "connect" | "wait" | "receive" | "cleanup" | "validate" | "backoff";
export type ReviewTiming = {
  backend: "cli" | "api";
  elapsedMs: number;
  queueMs: number;
  attempts: number;
  requests: number;
} & Record<ReviewPhase, number>;

export class ReviewClock {
  private phase: ReviewPhase = "prepare";
  private readonly time: ReviewTiming;
  private since: number;

  constructor(
    backend: ReviewTiming["backend"],
    queueMs: number,
    private change: (phase: ReviewPhase) => void,
    private now = () => Math.round(performance.now()),
  ) {
    this.since = now();
    this.time = {
      backend,
      queueMs,
      elapsedMs: queueMs,
      attempts: 0,
      requests: 0,
      prepare: 0,
      connect: 0,
      wait: 0,
      receive: 0,
      cleanup: 0,
      validate: 0,
      backoff: 0,
    };
  }

  private tick() {
    const end = this.now();
    const ms = Math.max(0, end - this.since);
    this.time[this.phase] += ms;
    this.time.elapsedMs += ms;
    this.since = end;
  }

  private enter(phase: ReviewPhase) {
    if (phase === this.phase) return;
    this.tick();
    this.phase = phase;
    this.change(phase);
  }

  attempt() {
    this.time.attempts++;
    this.enter("prepare");
  }

  backoff() {
    this.enter("backoff");
  }
  validate() {
    this.enter("validate");
  }

  progress = (event: ModelProgressEvent) => {
    if (event.phase === "waiting") {
      this.time.requests++;
      this.enter("connect");
    } else if (event.phase === "connected" && this.phase === "connect") {
      this.enter("wait");
    } else if (
      (event.phase === "receiving" && event.bytes > 0) ||
      (event.phase === "streaming" && event.characters > 0)
    ) {
      this.enter("receive");
    } else if (event.phase === "validating" && this.time.backend === "cli") {
      // The CLI emits this at process close. Its promise resolves only once
      // process-tree cleanup and removal of the temporary directory finish.
      this.enter("cleanup");
    }
  };

  finish() {
    this.tick();
    return { ...this.time };
  }
}
