import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.ts";
import {
  captureGitIdentityFromCli,
  parsePorcelainV2Identity,
  readGitBlobAtCommit,
  resolveGitBlobPath,
  sameGitIdentity,
  validatedSnapshotDiffPath,
} from "../src/gitSnapshotCli.ts";
import { gitIdentityLabel, revisionIdentityLabel, revisionMenuLabel } from "../src/revisionIdentity.ts";

function gitAvailable() {
  try {
    execFileSync("git", ["--version"], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

test("porcelain v2 identity handles branch, detached, dirty and unborn states", () => {
  const clean = parsePorcelainV2Identity(
    [
      "# branch.oid c0ffee0000000000000000000000000000000001",
      "# branch.head feature/test",
      "# branch.upstream origin/feature/test",
    ].join("\n"),
  );
  assert.equal(clean.kind, "git");
  assert.equal(clean.branch, "feature/test");
  assert.equal(clean.dirty, false);

  const detached = parsePorcelainV2Identity(
    ["# branch.oid deadbeef000000000000000000000000000002", "# branch.head (detached)"].join("\n"),
  );
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, undefined);

  const dirty = parsePorcelainV2Identity(
    [
      "# branch.oid c0ffee0000000000000000000000000000000001",
      "# branch.head main",
      "1 .M N... 100644 100644 100644 deadbeef ca1f0000 app.ts",
    ].join("\n"),
  );
  assert.equal(dirty.dirty, true);

  const unborn = parsePorcelainV2Identity(["# branch.oid (initial)", "# branch.head main"].join("\n"));
  assert.equal(unborn.kind, "git");
  assert.equal(unborn.branch, "main");
  assert.equal(unborn.commit, undefined);
  assert.ok(sameGitIdentity({ kind: "none", dirty: false }, { kind: "none", dirty: false }));
});

test("git identity captures branch, commit and dirty state at snapshot time", async (t) => {
  if (!gitAvailable()) return t.skip("Git is unavailable");
  const root = await mkdtemp(join(tmpdir(), "workbench-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Workbench Test", "-c", "user.email=test@example.invalid", ...args], {
      cwd: root,
      windowsHide: true,
    });
  git("init", "--quiet");
  await mkdir(join(root, "pkg"));
  await writeFile(join(root, "pkg", "app.ts"), "export const v = 1;\n");
  git("add", "pkg/app.ts");
  git("commit", "-m", "initial", "--quiet");
  git("checkout", "-b", "feat/example", "--quiet");
  const clean = await captureGitIdentityFromCli(root);
  assert.equal(clean.kind, "git");
  assert.equal(clean.branch, "feat/example");
  assert.equal(clean.commit?.length, 40);
  assert.equal(clean.dirty, false);
  await writeFile(join(root, "pkg", "app.ts"), "export const v = 2;\n");
  const dirty = await captureGitIdentityFromCli(root);
  assert.equal(dirty.dirty, true);
  assert.equal(gitIdentityLabel(dirty).includes("有未提交改动"), true);
  const head = await readGitBlobAtCommit(root, clean.commit, "pkg/app.ts");
  assert.match(head, /export const v = 1/);
});

test("repo subfolders resolve blob paths from workspace root", async (t) => {
  if (!gitAvailable()) return t.skip("Git is unavailable");
  const root = await mkdtemp(join(tmpdir(), "workbench-git-sub-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Workbench Test", "-c", "user.email=test@example.invalid", ...args], {
      cwd: root,
      windowsHide: true,
    });
  git("init", "--quiet");
  const scope = join(root, "monorepo", "packages", "service");
  await mkdir(scope, { recursive: true });
  await writeFile(join(scope, "run.ts"), "export const run = 1;\n");
  git("add", "--", "monorepo/packages/service/run.ts");
  git("commit", "-m", "service", "--quiet");
  const identity = await captureGitIdentityFromCli(scope);
  assert.equal(identity.kind, "git");
  const layout = await resolveGitBlobPath(scope, "run.ts");
  assert.ok(layout);
  const blob = await readGitBlobAtCommit(layout.gitRoot, identity.commit, layout.repoPath);
  assert.match(blob, /run = 1/);
});

test("snapshot capture still records git-only transitions", () => {
  const session = new Session();
  const files = { "a.ts": "same\n" };
  const first = session.capture(files, undefined, {
    kind: "git",
    branch: "main",
    commit: "a".repeat(40),
    dirty: false,
  });
  const second = session.capture(files, undefined, {
    kind: "git",
    branch: "feature/x",
    commit: "a".repeat(40),
    dirty: false,
  });
  assert.ok(first);
  assert.ok(second);
  assert.equal(sameGitIdentity(first.git, second.git), false);
});

test("session.view keeps git identity on each revision summary", () => {
  const session = new Session();
  session.capture({ "a.ts": "one" }, undefined, {
    kind: "git",
    branch: "main",
    commit: "abc1234567890123456789012345678901234567890",
    dirty: false,
  });
  session.capture({ "a.ts": "two" }, undefined, {
    kind: "git",
    branch: "other",
    commit: "def1234567890123456789012345678901234567890",
    dirty: true,
  });
  const view = session.view("demo");
  assert.equal(view.revisions.at(-2)?.git?.branch, "main");
  assert.equal(view.revisions.at(-1)?.git?.branch, "other");
});

test("revisions keep captured git identity separate from later session views", () => {
  const session = new Session();
  const first = session.capture({ "a.ts": "one" }, undefined, {
    kind: "git",
    branch: "main",
    commit: "abc1234567890123456789012345678901234567890",
    dirty: false,
  });
  assert.ok(first);
  session.capture({ "a.ts": "two" }, undefined, {
    kind: "git",
    branch: "other",
    commit: "def1234567890123456789012345678901234567890",
    dirty: true,
  });
  assert.equal(first.git?.branch, "main");
  assert.equal(session.get(1).git?.branch, "other");
  const label = revisionMenuLabel(first, 1);
  assert.match(label, /main/);
  assert.match(label, /R0/);
  assert.match(revisionIdentityLabel(first.git, first.id, first.createdAt), /R0/);
});

test("diff paths reject secrets and accept deleted snapshot files", () => {
  const session = new Session();
  const parent = session.capture({ "safe.ts": "a\n", ".env": "secret\n" });
  const child = session.capture({ "safe.ts": "b\n" });
  assert.ok(parent && child);
  assert.equal(validatedSnapshotDiffPath(child, ".env"), false);
  assert.equal(validatedSnapshotDiffPath(child, "../escape.ts"), false);
  assert.equal(validatedSnapshotDiffPath(parent, "safe.ts"), true);
  const deleted = session.capture({});
  assert.ok(deleted);
  assert.equal(validatedSnapshotDiffPath(deleted, "safe.ts"), true);
});

test("multiple readonly snapshots keep independent git labels", () => {
  const session = new Session();
  const a = session.capture({ "f.ts": "1\n" }, undefined, {
    kind: "git",
    branch: "old",
    commit: "1".repeat(40),
    dirty: false,
  });
  session.capture({ "f.ts": "2\n" }, undefined, {
    kind: "git",
    branch: "new",
    commit: "2".repeat(40),
    dirty: true,
  });
  const view = session.view("proj");
  const historic = view.revisions.find((revision) => revision.id === a.id);
  assert.equal(historic?.git?.branch, "old");
  assert.equal(view.revisions.at(-1)?.git?.branch, "new");
});
