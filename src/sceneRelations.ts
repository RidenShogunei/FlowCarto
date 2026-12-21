import type { SceneHop, SceneRelation, SceneRelationKind, SourceRef } from "./model";
import type { Revision } from "./session";

export const sceneRelationLabels: Record<SceneRelationKind, string> = {
  call: "直接调用",
  indirect: "间接调用",
  event: "事件交接",
  data: "数据交接",
  shared: "共享依赖",
};

function cites(refs: readonly SourceRef[], point: SourceRef) {
  return refs.some((ref) => ref.file === point.file && ref.line <= point.line && point.line <= ref.endLine);
}

interface RelationClaim {
  kind?: SceneRelationKind;
  hops: SceneHop[];
  resource?: string;
  evidence: SourceRef[];
}

export function checkSceneRelation(
  revision: Revision,
  claim: RelationClaim,
  from: SourceRef[],
  to: SourceRef[],
  available: (file: string) => boolean,
): SceneRelation {
  const { kind, evidence } = claim;
  const pending = (reason: string): SceneRelation => ({ status: "pending", kind, reason });
  if (!kind) return pending("还需要确认关系类型及连接两端的源码。");
  const python = revision.indexes?.python;
  const project = revision.analysis?.project ?? python?.project;
  const current = (ref: SourceRef) => ({ ...ref, revision: revision.id });
  if (kind === "data") {
    const access = (project?.data ?? []).filter(
      (item) => available(item.source.file) && cites(evidence, item.source),
    );
    const pairs = access
      .filter((item) => item.operation !== "select" && cites(from, item.source))
      .flatMap((producer) =>
        access
          .filter(
            (consumer) =>
              consumer.operation === "select" &&
              cites(to, consumer.source) &&
              consumer.table.id === producer.table.id &&
              (!claim.resource || [producer.table.id, producer.table.name].includes(claim.resource)),
          )
          .map((consumer) => ({ producer, consumer })),
      );
    const pair = pairs[0];
    if (!pair || new Set(pairs.map((item) => item.producer.table.id)).size !== 1) {
      return pending("需要核对同一数据的写入方、读取方和对应的数据对象。");
    }
    const { producer, consumer } = pair;
    return {
      status: "verified",
      kind,
      name: producer.table.name,
      producer: current(producer.source),
      consumer: current(consumer.source),
      definition: available(producer.table.source.file) ? current(producer.table.source) : undefined,
    };
  }

  const indexes = Object.values(revision.indexes ?? {}).filter((index) => index !== undefined && !index.failed);
  const symbols = indexes.flatMap((index) =>
    index.structure.files.flatMap((file) => file.symbols.filter((symbol) => symbol.kind === "function")),
  );
  const calls = indexes.flatMap((index) =>
    index.structure.links.flatMap((link) => {
      if (!link.target || link.pending || link.unresolved || !["call", "render", "http"].includes(link.kind))
        return [];
      return [{ source: link.source, target: link.target, label: link.label }];
    }),
  );
  const nodes = new Map(project?.nodes.map((node) => [node.id, node.source]));
  const events =
    project?.edges.flatMap((edge) => {
      const target = nodes.get(edge.to);
      return target && ["dispatch", "binding", "invoke", "transition"].includes(edge.kind)
        ? [{ source: edge.source, target, label: edge.label }]
        : [];
    }) ?? [];
  const index = kind === "event" ? events : calls;
  const checked = claim.hops.map(({ source, target }) =>
    index.find(
      (hop) =>
        cites([source], hop.source) &&
        cites([target], hop.target) &&
        available(hop.source.file) &&
        available(hop.target.file),
    ),
  );
  if (!checked.every((hop) => hop !== undefined)) return pending("未在当前源码索引中找到这些位置之间的实际连接。");
  const hops = checked.map(({ source, target, label }) => ({
    source: current(source),
    target: current(target),
    label,
  }));
  const [first, second] = hops;
  if (kind === "shared") {
    if (
      hops.length !== 2 ||
      !cites(from, first.source) ||
      !cites(to, second.source) ||
      first.target.file !== second.target.file ||
      first.target.line !== second.target.line
    ) {
      return pending("需要两个场景各自调用同一函数的源码依据。");
    }
    const name =
      symbols.find(
        (symbol) => symbol.source.file === first.target.file && symbol.source.line === first.target.line,
      )?.name ?? first.target.file.split("/").at(-1)!;
    return { status: "verified", kind, name, hops: [first, second] };
  }
  const last = hops.at(-1);
  if (!first || !last || !cites(from, first.source) || !cites(to, last.target)) {
    return pending("调用点和接收点需要分别落在两个场景的源码中。");
  }
  if (kind === "indirect") {
    const owner = (ref: SourceRef) =>
      symbols
        .filter((symbol) => cites([symbol.source], ref))
        .sort((a, b) => a.source.endLine - a.source.line - (b.source.endLine - b.source.line))[0]?.source;
    const connected = hops.slice(1).every((hop, i) => {
      const receiver = owner(hops[i].target),
        caller = owner(hop.source);
      return receiver && caller && receiver.file === caller.file && receiver.line === caller.line;
    });
    if (hops.length < 2 || !connected) return pending("间接调用还缺连续的中间函数调用点。");
  } else if (hops.length !== 1) return pending("需要一个能够从发送方到达接收方的源码连接。");
  return { status: "verified", kind, hops };
}
