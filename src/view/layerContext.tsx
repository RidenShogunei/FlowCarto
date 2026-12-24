import type { LogicLayer } from "../projectLogic";
import { Icon } from "./instruments";

export type Housing = { layer: LogicLayer; index: number; path: string };
export const portId = (path: string) => "part-" + path.replaceAll("/", "-");

export function LayerContext({ shell, select }: { shell: Housing; select: (index?: number) => void }) {
  const { layer, index, path } = shell;
  const direct = layer.edges.filter((e) => !e.resume && e.integration !== "branch");
  const before = [...new Set(direct.filter((e) => e.to === index && e.from !== index).map((e) => e.from))];
  const after = [...new Set(direct.filter((e) => e.from === index && e.to !== index).map((e) => e.to))];
  const local = layer.nodes[index].addition === "local";
  const adjacent = !layer.architecture && before.length + after.length === 0;
  const item = (i: number, label: string) =>
    i == null || !layer.nodes[i] ? (
      <span />
    ) : (
      <button
        type="button"
        style={{ viewTransitionName: portId(path + "/" + i) }}
        title={layer.nodes[i].title}
        onClick={() => select(i)}
      >
        <small>{!local && layer.nodes[index].addition ? "关联" : label}</small>
        <span>{layer.nodes[i].title}</span>
      </button>
    );
  const group = (ids: number[], label: string) =>
    ids.length ? (
      <div className="pl-module-peers">
        {ids.map((i) => (
          <div key={i}>{item(i, label)}</div>
        ))}
      </div>
    ) : (
      <span />
    );
  function peer(ids: number[], label: string, fallback: number) {
    if (adjacent) return item(fallback, "同层");
    if (ids.length <= 1) return item(ids[0], label);
    return (
      <label className="pl-choices">
        <small>
          {label} · {ids.length}
        </small>
        <select
          value=""
          aria-label={"切换" + label + "节点"}
          onChange={(e) => {
            if (e.target.value) select(Number(e.target.value));
          }}
        >
          <option value="" disabled>
            {layer.nodes[ids[0]].title} 等
          </option>
          {ids.map((i) => (
            <option key={i} value={i}>
              {layer.nodes[i].title}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const title = layer.nodes[index].title;
  return (
    <div className="pl-context" role="group" aria-label="上层关系">
      {local ? group(before, "调用方") : peer(before, "上游", index - 1)}
      <button
        type="button"
        className="pl-shell-title"
        onClick={() => select()}
        title={"返回上一级 · " + title + "（Esc）"}
      >
        <small>上层节点</small>
        <b>{title}</b>
        <Icon name="return" size={15} />
      </button>
      {local ? group(after, "调用目标") : peer(after, "下游", index + 1)}
    </div>
  );
}
