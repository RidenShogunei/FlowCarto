import { ImpactNotes } from "./impactNotes";
import { signalAt } from "./changeScope";
import { EvidencePanel } from "./evidencePanel";
import { useReview } from "./useReview";
import { useDesign } from "./designBridge";
import { useEffect, useRef, useState } from "react";
import type { BusinessView, CanvasSnapshot } from "../canvasProtocol";
import type { BusinessChange } from "../businessChanges";
import type { LogicAction, LogicAtlas, LogicLayer } from "../projectLogic";
import type { SourceRef } from "../model";
import { LogicPlot, wireKey, type Camera } from "./instrumentPlot";
import { AnalysisProgress, ReviewDetails, reviewStages } from "./reviewTiming";
import { withAddition } from "./growthGraph";
import { reviewTargets } from "./reviewTargets";

type Api = (url: string, method?: string) => Promise<Response>;
type Jump = (file: string, line?: number) => void;
type Anchor = Pick<LogicAction, "id" | "title" | "evidence">;
type Panel = { kind: "changes" } | { kind: "node"; node: Anchor } | { kind: "wire"; id: string };
const touches = (r: SourceRef, s?: SourceRef) =>
  s && r.file === s.file && r.line <= s.endLine && s.line <= r.endLine;
const touchesChange = (ref: SourceRef, item: BusinessChange) =>
  touches(ref, ref.revision === item.after?.revision ? item.after : item.before);
function relation(node: LogicAction, item: BusinessChange) {
  if (
    item.direct.some((t) => node.id && (t.id === node.id || t.id.startsWith(node.id + "/"))) ||
    node.evidence.some((ref) => touchesChange(ref, item))
  )
    return "修改";
  return signalAt(node, item)?.label;
}
// A fresh model response can rename or reorder a step. Do not rely on the
// old array position or on a model's short identifier alone.
function findStep(layer: LogicLayer, anchor: Anchor) {
  const byTitle = layer.nodes.filter((n) => n.title === anchor.title);
  if (byTitle.length === 1) return layer.nodes.indexOf(byTitle[0]);
  const overlap = layer.nodes.map(
    (n) => n.evidence.filter((ref) => anchor.evidence.some((a) => touches(ref, a))).length,
  );
  const stable = layer.nodes.findIndex((n, i) => n.id === anchor.id && overlap[i] > 0);
  if (stable >= 0) return stable;
  const max = Math.max(...overlap);
  return max > 0 && overlap.indexOf(max) === overlap.lastIndexOf(max) ? overlap.indexOf(max) : -1;
}
function trail(atlas: LogicAtlas, names: Anchor[]) {
  let path = "project";
  const steps = [{ path, title: atlas.overview?.name || "业务总览" }];
  for (const anchor of names) {
    const i = findStep(atlas.layers[path], anchor);
    if (i < 0 || !atlas.layers[path + "/" + i]) break;
    const title = atlas.layers[path].nodes[i].title;
    path += "/" + i;
    steps.push({ path, title });
  }
  return steps;
}
function locate(atlas: LogicAtlas, path: string) {
  let prefix = "project";
  return path
    .split("/")
    .slice(1)
    .map((part) => {
      const title = atlas.layers[prefix].nodes[Number(part)];
      prefix += "/" + part;
      return title;
    });
}

function Evidence({
  refs,
  api,
  snapshot,
  jump,
  base,
}: {
  refs: SourceRef[];
  api: Api;
  snapshot: CanvasSnapshot;
  jump: Jump;
  base: number;
}) {
  const [chosen, select] = useState(0);
  const ref = refs[chosen] ?? refs[0];
  const [code, show] = useState<{ key: string; text: string }>();
  const revision = ref?.revision ?? base;
  const key = JSON.stringify([ref?.file, revision]);
  useEffect(() => {
    if (!ref) return;
    let active = true;
    const url = revision === snapshot.revision ? "/file" : "/evidence";
    api(url + "?" + new URLSearchParams({ revision: String(revision), file: ref.file }))
      .then(async (r) => {
        if (!r.ok) throw Error();
        const text = (await r.json()).current;
        if (active) show({ key, text });
      })
      .catch(() => {
        if (active) show({ key, text: "" });
      });
    return () => {
      active = false;
    };
  }, [key, api]);
  if (!ref) return null;
  const lines = code?.key === key ? code.text?.split(/\r?\n/) : undefined;
  const start = Math.max(0, ref.line - 4);
  // Keep the actual expression intact, including parentheses, negation and
  // fallbacks. A model summary may mention only one side of a compound guard.
  const condition = lines?.[ref.line - 1]?.trim();
  const combined =
    condition &&
    /^(?:(?:else )?if|elif|while|return)\b/.test(condition) &&
    /(?:\|\||&&|\bor\b|\band\b)/.test(condition);
  return (
    <>
      <h3>实现依据 · R{revision}</h3>
      <div className="fc-tags">
        {refs.map((r, i) => (
          <button key={i} aria-pressed={r === ref} onClick={() => select(i)}>
            {r.file} · L{r.line}
          </button>
        ))}
      </div>
      {combined && (
        <details open>
          <summary>组合条件 · 核对分支和例外</summary>
          <pre>
            {condition
              .split(/(\|\||&&|\bor\b|\band\b)/)
              .map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))}
          </pre>
        </details>
      )}
      {!lines ? (
        <p>正在读取源码…</p>
      ) : !code?.text ? (
        <p>该修订的源码暂不可用</p>
      ) : (
        <pre>
          {lines.slice(start, Math.min(start + 22, ref.endLine + 3)).map((s, i) => (
            <span key={i} className={start + i + 1 >= ref.line && start + i + 1 <= ref.endLine ? "line" : ""}>
              <i>{start + i + 1}</i>
              {s}
            </span>
          ))}
        </pre>
      )}
      {snapshot.files.some((f) => f.path === ref.file) && (
        <button onClick={() => jump(ref.file, revision === snapshot.revision ? ref.line : undefined)}>
          {revision === snapshot.revision ? "查看完整文件和调用" : "查看当前文件与本轮差异"} →
        </button>
      )}
    </>
  );
}

function Change({ item, jump }: { item: BusinessChange; jump: Jump }) {
  const note = item.explanation;
  return (
    <article className="fc-review">
      <b>{item.fact?.summary || note?.title || item.headline}</b>
      {item.fact && <p>{item.fact.effect}</p>}
      {note && (
        <>
          <p>{note.what}</p>
          <p className="fc-muted">{note.risk}</p>
        </>
      )}
      <ImpactNotes item={item} />
      {item.localReason && <p>{item.localReason}</p>}
      {(!!item.direct.length || !!item.possible.length) && (
        <details>
          <summary>
            原图关联 · {item.direct.length} 处直接关联，{item.possible.length} 条待核对线索
          </summary>
          {[...item.direct, ...item.possible].map((t, i) => (
            <p key={i} className="fc-muted">
              {t.title} · {t.why}
            </p>
          ))}
        </details>
      )}
      <pre>
        {item.oldText && <span className="removed">− {item.oldText}</span>}
        {item.newText && <span className="added">+ {item.newText}</span>}
      </pre>
      <button onClick={() => jump(item.file, item.after?.line)}>
        {item.file}
        {item.after ? " · L" + item.after.line : ""} →
      </button>
    </article>
  );
}

export function BusinessCanvas({
  view,
  snapshot,
  api,
  jump,
  active,
  modelLabel,
}: {
  modelLabel?: string;
  view: BusinessView;
  snapshot: CanvasSnapshot;
  api: Api;
  jump: Jump;
  active: boolean;
}) {
  const [names, go] = useState<Anchor[]>([]);
  const [panel, show] = useState<Panel>();
  const [problem, fail] = useState("");
  const [confirmClear, askClear] = useState(false);
  const [allChanges, showAll] = useState(false);
  const cameras = useRef(new Map<string, Camera>());
  const { enabled, busy, changes: original, atlas: raw } = view;
  const full = raw && original && view.localBase === undefined ? reviewTargets(raw, original) : original;
  const changes = allChanges ? full : (full?.round ?? full);
  const items = changes?.revision === snapshot.revision ? changes.items : [];
  const atlas =
    full && view.localBase === undefined
      ? (changes?.additions?.reduce<LogicAtlas | undefined>((a, x) => a && withAddition(a, x), raw) ?? raw)
      : raw;
  const review = useReview(items);
  const { design, control } = useDesign(raw?.layers.project);
  const steps = atlas ? trail(atlas, names) : [];
  const path = steps.at(-1)?.path ?? "project";
  const layer = atlas?.layers[path];
  const back = () => {
    if (panel) show(undefined);
    else go(names.slice(0, Math.max(0, steps.length - 2)));
  };
  useEffect(() => {
    if (!active) return;
    const listener = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open]")) back();
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  });
  const action = async (op: string) => {
    fail("");
    try {
      const response = await api("/business/" + op, "POST");
      if (!response.ok) throw Error();
      if (op.startsWith("round/")) {
        if (!(await response.json()).ok) fail("工作区已更新，请核对新增改动后再开始新一轮。");
        else showAll(false);
      }
    } catch {
      fail("无法连接本地服务，请重新打开画布。");
    }
  };
  const supplement = (revision: number, key: string | number) => void action("decision/" + revision + "/" + key);
  const reviewing = full?.round ?? full;
  const progress = reviewing?.progress;
  const shownProgress = allChanges ? changes?.progress : progress;
  const reading = reviewing?.status === "reading" || reviewing?.status === "waiting";
  const building = !!busy || snapshot.indexing;
  const label = snapshot.indexing
    ? "核对本地索引"
    : busy ||
      (reading
        ? progress?.phase
          ? reviewStages[progress.phase]
          : "正在解读改动"
        : enabled
          ? reviewing?.status === "failed"
            ? "有改动未解读"
            : "智能更新已开启"
          : "智能更新已暂停");
  const alert =
    problem ||
    view.error ||
    view.cacheError ||
    (reviewing?.status === "failed" ? "改动解读未完成，仍可查看源码差异" : undefined);
  const enable = (
    <button className="fc-primary" onClick={() => void action("enable")}>
      {view.previousModel
        ? "沿用原图并启用新模型"
        : view.retryBuild
          ? "恢复并重试未完成建图"
          : atlas
            ? "恢复智能更新"
            : "启用 AI 业务图"}
    </button>
  );
  const status = (
    <div className="fc-business-status">
      <span className={enabled ? "fc-on" : ""}>{label}</span>
      {building ? (
        <AnalysisProgress
          label={snapshot.indexing ? "读取文件" : "业务建图"}
          done={view.verified}
          total={snapshot.indexing || view.verified === view.tasks ? undefined : view.tasks}
        />
      ) : progress && progress.total > 0 && (reading || reviewing?.status === "failed") ? (
        <AnalysisProgress
          label={full?.round && allChanges ? "本轮解读" : "改动解读"}
          done={progress.done}
          total={progress.total}
        />
      ) : (
        !!shownProgress?.total && (
          <span>
            {allChanges && full?.round ? "累计 " : ""}AI 已解读 {shownProgress.done}/{shownProgress.total}
          </span>
        )
      )}
      {reading && !!progress?.queued && <span>排队 {progress.queued} 处</span>}
      {!!progress?.failed.length && <span>{progress.failed.length} 处失败</span>}
      {enabled && reviewing?.status === "failed" && (
        <button onClick={() => void action("retry")}>重试未完成项</button>
      )}
      {view.previousModel && <span>已保留业务图和分析进度 · 新配置为 {modelLabel}</span>}
      {atlas && (
        <span>
          {atlas.partial ? "部分业务图" : "业务图"} R{atlas.revision} · 当前 R{snapshot.revision}
        </span>
      )}
      {enabled ? (
        <button onClick={() => void action("pause")}>暂停 AI</button>
      ) : (
        atlas && !snapshot.indexing && enable
      )}
      {control}
      <details className="fc-more">
        <summary>分析详情与操作</summary>
        <div>
          {view.cachedAt && (
            <span title={new Date(view.cachedAt).toLocaleString()}>
              {view.restored ? "已从本地恢复" : "已保存到本地"}
              {view.imported ? " · 2.3 历史图" : ""}
            </span>
          )}

          {snapshot.index && (
            <span title={snapshot.index.parsed.join("、")}>
              本地解析 {snapshot.index.parsed.length} · 复用 {snapshot.index.reused}
            </span>
          )}
          {!!view.retries && <span>重试 {view.retries} 次</span>}

          {progress && !!reviewing?.items.length && (
            <span>
              本批 {progress.active.length} 处 · {reviewing.items.length - progress.total} 处仅本地核对
              {!!progress.superseded && !progress.active.length && " · 上一批已过期，等待收尾"}
            </span>
          )}
          {progress?.lastBatch && <ReviewDetails time={progress.lastBatch} />}
          {view.localBase !== undefined && <span>本地规则已更新 · 沿用 R{view.localBase} 结构</span>}
          {view.total !== undefined && (
            <span>
              已读 {view.files}/{view.total} 个文件 · 建图请求 {view.rounds} 次
            </span>
          )}
          {view.tasks > 0 && (
            <span>
              建图任务 {view.verified}/{view.tasks}
              {!!view.gaps?.length && " · 仍有待核对项"}
            </span>
          )}
          {enabled && (
            <>
              {" "}
              {atlas && !busy && (
                <button className={view.retryBuild ? "fc-primary" : ""} onClick={() => void action("review")}>
                  {view.retryBuild
                    ? "重试未完成建图"
                    : atlas.layers.project?.architecture
                      ? "重新核对"
                      : "升级为架构图"}
                </button>
              )}
              {atlas && !busy && !!view.deferred && (
                <>
                  <button onClick={() => void action("next")}>再展开一层 · {view.deferred}</button>
                  <button title="逐层调用模型，可能消耗较多额度" onClick={() => void action("all")}>
                    深入核对全部
                  </button>
                </>
              )}
            </>
          )}
          {view.cachedAt &&
            !snapshot.indexing &&
            (confirmClear ? (
              <>
                <button
                  onClick={() => {
                    askClear(false);
                    void action("clear");
                  }}
                >
                  确认清除本地图和项目索引并暂停 AI
                </button>
                <button onClick={() => askClear(false)}>取消</button>
              </>
            ) : (
              <button onClick={() => askClear(true)}>清除本地图</button>
            ))}
        </div>
      </details>
    </div>
  );
  const notice = (
    <>
      {alert && <div role="alert">{alert}</div>}
      {!!view.gaps?.length && (
        <details className="fc-gaps">
          <summary>待核对 · {view.gaps.length}</summary>
          {view.gaps.map((g, i) => (
            <p key={i}>{g}</p>
          ))}
        </details>
      )}
    </>
  );
  if (!atlas || !layer)
    return (
      <>
        {(enabled || view.tasks > 0) && status}
        {notice}
        <EvidencePanel supplement={supplement} report={view.evidenceReport} locate={jump} />
        {items.length > 0 && (
          <button
            className="fc-summary"
            data-hot="true"
            onClick={() => {
              review.see(items[0]);
              jump(items[0].file, items[0].after?.line);
            }}
          >
            业务变化 · {items.length}　{items[0].headline} →
          </button>
        )}
        <section className="fc-intro">
          <small>FLOWCARTO　/　{snapshot.project}</small>
          <h2>{enabled ? "正在识别模块与协作关系" : "从项目架构下钻业务逻辑"}</h2>
          {enabled ? (
            <>
              <p>总图生成后即可下钻。核心分支逐步显示，可按需继续深入。</p>
              {snapshot.files
                .filter((f) => f.change)
                .map((f) => (
                  <button key={f.path} onClick={() => jump(f.path)}>
                    {f.change} · {f.path} →
                  </button>
                ))}
            </>
          ) : (
            <>
              <p>
                使用「{modelLabel}」分析项目内的 Python、JS、TS
                源码和相关项目说明。图中的流程、条件和结果可以点开查看依据。
              </p>
              <p>
                仅在信任此项目时启用。业务图和源码快照会保存在本机。启用后，保存代码或重开时检测到改动会自动提交相关片段给所选模型，可能产生费用。暂停
                AI 后重开仍保持暂停。
              </p>
              {enable}
              {view.tasks === 0 && control}
            </>
          )}
        </section>
      </>
    );
  if (!cameras.current.has(path))
    cameras.current.set(path, { x: 0, y: 0, zoom: 1, ...(path === "project" ? { projectSlots: new Map() } : {}) });
  const marks = layer.nodes.map((node) => {
    const linked = items.filter((item) => relation(node, item));
    const direct = linked.filter((item) => relation(node, item) === "修改");
    return { linked, direct };
  });
  const graph: LogicLayer = {
    ...layer,
    nodes: layer.nodes.map((n, i) => {
      const note = marks[i].direct.find((c) => c.explanation)?.explanation;
      return note && !layer.architecture && path === "project" && view.localBase === undefined
        ? { ...n, rule: note.what }
        : n;
    }),
  };
  const selected = panel?.kind === "node" ? layer.nodes[findStep(layer, panel.node)] : undefined;
  const wire = panel?.kind === "wire" ? layer.edges.find((e) => wireKey(layer, e) === panel.id) : undefined;
  const linked = selected
    ? marks[layer.nodes.indexOf(selected)].linked
    : wire
      ? items.filter((i) => wire.evidence.some((r) => touchesChange(r, i)))
      : [];
  const weight = (r: SourceRef) => (linked.some((i) => touchesChange(r, i)) ? 1 : 0);
  const refs = [...(selected?.evidence ?? wire?.evidence ?? [])].sort((a, b) => weight(b) - weight(a));
  const select = (i: number) => {
    const node = layer.nodes[i];
    if (atlas.layers[path + "/" + i]) {
      go([...locate(atlas, path), node]);
      show(undefined);
    } else show({ kind: "node", node });
  };
  const first = items[0];
  const summary =
    path !== "project" ? layer.title : first && (first.explanation?.what ?? first.fact?.summary ?? first.headline);
  return (
    <>
      <div className="fc-location">
        <nav>
          {steps.map((step, i) => (
            <button
              key={step.path}
              onClick={() => {
                go(names.slice(0, i));
                show(undefined);
              }}
            >
              {i ? " / " : ""}
              {step.title}
            </button>
          ))}
        </nav>
        {status}
      </div>
      {notice}
      <div className="fc-round">
        <button
          className="fc-overview"
          title={summary ?? atlas.overview?.purpose}
          onClick={() => show({ kind: "changes" })}
        >
          <b>
            {allChanges && full?.round ? "累计" : "本轮"} R{changes?.base ?? atlas.revision} → R{snapshot.revision}{" "}
            · {changes?.files ?? 0} 个文件 · {items.length} 处
          </b>
          <span>{path === "project" ? (summary ?? atlas.overview?.purpose) : "查看项目全部改动 ›"}</span>
        </button>
        {full?.round && (
          <button onClick={() => showAll(!allChanges)}>
            {allChanges ? "返回本轮" : "查看累计 " + full.items.length + " 处"}
          </button>
        )}
        <button
          title="从当前源码开始新一轮，已有改动仍可在累计中查看"
          disabled={
            !reviewing?.items.length || reviewing.index !== "ready" || reviewing.incomplete || snapshot.indexing
          }
          onClick={() => void action("round/" + snapshot.revision)}
        >
          开始新一轮
        </button>
        <label title="本次会话向当前模型原样发送入选的变更行和邻近源码，可能包含凭据。切换模型后关闭。">
          <input
            type="checkbox"
            checked={!!view.fullSource}
            onChange={(e) => void action(e.target.checked ? "source/full" : "source/filtered")}
          />
          原样发送改动
        </label>
      </div>
      {!layer.architecture && path === "project" && (
        <EvidencePanel supplement={supplement} report={view.evidenceReport} locate={jump} />
      )}
      <div className="fc-body">
        <LogicPlot
          key={path}
          projectLayer={atlas.layers.project}
          reviewParent={locate(atlas, path).at(-1)}
          design={design}
          evidenceReport={view.evidenceReport}
          supplement={supplement}
          changes={changes?.revision === snapshot.revision ? changes : undefined}
          review={review}
          reviewItems={(n) => marks[graph.nodes.indexOf(n)]?.direct ?? []}
          locateFile={jump}
          camera={cameras.current.get(path)!}
          partial={!!atlas.partial}
          path={path}
          layer={graph}
          selected={selected?.id ?? (panel?.kind === "wire" ? panel.id : undefined)}
          childrenAt={(i) => !!atlas.layers[path + "/" + i]}
          onContext={() => {}}
          hasChange={(n) =>
            "id" in n
              ? !!marks[graph.nodes.indexOf(n)]?.direct.length
              : items.some((i) => n.evidence.some((r) => touchesChange(r, i)))
          }
          affected={(n) => {
            const m = marks[graph.nodes.indexOf(n)];
            return !!m?.linked.length && !m.direct.length;
          }}
          changeSummary={(n) => {
            const selected = marks[graph.nodes.indexOf(n)];
            const item = selected?.direct[0];
            return (
              item?.fact?.summary ??
              item?.explanation?.what ??
              item?.headline ??
              (selected?.linked[0] && signalAt(n, selected.linked[0])?.detail)
            );
          }}
          changeLabel={(n) => {
            const m = marks[graph.nodes.indexOf(n)];
            return m?.direct.some((i) => i.kind === "added")
              ? "新增"
              : m?.direct.length
                ? "有改动"
                : m?.linked[0] && signalAt(n, m.linked[0])?.label;
          }}
          onNode={select}
          onWire={(i) => show({ kind: "wire", id: wireKey(layer, layer.edges[i]) })}
        />
        {panel && (
          <aside>
            <div className="fc-head">
              <strong>
                {panel.kind === "changes"
                  ? "业务变化 · 对比 R" + (changes?.base ?? atlas.revision)
                  : wire?.resume
                    ? "跨轮继续条件"
                    : wire
                      ? "交接条件"
                      : "业务规则"}
              </strong>
              <button aria-label="关闭详情" onClick={() => show(undefined)}>
                ×
              </button>
            </div>
            <div className="fc-details" key={JSON.stringify([panel, path, atlas.generation])}>
              {panel.kind === "changes" ? (
                <>
                  {!items.length && <p>尚无业务改动。保存项目源码后会自动核对。</p>}
                  {changes?.incomplete && <p>索引不完整，部分改动待核对。</p>}
                  {items.map((item) => {
                    const match = Object.entries(atlas.layers)
                      .flatMap(([p, l]) =>
                        l.nodes
                          .filter((n) => relation(n, item) === "修改")
                          .map((n) => ({
                            p,
                            n,
                            rank:
                              p.length +
                              (n.evidence[0] && touchesChange(n.evidence[0], item) ? 100 : 0) +
                              (l.edges.filter((e) => l.nodes[e.from] === n).length > 1 ? 1 : 0),
                          })),
                      )
                      .sort((a, b) => b.rank - a.rank)[0];
                    return (
                      <div key={item.key}>
                        {match?.n && (
                          <button
                            onClick={() => {
                              review.see(item);
                              go(locate(atlas, match.p));
                              show({ kind: "node", node: match.n! });
                            }}
                          >
                            定位流程 · {match.n.title} →
                          </button>
                        )}
                        <Change
                          item={item}
                          jump={(file, line) => {
                            review.see(item);
                            jump(file, line);
                          }}
                        />
                      </div>
                    );
                  })}
                </>
              ) : selected || wire ? (
                <>
                  <div className="fc-title">{selected?.title ?? wire?.label}</div>
                  {wire && (
                    <p>
                      {layer.nodes[wire.from].title} → {layer.nodes[wire.to].title}
                    </p>
                  )}
                  <p>
                    {wire && linked.length
                      ? "原交接条件 · R" + (view.localBase ?? atlas.revision) + "　"
                      : atlas.revision !== snapshot.revision
                        ? "图中规则 · R" + atlas.revision + "　"
                        : ""}
                    {selected?.rule ?? wire?.when}
                  </p>
                  {wire && !!linked.length && <h3>引用的源码有改动 · 需核对该条件</h3>}
                  {selected?.pending && <p>{selected.pending}</p>}
                  {linked.map((item) => (
                    <Change
                      key={item.key}
                      item={item}
                      jump={(file, line) => {
                        review.see(item);
                        jump(file, line);
                      }}
                    />
                  ))}
                  <Evidence refs={refs} api={api} snapshot={snapshot} jump={jump} base={atlas.revision} />
                </>
              ) : (
                <p>业务图已经更新，请重新选择节点。</p>
              )}
            </div>
          </aside>
        )}
      </div>
      {!layer.architecture && <footer>点击节点下钻 · 连线查看交接条件 · Esc 返回上一级</footer>}
    </>
  );
}
