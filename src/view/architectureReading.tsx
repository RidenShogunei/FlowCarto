import type { ArchitectureView, BusinessNote, Rule, RuleChange } from "../architecture";
import type { SourceRef } from "../model";
import { type EntryCheck, guardDelta, ruleCondition, ruleLabel } from "../ruleChanges";
import { Links, Source, type Send } from "./sourceControl";
import "./architectureReading.css";

const asRule = (ref: SourceRef, rule?: Rule) => (rule ? { ...ref, line: rule.line, endLine: rule.endLine } : ref);
function ruleCaption(row: RuleChange) {
  const a = row.before,
    b = row.after;
  if (a && b?.kind === "guard" && a.operator !== b.operator)
    return a.operator + " " + a.value + " → " + b.operator + " " + b.value;
  if (a && b)
    return (
      (b.kind === "guard" ? "阈值" : b.kind === "return" ? "返回值" : "默认值") + " " + a.value + " → " + b.value
    );
  return row.kind === "unchanged" ? "语法树未变" : row.kind === "added" ? "新增函数" : "逻辑待核对";
}

function ImpactPath({ item, revision, send }: { item: EntryCheck; revision: number; send: Send }) {
  return (
    <details data-assessment={item.status}>
      <summary>
        <b>{[item.title, ...item.aliases].join(" / ")}</b> ·{" "}
        {item.status === "bypassed" ? "此处不变" : item.status === "unknown" ? "待核对" : "可能受影响"} ·{" "}
        {item.reason}
      </summary>
      {item.hops.length ? (
        <div className="ah-trace">
          <div>
            <strong>{item.title}</strong>
            <span> → {item.hops.map((h) => h.name).join(" → ")}</span>
          </div>
          <ol>
            {item.hops.map((step, j) => (
              <li key={j}>
                <div className="ah-hop">
                  <code>{step.name}()</code>
                  {step.inputs.map((arg, i) => (
                    <span key={i}>{arg}</span>
                  ))}
                  {step.gates.map((gate, i) => (
                    <span key={"g" + i} className="ah-gate">
                      {gate}
                    </span>
                  ))}
                  {step.returned && <small>直接返回</small>}
                </div>
                <div className="ar-evidence">
                  <Source r={step.source} label="调用" send={send} revision={revision} />
                  <Source r={step.target} label="定义" send={send} revision={revision} />
                </div>
              </li>
            ))}
          </ol>
          {item.result && <p>{item.result}</p>}
          <details>
            <summary>核对分支与原始调用</summary>
            <Links links={item.links} send={send} revision={revision} openFirst />
          </details>
        </div>
      ) : (
        <p>该函数是入口，见上方源码。</p>
      )}
    </details>
  );
}

export function RulePanel({
  row,
  data,
  checks,
  send,
}: {
  row: RuleChange;
  data: ArchitectureView;
  checks: EntryCheck[];
  send: Send;
}) {
  const round = data.round!;
  const a = row.before,
    b = row.after;
  const relevant = checks.filter((item) => item.change === row);
  const timeline = data.history?.points.flatMap(({ id, delta }) => {
    if (!delta || delta.from < round.base || id > data.revision) return [];
    const matches = delta.procedures.filter((s) => s.name === row.name && s.source.file === row.source.file);
    return matches.length === 1 ? [{ ...matches[0], from: delta.from, id }] : [];
  });
  const inputs = round.inputs?.filter(
    (c) =>
      c.source.file === row.source.file &&
      c.source.line >= row.source.line &&
      c.source.endLine <= row.source.endLine,
  );
  const entries = relevant
    .filter((c) => c.status !== "unchanged")
    .sort((x, y) => Number(x.status === "bypassed") - Number(y.status === "bypassed"));
  const next =
    data.reading?.revision === data.revision &&
    data.reading.notes.find((n) => n.source.file === row.source.file && n.source.line === row.source.line);
  const previous = data.reading?.baseline?.find(
    (n) =>
      n.source.revision === round.base &&
      n.source.file === row.previous?.file &&
      n.source.line === row.previous?.line,
  );
  return (
    <section className="ar-change" data-kind={row.kind}>
      <div className="so-between">
        <strong>
          {row.kind === "rule" ? "源码确认 · " : ""}
          {ruleCaption(row)}
        </strong>
        <button
          type="button"
          className="text-button"
          onClick={() =>
            send({
              type: "diff",
              base: round.base,
              revision: data.revision,
              against: "round",
              file: row.source.file,
              line: b?.line ?? row.source.line,
            })
          }
        >
          查看逐行差异 ↗
        </button>
      </div>
      {a && b ? (
        <>
          <p>{guardDelta(a, b) ?? ruleCondition(b, row.source.file)}</p>
          <div className="ar-values">
            <span>{ruleLabel(a)}</span>
            <span aria-hidden="true">→</span>
            <strong>{ruleLabel(b)}</strong>
          </div>
        </>
      ) : (
        <p>
          {row.kind === "unchanged"
            ? "函数语法树一致，未发现可执行语句变化。"
            : row.kind === "added"
              ? "新增声明，" + (b ? ruleLabel(b) + "。" : "需核对调用条件。")
              : "无法从当前差异单独确认规则，请核对前后源码。"}
        </p>
      )}
      {timeline && timeline.length > 1 && (
        <details className="ar-before">
          <summary>这个函数的逐次变化 · {timeline.length} 步</summary>
          {timeline.map((step) => (
            <div className="ar-evidence" key={step.id}>
              <Source r={step.source} label={"R" + step.from + " → R" + step.id} send={send} revision={step.id} />
              <span>{step.text}</span>
            </div>
          ))}
        </details>
      )}
      {inputs?.map((item, i) => (
        <div key={i}>
          <strong>调用参数变更 · {item.label}</strong>
          <div className="ar-evidence">
            <Source r={item.previous} label={item.before} revision={round.base} send={send} /> →
            <Source r={item.source} label={item.after} revision={data.revision} send={send} />
          </div>
        </div>
      ))}
      {previous && row.kind !== "unchanged" && (
        <details className="ar-before">
          <summary>
            起点的模型解读 · R{round.base} · {previous.title}
            {next ? " → R" + data.revision + " · " + next.title : ""}
          </summary>
          <Note note={previous} send={send} />
          {next && <Note note={next} send={send} />}
        </details>
      )}
      <div className="ar-evidence">
        {row.previous && <Source r={asRule(row.previous, a)} label="修改前" revision={round.base} send={send} />}
        <Source r={asRule(row.source, b)} label="修改后" revision={data.revision} send={send} />
      </div>
      {!!entries.length && (
        <div className="ar-entries">
          <strong>按调用条件推断</strong>
          {entries.map((item, i) => (
            <ImpactPath key={i} item={item} send={send} revision={data.revision} />
          ))}
        </div>
      )}
      {!entries.length && row.kind !== "unchanged" && (
        <p className="so-muted">未找到可核对的入口路径，影响范围待确认。</p>
      )}
    </section>
  );
}

function Note({ note, send }: { note: BusinessNote; send: Send }) {
  return (
    <div className="ar-note">
      <div className="so-between">
        <strong>{note.title}</strong>
        <small>模型解读{note.origin === "draft" ? " · 草稿" : ""}</small>
      </div>
      {note.input && (
        <p>
          <b>输入</b> {note.input}
        </p>
      )}
      {note.detail && <p>{note.detail}</p>}
      {note.output && (
        <p>
          <b>输出</b> {note.output}
        </p>
      )}
      {note.evidence.map((ref, i) => (
        <Source key={i} r={ref} send={send} label="依据" revision={note.source.revision!} />
      ))}
    </div>
  );
}
