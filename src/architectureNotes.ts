import type { ArchitectureView, BusinessNote } from "./architecture";
import type { ModelView, SourceRef } from "./model";
import { procedures } from "./architecturePaths.ts";

export const noteKey = (r: SourceRef) => JSON.stringify([r.file, r.line]);

/** Attach a business action only to the single declaration that owns its evidence.
 * Never derive a call edge from the order of model-generated steps. */
export function projectNotes(data: ArchitectureView, view: ModelView): BusinessNote[] {
  if (view.revision !== data.revision || data.pending || data.partial) return [];
  const draft = view.draft?.revision === data.revision ? view.draft.report : undefined;
  if (!view.report && !draft) return [];
  const files = new Map(data.files.map((file) => [file.file, procedures(file)]));
  const notes = new Map<string, BusinessNote>();
  function owner(ref: SourceRef) {
    if (
      (ref.revision !== undefined && ref.revision !== data.revision) ||
      !Number.isSafeInteger(ref.line) ||
      !Number.isSafeInteger(ref.endLine) ||
      ref.line < 1 ||
      ref.endLine < ref.line
    )
      return;
    const list = files
      .get(ref.file)
      ?.filter((p) => ref.line >= p.line && ref.endLine <= p.endLine)
      .sort((a, b) => a.endLine - a.line - (b.endLine - b.line));
    const fn = list?.[0];
    if (!fn || files.get(ref.file)?.filter((item) => item.line === fn.line).length !== 1) return;
    return { file: ref.file, line: fn.line, endLine: fn.endLine, revision: data.revision };
  }
  for (const report of [draft, view.report]) {
    if (!report) continue;
    for (const flow of report.flows) {
      if (flow.group && flow.group !== "product") continue;
      for (const step of flow.steps) {
        if (!step.title || !step.evidence.length) continue;
        const refs = step.evidence.map(owner);
        const source = refs[0];
        if (!source || refs.some((r) => !r || noteKey(r) !== noteKey(source)) || notes.has(noteKey(source)))
          continue;
        const entry = flow.verification && owner(flow.verification.entry);
        const isEntry = entry && noteKey(entry) === noteKey(source);
        notes.set(noteKey(source), {
          source,
          title: step.title,
          detail: step.detail,
          evidence: step.evidence,
          origin: report === draft ? "draft" : "report",
          input: isEntry ? flow.input : undefined,
          output:
            isEntry && flow.verification?.outcome && owner(flow.verification.outcome) ? flow.outcome : undefined,
        });
      }
    }
  }
  return [...notes.values()];
}
