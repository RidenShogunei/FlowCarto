type DeadlineKind = "first-output" | "idle" | "total";
export type ModelDeadlineMode = "probe" | "request" | "analysis";

export class ModelDeadlineError extends Error {
  constructor(
    readonly kind: DeadlineKind,
    message: string,
  ) {
    super(message);
  }
}

const idleMs = 90_000;

export function modelDeadline(cancel: AbortSignal, local: boolean, mode: ModelDeadlineMode) {
  const abort = new AbortController();
  const signal = AbortSignal.any([cancel, abort.signal]);
  const firstOutputMs = local ? 240_000 : 120_000;
  const probe = mode === "probe";
  const scoped = mode === "analysis";
  const messages: Record<DeadlineKind, string> = {
    "first-output": `等待模型首次输出超时（${firstOutputMs / 1000} 秒）。请核对服务状态后重试。`,
    idle: `模型输出停滞（${idleMs / 1000} 秒未收到新内容）。请重试。`,
    total: probe ? "连接测试达到 60 秒上限。请核对服务状态后重试。" : "模型生成达到 10 分钟上限。请重试。",
  };
  const expire = (kind: DeadlineKind) => abort.abort(new ModelDeadlineError(kind, messages[kind]));
  const totalTimer = scoped ? undefined : setTimeout(() => expire("total"), probe ? 60_000 : 600_000);
  let phaseTimer = probe || scoped ? undefined : setTimeout(() => expire("first-output"), firstOutputMs);

  return {
    signal,
    beginRequest() {
      if (scoped && !signal.aborted) {
        clearTimeout(phaseTimer);
        phaseTimer = setTimeout(() => expire("first-output"), firstOutputMs);
      }
    },
    receivedContent() {
      if (probe || signal.aborted) return;
      clearTimeout(phaseTimer);
      phaseTimer = setTimeout(() => expire("idle"), idleMs);
    },
    finishedReceiving() {
      clearTimeout(phaseTimer);
    },
    failure() {
      if (signal.aborted && signal.reason === abort.signal.reason) return signal.reason as Error;
      if (cancel.aborted) return new Error("已取消模型分析。");
    },
    dispose() {
      clearTimeout(phaseTimer);
      clearTimeout(totalTimer);
    },
  };
}
