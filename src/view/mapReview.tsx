import { logicChanges, logicSummary } from "./logicChanges";
import { LogicReview } from "./logicReview";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BusinessChange } from "../businessChanges";
import { ImpactNotes } from "./impactNotes";
import { changeKind, changeLine, changeTitle, isUnread, type MapReviewProps } from "./mapData";
import { statusLabel, shortFile, copyText, feedbackText } from "./reviewBar";
import "./mapReview.css";

type Rail = "modules" | "branches" | "unplaced";
type Pane = "rail" | "changes" | "detail";
const summaryOf = (c: BusinessChange) =>
  c.fact?.summary ?? c.explanation?.what ?? c.explanation?.title ?? c.headline;
export function MapReview(props: MapReviewProps) {
  const { data, review, start } = props;
  const [detail, open] = useState(start.itemKey);
  const [source, showSource] = useState(!!start.itemKey);
  const module = data.modules.find((m) => m.id === start.moduleId);
  const scope =
    start.scope === "branches"
      ? data.branches
      : start.scope === "unplaced"
        ? data.unplaced
        : (module?.items ?? data.items);
  const groups = logicChanges(scope, data.modules).filter(
    (g) => !start.unread || g.items.some((c) => isUnread(review, c)),
  );
  if (source)
    return (
      <>
        <div className="am-head">
          <button onClick={() => showSource(false)}>← 逻辑与架构变化</button>
        </div>
        <SourceReview {...props} start={{ ...start, itemKey: detail, unread: detail ? false : start.unread }} />
      </>
    );
  return (
    <section className="lr-page">
      {review.error && <p role="alert">{review.error}</p>}
      <div>
        {start.scope === "branches" && "AI 分支 · "}
        {start.scope === "unplaced" && "待定位改动 · "}
        {start.unread && "只看未读 · "}
        {groups.length ? logicSummary(groups) : "无符合筛选的改动"}
      </div>
      <LogicReview
        groups={groups}
        review={review}
        evidence={(item) => (
          <button
            onClick={() => {
              open(item.key);
              showSource(true);
            }}
          >
            {changeTitle(item)} · {item.file}:{changeLine(item)} ↗
          </button>
        )}
      />
      <button
        onClick={() => {
          open(undefined);
          showSource(true);
        }}
      >
        逐处查看源码差异与待办 →
      </button>
    </section>
  );
}

function SourceReview({ data, review, start, onModule, locateFile }: MapReviewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState(start.itemKey);
  const [narrow, setNarrow] = useState(false);
  const [rail, setRail] = useState<Rail>(
    start.scope === "branches" ? "branches" : start.scope === "unplaced" ? "unplaced" : "modules",
  );
  const [moduleId, setModuleId] = useState(start.moduleId);
  const [branchFocus, setBranchFocus] = useState("");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(!!start.unread);
  const [feedback, setFeedback] = useState("");
  const [mobile, setMobile] = useState<Pane>(start.itemKey ? "detail" : "changes");

  const mods = useMemo(() => new Map(data.modules.map((m) => [m.id, m])), [data.modules]);
  const kinds = useMemo(() => [...new Set(data.items.map((c) => c.kind))].sort(), [data.items]);

  const pick = useCallback(
    (c: BusinessChange, keep?: boolean) => {
      setFocus(c.key);
      if (narrow && !keep) setMobile("detail");
    },
    [narrow],
  );
  const modsOf = (c: BusinessChange) => data.modules.filter((m) => m.items.some((x) => x.key === c.key));

  const scope =
    rail === "branches"
      ? data.branches
      : rail === "unplaced"
        ? data.unplaced
        : moduleId
          ? (mods.get(moduleId)?.items ?? [])
          : data.items;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = scope.filter((c) => {
      if (
        (branchFocus && branchFocus !== c.key) ||
        (kind === "todo" ? review.status(c) !== "todo" : kind && c.kind !== kind) ||
        (unreadOnly && !isUnread(review, c))
      )
        return false;
      if (!q) return true;
      return (
        changeTitle(c) +
        summaryOf(c) +
        c.file +
        modsOf(c)
          .map((m) => m.title)
          .join(" ")
      )
        .toLowerCase()
        .includes(q);
    });
    return list.sort((a, b) => (a.file === b.file ? changeLine(a) - changeLine(b) : a.file < b.file ? -1 : 1));
  }, [data.modules, scope, kind, query, review, unreadOnly, branchFocus]);

  const readPct = useMemo(() => {
    const n = data.items.length;
    return n ? Math.round((data.items.filter((c) => !isUnread(review, c)).length / n) * 100) : 0;
  }, [data.items, review]);

  const selected = filtered.find((c) => c.key === focus) ?? filtered[0];
  const owners = selected ? modsOf(selected) : [];
  const links = data.relations.filter((r) => owners.some((m) => m.id === r.from || m.id === r.to));
  const position = selected ? filtered.indexOf(selected) : -1;
  useEffect(() => {
    rootRef.current?.querySelector(".mr-mid .mr-item[data-on]")?.scrollIntoView({ block: "nearest" });
    const body = rootRef.current?.querySelector(".mr-body");
    if (body) body.scrollTop = 0;
  }, [selected?.key, mobile]);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width <= 760));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const nextUnread = useCallback(() => {
    if (!filtered.length) return;
    const i = selected ? filtered.findIndex((x) => x.key === selected.key) : -1;
    for (let n = 1; n <= filtered.length; n++) {
      const c = filtered[(i + n) % filtered.length]!;
      if (isUnread(review, c)) return pick(c);
    }
  }, [filtered, pick, review, selected]);

  const step = useCallback(
    (d: number) => {
      if (!filtered.length) return;
      const i = selected ? filtered.findIndex((x) => x.key === selected.key) : -1;
      const n = i < 0 ? (d > 0 ? 0 : filtered.length - 1) : i + d;
      if (n >= 0 && n < filtered.length) pick(filtered[n]!);
    },
    [filtered, pick, selected],
  );

  useEffect(() => {
    const root = rootRef.current;
    const onKey = (e: KeyboardEvent) => {
      if (
        !root?.offsetParent ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey ||
        e.isComposing ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      )
        return;
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        step(1);
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        step(-1);
      }
    };
    root?.addEventListener("keydown", onKey);
    return () => root?.removeEventListener("keydown", onKey);
  }, [step]);

  const matchesSearch = (bits: string[]) => {
    const q = query.trim().toLowerCase();
    return !q || bits.join(" ").toLowerCase().includes(q);
  };
  const goRail = (id: Rail) => {
    setRail(id);
    setKind("");
    setQuery("");
    setFocus(undefined);
    setBranchFocus("");
    setModuleId(undefined);
  };
  const row = (c: BusinessChange, on: boolean, extra?: ReactNode) => (
    <button
      key={c.key}
      type="button"
      className="mr-item"
      data-on={on || undefined}
      data-unread={isUnread(review, c) || undefined}
      onClick={() => pick(c)}
    >
      <div className="mr-row">
        <span className="mr-dot" />
        <span className="mr-t">{changeTitle(c)}</span>
      </div>
      <div className="mr-loc">
        {shortFile(c.file)}:{changeLine(c)}
      </div>
      {extra}
    </button>
  );

  if (!data.items.length)
    return (
      <div className="mr" ref={rootRef} tabIndex={-1}>
        <div className="mr-empty">暂无改动数据</div>
      </div>
    );

  return (
    <div className="mr" ref={rootRef} tabIndex={-1}>
      {review.error && (
        <p className="mr-empty" role="alert">
          {review.error}
        </p>
      )}
      <div className="mr-tabs" role="tablist">
        {(
          [
            ["rail", "模块"],
            ["changes", "改动"],
            ["detail", "详情"],
          ] as const
        ).map(([id, t]) => (
          <button key={id} type="button" role="tab" aria-selected={mobile === id} onClick={() => setMobile(id)}>
            {t}
          </button>
        ))}
      </div>
      <div className="mr-grid">
        <div className="mr-pane" data-side="rail" data-show={(narrow && mobile === "rail") || undefined}>
          <div className="mr-seg" role="tablist">
            {(
              [
                ["modules", "主模块"],
                ["branches", "AI 分支"],
                ["unplaced", "未定位"],
              ] as const
            ).map(([id, t]) => (
              <button key={id} type="button" role="tab" aria-selected={rail === id} onClick={() => goRail(id)}>
                {t}
              </button>
            ))}
          </div>
          <div className="mr-head">
            <h2>{rail === "modules" ? "架构模块" : rail === "branches" ? "AI 推断分支" : "未定位改动"}</h2>
            <p>
              {rail === "modules"
                ? "按业务模块筛选中央改动列表"
                : rail === "branches"
                  ? "与原模块分层对照"
                  : "尚未归属主模块的改动"}
            </p>
          </div>
          <div className="mr-scroll">
            {rail === "modules" && (
              <>
                <button
                  type="button"
                  className="mr-item"
                  data-on={(!moduleId && !branchFocus) || undefined}
                  onClick={() => {
                    setModuleId(undefined);
                    setBranchFocus("");
                    if (narrow) setMobile("changes");
                  }}
                >
                  <div className="mr-row">
                    <span className="mr-dot" />
                    <span className="mr-t">全部改动</span>
                  </div>
                  <div className="mr-meta">
                    <span className="mr-b" data-k="tag">
                      {data.items.length}
                    </span>
                  </div>
                </button>
                {data.modules
                  .filter((m) => matchesSearch([m.title, m.summary, m.id]))
                  .map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="mr-item"
                      data-on={(moduleId === m.id && !branchFocus) || undefined}
                      onClick={() => {
                        setModuleId(m.id);
                        setBranchFocus("");
                        if (narrow) setMobile("changes");
                      }}
                    >
                      <div className="mr-row">
                        <span className="mr-dot" />
                        <span className="mr-t">{m.title}</span>
                      </div>
                      <div className="mr-meta">
                        <span className="mr-b" data-k="mod">
                          模块
                        </span>
                        <span className="mr-b" data-k="tag">
                          {m.items.length}
                        </span>
                      </div>
                    </button>
                  ))}
              </>
            )}
            {rail === "branches" && (
              <>
                <button
                  type="button"
                  className="mr-item"
                  data-on={!branchFocus || undefined}
                  onClick={() => {
                    setBranchFocus("");
                    if (narrow) setMobile("changes");
                  }}
                >
                  <div className="mr-row">
                    <span className="mr-dot" />
                    <span className="mr-t">全部 AI 改动</span>
                  </div>
                  <div className="mr-meta">
                    <span className="mr-b" data-k="ai">
                      分支
                    </span>
                    <span className="mr-b" data-k="tag">
                      {data.branches.length}
                    </span>
                  </div>
                </button>
                {data.branches.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    className="mr-item"
                    data-on={branchFocus === c.key || undefined}
                    onClick={() => {
                      setBranchFocus(c.key);
                      pick(c, true);
                      if (narrow) setMobile("changes");
                    }}
                  >
                    <div className="mr-row">
                      <span className="mr-dot" />
                      <span className="mr-t">{changeTitle(c)}</span>
                    </div>
                    <div className="mr-meta">
                      <span className="mr-b" data-k={c.explanation?.parent ? "mod" : "ai"}>
                        {data.modules.find((m) => m.branches.includes(c))?.title ?? "未归属"}
                      </span>
                    </div>
                  </button>
                ))}
              </>
            )}
            {rail === "unplaced" && (
              <>
                <button
                  type="button"
                  className="mr-item"
                  data-on={!branchFocus || undefined}
                  onClick={() => {
                    setBranchFocus("");
                    if (narrow) setMobile("changes");
                  }}
                >
                  <div className="mr-row">
                    <span className="mr-dot" />
                    <span className="mr-t">全部未定位</span>
                  </div>
                  <div className="mr-meta">
                    <span className="mr-b" data-k="tag">
                      {data.unplaced.length}
                    </span>
                  </div>
                </button>
                {data.unplaced
                  .filter((c) => matchesSearch([changeTitle(c), c.file]))
                  .map((c) => row(c, selected?.key === c.key))}
              </>
            )}
          </div>
          <div className="mr-foot">
            <span>
              {rail === "modules"
                ? `模块关系 ${data.relations.length} 条`
                : rail === "branches"
                  ? `分支改动 ${data.branches.length} 处`
                  : `未定位 ${data.unplaced.length} 条`}
            </span>
          </div>
        </div>

        <section className="mr-pane mr-mid" hidden={narrow && mobile !== "changes"}>
          {feedback && feedback !== "已复制" && (
            <textarea
              readOnly
              aria-label="待办反馈文本"
              value={feedback}
              onFocus={(e) => e.currentTarget.select()}
            />
          )}
          <div className="mr-bar">
            <label className="mr-search">
              <span className="mr-st">{readPct}%</span>
              <input
                type="search"
                value={query}
                placeholder="搜索标题、摘要、文件、模块…"
                autoComplete="off"
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <select title="按类型筛选" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">全部类型</option>
              <option value="todo">待办</option>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {changeKind[k]}
                </option>
              ))}
            </select>
            <label className="mr-check">
              <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} />
              仅未读
            </label>
            <button
              type="button"
              className="mr-btn"
              data-brand
              data-short="未读"
              disabled={!filtered.some((c) => isUnread(review, c))}
              onClick={nextUnread}
            >
              <span className="mr-long">下一条未读</span>
            </button>
            <span className="mr-kbd">J / K 浏览</span>
          </div>
          <div className="mr-scroll">
            {filtered.length ? (
              filtered.map((c) =>
                row(
                  c,
                  selected?.key === c.key,
                  <div className="mr-meta">
                    {data.unplaced.some((x) => x.key === c.key) ? (
                      <span className="mr-b" data-k="tag">
                        未定位
                      </span>
                    ) : (
                      modsOf(c).map((m) => (
                        <span key={m.id} className="mr-b" data-k="mod">
                          {m.title}
                        </span>
                      ))
                    )}
                    {data.branches.some((x) => x.key === c.key) && (
                      <span className="mr-b" data-k="ai">
                        AI
                      </span>
                    )}
                    <span className="mr-b" data-k="tag">
                      {changeKind[c.kind]}
                    </span>
                    <span className="mr-b" data-k="tag">
                      {statusLabel[review.status(c)]}
                    </span>
                  </div>,
                ),
              )
            ) : (
              <div className="mr-empty">
                <p>无符合筛选的改动</p>
                <p>可切换左侧范围或清空搜索</p>
              </div>
            )}
          </div>
          <div className="mr-foot">
            {data.items.some((c) => review.status(c) === "todo") && (
              <button
                className="mr-link"
                onClick={async () => {
                  const value = feedbackText(data.items, review.status);
                  setFeedback((await copyText(value)) ? "已复制" : value);
                }}
              >
                复制待办反馈
              </button>
            )}
            {feedback && (
              <button className="mr-link" onClick={() => setFeedback("")}>
                {feedback === "已复制" ? feedback : "关闭"}
              </button>
            )}
            <span>
              显示 {filtered.length} / {data.items.length}
            </span>
            <span className="mr-prog">
              <i style={{ width: readPct + "%" }} />
            </span>
          </div>
        </section>

        <div className="mr-pane" data-side="detail" data-show={(narrow && mobile === "detail") || undefined}>
          <div className="mr-head">
            <h2>改动详情</h2>
            <p>{selected ? statusLabel[review.status(selected)] : "选择一条改动查看快照说明"}</p>
          </div>
          <div className="mr-scroll mr-body">
            {selected ? (
              <>
                <h3>{changeTitle(selected)}</h3>
                <div className="mr-jumps">
                  {owners.map((m) => (
                    <button key={m.id} type="button" className="mr-chip" onClick={() => onModule(m.id)}>
                      看业务逻辑 · {m.title} ↗
                    </button>
                  ))}
                  {!owners.length && <small>待归属主模块</small>}
                  <button
                    type="button"
                    className="mr-link mr-code"
                    title={selected.file}
                    onClick={() => locateFile?.(selected.file, selected.after?.line)}
                  >
                    查看源码 · {shortFile(selected.file)}
                    {selected.after && ":" + selected.after.line} ↗
                  </button>
                </div>
                <p className="mr-sum">{summaryOf(selected)}</p>
                {(selected.oldText || selected.newText) && (
                  <pre className="mr-diff">
                    {selected.oldText && <span className="mr-old">− {selected.oldText}</span>}
                    {selected.newText && <span>+ {selected.newText}</span>}
                    {selected.clipped && <span>…仅显示部分内容</span>}
                  </pre>
                )}
                <div className="mr-sec">
                  <label>类型</label>
                  <span className="mr-b" data-k="tag">
                    {changeKind[selected.kind]}
                  </span>
                </div>
                {links.length > 0 && (
                  <div className="mr-sec">
                    <label>模块关系</label>
                    <div>
                      {links.map((e) => {
                        const incoming = !owners.some((m) => m.id === e.from);
                        const peer = incoming ? e.from : e.to;
                        return (
                          <button key={e.index} type="button" className="mr-chip" onClick={() => onModule(peer)}>
                            {incoming ? "←" : "→"} {mods.get(peer)?.title} · {e.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                {((selected.explanation?.what !== summaryOf(selected) && selected.explanation?.what) ||
                  selected.explanation?.risk ||
                  selected.fact?.effect ||
                  selected.localReason) && (
                  <div className="mr-sec">
                    <label>影响与风险</label>
                    <p className="mr-sum">
                      {selected.fact?.effect ??
                        (selected.explanation?.what !== summaryOf(selected) ? selected.explanation?.what : "")}
                    </p>
                    <p>{selected.explanation?.risk ?? selected.localReason}</p>
                  </div>
                )}
                <ImpactNotes item={selected} />
              </>
            ) : (
              <div className="mr-empty" style={{ textAlign: "left", padding: 0 }}>
                <p>选中一条改动以审阅快照。</p>
                <p>支持搜索、未读筛选与 J/K 浏览。</p>
              </div>
            )}
          </div>
          {selected && (
            <div className="mr-act">
              <button
                type="button"
                className="mr-btn"
                data-brand
                onClick={() => review.mark(selected, "confirmed")}
              >
                确认无误
              </button>
              <button type="button" className="mr-btn" onClick={() => review.mark(selected, "todo")}>
                标为待办
              </button>
              <button
                type="button"
                className="mr-btn"
                onClick={() => review.mark(selected, isUnread(review, selected) ? "seen" : "new")}
              >
                {isUnread(review, selected) ? "标记已读" : "恢复未读"}
              </button>
              <button
                type="button"
                className="mr-btn"
                data-brand
                disabled={!filtered.some((c) => isUnread(review, c))}
                onClick={nextUnread}
              >
                下一条未读
              </button>
              <button type="button" className="mr-btn" disabled={position <= 0} onClick={() => step(-1)}>
                上一条
              </button>
              <button
                type="button"
                className="mr-btn"
                disabled={position >= filtered.length - 1}
                onClick={() => step(1)}
              >
                下一条
              </button>
              {filtered.some((c) => isUnread(review, c)) && (
                <button type="button" className="mr-btn" onClick={() => review.markAll(filtered)}>
                  当前列表标为已阅
                </button>
              )}
            </div>
          )}
          <div className="mr-foot">
            <span>已读进度</span>
            <span className="mr-prog">
              <i style={{ width: readPct + "%" }} />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
