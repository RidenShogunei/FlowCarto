import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type * as vscode from "vscode";
import { captureGitIdentityFromCli } from "./gitSnapshotCli.ts";
import { gitEnvironment } from "./projectSnapshot.ts";

export {
  readGitBlobAtCommit,
  resolveGitBlobPath,
  sameGitIdentity,
  validatedSnapshotDiffPath,
} from "./gitSnapshotCli.ts";

export function captureGitIdentity(folder: vscode.WorkspaceFolder) {
  return captureGitIdentityFromCli(folder.uri.fsPath);
}

// The SCM extension can be disabled or still discovering repositories. Watch
// Git's actual metadata directories, including the split layout of worktrees.
export function watchGitRepository(folder: vscode.WorkspaceFolder, onChange: () => void): vscode.Disposable {
  const watchers: FSWatcher[] = [];
  let disposed = false;
  function observe(directory: string, refs = false) {
    if (disposed) return;
    try {
      const watcher = watch(directory, { recursive: refs, persistent: false }, (_event, name) => {
        if (!name || (refs ? !name.endsWith(".lock") : ["HEAD", "index", "packed-refs"].includes(name)))
          onChange();
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      /* A directory can disappear during repository maintenance. */
    }
  }
  void promisify(execFile)("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], {
    cwd: folder.uri.fsPath,
    env: gitEnvironment(),
    windowsHide: true,
    timeout: 4000,
  }).then(
    ({ stdout }) => {
      if (disposed) return;
      const [gitDir, commonDir] = stdout.trimEnd().split(/\r?\n/);
      if (!gitDir || !commonDir) return;
      for (const dir of new Set([gitDir, commonDir])) observe(dir);
      observe(path.join(commonDir, "refs", "heads"), true);
    },
    () => {
      /* Non-Git folders still support timestamped snapshots. */
    },
  );
  return {
    dispose() {
      disposed = true;
      for (const watcher of watchers) watcher.close();
    },
  };
}
