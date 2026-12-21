import type { StructureLink } from "../architecture";
import type { SourceRef, ViewMessage } from "../model";

export type Send = (message: ViewMessage) => void;

export function Source({
  label,
  r,
  revision,
  send,
}: {
  label: string;
  r: SourceRef;
  revision: number;
  send: Send;
}) {
  const evidence = r.revision ?? revision;
  return (
    <button
      type="button"
      className="jr-source"
      title={r.file}
      onClick={() => send({ type: "source", revision: evidence, ref: r, selectRange: true })}
    >
      <span>{label}</span>
      <code>
        {r.file}:{r.line} · R{evidence}
      </code>
    </button>
  );
}

const labels = {
  import: "导入",
  type: "类型依赖",
  export: "重新导出",
  call: "调用",
  construct: "实例化",
  render: "界面组合",
  http: "HTTP 转发",
};
const linkOrigin = {
  import: "导入位置",
  type: "类型依赖位置",
  export: "导出位置",
  call: "调用位置",
  construct: "实例化位置",
  render: "组合位置",
  http: "转发配置",
};

const basename = (file: string) => file.split("/").at(-1) ?? file;

function LinkDetails({
  link,
  revision,
  send,
  open,
}: {
  link: StructureLink;
  revision: number;
  send: Send;
  open?: boolean;
}) {
  return (
    <details className="arch-link" open={open}>
      <summary>
        <span>
          {labels[link.kind]}
          {link.pending && " · 待核对 R" + (link.source.revision ?? revision)}
        </span>
        <strong>{link.label}</strong>
        <code>
          {basename(link.source.file)}
          {link.target ? " → " + basename(link.target.file) : ""}
        </code>
      </summary>
      {!!link.conditions?.length && (
        <div className="arch-link-conditions">
          <strong>条件</strong>
          <ul>
            {link.conditions.map((value, i) => (
              <li key={i}>
                <code>{value}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!!link.details?.length && (
        <ul>
          {link.details.slice(0, 6).map((value, i) => (
            <li key={i}>
              <code>{value}</code>
            </li>
          ))}
        </ul>
      )}
      {link.details && link.details.length > 6 && (
        <details className="arch-link-more">
          <summary>其余 {link.details.length - 6} 项交接</summary>
          <ul>
            {link.details.slice(6).map((value, i) => (
              <li key={i}>
                <code>{value}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      <Source label={linkOrigin[link.kind]} r={link.source} revision={revision} send={send} />
      {link.proofs?.map((proof, i) => (
        <Source key={i} label={proof.label} r={proof.ref} revision={revision} send={send} />
      ))}
      {link.target && (
        <Source
          label={link.kind === "http" ? "示例接口源码" : "目标源码"}
          r={link.target}
          revision={revision}
          send={send}
        />
      )}
    </details>
  );
}

export function Links({
  links,
  revision,
  send,
  openFirst,
}: {
  links: StructureLink[];
  revision: number;
  send: Send;
  openFirst?: boolean;
}) {
  return (
    <div className="arch-links">
      {links.map((link, i) => (
        <LinkDetails
          key={link.source.file + ":" + link.source.line + ":" + i}
          link={link}
          revision={revision}
          send={send}
          open={(i === 0 && openFirst) || undefined}
        />
      ))}
    </div>
  );
}
