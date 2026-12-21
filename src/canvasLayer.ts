import type { CanvasCall, CanvasFile, CanvasSnapshot } from "./canvasProtocol";
import type { LogicLayer, LogicWire } from "./projectLogic";

export function canvasLayer(snapshot: CanvasSnapshot, folder: string, query: string, page: number) {
  const groups = new Map<string, CanvasFile[]>(),
    match = query.trim().toLowerCase();
  const bucket = (file: string) => {
    if (match) return file;
    if (!file.startsWith(folder)) return;
    const slash = file.indexOf("/", folder.length);
    return slash < 0 ? file : file.slice(0, slash + 1);
  };
  for (const file of snapshot.files) {
    const id = bucket(file.path);
    if (
      !id ||
      (match &&
        !file.path.toLowerCase().includes(match) &&
        !file.symbols.some((s) => s.name.toLowerCase().includes(match)))
    )
      continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(file);
  }
  const perPage = 32;
  const pages = Math.max(1, Math.ceil(groups.size / perPage));
  const start = perPage * Math.min(page, pages - 1);
  const rows = [...groups].slice(start, start + perPage);
  const positions = new Map(rows.map(([id], i) => [id, i]));
  const marks = new Map<string, string>();
  const layer: LogicLayer = {
    business: true,
    title: folder || snapshot.project,
    edges: [],
    nodes: rows.map(([id, items]) => {
      const directory = id.endsWith("/"),
        first = items[0];
      const count = items.filter((f) => f.change).length;
      if (count) marks.set(id, directory ? count + " 处变化" : first.change!);
      const title = match ? id : id.slice(folder.length).replace(/\/$/, "");
      const label = directory
        ? items.length + " 个文件 · " + items.filter((f) => f.entry).length + " 个入口"
        : first.symbols
            .slice(0, 4)
            .map((s) => s.name)
            .join(" · ") || (first.change === "删除" ? "查看删除前源码" : "查看源码");
      return {
        id,
        title,
        role: "",
        input: "",
        output: "",
        rule: label,
        evidence: [],
        terminal: !directory,
        projectRole: !directory && first.entry ? "entry" : undefined,
        addition: directory ? "local" : "step",
        part: directory ? "module" : "file",
        icon: directory ? "box" : "file",
      };
    }),
  };
  const related = new Map<string, CanvasCall[]>();
  for (const call of snapshot.calls) {
    const from = positions.get(bucket(call.source.file) ?? ""),
      to = positions.get(bucket(call.target.file) ?? "");
    if (from === undefined || to === undefined || from === to) continue;
    const key = from + ":" + to;
    if (!related.has(key)) related.set(key, []);
    related.get(key)!.push(call);
  }
  const evidence = new Map<LogicWire, CanvasCall[]>();
  for (const [key, calls] of related) {
    const [from, to] = key.split(":").map(Number);
    const edge: LogicWire = {
      from,
      to,
      kind: "call",
      label: calls.length === 1 ? calls[0].label : calls.length + " 处调用",
      when: "",
      evidence: [calls[0].source, calls[0].target],
    };
    layer.edges.push(edge);
    evidence.set(edge, calls);
  }
  return { layer, marks, evidence, pages, total: groups.size };
}
