import { posix as path } from "node:path";
import type { HttpRewrite, StructureLink } from "./architecture";
import type { ProjectGraph, SourceRef } from "./model";
import type { Files } from "./session";

const loopback = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function localServers(documents: Files) {
  const servers: { file: string; port: string; source: SourceRef }[] = [];
  for (const [file, text] of Object.entries(documents)) {
    if (!/(^|\/)readme(?:\.(md|rst|txt))?$/i.test(file)) continue;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const command = line.match(/\buvicorn\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*):[A-Za-z_]\w*\b(.*)/);
      if (!command) continue;
      const port = command[2].match(/(?:^|\s)--port(?:=|\s+)(\d+)(?=\s|$)/)?.[1];
      const host = command[2].match(/(?:^|\s)--host(?:=|\s+)([\w.:\[\]-]+)/)?.[1];
      if (!port || (host && !loopback.has(host) && host !== "0.0.0.0" && host !== "::")) continue;
      const appDir = command[2].match(/(?:^|\s)--app-dir(?:=|\s+)([\w./-]+)(?=\s|$)/)?.[1] ?? ".";
      const module = command[1].replaceAll(".", "/");
      servers.push({
        file: path.join(path.dirname(file), appDir, module + ".py"),
        port,
        source: { file, line: index + 1, endLine: index + 1 },
      });
    }
  }
  return servers;
}

export function httpArchitecture(rewrites: HttpRewrite[], documents: Files, graph: ProjectGraph): StructureLink[] {
  if (!rewrites.length || !graph.routes.length) return [];
  const servers = localServers(documents);
  const routes = graph.nodes.filter((node) => node.kind === "route");
  const links: StructureLink[] = [];
  for (const rule of rewrites) {
    let destination: URL;
    try {
      destination = new URL(rule.destination);
    } catch {
      continue;
    }
    if (
      !["http:", "https:"].includes(destination.protocol) ||
      !loopback.has(destination.hostname) ||
      !destination.port ||
      destination.username ||
      destination.password ||
      destination.search ||
      destination.hash
    )
      continue;
    const candidates = servers.filter((server) => server.port === destination.port);
    if (!candidates.length || new Set(candidates.map((server) => server.file)).size !== 1) continue;
    const server = candidates[0];
    const wildcard = destination.pathname.match(/^(\/[^:*{}]*?)\/:[A-Za-z_]\w*\*$/);
    if (!wildcard && /[:*{}]/.test(destination.pathname)) continue;
    const target = routes.filter((route) => {
      if (route.source.file !== server.file) return false;
      const routePath = route.title.slice(route.title.indexOf(" ") + 1);
      return wildcard
        ? routePath === wildcard[1] || routePath.startsWith(wildcard[1] + "/")
        : routePath === destination.pathname;
    });
    if (!target.length) continue;
    const first = target[0];
    links.push({
      source: rule.evidence,
      target: first.source,
      kind: "http",
      label: rule.source + " → " + rule.destination,
      details: ["按启动说明匹配到 " + server.file, "匹配 " + target.length + " 个已识别接口，如 " + first.title],
      proofs: [{ label: "后端启动说明", ref: server.source }],
    });
  }
  return links;
}
