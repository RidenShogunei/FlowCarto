import type { ArchitectureView } from "./architecture";
import type { Explanation, ModelReport, SourceRef } from "./model";
import type { Revision } from "./session";

type ExportRevision = Pick<Revision, "id" | "parent" | "createdAt" | "git">;

function line(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

function markdown(value: string) {
  return line(value)
    .replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!)
    .replace(/[\\`*_{}\[\]()!#|]/g, "\\$&");
}

function citation(ref: SourceRef, revision: number) {
  const range = ref.line === ref.endLine ? String(ref.line) : ref.line + "–" + ref.endLine;
  return markdown("R" + (ref.revision ?? revision) + " " + ref.file + " L" + range);
}

function cites(refs: readonly SourceRef[], revision: number) {
  return refs.map((ref) => citation(ref, revision)).join(" · ");
}

function claims(items: readonly Explanation[], revision: number) {
  return items.map(
    ({ title, detail, evidence }) =>
      "- **" +
      markdown(title) +
      "** · " +
      markdown(detail) +
      (evidence.length ? "（" + cites(evidence, revision) + "）" : ""),
  );
}

export function scenesMarkdown(revision: ExportRevision, report: ModelReport, draft: boolean) {
  const { git } = revision;
  const metadata = [
    "R" + revision.id,
    new Date(revision.createdAt).toISOString(),
    git?.branch && markdown(git.branch),
    git?.commit && markdown(git.commit),
    git?.dirty && "工作区有改动",
    draft && "草稿",
  ]
    .filter(Boolean)
    .join(" · ");
  const body = ["# 业务场景", metadata];
  if (report.scope) {
    const { files, projectFiles, include, exclude, extended } = report.scope;
    body.push("分析范围 " + files + " / " + projectFiles + " 个文件");
    for (const [label, paths] of [
      ["包含", include],
      ["排除", exclude],
      ["本次授权", extended],
    ] as const) {
      if (paths.length) body.push(label + " · " + paths.map(markdown).join("、"));
    }
  }
  const brief = report.overview;
  if (brief) {
    body.push(
      "## " + markdown(brief.name ?? "项目总览") + " · " + markdown(brief.kind),
      "**使用者** · " + markdown(brief.audience),
      markdown(brief.purpose),
      "依据 · " + cites(brief.evidence, revision.id),
      "### 主要入口",
      ...brief.entries.map(
        (item) =>
          "- " +
          markdown(item.title) +
          " · " +
          citation(item.source, revision.id) +
          " · " +
          (item.scene ? "已核对" : "待核对"),
      ),
    );
  }
  const groups = {
    core: "核心流程",
    support: "辅助功能",
    example: "演示与样例",
    test: "测试",
    development: "开发工具",
  };
  for (const flow of report.flows) {
    body.push("## " + (flow.category ? groups[flow.category] + " · " : "") + markdown(flow.title));
    for (const [label, value] of [
      ["触发", flow.trigger],
      ["输入", flow.input],
      ["结果", flow.outcome],
    ] as const) {
      if (value) body.push("**" + label + "** · " + markdown(value));
    }
    if (flow.purpose)
      body.push(markdown(flow.purpose.reason) + "（" + cites(flow.purpose.evidence, revision.id) + "）");
    if (flow.verification?.entry) body.push("**入口** · " + citation(flow.verification.entry, revision.id));
    if (flow.verification?.outcome)
      body.push("**结果证据** · " + citation(flow.verification.outcome, revision.id));
    body.push(...claims(flow.steps, revision.id));
    if (flow.transitions?.length) body.push("### 分支与衔接", ...claims(flow.transitions, revision.id));
  }
  if (report.sceneLinks?.length) body.push("## 场景关系", ...claims(report.sceneLinks, revision.id));
  if (report.modules.length) body.push("## 模块", ...claims(report.modules, revision.id));
  return body.join("\n\n") + "\n";
}

function mermaidLabel(value: string) {
  return line(value).replace(/["#&<>;|\[\]`\\]/g, (character) => "#" + character.charCodeAt(0) + ";");
}

export function architectureMermaid(revision: ExportRevision, architecture: ArchitectureView) {
  const nodes = new Map(architecture.files.map(({ file }, index) => [file, "f" + (index + 1)]));
  const output = [
    "flowchart LR",
    "  %% " + line(["R" + revision.id, revision.git?.branch, revision.git?.commit].filter(Boolean).join(" ")),
  ];
  for (const [file, id] of nodes) output.push("  " + id + '["' + mermaidLabel(file) + '"]');
  for (const link of architecture.links) {
    const from = nodes.get(link.source.file),
      to = link.target && nodes.get(link.target.file);
    if (!from || !to || link.unresolved) continue;
    const label = [link.kind, link.label, link.pending && "待核对"].filter(Boolean).join(" · ");
    output.push(
      "  %% " + line(link.source.file) + " L" + link.source.line + " @ R" + (link.source.revision ?? revision.id),
    );
    output.push("  " + from + ' -->|"' + mermaidLabel(label) + '"| ' + to);
  }
  return output.join("\n") + "\n";
}

export function evidenceJson(
  revision: ExportRevision,
  architecture: ArchitectureView,
  report?: ModelReport,
  draft = false,
) {
  const { files, links, entries, documents, changes, relationChanges, pending, partial } = architecture;
  const { id, parent, createdAt, git } = revision;
  return (
    JSON.stringify(
      {
        schemaVersion: 1,
        revision: { id, parent, createdAt, git },
        architecture: { files, links, entries, documents, changes, relationChanges, pending, partial },
        business: report && { draft, report },
      },
      null,
      2,
    ) + "\n"
  );
}
