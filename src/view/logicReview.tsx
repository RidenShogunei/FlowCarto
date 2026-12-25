import { useState, type ReactNode } from "react";
import { isUnread } from "./mapData";
import type { BusinessChange } from "../businessChanges";
import type { Review } from "./useReview";
import type { LogicChange } from "./logicChanges";
import "./logicReview.css";

type Props = {
  groups: LogicChange[];
  review: Review;
  evidence: (item: BusinessChange) => ReactNode;
};

const page = 12;
export function LogicReview({ groups, review, evidence }: Props) {
  const [limit, show] = useState(page);
  return (
    <div className="logic-review">
      {groups.slice(0, limit).map((group) => (
        <ReviewEntry key={group.key} group={group} review={review} evidence={evidence} />
      ))}
      {groups.length > limit && (
        <button className="lr-more" onClick={() => show(limit + page)}>
          继续查看 · 还有 {groups.length - limit} 项 ↓
        </button>
      )}
    </div>
  );
}

function ReviewEntry({ group, review, evidence }: Omit<Props, "groups"> & { group: LogicChange }) {
  const [more, expand] = useState(false);
  const [limit, reveal] = useState(0);
  const { kind, title, points, items } = group;
  const unread = items.some((c) => isUnread(review, c));
  const todo = items.some((c) => review.status(c) === "todo");
  const again = items.some((c) => review.status(c) === "again");
  return (
    <article className="lr-entry">
      <div className="lr-heading">
        <span data-kind={kind}>{kind}</span>
        <strong>{title}</strong>
        {todo && <small>有待办</small>}
        {again && <small>再次修改</small>}
      </div>
      {points.slice(0, more ? undefined : 2).map((point) => (
        <p key={point}>{point}</p>
      ))}
      {points.length > 2 && (
        <button onClick={() => expand(!more)} aria-expanded={more}>
          {more ? "收起要点" : "还有 " + (points.length - 2) + " 条说明 ↓"}
        </button>
      )}
      <div className="lr-actions">
        <button onClick={() => reveal(limit ? 0 : page)} aria-expanded={!!limit}>
          {limit
            ? "收起证据"
            : "源码证据 · " + new Set(items.map((c) => c.file)).size + " 个文件 · " + items.length + " 处"}
        </button>
        {unread ? <button onClick={() => review.markAll(items)}>整项标为已读</button> : <small>✓ 已读</small>}
      </div>
      {!!limit && (
        <div className="lr-evidence">
          {items.slice(0, limit).map((c) => (
            <div key={c.key}>{evidence(c)}</div>
          ))}
          {limit < items.length && (
            <button onClick={() => reveal(limit + page)}>更多证据 · 剩余 {items.length - limit} 处 ↓</button>
          )}
        </div>
      )}
    </article>
  );
}
