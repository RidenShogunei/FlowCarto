import { useEffect, useState } from "react";
import type { ModelProgress } from "../modelProgress";

export function stage(progress: ModelProgress) {
  switch (progress.phase) {
    case "preparing":
      return "准备请求";
    case "waiting":
      return progress.retry ? "兼容重试，等待响应" : progress.stream ? "等待模型响应" : "等待完整响应";
    case "streaming":
      return progress.characters ? "正在接收生成内容" : "模型已连接，等待首段内容";
    case "receiving":
      return "正在接收响应";
    case "validating":
      return "正在校验结果";
    case "reading":
      return progress.message;
    case "generating":
      return progress.message ?? "正在生成内容";
    case "connected":
      return progress.stream ? "已收到服务响应，等待有效输出" : "服务将一次性返回结果";
    case "working":
      return progress.kind === "tool" ? "模型正在请求项目资料" : "模型正在处理";
    case "done":
      return "完成";
    case "partial":
      return "已保存部分结果";
    case "failed":
      return "请求失败";
    case "cancelled":
      return "已取消";
  }
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? seconds + " 秒" : Math.floor(seconds / 60) + " 分 " + (seconds % 60) + " 秒";
}

export function RequestProgress({
  progress,
  label,
  onCancel,
}: {
  progress: ModelProgress;
  label: string;
  onCancel?: () => void;
}) {
  const running = progress.finishedAt === undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running, progress.startedAt]);
  return (
    <div className="model-request-progress" data-model-phase={progress.phase}>
      {running && <span className="model-request-spinner" aria-hidden="true" />}
      <span className="model-request-state" role="status">
        <strong>{label}</strong>
        <span>{stage(progress)}</span>
      </span>
      <span className="model-request-metric">
        {running ? "已用 " : "用时 "}
        {duration((progress.finishedAt ?? now) - progress.startedAt)}
      </span>
      {running && onCancel && (
        <button type="button" className="text-button" aria-label={"取消" + label} onClick={onCancel}>
          取消
        </button>
      )}
    </div>
  );
}
