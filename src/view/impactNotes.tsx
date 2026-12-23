import type { BusinessChange } from "../businessChanges";

export function ImpactNotes({ item, showCalls = true }: { item: BusinessChange; showCalls?: boolean }) {
  const notes = item.explanation?.judgments;
  const ref = item.after ?? item.before;
  const calls = showCalls ? item.connections : undefined;
  if ((!notes?.length && !calls?.length) || !ref) return null;
  return (
    <div className="rb-judgments">
      {calls?.map((call, i) => (
        <p key={i}>
          <b>{call.action === "added" ? "新增调用" : "移除调用"}</b>　{call.caller} → {call.callee}
          <small>
            {call.action === "added" ? "改后" : "改前"} L{call.site.line}
            {call.rule && " · " + call.rule.title}
          </small>
        </p>
      ))}
      {notes?.map((j) => {
        const local = item.possible.find((t) => t.id === j.id && t.outcome);
        if (local && j.status === "excluded") return null;
        return (
          <p key={j.id}>
            <b>
              {j.status === "step" ? "AI 定位" : j.status === "conditional" ? "条件影响" : "AI 判断不受影响"} ·{" "}
              {j.title}
            </b>
            {"　"}
            {j.when && j.when + " · "}
            {j.reason}
            <small>
              {item.after ? "改后" : "改前"} L{ref.line + j.line - 1} · {j.basis}
            </small>
          </p>
        );
      })}
    </div>
  );
}
