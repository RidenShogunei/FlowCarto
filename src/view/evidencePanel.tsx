import { useState } from "react";
import type { SourceRef } from "../model";
import { findingTitle, type EvidenceItem, type EvidenceReport } from "../flowEvidence";
import "./evidencePanel.css";

export function evidenceFiles(item: EvidenceItem) {
  return [item.site, ...item.targets, ...item.support, ...item.conditions].map((r) => r.file);
}

type Props = {
  report?: EvidenceReport;
  moduleName?: (file: string) => string | undefined;
  locate?: (file: string, line?: number) => void;
  select?: (i: number | undefined) => void;
};
const fileName = (file: string) => file.split("/").at(-1);
const short = (text: string) => text.split(":").at(-1) ?? text;
const stateLabel = { observed: "源码可核对", candidate: "候选", unknown: "尚未确认", conflict: "有冲突" };
export function EvidencePanel({ report, moduleName, locate, select }: Props) {
  const [open, expand] = useState(false);
  const [position, set] = useState(0);
  if (!report) return null;
  const { revision, base, items, warnings, pending, pycg, calls } = report;
  const index = position < items.length ? position : 0;
  const item = items[index];
  const title = item ? findingTitle(item) : warnings.length ? "部分依据不可用" : "未发现需核对的实现分支";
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
    </section>
  );
}
