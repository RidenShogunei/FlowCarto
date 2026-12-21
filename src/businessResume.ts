import type { BusinessLayer, BusinessNode } from "./businessModel";
import type { ProjectLogicLink, SourceRef } from "./model";
import { restrictedLine } from "./restrictedLine.ts";
import type { Revision } from "./session";

type Snapshot = Pick<Revision, "id" | "files">;

export function awaitsInput(node: BusinessNode) {
  const text = node.title + " " + node.detail;
  return (
    node.role === "outcome" &&
    /(?:等待|要求|请求|提示|请|需).{0,8}(?:补充|澄清|确认|修正|补全|补齐|补交|更正|填写|选择|输入|授权)|(?:用户|客户).{0,10}(?:补充|确认|修正|补全|补交).{0,6}(?:继续|恢复)/.test(
      text,
    ) &&
    !/(?:不支持继续|无法继续|重新发起新|不保留|已取消|已终止)/.test(text)
  );
}

// Backward reachability on the ordinary graph only. The return itself
// must never make its destination reachable or connect two unrelated flows.
function ancestors(from: string, links: ProjectLogicLink[]) {
  const visited = new Set([from]);
  for (const id of visited) {
    for (const link of links) if (!link.resume && link.to === id) visited.add(link.from);
  }
  return visited;
}

export function validatedContinuations(layer: BusinessLayer) {
  const nodes = new Map(layer.nodes.map((node) => [node.id, node]));
  const normal = layer.links.filter(
    (edge) => !edge.resume && !(nodes.get(edge.from)?.role === "outcome" && nodes.get(edge.to)?.role === "entry"),
  );
  const seen = new Set<string>();
  for (const edge of layer.links) {
    if (!edge.resume) continue;
    const source = nodes.get(edge.from),
      target = nodes.get(edge.to);
    if (
      !source ||
      !awaitsInput(source) ||
      target?.role !== "entry" ||
      !ancestors(edge.from, normal).has(edge.to) ||
      /自动重试|定时重试|重新发起新|自动循环/.test(edge.title + edge.detail)
    )
      continue;
    const key = edge.from + "/" + edge.to;
    if (seen.has(key)) continue;
    seen.add(key);
    normal.push(edge);
  }
  return normal;
}

// Old reports sometimes already describe the next turn but have no typed
// edge. Never infer it from a dangling outcome, a filename or card order.
// Only inspect files cited on this route in the original source revision.
function recover(layer: BusinessLayer, snapshot: Snapshot) {
  const result: ProjectLogicLink[] = [];
  const rows = new Map<string, string[]>();
  function code(file: string) {
    if (!rows.has(file)) {
      const text = Object.hasOwn(snapshot.files, file) ? snapshot.files[file] : "";
      rows.set(
        file,
        text
          .split(/\r?\n/)
          .map((line) => (restrictedLine(line) || /^\s*(?:#|\/\/|\/\*|\*)/.test(line) ? "" : line)),
      );
    }
    return rows.get(file)!;
  }
  const ref = (file: string, i: number): SourceRef => ({
    file,
    line: i + 1,
    endLine: i + 1,
    revision: snapshot.id,
  });
  function session(entry: BusinessNode) {
    for (const e of entry.evidence) {
      const lines = code(e.file);
      const start = Math.max(0, e.line - 9),
        end = Math.min(lines.length, e.line + 18);
      for (let i = start; i < end; i++) {
        const read = lines[i].match(
          /\b(?:query|load|get|read|open|restore)\w*\(\s*(\w*(?:session|conversation|thread)\w*)\b/i,
        );
        if (!read) continue;
        for (let j = i + 1; j < end; j++) {
          const write = lines[j].match(/\b(?:save|set|store|put|persist|update|write)\w*\(\s*(\w+)\b/i);
          if (write?.[1] === read[1]) return [ref(e.file, i), ref(e.file, j)];
        }
      }
    }
  }
  function continuation(files: Set<string>) {
    for (const file of files) {
      const lines = code(file);
      // Follow the saved field into a variable, then the combined input
      // back into that same field. Ignore unrelated drafts in this file.
      const reads = new Map<string, { field: string; line: number }>();
      for (const [i, line] of lines.entries()) {
        const read = line.match(/\b(\w+)\s*=\s*\w+\.(pending\w*|draft\w*)\b/i);
        if (read) reads.set(read[1], { field: read[2], line: i });
        const merge = line.match(
          /\b(\w+)\s*=\s*(\w+)\.(question|input|message|query|text)\b.*(?:\+|concat\().*\b(?:question|input|message|query|reply|text)\b/i,
        );
        if (!merge) continue;
        const source = reads.get(merge[2]);
        if (!source) continue;
        const save = lines.findIndex((s, j) => {
          const write = s.match(/\b(pending\w*|draft\w*)["']?\s*[:=]\s*(?:new\s+)?\w+\s*\(/i);
          if (write?.[1] !== source.field) return false;
          const field = (s + " " + (lines[j + 1] ?? "")).match(
            /\b(question|input|message|query|text)\s*[:=]\s*(\w+)\b/i,
          );
          return field?.[1] === merge[3] && field[2] === merge[1];
        });
        if (save >= 0) return [ref(file, i), ref(file, save), ref(file, source.line)];
      }
    }
  }
  for (const node of layer.nodes) {
    if (
      !awaitsInput(node) ||
      !/补充|澄清/.test(node.title) ||
      !/(?:补充|澄清).{0,8}(?:继续|恢复)/.test(node.detail) ||
      layer.links.some((e) => e.from === node.id)
    )
      continue;
    const route = ancestors(node.id, layer.links);
    const upstream = layer.nodes.filter((n) => route.has(n.id));
    const inputs = upstream.filter((n) => n.role === "entry" && /会话|对话|追问/.test(n.title + n.detail));
    if (inputs.length !== 1 || upstream.some((n) => n.evidence.some((e) => e.revision !== snapshot.id))) continue;
    const entry = inputs[0],
      state = session(entry);
    if (!state) continue;
    const proof = continuation(new Set(upstream.flatMap((n) => n.evidence.map((e) => e.file))));
    if (!proof) continue;
    result.push({
      id: "resume-" + node.id,
      from: node.id,
      to: entry.id,
      resume: true,
      title: "同一会话补充后继续",
      detail: "用户在同一会话补充信息后，系统读取待处理的问题，合并新输入并重新校验。等待期间不会自动重试。",
      evidence: [...proof, ...state],
    });
  }
  return result;
}

const recovered = new WeakMap<BusinessLayer, { files: Snapshot["files"]; links: ProjectLogicLink[] }>();
export function overviewLinks(layer: BusinessLayer, snapshot?: Snapshot) {
  if (!snapshot) return layer.links;
  const cached = recovered.get(layer);
  if (cached?.files === snapshot.files) return cached.links;
  const links = [...layer.links, ...recover(layer, snapshot)];
  recovered.set(layer, { files: snapshot.files, links });
  return links;
}
