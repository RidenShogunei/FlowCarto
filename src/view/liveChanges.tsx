import { ImpactNotes } from "./impactNotes";
import { signals } from "./changeScope";
import { AnalysisProgress, ReviewDetails, reviewStages } from "./reviewTiming";
import type { BusinessChanges, BusinessChange, ChangeTarget } from "../businessChanges";
import { candidates, factSummary, localRuleText, visibleFact, type Topic } from "../changeTopics";
import type { Send } from "./sourceControl";
import { useEffect, useRef, useState } from "react";
import "./liveChanges.css";

type Flag = "direct" | "nested" | "candidate" | "possible";
export function changeFlags(topics: Topic[], includeImpacts = false, recent = false, showBranches = true) {
  const flags = new Map<string, { kind: Flag; item: BusinessChange; caption?: string; badge?: string }>();
  const weight = { direct: 4, nested: 3, candidate: 2, possible: 1 };
  function mark(key: string, kind: Flag, item: BusinessChange, caption?: string, badge?: string) {
    const prev = flags.get(key);
    if (!prev || weight[prev.kind] < weight[kind]) flags.set(key, { kind, item, caption, badge });
  }
  for (const topic of topics)
    for (const item of topic.items) {
      if (item.attachment?.external) continue;
      const patch = item.explanation?.patch;
      if (!recent)
        for (const s of signals(item)) {
          if (patch && !showBranches && (s.id === patch.anchor || patch.impacts.some((t) => t.id === s.id)))
            continue;
          const parts = s.id.split("/");
          for (let i = 2; i <= parts.length; i++)
            mark(parts.slice(0, i).join("/"), s.step ? "candidate" : "possible", item, s.detail, s.label);
        }
      if (patch && showBranches && !includeImpacts && !recent) continue;
      const fact = visibleFact(item, recent);
      const paired =
        fact?.predicate &&
        topic.items.length === 2 &&
        topic.items.every((i) => visibleFact(i, recent)?.predicate === fact.predicate);
      for (const target of [...item.direct, ...candidates(item)]) {
        const direct = item.direct.includes(target);
        const candidate = target.candidate || target.id === topic?.anchor?.id;
        const caller = fact && target.site;
        if (!direct && item.explanation?.judgments?.some((j) => j.status === "excluded" && j.id === target.id))
          continue;
        if (
          !includeImpacts &&
          !direct &&
          (target.why === "所属模块，具体规则待核对" ||
            (target.candidate && (target.gap !== undefined || item.explanation?.parent === target.id)))
        )
          continue;
        if (
          !includeImpacts &&
          !direct &&
          !caller &&
          (!candidate || item.direct.length || (paired && target.id !== topic.anchor?.id))
        )
          continue;
        const kind = candidate ? "candidate" : "possible";
        const summary = paired ? factSummary(topic.items, recent) : (fact?.caption ?? fact?.summary);
        const caption =
          summary &&
          (direct || candidate
            ? summary
            : caller
              ? (topic.anchor ? "关联「" + topic.anchor.title + "」" : "关联调用") + " · 需复核"
              : undefined);
        const badge = direct ? fact?.label : caller ? "调用待核对" : undefined;
        const parts = target.id.split("/");
        mark(target.id, direct ? "direct" : kind, item, caption, badge);
        const parent = direct && caption ? target.title + " · " + caption : caption;
        for (let i = 2; i < parts.length; i++)
          mark(parts.slice(0, i).join("/"), direct ? "nested" : kind, item, parent, badge);
      }
    }
  return flags;
}

/** An expandable node represents every topic below it. Its strongest flag
 * describes the badge only and must never silently become a topic filter. */
export function layerChanges(
  flags: ReturnType<typeof changeFlags>,
  parent: string,
  children: (string | undefined)[],
) {
  const mark = flags.get(parent);
  if (!mark) return;
  const marked = children.flatMap((id) => (id && flags.has(id) ? [flags.get(id)!] : []));
  const direct = marked.filter((m) => m.kind === "direct" || m.kind === "nested").length;
  const upper = mark.kind === "direct" || !marked.length ? mark.item : undefined;
  return { direct, related: marked.length - direct, upper, kind: mark.kind };
}

export function LayerNotice({
  summary,
  live,
  send,
  recent,
  filtered,
  reset,
}: {
  summary?: ReturnType<typeof layerChanges>;
  live: BusinessChanges;
  send: Send;
  recent: boolean;
  filtered?: string;
  reset: () => void;
}) {
  if (!summary && !filtered) return null;
  const item = summary?.upper;
  const ref = recent && item?.recent ? item.recent : item;
  const direct = summary?.kind === "direct";
  return (
    <div className="lc-level" role="note" aria-label="当前层改动">
      {filtered && (
        <>
          <span>仅看「{filtered}」</span>
          <button onClick={reset}>显示全部改动</button>
        </>
      )}
      {summary && (
        <>
          {summary.direct > 0 && <strong>{summary.direct} 个步骤有改动</strong>}
          {summary.related > 0 && <span>{summary.related} 个步骤有关联，待核对</span>}
          {item && (
            <span>
              {direct ? "上层有直接改动" : "仅关联到上层"}
              {!summary.direct && !summary.related && " · 暂无证据指向具体子步骤"}
            </span>
          )}
          {item && ref && item.kind !== "unavailable" && (
            <button type="button" title={item.file} onClick={() => difference(live, item, send, recent)}>
              {short(item.file)} · L{ref.after?.line ?? ref.before?.line} 源码差异 ↗
            </button>
          )}
        </>
      )}
    </div>
  );
}

const short = (file: string) => file.split("/").at(-1);
type Open = (topic: Topic, action: "locate" | "impact", item?: BusinessChange) => void;
export type Filter = "round" | "all" | "recent";

function Elapsed({ since }: { since: number }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return <> · {Math.max(0, Math.floor((now - since) / 1000))} 秒</>;
}
function stage(live: BusinessChanges, active: boolean) {
  const p = live.progress;
  if (!live.items.length) return "等待下一次保存";
  if (!p?.total) return "仅本地核对";
  if (!active) return p.done ? "AI 未开启 · 已有 " + p.done + " 处解读" : "AI 未开启";
  if (!live.status) return "AI 暂停";
  if (live.status === "waiting") return "等待合并保存";
  if (live.status === "reading") {
    if (p.superseded && !p.active.length) return "上一批已过期，等待收尾";
    return p.phase ? "AI · " + reviewStages[p.phase] : "AI 解读中";
  }
  if (live.status === "failed") return p.timeout ? "AI 解读超时" : "AI 解读失败";
  return "AI 解读完成";
}
function itemStage(live: BusinessChanges, item: BusinessChange) {
  if (item.localReason) return item.localReason;
  if (item.explanation?.patch) return "AI 分支已加入原图";
  if (
    item.explanation?.added &&
    !item.attachment &&
    !item.outline &&
    !live.additions?.some(
      (a) => !a.branch && (a.file === item.file || a.module?.files.some((r) => r.file === item.file)),
    )
  )
    return "已解读，接入依据不足";
  if (item.explanation) return item.outline ? "已解读函数摘要" : "已解读";
  if (live.progress?.failed.includes(item.key)) return live.progress.timeout ? "AI 已超时" : "AI 解读失败";
  if (live.progress?.active.includes(item.key)) return "AI 解读中";
  if (live.status === "reading" || live.status === "waiting") return "已排队";
  return live.status === "failed" ? "等待继续解读" : "仅本地核对";
}
export function ChangeBar({
  full,
  send,
  active,
  target,
  global,
}: {
  full: BusinessChanges;
  send: Send;
  active: boolean;
  target: number;
  global: boolean;
}) {
  const live = full.round ?? full;
  const p = live.progress;
  const counted = global ? full : live;
  const local = live.items.length - (p?.total ?? 0);
  const scan = full.scan;
  const retry = active && p && p.done < p.total && live.status === "failed";
  const waiting = !!scan?.waiting;
  return (
    <div
      className="lc-bar"
      data-working={waiting || live.index === "building" || live.status === "reading" || live.status === "waiting"}
    >
      <span className="lc-count">
        <strong>{global ? "全局累计" : "本轮累计"}</strong> R{counted.base} → R{counted.revision}　{counted.files}{" "}
        个文件 · {counted.items.length} 处差异
      </span>
      <span className="lc-engine" role="status">
        {scan?.error ? (
          <span className="lc-risk">
            {scan.error} <button onClick={() => send({ type: "rescan" })}>重新扫描</button>
          </span>
        ) : waiting ? (
          "正在读取 " + scan.waiting + " 个文件"
        ) : live.index === "building" ? (
          "已显示差异 · 正在核对调用"
        ) : live.index === "partial" ? (
          "部分调用无法解析"
        ) : (
          "本地索引已更新"
        )}
        {live.incomplete && " · 部分文件未读取"}
        {!!live.items.length && (
          <span className="lc-ai">
            {global && full.round ? "本轮 · " : ""}
            {stage(live, active)}
            {active && !!p?.total && <AnalysisProgress label="改动解读" done={p.done} total={p.total} />}
            {active && !!p?.queued && " · 排队 " + p.queued + " 处"}
            {!!p?.failed.length && " · " + p.failed.length + " 处未成功"}
            {live.status === "reading" && p?.since && <Elapsed since={p.since} />}
            {local > 0 && !!p?.total && " · " + local + " 处仅本地"}
          </span>
        )}
        {retry && (
          <button
            onClick={() =>
              send({ type: "modelFollow", revision: live.revision, target, enable: true, projectOverview: true })
            }
          >
            重试未完成项
          </button>
        )}
      </span>
      <button
        className="lc-reset"
        disabled={waiting || !!scan?.error || !live.files || live.index === "building"}
        title="以当前代码为新起点，原图及全局累计差异仍会保留"
        onClick={() => send({ type: "startArchitectureRound", revision: live.revision })}
      >
        开始新一轮
      </button>
      {p?.lastBatch && live.status !== "reading" && <ReviewDetails time={p.lastBatch} />}
    </div>
  );
}

function difference(live: BusinessChanges, item: BusinessChange, send: Send, recent: boolean) {
  const part = recent ? item.recent : undefined;
  send({
    type: "diff",
    revision: live.revision,
    base: part?.base ?? live.base,
    file: item.file,
    line: part?.after?.line ?? part?.before?.line ?? item.after?.line ?? item.before?.line ?? 1,
  });
}
function FactLine({ topic, recent }: { topic: Topic; recent: boolean }) {
  const facts = topic.items.flatMap((i) => visibleFact(i, recent) ?? []);
  if (!facts.length) return null;
  const names = (targets: ChangeTarget[]) => [...new Set(targets.map((t) => t.business ?? t.title))];
  const direct = names(topic.direct);
  const related = names(topic.possible.filter((t) => t.site)).filter((n) => !direct.includes(n));
  const list = (values: string[]) =>
    values.slice(0, 3).join("、") + (values.length > 3 ? " 等 " + values.length + " 项" : "");
  const where = topic.anchor?.business ?? topic.anchor?.title;
  return (
    <div className="lc-facts">
      {facts.length === 1 && <span>{facts[0].effect}</span>}
      {direct.length > 0 ? (
        <span className="lc-at">涉及 {list(direct)}</span>
      ) : (
        where && <span className="lc-risk">候选业务 · {where}</span>
      )}
      {!!related.length && <span className="lc-risk">需复核 {list(related)}</span>}
    </div>
  );
}

type ListProps = {
  see: (item: BusinessChange) => void;
  live: BusinessChanges;
  topics: Topic[];
  current?: Topic;
  open: Open;
  send: Send;
  expanded: boolean;
  filter: Filter;
  select: (filter: Filter) => void;
  toggle: () => void;
  full: BusinessChanges;
};
export function ChangeList({
  see,
  live,
  topics,
  current,
  open,
  send,
  expanded,
  filter,
  select,
  toggle,
  full,
}: ListProps) {
  const [file, choose] = useState("");
  const files = [...new Set(topics.flatMap((t) => t.items.map((i) => i.file)))];
  const path = files.includes(file) ? file : "";
  const rows = expanded
    ? topics.filter((t) => !path || t.items.some((i) => i.file === path))
    : current
      ? [current]
      : topics.slice(0, 1);
  if (!full.items.length && !full.round?.items.length) return null;
  const active = full.round ?? full;
  const recent = filter === "recent";
  return (
    <section className="lc-feed" data-expanded={expanded} aria-label="改动定位">
      {expanded && (
        <div className="lc-tabs">
          <button aria-pressed={filter === "round"} onClick={() => select("round")}>
            本轮累计 · R{active.base} 起
          </button>
          <button aria-pressed={recent} onClick={() => select("recent")}>
            最近保存
          </button>
          <button aria-pressed={filter === "all"} onClick={() => select("all")}>
            自全局分析 R{full.base} 以来
          </button>
          {files.length > 1 && (
            <select aria-label="筛选改动文件" value={path} onChange={(e) => choose(e.target.value)}>
              <option value="">全部 {files.length} 个文件</option>
              {files.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          )}
          <button onClick={toggle}>收起列表</button>
        </div>
      )}
      {!rows.length && filter === "all" && <span className="lc-empty">与原图无净差异</span>}
      {!rows.length && filter !== "all" && (
        <button
          className="lc-empty"
          onClick={() => {
            select("all");
            if (!expanded) toggle();
          }}
        >
          本轮还没有改动 · 查看自全局分析以来的差异
        </button>
      )}
      <div className="lc-rows">
        {rows.map((t) => {
          const item =
            expanded && path
              ? t.items.find((i) => i.file === path)!
              : (t.items.find(
                  (i) =>
                    i.direct.some((n) => n.id === t.anchor?.id) || i.possible.some((n) => n.id === t.anchor?.id),
                ) ?? t.items[0]);
          const at = t.anchor?.title;
          const addition = full.additions?.find(
            (a) => a.branch?.key === item.key || a.module?.files.some((r) => r.file === item.file),
          );
          const branch = addition?.branch;
          const helper = item.attachment?.external;
          const summary = helper ? item.attachment?.signals.join("、") : !recent && item.explanation?.what;
          const title = branch ? addition.title : (factSummary(t.items, recent) ?? t.title);
          const checking = !!t.items.some((i) => live.progress?.active.includes(i.key));
          return (
            <div className="lc-entry" key={t.key} data-current={current?.key === t.key}>
              <div className="lc-summary">
                <div>
                  {!expanded && topics.length > 1 && !current && (
                    <button className="lc-more" onClick={toggle}>
                      全部 {topics.length} 项
                    </button>
                  )}
                  <span className="lc-rev">R{t.touched}</span>
                  <strong title={title}>{title}</strong>
                  <small data-proven={!!t.direct.length || !!addition} data-extra={helper}>
                    {branch ? "AI 新增分支" : addition ? "已归入模块" : t.status}
                  </small>
                  {checking && <span className="lc-rev">解读中</span>}
                </div>
                <FactLine topic={t} recent={recent} />
                {expanded && (
                  <p>
                    {branch
                      ? "接入 · " + branch.anchor.business + " › " + branch.anchor.title
                      : addition
                        ? "新增模块 · " + addition.title
                        : helper
                          ? "独立入口"
                          : at
                            ? (t.direct.length ? "所在规则" : "候选位置") + " · " + at
                            : "尚未关联到原图"}
                    {"　"}
                    {short(item.file)}
                    {new Set(t.items.map((x) => x.file)).size > 1
                      ? " 等 " + new Set(t.items.map((x) => x.file)).size + " 个文件"
                      : ""}
                    {" · " + t.items.length + " 处 · " + itemStage(live, item)}
                  </p>
                )}
                {expanded && summary && <p className="lc-what">{summary}</p>}
              </div>
              <div className="lc-ops">
                <button onClick={() => open(t, "locate", item)}>
                  {branch
                    ? "展开分支"
                    : addition
                      ? "查看模块"
                      : helper
                        ? "查看评测接入"
                        : at
                          ? "定位规则"
                          : "查看改动"}
                </button>
                {!helper && (at || branch) && (
                  <button onClick={() => open(t, "impact", item)}>{branch ? "接入与影响" : "查看全局影响"}</button>
                )}
                {item.kind !== "unavailable" && (
                  <button
                    title={"打开 " + item.file + " 的差异"}
                    onClick={() => {
                      see(item);
                      difference(live, item, send, recent);
                    }}
                  >
                    源码差异 ↗
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function ChangeDetail({
  live,
  item,
  topic,
  send,
  close,
  jump,
  switchItem,
  path,
  recent,
  impact,
  levelOnly,
}: {
  live: BusinessChanges;
  item: BusinessChange;
  topic: Topic;
  send: Send;
  close: () => void;
  jump: (id: string) => void;
  switchItem: (item: BusinessChange) => void;
  path: string[];
  recent: boolean;
  impact: boolean;
  levelOnly?: string;
}) {
  const shown = recent && item.recent ? item.recent : item;
  const old = shown.before,
    now = shown.after;
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, []);
  const loc = now?.line ?? old?.line ?? 1;
  const target = (t: ChangeTarget) => (
    <button key={t.id} type="button" className="lc-link" onClick={() => jump(t.id)} title={t.why}>
      {t.title}
      <span aria-hidden="true"> ↗</span>
    </button>
  );
  const related = candidates(item);
  const text = recent || shown.fact ? undefined : localRuleText(item);
  const note = recent ? undefined : item.explanation;
  const headline = factSummary(topic.items, recent) ?? topic.title;
  const tool = item.attachment;
  const connections = (impact ? topic.items : [item]).flatMap((i) => i.connections ?? []);
  const all = impact ? topic.possible : related;
  const links = shown.fact ? all.filter((t) => t.site || t.id === topic.anchor?.id) : all;
  const hints = all.filter((t) => !links.includes(t));
  const direct = impact ? topic.direct : item.direct;
  const candidate = topic.anchor && !topic.direct.length;
  const unknown = topic.items.filter((i) => !i.direct.length && !candidates(i).length);
  return (
    <aside className="pl-proof lc-detail" ref={panel} aria-label="业务改动详情">
      <div className="pl-aside-top">
        <strong>
          {tool ? "评测接入" : impact ? "全局影响" : topic.anchor ? "规则定位" : "改动详情"} · {headline}
        </strong>
        <span className="lc-loc" title={item.file}>
          {short(item.file)} · L{loc}
        </span>
        {item.kind !== "unavailable" && (
          <button
            type="button"
            className="text-button lc-diff"
            onClick={() => difference(live, item, send, recent)}
          >
            源码差异 ↗
          </button>
        )}
        <button className="text-button" type="button" onClick={close}>
          收起
        </button>
      </div>
      {path.length > 0 && (
        <div className="lc-path">
          {candidate ? "候选位置" : "规则位置"}　{["全局业务逻辑", ...path].join(" › ")}
        </div>
      )}
      {levelOnly && (
        <div className="lc-pending">仅定位到「{levelOnly}」。子步骤缺少对应依据，已保留本层改动和源码入口。</div>
      )}
      {tool && (
        <div className="lc-path">
          {tool.signals.join(" · ")}　
          {live.index === "building"
            ? "正在核对主流程是否调用此脚本。"
            : tool.external
              ? "暂未发现主流程调用此脚本。"
              : "发现其他模块调用此评测逻辑。"}
        </div>
      )}
      {!tool && !topic.anchor && (
        <div className="lc-pending">
          {topic.status}　原图尚无可定位的业务规则。核对下方差异及调用位置，暂不连入原图。
        </div>
      )}
      {topic.items.length > 1 && (
        <div className="lc-files" role="group" aria-label="本条改动的源码依据">
          {topic.items.map((i) => (
            <button key={i.key} title={i.file} aria-pressed={i.key === item.key} onClick={() => switchItem(i)}>
              {short(i.file)} · L{i.after?.line ?? i.before?.line}
            </button>
          ))}
        </div>
      )}
      <div className="lc-grid">
        <div>
          {topic.items.some((i) => visibleFact(i, recent)) && (
            <section className="lc-verdict" aria-label="已核对的规则">
              {topic.items.map((i) => {
                const fact = visibleFact(i, recent);
                if (!fact) return null;
                return (
                  <button key={i.key} aria-pressed={i === item} onClick={() => switchItem(i)}>
                    <strong>{fact.summary}</strong>
                    <span>{fact.effect}</span>
                  </button>
                );
              })}
              {topic.items.length > 1 && shown.fact?.predicate && (
                <small>各处的其余前提可能不同，需分开核对。</small>
              )}
            </section>
          )}
          <p className="lc-stage">
            <b>{itemStage(live, item)}</b>R{item.touched} · {item.file}
          </p>
          {tool ? (
            <p>
              <b>评测范围</b>
              {tool.consumes.length ? "脚本使用 " + tool.consumes.join("、") : "未解析到可确认的调用目标"}。
            </p>
          ) : note ? (
            <>
              <p>
                <b>AI 解读</b>
                {note.what}
              </p>
              <p>
                <b>可能的影响</b>
                {note.risk}
              </p>
            </>
          ) : shown.fact ? null : item.kind === "unavailable" ? (
            <p>无法读取当前文件，暂不判定为删除。</p>
          ) : (
            <p>
              {item.direct.length
                ? "差异覆盖原图中的规则依据。"
                : related.length
                  ? "已找到关联位置，业务归属待核对。"
                  : "缺少从当前差异到原图的调用或字段证据。"}
            </p>
          )}
          {impact && (!shown.fact || topic.structure.length > 0 || unknown.length > 0) && (
            <>
              {!shown.fact && (
                <p>
                  <b>业务规则</b>
                  {topic.status} · {topic.title}
                </p>
              )}
              <p>
                <b>模块职责</b>
                {topic.direct.length ? "原图依据被修改，职责是否改变仍需核对。" : "暂无直接证据表明原有职责改变。"}
              </p>
              <p>
                <b>模块连接</b>
                {topic.structure.length
                  ? topic.structure.join("、") + "，业务连接变化待核对。"
                  : "未发现模块连接发生变化的证据。"}
              </p>
              {!!unknown.length && (
                <p>
                  <b>证据不足</b>
                  {unknown.length} 处未能单独关联，已保留差异。
                </p>
              )}
            </>
          )}
          {!note && !shown.fact && text && (
            <div className="lc-quote">
              {text.before && (
                <p>
                  <b>原文</b>
                  {text.before}
                </p>
              )}
              {text.after && (
                <p>
                  <b>现文</b>
                  {text.after}
                </p>
              )}
            </div>
          )}
          <div className="lc-lines">
            {old && item.kind !== "unavailable" && (
              <div data-side="old">
                <button
                  onClick={() =>
                    send({ type: "source", revision: old.revision ?? live.base, ref: old, selectRange: true })
                  }
                >
                  − R{old.revision}
                </button>
                <code>{shown.oldText || "空行"}</code>
              </div>
            )}
            {now && (
              <div data-side="new">
                <button
                  onClick={() =>
                    send({ type: "source", revision: now.revision ?? live.revision, ref: now, selectRange: true })
                  }
                >
                  + R{now.revision}
                </button>
                <code>{shown.newText || "空行"}</code>
              </div>
            )}
          </div>
          {shown.clipped && <small>已截取片段，完整内容见文件差异。</small>}
        </div>
        <div className="lc-evidence">
          {connections.length > 0 && (
            <div>
              <h4>调用关系变化 · {connections.length} 处</h4>
              {connections.map((c, i) => (
                <div className="lc-related" key={i}>
                  <button
                    className="lc-link"
                    onClick={() =>
                      send({
                        type: "source",
                        revision: c.site.revision ?? live.revision,
                        ref: c.site,
                        selectRange: true,
                      })
                    }
                  >
                    {c.action === "added" ? "新增" : "移除"} · {c.caller} → {c.callee}
                  </button>
                  <small>
                    {short(c.site.file)} L{c.site.line} →{" "}
                    <button
                      className="lc-link"
                      title="打开调用目标"
                      onClick={() =>
                        send({
                          type: "source",
                          revision: c.target.revision ?? live.revision,
                          ref: c.target,
                          selectRange: true,
                        })
                      }
                    >
                      {short(c.target.file)} L{c.target.line}
                    </button>
                  </small>
                </div>
              ))}
            </div>
          )}
          {!recent && <ImpactNotes item={item} showCalls={false} />}
          {direct.length > 0 && (
            <div>
              <h4>直接改动</h4>
              {direct.map(target)}
            </div>
          )}
          {links.length > 0 && (
            <div>
              <h4>调用与关联线索</h4>
              {links.map((t) => (
                <div className="lc-related" key={t.id}>
                  {target(t)}
                  <small>
                    {t.why}
                    {!recent && t.outcome && " · " + t.outcome}
                  </small>
                  {t.site && (
                    <button
                      className="lc-link"
                      onClick={() =>
                        send({
                          type: "source",
                          revision: t.site!.revision ?? live.base,
                          ref: t.site!,
                          selectRange: true,
                        })
                      }
                    >
                      调用位置 ↗
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {!!hints.length && (
            <details className="lc-hints">
              <summary>邻近规则与其他线索 · {hints.length}</summary>
              {hints.map((t) => (
                <div className="lc-related" key={t.id}>
                  {target(t)}
                  <small>{t.why}</small>
                </div>
              ))}
            </details>
          )}
          {!recent && !!item.skipped?.length && (
            <div>
              <h4>以下调用不受这条规则影响</h4>
              {item.skipped.map(({ title, site, why }, i) => (
                <div className="lc-related" key={i}>
                  <button
                    className="lc-link"
                    onClick={() =>
                      send({ type: "source", revision: site.revision ?? live.base, ref: site, selectRange: true })
                    }
                  >
                    {title} · L{site.line} ↗
                  </button>
                  <small>{why}</small>
                </div>
              ))}
            </div>
          )}
          {!tool && !direct.length && !links.length && !connections.length && (
            <p>
              先检查 {short(item.file)} 第 {loc} 行的使用位置。缺少关联证据不代表没有影响。
            </p>
          )}
        </div>
      </div>
    </aside>
  );
}
