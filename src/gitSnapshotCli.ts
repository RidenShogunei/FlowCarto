import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ChangedFile } from "./model.ts";
import type { RevisionGitIdentity } from "./model.ts";
import { gitEnvironment, projectPathExcluded, validProjectPath } from "./projectSnapshot.ts";
import type { Files } from "./session.ts";

const run = promisify(execFile);

export function sameGitIdentity(a?: RevisionGitIdentity, b?: RevisionGitIdentity) {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    a.kind === b.kind &&
    a.dirty === b.dirty &&
    !!a.detached === !!b.detached &&
    a.branch === b.branch &&
    a.commit === b.commit
  );
}

export function parsePorcelainV2Identity(stdout: string): RevisionGitIdentity {
  let commit: string | undefined;
  let head: string | undefined;
  let dirty = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      if (oid && !oid.startsWith("(")) commit = oid;
      continue;
    }
    if (line.startsWith("# branch.head ")) {
      head = line.slice("# branch.head ".length).trim();
      continue;
    }
    if (!line || line.startsWith("#")) continue;
    dirty = true;
  }
  if (!head && !commit) return { kind: "none", dirty: false };
  const detached = !head || head === "(detached)";
  const branch = detached || head === "(unborn)" ? undefined : head;
  return { kind: "git", branch, commit, detached, dirty };
}

export async function captureGitIdentityFromCli(root: string): Promise<RevisionGitIdentity> {
  const env = { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0" };
  try {
    const { stdout } = await run("git", ["status", "--porcelain=v2", "-b"], {
      cwd: root,
      env,
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 1024 * 1024,
    });
    return parsePorcelainV2Identity(stdout);
  } catch (error) {
    const message = String((error as { stderr?: string }).stderr ?? (error as Error).message ?? "");
    if (/not a git repository|ENOENT|cannot change to/i.test(message)) return { kind: "none", dirty: false };
    return { kind: "none", dirty: false };
  }
}

export async function resolveGitBlobPath(workspaceRoot: string, workspaceRelativeFile: string) {
  if (!validProjectPath(workspaceRelativeFile) || projectPathExcluded(workspaceRelativeFile)) return undefined;
  const env = gitEnvironment();
  const { stdout } = await run("git", ["rev-parse", "--show-toplevel", "--show-prefix"], {
    cwd: workspaceRoot,
    env,
    windowsHide: true,
    timeout: 4000,
  });
  const [gitRoot, prefix = ""] = stdout.split(/\r?\n/);
  if (!gitRoot) return undefined;
  const repoPath = prefix + workspaceRelativeFile;
  if (!validProjectPath(repoPath) || projectPathExcluded(repoPath)) return undefined;
  return { gitRoot, repoPath };
}

export async function readGitBlobAtCommit(gitRoot: string, commit: string, repoPath: string) {
  const options = {
    cwd: gitRoot,
    env: gitEnvironment(),
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  };
  const entry = await run("git", ["--literal-pathspecs", "ls-tree", "-z", commit, "--", repoPath], options);
  if (!entry.stdout) return "";
  if (!/^100[0-7]{3} blob /.test(entry.stdout)) throw new Error("该路径不是可对比的文件。");
  const { stdout } = await run("git", ["show", `${commit}:${repoPath}`], options);
  return stdout;
}

export function validatedSnapshotDiffPath(
  snapshot: { files: Files; changes: readonly ChangedFile[] },
  file: string,
) {
  if (!validProjectPath(file) || projectPathExcluded(file)) return false;
  return Object.hasOwn(snapshot.files, file) || snapshot.changes.some((change) => change.file === file);
}
