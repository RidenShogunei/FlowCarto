import type { RevisionGitIdentity, RevisionSummary } from "./model.ts";

export function shortCommit(commit?: string) {
  return commit?.slice(0, 7) ?? "";
}

export function gitIdentityLabel(identity: RevisionGitIdentity | undefined, options?: { withDirty?: boolean }) {
  if (!identity || identity.kind !== "git") return "非 Git 项目";
  const commit = shortCommit(identity.commit);
  const head = identity.detached ? commit || "分离 HEAD" : [identity.branch, commit].filter(Boolean).join(" · ");
  if (options?.withDirty === false || !identity.dirty) return head;
  return head + " · 有未提交改动";
}

export function revisionIdentityLabel(
  identity: RevisionGitIdentity | undefined,
  revisionId: number,
  capturedAt: number,
) {
  const stamp = new Date(capturedAt).toLocaleString();
  return `${gitIdentityLabel(identity)} · R${revisionId} · ${stamp}`;
}

export function revisionMenuLabel(revision: RevisionSummary, latestId: number | null) {
  const core = gitIdentityLabel(revision.git);
  const role = revision.id === latestId ? "最新源码" : "回看";
  const time = new Date(revision.createdAt).toLocaleTimeString();
  return `${role} · ${core} · R${revision.id} · ${time}`;
}

export function liveRevisionMenuLabel(revision: RevisionSummary | undefined, latestId: number | null) {
  if (revision) return revisionMenuLabel(revision, latestId);
  return latestId === null ? "最新源码" : `最新源码 · R${latestId}`;
}

export function workspaceHeadLabel(identity: RevisionGitIdentity | undefined) {
  if (!identity || identity.kind !== "git") return "当前工作区";
  return gitIdentityLabel(identity, { withDirty: true });
}

export function snapshotDiffLabel(
  identity: RevisionGitIdentity | undefined,
  revisionId: number,
  capturedAt: number,
) {
  return revisionIdentityLabel(identity, revisionId, capturedAt);
}
