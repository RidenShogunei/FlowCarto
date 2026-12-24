import { useState } from "react";
import type { SourceRef } from "../model";
import { findingTitle, type EvidenceItem, type EvidenceReport } from "../flowEvidence";
import "./evidencePanel.css";

export function evidenceFiles(item: EvidenceItem) {
  return [item.site, ...item.targets, ...item.support, ...item.conditions].map((r) => r.file);
}

type Props = {
  report?: EvidenceReport;
  supplement?: (revision: number, key: string | number) => void;
  moduleName?: (file: string) => string | undefined;
  locate?: (file: string, line?: number) => void;
  select?: (i: number | undefined) => void;
};
const fileName = (file: string) => file.split("/").at(-1);
const short = (text: string) => text.split(":").at(-1) ?? text;
const stateLabel = { observed: "源码可核对", candidate: "候选", unknown: "尚未确认", conflict: "有冲突" };
function Decisions({ report, locate, moduleName, supplement }: Props) {
  const [key, choose] = useState("");
  const [all, toggle] = useState(false);
  const d = report?.decisions;
  if (!report || !d || (!d.total && !d.lost.length && !d.omitted)) return null;
  const rows = d.rows.filter((r) => all || r.status !== "已找到说明" || r.change);
  const row = rows.find((r) => r.key === key) ?? rows[0];
  const link = (ref: SourceRef, label: string) => (
    <button title={ref.file} onClick={() => locate?.(ref.file, ref.line)}>
      {label} · {fileName(ref.file)} L{ref.line}
      {ref.column == null ? "" : ":" + (ref.column + 1)} ↗
    </button>
  );
  return (
    <details className="ev-decisions">
      <summary>
        <b>关键决策</b>
        <span>
          {d.rows[0]?.status === "尚未建图"
            ? "本地识别 " + d.total + " 项"
            : d.rows[0]?.status === "原图依据待更新"
              ? "原图待核对 · " + d.total + " 项"
              : "找到说明 " + d.explained + " / " + d.total}
        </span>
        {!!d.omitted && <span>超出总览预算 {d.omitted}</span>}
        {!!d.lost.length && <span>原判断待核对 {d.lost.length}</span>}
      </summary>
      <div className="ev-body">
        <div className="ev-row">
          <label>
            <input type="checkbox" checked={all} onChange={(e) => toggle(e.target.checked)} /> 包含已找到说明
          </label>
          {d.pages > 1 && supplement && (
            <>
              <button
                disabled={!d.page || d.rows.some((r) => r.busy)}
                onClick={() => supplement(report.revision, d.page - 1)}
              >
                上一页
              </button>
              <span>
                {d.page + 1} / {d.pages}
              </span>
              <button
                disabled={d.page + 1 >= d.pages || d.rows.some((r) => r.busy)}
                onClick={() => supplement(report.revision, d.page + 1)}
              >
                下一页
              </button>
            </>
          )}
          {rows.length > 0 && (
            <select aria-label="选择关键决策" value={row.key} onChange={(e) => choose(e.target.value)}>
              {rows.map((r) => (
                <option key={r.key} value={r.key}>
                  {r.change ? "变化 · " : ""}
                  {r.status} · {r.title} · {fileName(r.source.file)} L{r.source.line}
                </option>
              ))}
            </select>
          )}
        </div>
        {row && (
          <>
            <div className="ev-row">
              <b>{row.status}</b>
              {row.origin}{" "}
              {link(
                row.source,
                moduleName?.(row.source.file) ?? (row.decisionUses?.length ? "调用位置" : "判断位置"),
              )}
              {row.explained && <span>图中引用 · {row.explained}</span>}
            </div>
            {row.change && (
              <div className="ev-delta">
                <b>边界验证</b>　{row.change}
              </div>
            )}
            {row.targets?.map((t, i) => (
              <div className="ev-row" key={i}>
                {link(t, "候选目标")}
              </div>
            ))}
            {!!row.decisionUses?.length && (
              <div className="ev-row">
                <strong>返回值用于判断</strong>
                {row.decisionUses.map((r, i) => (
                  <span key={i}>{link(r, "检查条件")}</span>
                ))}
                <small>变量可能在其他分支被改写，请核对实际路径。</small>
              </div>
            )}
            {!!row.callers.length && (
              <div className="ev-row">
                <strong>
                  {row.change ? "可能受影响的调用" : "相关调用"} · {row.callers.length}
                </strong>
                {row.callers.map((c, i) => (
                  <span key={i}>
                    {link(
                      c.source,
                      (c.candidate ? (c.received === false ? "候选未送达 · " : "静态候选 · ") : "已定位 · ") +
                        c.name,
                    )}
                  </span>
                ))}
              </div>
            )}
            {!!row.entries?.length && (
              <div className="ev-row">
                <strong>关联入口</strong>
                {row.entries.map((e, i) => (
                  <span key={i}>{link(e, "可能受影响")}</span>
                ))}
              </div>
            )}
            {row.note && (
              <div className="ev-related">
                <strong>AI 补充说明 · 本次修订</strong>
                {row.note}
              </div>
            )}
            {row.error && <span role="alert">{row.error}</span>}
            {supplement && (
              <div className="ev-row">
                <button disabled={d.rows.some((r) => r.busy)} onClick={() => supplement(report.revision, row.key)}>
                  {row.busy ? "分析中…" : "AI 补充分析"}
                </button>
                <small>只发送这一处判断及相关位置的附近代码，不重建业务图。</small>
              </div>
            )}
          </>
        )}
        {!!d.skipped.length && (
          <details>
            <summary>总览最多选 16 项，以下候选未选入{d.omitted > 50 ? "（前 50 项）" : ""}</summary>
            <div className="ev-row">
              {d.skipped.map((r, i) => (
                <span key={i}>{link(r, "预算不足")}</span>
              ))}
            </div>
          </details>
        )}
        {d.lost.map((line) => (
          <small key={line}>{line}</small>
        ))}
        <small>依据当前范围的静态判断与图中引用核对，候选不证明实际执行。</small>
      </div>
    </details>
  );
}
export function EvidencePanel({ report, moduleName, locate, select, supplement }: Props) {
  const [open, expand] = useState(false);
  const [position, set] = useState(0);
  if (!report) return null;
  const { revision, base, items, warnings, pending, pycg, calls } = report;
  const index = position < items.length ? position : 0;
  const item = items[index];
  const title = item
    ? findingTitle(item)
    : warnings.length
      ? "部分依据不可用"
      : report.decisions?.total
        ? "查看下方关键决策与相关调用"
        : "未发现需核对的实现分支";
  const area = item && (moduleName?.(item.site.file) ?? fileName(item.site.file));
  const target = item?.added?.[0] ?? 0;
  const route = item?.labels?.[target];
  const summary = route
    ? route + (item.related?.some((r) => r.kind === "filter") ? " · 返回后本地筛选" : "")
    : item?.consumer && short(item.consumer);
  function change(next: number) {
    set(next);
    select?.(next);
  }
  function link(r: SourceRef, name: string, key?: number) {
    const caption = fileName(r.file) + " · L" + r.line + (r.column == null ? "" : ":" + (r.column + 1));
    if (/\.ya?ml$/i.test(r.file))
      return (
        <span key={key} title={r.file}>
          {caption}
        </span>
      );
    return (
      <button key={key} onClick={() => locate?.(r.file, r.line)} title={r.file}>
        {name} {caption} ↗
      </button>
    );
  }
  const detail = (f: EvidenceItem) => (
    <>
      <div className="ev-row">
        <b>{stateLabel[f.status]}</b>
        {link(f.site, f.kind === "endpoint" ? "默认值" : f.kind === "filter" ? "返回来源" : "调用点")}
        {f.consumer && <code>{short(f.consumer)}</code>}
        <small>
          {f.producer.name} {f.producer.version}
        </small>
      </div>
      {f.previous?.length && <div>原有实现　{f.previous.join("、")}</div>}
      {f.targets.map((r, i) => (
        <div className="ev-row" key={i}>
          <b>
            {f.added?.includes(i)
              ? "新增"
              : f.kind === "filter"
                ? "筛选"
                : f.kind === "endpoint"
                  ? "配置"
                  : f.kind === "callback"
                    ? "回调"
                    : f.change === "optional"
                      ? "保留"
                      : "候选"}
          </b>
          {moduleName?.(r.file)} {f.labels?.[i] && <code>{f.labels[i]}</code>}
          {link(r, "")}
          {f.kind === "call" && f.support[i] && link(f.support[i], "装配")}
          {f.guards?.[i]?.map((g, j) => link(g, "条件", j))}
        </div>
      ))}
      {(!!f.conditions.length || (f.kind !== "call" && !!f.support.length)) && (
        <div className="ev-row">
          {f.conditions
            .filter(
              (c) =>
                !f.guards?.some((gs) =>
                  gs.some((r) => r.line === c.line && r.file === c.file && r.column === c.column),
                ),
            )
            .map((g, j) => link(g, "分支", j))}
          {f.kind !== "call" && f.support.map((r, i) => link(r, "交接", i))}
        </div>
      )}
      <small>
        {f.reason} {f.partial ? " · 还有无法定位的目标" : ""}
      </small>
    </>
  );
  return (
    <section className="ev" aria-label="实现路径" data-hot={!!item?.change}>
      <button
        className="ev-head"
        aria-expanded={open}
        onClick={() => {
          expand(!open);
          select?.(open || !item ? undefined : index);
        }}
      >
        <b>
          {open ? "▾" : "▸"} 实现路径{items.length ? " · " + items.length : ""}
        </b>
        <span>
          {pending
            ? "正在后台核对调用与条件，原图可继续查看"
            : (area ? area + "　" : "") + title + (summary ? "　" + summary : "")}
        </span>
        <small>{base === revision ? "R" + revision : "R" + base + " → R" + revision}</small>
      </button>
      {report.resultFlow === "partial" && <small>部分变量或路径未能追踪，返回值判断可能不全。</small>}
      {open && (
        <div className="ev-body">
          <div className="ev-row">
            <small>
              {pycg ? "PyCG + 本地索引" : "本地索引"} · {calls} 个已定位调用点
            </small>
            {items.length > 1 && (
              <select aria-label="选择实现路径" value={index} onChange={(e) => change(Number(e.target.value))}>
                {items.map((f, i) => (
                  <option key={i} value={i}>
                    {i + 1}. {findingTitle(f)} · {f.consumer ?? fileName(f.site.file)} L{f.site.line}
                  </option>
                ))}
              </select>
            )}
            {report.omitted > 0 && <small>另有 {report.omitted} 条未展示</small>}
          </div>
          {report.resultFlow === "missing" && (
            <small>未启用返回值追踪。可在 Python 后台安装 beniget 0.5.1 和 gast 0.7.0。</small>
          )}

          {warnings.map((w) => (
            <small key={w}>{w}</small>
          ))}
          {item && (
            <>
              {detail(item)}
              {item.related?.map((f, i) => (
                <div className="ev-related" key={i}>
                  <strong>{f.kind === "endpoint" ? "同文件的部署线索" : findingTitle(f)}</strong>
                  {detail(f)}
                </div>
              ))}
            </>
          )}
        </div>
      )}
      <Decisions report={report} locate={locate} moduleName={moduleName} supplement={supplement} />
    </section>
  );
}
