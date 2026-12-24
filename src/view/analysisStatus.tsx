import type { ReactNode } from "react";
import type { BusinessView, CanvasSnapshot } from "../canvasProtocol";
import type { ModelView, ModelCoverage, ModelActivity } from "../model";
import type { LogicAtlas } from "../projectLogic";
import { stage } from "./requestProgress";
import type { BusinessChanges } from "../businessChanges";
import { AnalysisProgress, reviewStages } from "./reviewTiming";
import "./analysisStatus.css";

type State = { title: string; reason?: string; tone: "active" | "idle" | "attention" | "done" };

// A completed set of requests can still have deferred branches or missing evidence.
// These counts are independent of the task denominator and must not be added to it.
function coverageReason(deferred = 0, gaps: string[] = []) {
  return [
    deferred ? `还有 ${deferred} 个分支待手动展开` : "",
    gaps.length ? `${gaps.length} 项待核对（${gaps[0]}）` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function canvasBuildState(view: BusinessView, snapshot: CanvasSnapshot): State {
  const { atlas, enabled, error, busy, tasks, verified, retryBuild, previousModel } = view;
  if (view.sourceIssue) return { title: "等待读取源码", reason: view.sourceIssue, tone: "attention" };
  const refresh = view.architectureRefresh;
  if (busy) {
    if (!refresh) return { title: "建图中", reason: busy, tone: "active" };
    const queued = refresh.phase === "queued";
    return {
      title: queued ? "架构核对排队" : "正在核对架构",
      reason: "R" + refresh.revision + " · " + refresh.reason + (queued ? "" : " · " + busy),
      tone: "active",
    };
  }
  if (error || retryBuild)
    return {
      title: retryBuild ? "建图中断" : "分析失败",
      reason:
        view.gaps?.find((g) => error && g.endsWith(" · " + error)) ?? (error || "有未完成的建图任务，请重试"),
      tone: "attention",
    };
  if (previousModel) return { title: "已暂停", reason: "模型配置已变更，等待确认", tone: "attention" };
  if (view.paused) return { title: "已暂停", reason: "已手动暂停 AI，继续监听本地文件", tone: "idle" };
  if (snapshot.indexing) return { title: "索引中", reason: "正在读取本地文件", tone: "active" };
  const gap = coverageReason(view.deferred, view.gaps);
  if (!enabled)
    return atlas || tasks
      ? { title: "已暂停", reason: ["智能更新已关闭", gap].filter(Boolean).join(" · "), tone: "idle" }
      : { title: "尚未开始", reason: "等待启用 AI 业务图", tone: "idle" };
  if (refresh && refresh.phase !== "building" && refresh.phase !== "queued")
    return {
      title:
        refresh.phase === "waiting"
          ? "架构核对等待"
          : refresh.phase === "superseded"
            ? "本轮核对已停止"
            : "沿用已有架构",
      reason: "R" + refresh.revision + " · " + refresh.reason + (gap ? " · " + gap : ""),
      tone: refresh.phase === "retained" ? "idle" : "attention",
    };
  if (gap || atlas?.partial || verified < tasks) {
    const reason = gap || "仍有未核对的任务，可在「分析详情与操作」中重新核对";
    return {
      title: verified < tasks ? "建图已停止" : "本轮建图已结束",
      reason: (view.restored ? "已恢复本地图 · " : "") + reason,
      tone: "attention",
    };
  }
  if (atlas && atlas.revision !== snapshot.revision)
    return {
      title: "沿用已有图",
      reason: `显示 R${atlas.revision} 的业务图，当前 R${snapshot.revision}`,
      tone: "idle",
    };
  if (atlas) return { title: "建图完成", reason: "本轮任务已核对", tone: "done" };
  return { title: "等待建图", reason: "尚未收到建图结果", tone: "idle" };
}

type EditorInfo = {
  model?: ModelView;
  atlas?: LogicAtlas;
  localOnly: boolean;
  fresh: boolean;
  limited: boolean;
  retained: string;
  checkingRoot: boolean;
  activity?: ModelActivity["progress"];
  coverage?: ModelCoverage;
};

export function editorBuildState({
  model,
  atlas,
  localOnly,
  fresh,
  limited,
  retained,
  checkingRoot,
  activity,
  coverage,
}: EditorInfo): State {
  const draft = model?.draft;
  const analysis = coverage?.analysis;
  const gaps = coverageReason(
    (draft?.report ?? model?.report)?.business?.deferred?.length,
    analysis?.gaps.map((g) => g.module + " · " + g.reason),
  );
  if (model?.running != null)
    return {
      title: checkingRoot ? "核对总览" : "业务图生成中",
      reason: activity ? stage(activity) : "正在选取源码",
      tone: "active",
    };
  if (draft?.status === "cancelled")
    return { title: "已取消", reason: "本轮分析已取消，保留已有结果", tone: "idle" };
  if (draft?.status === "failed" || model?.error)
    return { title: "分析失败", reason: model?.error || "未能完成本轮分析，请检查模型连接", tone: "attention" };
  if (model?.automatic?.pending)
    return { title: "等待分析", reason: model.automatic.reason || "等待合并保存的改动", tone: "idle" };
  if (draft?.status === "partial" || draft?.pauseReason) {
    const reasons = {
      reloaded: "已恢复上次草稿。" + retained,
      "no-progress": "暂未找到更多能核对的路径。" + retained,
      "project-incomplete": gaps || "已保留流程证据。继续分析可补齐项目架构。",
      "round-budget": "已达到本轮模型请求上限，已保留当前结果。",
      "service-interrupted": "服务多次未返回有效内容，已保留证据。可继续分析或切换模型。",
      "service-stalled": "模型等待超时，已保留当前结果，可继续分析。",
    };
    return {
      title: "已暂停",
      reason: draft.pauseReason ? reasons[draft.pauseReason] : gaps || retained || "仍有待核对的业务任务",
      tone: "attention",
    };
  }
  if (
    gaps ||
    limited ||
    atlas?.partial ||
    atlas?.projectPending ||
    (analysis && analysis.verifiedPaths < analysis.paths)
  )
    return {
      title: "建图已停止",
      reason: gaps || (limited ? "剩余位置缺少进一步拆分的依据" : "仍有待核对的业务任务"),
      tone: "attention",
    };
  if (localOnly) return { title: "本地索引已更新", reason: "仅查看本地模块", tone: "idle" };
  if (atlas && !fresh) return { title: "沿用已有图", reason: `显示 R${atlas.revision} 的业务图`, tone: "idle" };
  if (atlas || coverage?.complete) return { title: "建图完成", reason: "本轮任务已核对", tone: "done" };
  return { title: "尚未开始", reason: model?.model ? "等待开始分析" : "等待配置模型", tone: "idle" };
}

type Props = {
  state: State;
  verified?: number;
  tasks?: number;
  label?: string;
  changes?: BusinessChanges;
  children?: ReactNode;
};

export function AnalysisStatus({ state, verified = 0, tasks, label = "建图任务", changes, children }: Props) {
  const review = changes?.round ?? changes;
  const progress = review?.progress;
  const reviewing = review?.status === "reading" || review?.status === "waiting";
  const failed = review?.status === "failed";
  return (
    <div className="analysis-status" role="status" aria-label="分析进度与停止原因" data-tone={state.tone}>
      <strong>{state.title}</strong>
      {!!tasks || state.tone === "active" ? (
        <AnalysisProgress label={label} done={verified} total={tasks} />
      ) : null}
      {state.reason && <span className="analysis-reason">{state.reason}</span>}
      {children}
      {(reviewing || failed) && (
        <span className="analysis-review">
          {failed ? "改动解读未完成" : progress?.phase ? reviewStages[progress.phase] : "正在解读改动"}
          {progress?.total ? ` · ${progress.done}/${progress.total}` : ""}
          {progress?.queued ? ` · 排队 ${progress.queued} 处` : ""}
          {progress?.failed.length ? ` · ${progress.failed.length} 处失败` : ""}
        </span>
      )}
    </div>
  );
}
