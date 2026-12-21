import type { ReviewPhase, ReviewTiming } from "../reviewClock";
import "./reviewTiming.css";

export const reviewStages: Record<ReviewPhase, string> = {
  prepare: "准备分析环境",
  connect: "正在建立连接",
  wait: "等待首条回复",
  receive: "接收回复",
  cleanup: "清理 CLI 进程",
  validate: "核对业务依据",
  backoff: "等待重试",
};
const duration = (ms: number) => (ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(2) + " 秒");

export function AnalysisProgress({ label, done, total }: { label: string; done: number; total?: number }) {
  const known = total !== undefined && total > 0;
  return (
    <span className="lc-progress" role="status">
      <span>{label}</span>
      <progress
        aria-label={label}
        max={known ? total : undefined}
        value={known ? Math.min(done, total) : undefined}
      />
      {known && (
        <span>
          {done}/{total}
        </span>
      )}
    </span>
  );
}

export function ReviewDetails({ time }: { time: ReviewTiming }) {
  const cli = time.backend === "cli";
  const rows: [string, number][] = [
    ["排队与合并保存", time.queueMs],
    [cli ? "CLI 准备" : "请求准备", time.prepare],
    [cli ? "建立会话" : "建立连接", time.connect],
    [cli ? "等待首条消息" : "等待首批数据", time.wait],
    ["接收回复", time.receive],
  ];
  if (cli) rows.push(["清理 CLI 进程", time.cleanup]);
  rows.push(["核对回复", time.validate]);
  if (time.backoff) rows.push(["重试等待", time.backoff]);
  return (
    <details className="lc-timing">
      <summary>最近一批 · {duration(time.elapsedMs)}</summary>
      <div>
        {rows.map(([label, ms]) => (
          <span key={label}>
            {label} <b>{duration(ms)}</b>
          </span>
        ))}
      </div>
      <small>
        {cli ? "CLI" : "API"} 发起 {time.requests} 次请求。含排队与合并保存，不含本地索引和绘图。
        {cli && "首条消息按 CLI 返回完整消息计时。"}
      </small>
    </details>
  );
}
