import { useState } from "react";
import type { ArchitectureView, HistoryPoint } from "../architecture";
import type { Send } from "./sourceControl";

const clock = (p: HistoryPoint) => new Date(p.createdAt).toLocaleTimeString("zh-CN", { hour12: false });
const label = (p: HistoryPoint) => "R" + p.id + " · " + clock(p) + (p.checkpoint ? " · 轮次起点" : "");
type End = number | "live";
type Props = { data: ArchitectureView; send: Send; live: boolean; reset: () => void };

export function HistoryPanel({ data, send, live, reset }: Props) {
  const { history, round, revision } = data;
  const [choice, choose] = useState<{ base: number; end: End }>();
  if (!history || history.points.length < 2) return null;
  const { points, custom, liveBase } = history;
  const newest = points.at(-1)!;
  const selected = points.find((p) => p.id === revision);
  const end = choice?.end ?? (live ? "live" : (selected?.id ?? newest.id));
  const upper = end === "live" ? Math.max(revision, newest.id) : end;
  const starts = points.filter((p) => p.id < upper);
  const base = choice?.base ?? (round && round.base < upper ? round.base : (starts.at(-1)?.id ?? points[0].id));
  const valid = starts.some((p) => p.id === base) && (end === "live" || points.some((p) => p.id === end));
  const active = round && round.base < revision ? "R" + round.base + " → R" + revision : "R" + revision;
  function apply(base: number | null, end: End) {
    choose(undefined);
    send({ type: "compareArchitecture", revision, base, end: end === "live" ? null : end });
    reset();
  }
  return (
    <section className="ah-history" aria-label="业务演变">
      <details>
        <summary>
          多轮对比{" "}
          <span>
            {custom ? "已选择" : live ? "本轮" : "回看"} {active}
          </span>
          <small>
            {points.length} 个修订{history.restored ? " · 已恢复 " + history.restored + " 个历史修订" : ""}
            {!round?.pending && round && !round.changes.length && revision > round.base ? " · 两端源码一致" : ""}
          </small>
        </summary>
        <div className="ah-picker">
          <label>
            起点{" "}
            <select
              value={base}
              aria-label="对比起点"
              onChange={(e) => choose({ base: Number(e.target.value), end })}
            >
              {points.slice(0, -1).map((p) => (
                <option value={p.id} key={p.id}>
                  {label(p)}
                </option>
              ))}
            </select>
          </label>
          <span aria-hidden="true">→</span>
          <label>
            终点{" "}
            <select
              value={end}
              aria-label="对比终点"
              onChange={(e) => {
                const to = e.target.value === "live" ? "live" : Number(e.target.value);
                choose({
                  base:
                    to === "live" || base < to
                      ? base
                      : (points.find((p) => p.id === to)?.delta?.from ?? points[0].id),
                  end: to,
                });
              }}
            >
              <option value="live">跟随最新保存</option>
              {points.slice(1).map((p) => (
                <option value={p.id} key={p.id}>
                  {label(p)}
                </option>
              ))}
            </select>
          </label>
          <button className="control" type="button" disabled={!valid} onClick={() => apply(base, end)}>
            对比这两版
          </button>
          <button className="text-button" type="button" onClick={() => apply(points[0].id, "live")}>
            看累计变化
          </button>
          {!valid && <small>请选择早于终点的修订</small>}
        </div>
        <div className="ah-steps" aria-label="逐次变化">
          {[...points].reverse().map(
            (p) =>
              p.delta && (
                <button
                  key={p.id}
                  data-history-step={p.id}
                  type="button"
                  aria-pressed={round?.base === p.delta.from && revision === p.id}
                  onClick={() => apply(p.delta!.from, p.id)}
                >
                  <span>
                    <b>
                      R{p.delta.from} → R{p.id}
                    </b>{" "}
                    <small>
                      {clock(p)}
                      {p.checkpoint ? " · 轮次起点" : ""}
                    </small>
                  </span>
                  <span>
                    {p.delta.labels.map((text, i) => (
                      <span key={i}>{text}</span>
                    ))}
                    {p.delta.more > 0 && <small>另有 {p.delta.more} 处</small>}
                  </span>
                  <small>{p.delta.files} 个文件 ↗</small>
                </button>
              ),
          )}
        </div>
        <p className="so-muted">
          {history.storage ?? "本次会话"}
          {history.truncated ? " · 部分历史已裁剪" : ""}。点击一行查看这一步。修订号跳跃时，按两端源码比较。
        </p>
      </details>
      {(custom || !live) && (
        <button className="text-button" type="button" onClick={() => apply(null, "live")}>
          回到本轮 · R{liveBase} 起
        </button>
      )}
    </section>
  );
}
