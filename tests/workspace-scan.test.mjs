import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { build } from "esbuild";

const subscriptions = {};
const disposable = { dispose() {} };
const listen = (type) => (callback) => {
  subscriptions[type] = callback;
  return disposable;
};
const api = {
  extensions: { getExtension: () => undefined },
  RelativePattern: class {},
  Uri: { joinPath: (root, ...parts) => ({ fsPath: join(root.fsPath, ...parts) }) },
  workspace: {
    createFileSystemWatcher: () => ({
      ...disposable,
      onDidChange: listen("change"),
      onDidCreate: listen("create"),
      onDidDelete: listen("delete"),
    }),
    onDidSaveTextDocument: listen("save"),
    onDidChangeConfiguration: listen("settings"),
    getConfiguration: () => ({ get: () => undefined }),
  },
};
const bundled = await build({
  stdin: {
    contents: 'export * from "./src/workspaceAnalysis"; export * from "./src/scanDiagnostics";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [
    {
      name: "vscode-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "fixture" }));
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: "export const {RelativePattern,Uri,workspace,extensions}=globalThis.workbenchScanTestApi;",
        }));
      },
    },
  ],
});
globalThis.workbenchScanTestApi = api;
const { WorkspaceAnalysis, ScanDiagnostics } = await import(
  "data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64")
);
delete globalThis.workbenchScanTestApi;

function scanChanges() {
  let check;
  return {
    notify() {
      check?.();
    },
    waitFor(condition) {
      return new Promise((resolve, reject) => {
        // The inventory, Git identity and initial Python index can each take
        // several seconds. Wait for notification, independent of their speed.
        const guard = setTimeout(() => reject(new Error("timed out waiting for scanner")), 30_000);
        check = () => {
          if (!condition()) return;
          clearTimeout(guard);
          check = undefined;
          resolve();
        };
        check();
      });
    },
  };
}

test("a same-tree branch switch updates the live revision without a source-file event", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbench-git-watch-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Workbench Test", "-c", "user.email=test@example.invalid", ...args], {
      cwd: root,
      windowsHide: true,
      stdio: "ignore",
    });
  git("init", "-b", "main");
  await writeFile(join(root, "README.md"), "workspace fixture\n");
  git("add", "README.md");
  git("commit", "-m", "initial");
  const { notify, waitFor } = scanChanges();
  const scanner = new WorkspaceAnalysis(
    { extensionPath: process.cwd(), extensionUri: { fsPath: process.cwd() } },
    { uri: { fsPath: root } },
    () => {},
    notify,
    new ScanDiagnostics({ appendLine() {} }),
  );
  t.after(async () => {
    scanner.dispose();
    await rm(root, { recursive: true, force: true });
  });
  scanner.start();
  await waitFor(() => scanner.session.current()?.git?.branch === "main");
  const first = scanner.session.current();
  git("switch", "-c", "same-tree");
  await waitFor(() => scanner.session.current()?.git?.branch === "same-tree");
  assert.deepEqual(scanner.session.current().files, first.files);
  assert.equal(scanner.session.get(first.id).git.branch, "main");
});

async function moveFixtureDirectory(from, to) {
  // On Windows a finishing child process can briefly retain its working directory.
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EBUSY" || attempt >= 7) throw error;
      await delay(20 * 2 ** attempt);
    }
  }
}

test("scan failures preserve the visible revision and the next save recovers the whole missed batch", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "workbench-rescan-"));
  const root = join(temp, "project"),
    moved = join(temp, "outside");
  await mkdir(root);
  const uri = (file) => ({ scheme: "file", fsPath: join(root, file) });
  const lines = [];
  const diagnostics = new ScanDiagnostics({ appendLine: (line) => lines.push(JSON.parse(line)) });
  const { notify, waitFor } = scanChanges();
  const scanner = new WorkspaceAnalysis(
    { extensionPath: process.cwd(), extensionUri: { fsPath: process.cwd() } },
    { uri: uri("") },
    () => {},
    notify,
    diagnostics,
  );
  t.after(async () => {
    scanner.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  await writeFile(uri("a.py").fsPath, "a = 1\n");
  await writeFile(uri("b.py").fsPath, "b = 1\n");
  scanner.start();
  await waitFor(() => scanner.session.current()?.status === "ready");
  const original = scanner.session.current();
  await moveFixtureDirectory(root, moved);
  await scanner.rescan();
  assert.equal(scanner.session.current(), original);
  assert.ok(lines.some((event) => event.stage === "snapshot" && event.outcome === "failed"));
  await writeFile(join(moved, "a.py"), "a = 2\n");
  await moveFixtureDirectory(moved, root);
  await writeFile(uri("b.py").fsPath, "b = 2\n");
  subscriptions.change(uri("b.py"));
  subscriptions.save({ uri: uri("b.py") });
  await waitFor(() => scanner.session.current()?.files["b.py"] === "b = 2\n");
  assert.equal(scanner.session.current().files["a.py"], "a = 2\n");
  const lastScan = lines.filter((event) => event.stage === "snapshot").at(-1);
  assert.deepEqual(new Set(lastScan.reasons), new Set(["watch-change", "save"]));
  assert.equal(lastScan.readAttempts, 2);
  assert.equal(lastScan.keptFiles, 2);

  // Leave the workspace empty for the entire first rescan, as an external
  // tool can do while replacing a batch of source files.
  await Promise.all(["a.py", "b.py"].map((file) => rename(uri(file).fsPath, join(temp, file))));
  const previous = scanner.session.current();
  scanner.selectRevision(original.id);
  await scanner.rescan();
  scanner.selectRevision(null);
  assert.equal(scanner.session.current(), previous);
  assert.equal(scanner.session.architecture().files.length, 2);
  assert.ok(lines.some((event) => event.stage === "verify-empty" && event.outcome === "retry"));
  assert.match(scanner.notice, /核对|确认/);
  await scanner.rescan();
  assert.equal(scanner.session.current(), previous);
  await Promise.all(["a.py", "b.py"].map((file) => rename(join(temp, file), uri(file).fsPath)));
  await scanner.rescan();
  assert.equal(scanner.session.current(), previous);
  assert.equal(scanner.notice, undefined);

  // An empty result that persists through recovery is a real deletion.
  await Promise.all(["a.py", "b.py"].map((file) => rm(uri(file).fsPath)));
  await scanner.rescan();
  assert.equal(scanner.session.current(), previous);
  await waitFor(() => scanner.session.current().id > previous.id);
  assert.equal(Object.keys(scanner.session.current().files).length, 0);
  assert.deepEqual(
    scanner.session.current().changes.map(({ file, kind }) => [file, kind]),
    [
      ["a.py", "deleted"],
      ["b.py", "deleted"],
    ],
  );
  assert.doesNotMatch(diagnostics.exportText(), /a\.py|a = 2|workbench-rescan-/);
});

test("a newer scan supersedes both queued and in-flight empty confirmations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbench-empty-"));
  const file = join(root, "README.md");
  const snapshots = [];
  let replacement;
  const diagnostics = new ScanDiagnostics({
    appendLine(line) {
      const event = JSON.parse(line);
      if (event.stage === "snapshot") snapshots.push(event);
      // Race a manual scan against a recovery that already checked the disk
      // but hasn't committed its empty revision yet.
      if (event.stage === "verify-empty" && event.outcome === "ready" && !replacement) {
        replacement = scanner.rescan();
      }
    },
  });
  const scanner = new WorkspaceAnalysis(
    { extensionPath: process.cwd(), extensionUri: { fsPath: process.cwd() } },
    { uri: { fsPath: root } },
    () => {},
    () => {},
    diagnostics,
  );
  t.after(async () => {
    scanner.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(file, "original");
  await scanner.rescan();
  const original = scanner.session.current();
  assert.equal(original.files["README.md"], "original");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  await rm(file);
  await scanner.rescan();
  t.mock.timers.tick(1000);
  // This request is queued synchronously after the timer, before the
  // recovery starts. It cannot turn the previous scan into a confirmation.
  await scanner.rescan();
  assert.equal(scanner.session.current(), original);
  assert.equal(replacement, undefined);
  assert.ok(!snapshots.some((event) => event.reasons.includes("recovery")));

  t.mock.timers.tick(1000);
  await scanner.captureQueue;
  assert.ok(replacement);
  await replacement;
  assert.equal(scanner.session.current(), original);
  assert.match(scanner.notice, /确认/);
  await writeFile(file, "restored");
  await scanner.rescan();
  t.mock.timers.tick(2000);
  await scanner.captureQueue;
  assert.equal(scanner.session.current().files["README.md"], "restored");
  assert.equal(scanner.notice, undefined);
  assert.ok(!snapshots.some((event) => event.outcome === "captured" && event.keptFiles === 0));

  // A genuinely empty directory is published by the next quiet recovery.
  await rm(file);
  await scanner.rescan();
  t.mock.timers.tick(999);
  assert.equal(scanner.session.current().files["README.md"], "restored");
  t.mock.timers.tick(1);
  await scanner.captureQueue;
  assert.deepEqual(Object.keys(scanner.session.current().files), []);
  assert.deepEqual(snapshots.at(-1).reasons, ["recovery"]);
});
