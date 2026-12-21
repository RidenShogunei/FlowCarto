import type { BusinessAddition, Integration } from "../businessGrowth";
import type { SourceRef } from "../model";
import type { Send } from "./sourceControl";
import { integrationLabel } from "./growthGraph";
import "./growthPanel.css";

type Props = { flow: BusinessAddition; send: Send };

export function GrowthBar({
  flow,
  choices,
  choose,
  open,
  details,
  inside,
  hide,
  hidden,
  localOnly,
}: {
  flow: BusinessAddition;
  choices: BusinessAddition[];
  choose: (id: string) => void;
  open: () => void;
  details: () => void;
  inside: boolean;
  hide: () => void;
  hidden: boolean;
  localOnly?: boolean;
}) {
  const count = new Set(flow.links.map((l) => l.root)).size;
  const branch = flow.branch;
  return (
    <div className="bg-strip" data-hidden={hidden}>
      <span className="bg-sign">
        {flow.pending
          ? "核对中"
          : branch
            ? "AI 新增分支"
            : flow.module
              ? flow.module.localOnly
                ? "本地模块"
                : "新增模块"
              : inside
                ? "接入关系"
                : "新增逻辑"}
      </span>
      {choices.length > 1 ? (
        <select aria-label="选择新增逻辑" value={flow.id} onChange={(e) => choose(e.target.value)}>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title} · {c.module?.directory || c.file.split("/").at(-1)}
            </option>
          ))}
        </select>
      ) : (
        <strong title={flow.file}>{flow.title}</strong>
      )}
      {branch ? (
        <span>
          接入「{branch.anchor.business}」 · {branch.when} ·{" "}
          {branch.impacts.length ? "可能影响 " + branch.impacts.map((i) => i.title).join("、") : "下游影响待核对"}
        </span>
      ) : flow.module ? (
        <span>
          {flow.summary}
          {count ? " · 关联 " + count + " 项原有逻辑" : !flow.module.localOnly ? " · 未确认与原图的调用" : ""}
        </span>
      ) : (
        <span>
          {flow.independent ? "独立入口" : "新增模块"} · 关联 {count} 项原有逻辑
          {flow.steps.some((s) => s.optional && s.title.includes("回放")) ? " · 可选回放" : ""}
        </span>
      )}
      <div className="bg-actions">
        {!inside && !hidden && (
          <button type="button" onClick={open}>
            {flow.module ? "展开模块" : "展开 " + flow.steps.length + " 步"}
          </button>
        )}
        {!hidden && (
          <button type="button" onClick={details}>
            {branch ? "接入与影响" : flow.module ? "查看依据" : "查看接入"}
          </button>
        )}
        {!inside && !localOnly && (
          <button type="button" onClick={hide}>
            {hidden ? "显示新增" : "只看原图"}
          </button>
        )}
      </div>
    </div>
  );
}

function Location({ r, send, label }: { r: SourceRef; send: Send; label?: string }) {
  return (
    <button
      type="button"
      className="bg-loc"
      title={r.file + " · R" + r.revision}
      onClick={() => send({ type: "source", revision: r.revision!, ref: r, selectRange: true })}
    >
      {label ?? r.file.split("/").at(-1)} · L{r.line}
    </button>
  );
}

function Evidence({ link, send, jump }: { link: Integration; send: Send; jump: (id: string) => void }) {
  return (
    <li>
      <div>
        <span>{integrationLabel(link)}</span>
        <button type="button" className="bg-jump" onClick={() => jump(link.rule)}>
          {link.rootTitle}
          {link.rule === link.root ? "" : " › " + link.title} ↗
        </button>
      </div>
      <div className="bg-path">
        <Location r={link.site} send={send} /> → <Location r={link.target} label={link.callee} send={send} />
        {link.via && (
          <>
            {" "}
            ← <Location r={link.via} send={send} />
          </>
        )}
      </div>
    </li>
  );
}

export function GrowthPanel({
  flow,
  send,
  close,
  jump,
  step,
  root,
  base,
}: Props & {
  close: () => void;
  jump: (id: string) => void;
  step?: number;
  root?: string;
  base?: number;
}) {
  const selected = step !== undefined ? flow.steps[step] : undefined;
  const branch = flow.branch;
  if (branch) {
    const anchor = branch.anchor;
    return (
      <aside className="pl-proof bg-proof" aria-label="新增业务分支依据">
        <div className="pl-aside-top">
          <strong>{selected?.title ?? flow.title}</strong>
          <span>AI 局部分析 · R{flow.entry.revision}</span>
          {base !== undefined && (
            <button
              type="button"
              className="text-button"
              onClick={() =>
                send({
                  type: "diff",
                  base,
                  revision: flow.entry.revision!,
                  file: flow.file,
                  line: selected?.refs[0]?.line ?? flow.entry.line,
                })
              }
            >
              源码差异 ↗
            </button>
          )}
          <button type="button" className="text-button" onClick={close}>
            收起
          </button>
        </div>
        <div className="bg-evidence">
          <div>
            <div className="bg-role">
              <span>接入位置</span>
              <button onClick={() => jump(anchor.id)}>
                {anchor.business}
                {anchor.id === anchor.root ? "" : " › " + anchor.title} ↗
              </button>
            </div>
            <p>{branch.when}</p>
            <p>{selected?.detail ?? flow.summary}</p>
            <div className="bg-sources">
              原图 R{anchor.ref.revision} · {anchor.basis} <Location r={anchor.ref} send={send} />
              {anchor.call && <Location r={anchor.call} send={send} label="调用点" />}
            </div>
            <div className="bg-sources">
              新增 R{flow.entry.revision}{" "}
              {(selected?.refs ?? [flow.entry]).map((r) => (
                <Location key={r.line} r={r} send={send} />
              ))}
            </div>
          </div>
          <div>
            <strong>可能影响 · 需复核</strong>
            {branch.impacts.length ? (
              <ul>
                {branch.impacts.map((i) => (
                  <li key={i.id}>
                    <div>
                      <button className="bg-jump" onClick={() => jump(i.id)}>
                        {i.title} ↗
                      </button>
                      <span>原路径 · {i.via}</span>
                    </div>
                    <p>{i.reason}</p>
                    <Location r={i.ref} send={send} label="原图依据" />
                  </li>
                ))}
              </ul>
            ) : (
              <p>{flow.reading?.risk || "暂无可核实的下游路径。"}</p>
            )}
          </div>
        </div>
      </aside>
    );
  }
  const links = flow.links
    .filter((l) => (!root || l.root === root) && (!selected || l.step === step))
    .sort((a, b) => Number(a.direction === "shared") - Number(b.direction === "shared"));
  const touched = flow.links.some((l) => l.direction === "invoked");
  const title = selected?.title ?? flow.title;
  const file = selected?.refs[0]?.file ?? flow.file;
  const calls = flow.module?.calls.filter((c) => step === undefined || c.from === step || c.to === step);
  const roles = [...new Set(links.map((l) => l.root))].map((id) => {
    const lines = links.filter((l) => l.root === id);
    const hint = lines.some((l) => l.direction === "invoked")
      ? "新增调用"
      : lines.some((l) => l.direction === "uses" && l.optional)
        ? "可选路径调用"
        : lines.some((l) => l.direction === "uses")
          ? "复用"
          : "共用实现";
    return { id, hint, title: lines[0].rootTitle };
  });
  return (
    <aside className="pl-proof bg-proof" aria-label="增量逻辑依据">
      <div className="pl-aside-top">
        <strong>{title}</strong>
        <span>
          本地索引 · R{flow.entry.revision}
          {flow.pending ? " · 正在核对最新修订" : ""}
        </span>
        {base !== undefined && (
          <button
            type="button"
            className="text-button"
            onClick={() =>
              send({
                type: "diff",
                base,
                revision: flow.entry.revision!,
                file,
                line: selected?.refs[0]?.line ?? flow.entry.line,
              })
            }
          >
            源码差异 ↗
          </button>
        )}
        <button type="button" className="text-button" onClick={close}>
          收起
        </button>
      </div>
      <div className="bg-evidence">
        <div>
          <p>{selected?.detail ?? flow.reading?.what ?? flow.summary}</p>
          {!selected && flow.reading && <p>AI 提示 · {flow.reading.risk}</p>}
          {roles.map((r) => (
            <div key={r.id} className="bg-role">
              <span>{r.hint}</span>
              <button type="button" onClick={() => jump(r.id)}>
                {r.title} ↗
              </button>
            </div>
          ))}
          {flow.module && (
            <p>
              {flow.module.directory} · 仅展示已解析的调用。
              {flow.module.entries.length > 1 && "各入口可独立查看。"}
            </p>
          )}
          {!flow.module?.localOnly && (
            <p>
              {touched
                ? "原有逻辑新增了对该模块的调用，需核对相应路径的行为。"
                : flow.independent
                  ? "原流程未发现对该入口的直接调用。"
                  : "暂未确认原有业务调用此模块。"}
              {flow.evaluation && flow.independent && " 只改评测规则会影响评测结论。"}
              {links.some((l) => l.direction === "shared") && " 修改共用实现可能同时影响两侧。"}
            </p>
          )}
          <div className="bg-sources">
            {(selected?.refs ?? flow.module?.files ?? [flow.entry]).map((r) => (
              <Location key={r.file + ":" + r.line} r={r} send={send} />
            ))}
          </div>
        </div>
        {links.length || calls?.length ? (
          <ul>
            {links.map((l, i) => (
              <Evidence key={i} link={l} send={send} jump={jump} />
            ))}
            {calls?.map((c, i) => (
              <li key={"call" + i}>
                <div className="bg-path">
                  <Location r={c.site} send={send} /> → <Location r={c.target} send={send} /> · {c.name}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p>{flow.module ? "没有可定位的跨文件调用。" : "本步骤暂无直接关联到原业务的调用。"}</p>
        )}
      </div>
    </aside>
  );
}
