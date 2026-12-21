import type { EditorSection, ViewState } from "./model";

/** Send only what the navigation view needs. No second graph, reports or source ranges. */
export function sidebarSummary(state: ViewState, section: EditorSection) {
  const live = state.pinned === null;
  const revision = state.activeRevision;
  const git = state.revisions.find((r) => r.id === revision)?.git;
  const model = state.modelView;
  const round = live ? state.architecture?.round : undefined;
  return {
    title: state.title,
    section,
    live,
    revision,
    branch: git?.kind === "git" ? git.branch || git.commit?.slice(0, 7) : undefined,
    businessStatus:
      model?.scopeRequests?.files.length || model?.focusConsent
        ? "待确认"
        : model?.running != null
          ? "分析中"
          : model?.automatic?.pending
            ? "等待自动分析"
            : undefined,
    round: round && {
      base: round.base,
      startedAt: round.startedAt,
      pending: round.pending,
      changes: round.changes.map(({ file, kind }) => ({ file, kind })),
    },
  };
}
export type SidebarSummary = ReturnType<typeof sidebarSummary>;
