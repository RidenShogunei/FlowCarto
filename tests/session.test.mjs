import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureProjectSnapshot } from "../src/projectSnapshot.ts";
import { createAgentSources } from "../src/agentSources.ts";
import { Session } from "../src/session.ts";
import { scriptStructure } from "../src/scriptStructure.ts";

const file = "service.py";
const graph = { files: 1, issues: [], project: { routes: [], nodes: [], edges: [], notices: [] } };

function indexScripts(session, revision) {
  const { issues, ...structure } = scriptStructure(revision.files, {});
  assert.deepEqual(issues, []);
  session.finishIndex(revision, "script", { issues, structure });
  session.skip(revision);
}

test("a live round accumulates two entries sharing a new check, a return edit and both undo steps", () => {
  const session = new Session();
  const search = "service/search.ts",
    policy = "rules/policy.ts";
  const original = {
    "web/index.ts":
      'import {search} from "../service/search";\nexport function web(time?:string) { return search(time); }',
    "cli/index.ts":
      'import {search} from "../service/search";\nexport function cli(time?:string) { return search(time); }',
    [search]: "export function search(time?:string) {\n  return { status:200, data:[time] };\n}",
  };
  const detached = { ...original, [policy]: "export function missingTime(time?:string) { return !time; }" };
  const connected = {
    ...detached,
    [search]:
      'import {missingTime} from "../rules/policy";\n' +
      original[search].replace("  return", "  if (missingTime(time)) return {status:400};\n  return"),
  };
  const save = (files) => indexScripts(session, session.capture(files));
  save(original);
  save(detached);
  save(connected);
  save({ ...connected, [search]: connected[search].replace("400", "422") });
  const latest = session.architecture();
  assert.equal(latest.revision, 3);
  assert.equal(latest.relationChanges.base, 2);
  assert.deepEqual(latest.relationChanges.files, []);
  assert.deepEqual(
    latest.changes.map((item) => item.file),
    [search],
  );
  assert.equal(latest.round.base, 0);
  assert.equal(latest.round.pending, false);
  assert.deepEqual(
    latest.round.changes.map((item) => [item.file, item.kind]),
    [
      [policy, "added"],
      [search, "edited"],
    ],
  );
  assert.deepEqual(
    latest.round.relations.files.map((r) => [r.from, r.to, r.status]),
    [[search, policy, "added"]],
  );
  assert.deepEqual(
    latest.round.relations.modules.map((r) => [r.from, r.to, r.status]),
    [["service", "rules", "added"]],
  );
  assert.equal(latest.links.filter((link) => link.kind === "call" && link.target?.file === search).length, 2);
  assert.equal(session.architectureRoundDiff(3, policy, 0).change.kind, "added");
  assert.equal(session.architectureRoundDiff(3, search, 0).change.ranges[0].newStart, 1);
  assert.equal(session.architectureRoundDiff(2, policy, 0), undefined);
  assert.equal(session.architectureRoundDiff(3, policy, 2), undefined);
  assert.equal(session.architectureRoundDiff(3, "cli/index.ts", 0), undefined);
  save(detached);
  assert.deepEqual(session.architecture().round.relations.files, []);
  assert.deepEqual(
    session.architecture().round.changes.map((item) => item.file),
    [policy],
  );
  save(original);
  assert.deepEqual(session.architecture().round.changes, []);
  assert.deepEqual(session.architecture().round.relations, { modules: [], files: [] });
});

test("only a complete live index can start a round or prove a removed relation", () => {
  const session = new Session();
  const failed = {
    issues: [{ file: "a.ts", line: 1, message: "syntax" }],
    structure: { files: [], entries: [], links: [] },
  };
  const opening = session.capture({ "a.ts": "(" }, undefined, undefined, { id: 30, createdAt: 12 });
  session.finishIndex(opening, "script", failed);
  assert.equal(session.architecture().round, undefined);
  assert.equal(session.startArchitectureRound(), false);
  const files = { "a.ts": 'import {b} from "./b"; b();', "b.ts": "export function b() {}" };
  indexScripts(session, session.capture(files));
  const broken = session.capture({ ...files, "a.ts": "(" });
  assert.equal(session.architecture().round.base, 31);
  assert.equal(session.architecture().round.pending, true);
  assert.deepEqual(
    session.architecture().round.changes.map((item) => item.file),
    ["a.ts"],
  );
  session.finishIndex(broken, "script", failed);
  assert.equal(session.architecture().round.pending, true);
  assert.deepEqual(session.architecture().round.relations.files, []);
  assert.equal(session.startArchitectureRound(), false);
  const unavailable = session.capture(
    { "a.ts": "export {}" },
    { gitFiltered: false, unavailable: ["b.ts"], excluded: 0, byteLimitReached: false },
  );
  indexScripts(session, unavailable);
  assert.equal(session.architecture().round.pending, true);
  assert.deepEqual(
    session.architecture().round.changes.map((item) => item.file),
    ["a.ts"],
  );
  indexScripts(session, session.capture({ "a.ts": "export {}" }));
  assert.equal(session.architecture().round.relations.files[0].status, "removed");
  session.select(31);
  assert.equal(session.architecture().round, undefined);
  assert.equal(session.startArchitectureRound(), false);
  assert.equal(session.architectureRoundDiff(34, "b.ts", 31), undefined);
  session.select(null);
  assert.equal(session.architectureRoundDiff(34, "b.ts", 31).change.kind, "deleted");
  assert.equal(session.startArchitectureRound(33), false);
  assert.equal(session.startArchitectureRound(34), true);
  assert.equal(session.architecture().round.base, 34);
  assert.deepEqual(session.architecture().round.changes, []);
  assert.equal(session.architectureRoundDiff(34, "b.ts", 31), undefined);
});

test("the current round survives pruning and retains deleted-file evidence until restarted", () => {
  const session = new Session();
  indexScripts(session, session.capture({ "a.ts": "export const a=0;" }));
  indexScripts(session, session.capture({ "a.ts": "export const a=1;", "old.ts": "export const old=1;" }));
  assert.equal(session.startArchitectureRound(), true);
  for (let i = 2; i <= 34; i++) indexScripts(session, session.capture({ "a.ts": "export const a=" + i + ";" }));
  assert.equal(session.get(4), undefined);
  assert.equal(session.architecture().round.base, 1);
  assert.equal(session.architectureRoundDiff(34, "old.ts", 1).base.files["old.ts"], "export const old=1;");
  assert.equal(session.startArchitectureRound(), true);
  indexScripts(session, session.capture({ "a.ts": "export const a=35;" }));
  assert.equal(session.get(1), undefined);
  assert.equal(session.architecture().round.base, 34);
});

test("the host compares both round endpoints even for an earlier deletion and rejects stale clicks", async (t) => {
  const { workbenchHost } = await import("./fixtures/workbench-host.mjs");
  const app = await workbenchHost({ files: { "old.ts": "export const old=1;" } });
  t.after(() => app.dispose());
  const { webview } = await app.sidebar();
  const { workspace } = app.host;
  const opened = [];
  app.commands.set("vscode.diff", (left, right) =>
    opened.push([left, right].map((uri) => [new URLSearchParams(uri.query).get("r"), uri.path])),
  );
  indexScripts(workspace.session, workspace.session.current());
  indexScripts(workspace.session, workspace.capture({ "new.ts": "export const a=1;" }));
  indexScripts(workspace.session, workspace.capture({ "new.ts": "export const a=2;" }));
  const diff = { type: "diff", revision: 2, base: 0, file: "old.ts", against: "round" };
  await webview.send(diff);
  assert.deepEqual(opened, [
    [
      ["0", "/old.ts"],
      ["2", "/old.ts"],
    ],
  ]);
  await webview.send({ ...diff, base: 1 });
  await webview.send({ ...diff, revision: 1 });
  await webview.send({ type: "startArchitectureRound", revision: 2 });
  assert.equal(webview.lastState().architecture.round.base, 2);
  await webview.send(diff);
  assert.equal(opened.length, 1);
});

test("the first analyzable project survives later saves when the workspace opens with a syntax error", () => {
  const session = new Session();
  session.capture({ [file]: "broken" });
  session.fail(0, "syntax");
  for (let i = 1; i < 35; i++) {
    session.capture({ [file]: String(i) });
    session.finish(i, graph);
  }
  assert.equal(session.firstProject().id, 1);
  assert.equal(session.get(1).files[file], "1");
});

test("file diff is available ahead of analysis and historical evidence is pinned during later writes", () => {
  const session = new Session();
  session.capture({ [file]: "def coupon(member):\n    return member\n" });
  session.finish(0, graph);
  const next = { [file]: "def coupon(member):\n    return True\n" };
  session.capture(next);
  const pending = session.view("fixture");
  assert.equal(pending.latest, 1);
  assert.equal(pending.graphRevision, 0);
  assert.deepEqual(pending.revisions.at(-1).changes, [
    {
      file,
      kind: "edited",
      ranges: [{ oldStart: 2, oldLength: 1, newStart: 2, newLength: 1 }],
    },
  ]);
  assert.equal(session.capture(next), undefined);
  session.finish(1, graph);
  assert.equal(session.get(1).comparedTo, 0);
  session.select(1);

  session.capture({ [file]: "def coupon(member):\n    return False\n" });
  session.finish(2, graph);
  const history = session.view("fixture");
  assert.equal(history.latest, 2);
  assert.equal(history.graphRevision, 1);
  assert.equal(history.activeRevision, 1);
  assert.equal(session.get(1).files[file], next[file]);
  session.select(null);
  assert.equal(session.view("fixture").graphRevision, 2);
});

test("agent reads a deep file after 240 siblings from the original revision while new writes continue", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "workbench-project-source-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(join(root, "a_visible"), { recursive: true });
  await mkdir(join(root, "z_deep"));
  await mkdir(join(root, "tests", "fixtures"), { recursive: true });
  await mkdir(join(root, "scripts"));
  await mkdir(join(parent, "outside"));
  const external = join(parent, "outside");
  const deep = "z_deep/payment.go";
  const old =
    "package main\nfunc hiddenSettlement(amount int) int {\n    if amount > 100 { return 7 }\n    return amount\n}\n";
  const latest = old.replace("return 7", "return 9");
  await Promise.all([
    ...Array.from({ length: 258 }, (_, i) => writeFile(join(root, "a_visible", "prefix_" + i + ".py"), "pass\n")),
    writeFile(join(root, deep), old),
    writeFile(join(root, "scripts", "smoke-live.py"), "print('demo')\n"),
    writeFile(join(root, "scripts", "import_orders.py"), "def main(): pass\n"),
    writeFile(join(root, "tests", "fixtures", "coupon.py"), "def apply_coupon(): pass\n"),
    writeFile(join(root, ".env"), "API_KEY=workbench-test-key\n"),
    writeFile(join(root, "blob"), Buffer.from([0, 1, 0, 128])),
    writeFile(join(root, "too-large.txt"), "x".repeat(513 * 1024)),
    writeFile(join(external, "outside.py"), "SHOULD_NEVER_READ = True\n"),
  ]);
  const symlinked = await symlink(
    external,
    join(root, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  ).then(
    () => true,
    () => false,
  );

  const start = await captureProjectSnapshot(root, undefined, new Map());
  assert.equal(start.inventory.unavailable.includes("too-large.txt"), true);
  assert.equal(Object.keys(start.files).length, 262);
  const session = new Session();
  const r0 = session.capture(start.files, start.inventory);
  assert.ok(Object.isFrozen(r0.files));
  const agent = createAgentSources(r0);
  assert.equal(agent.group("tests/fixtures/coupon.py"), "example");
  assert.equal(agent.group("scripts/smoke-live.py"), "development");
  assert.equal(agent.group("scripts/import_orders.py"), "product");

  const directory = await agent.call("list_files", { directory: "a_visible" });
  assert.equal(directory.total, 258);
  assert.equal(directory.items.length, 24);
  assert.equal(directory.next, 24);
  assert.notEqual(
    (await agent.call("list_files", { directory: "a_visible", offset: 24 })).items[0].path,
    directory.items[0].path,
  );

  await writeFile(join(root, deep), latest);
  await writeFile(join(root, "a_visible", "new.py"), "def new_helper(): return 1\n");
  const changed = await captureProjectSnapshot(
    root,
    r0,
    new Map([
      [deep, false],
      ["a_visible/new.py", true],
    ]),
  );
  const r1 = session.capture(changed.files, changed.inventory);
  assert.equal(r1.files[deep], latest);
  assert.ok(session.architecture().files.some((file) => file.file === "a_visible/new.py"));

  const found = await agent.call("search_text", { query: "hiddenSettlement" });
  assert.equal(found.items[0].file, deep);
  const proof = await agent.call("read_file", { file: deep, line: 3, count: 1 });
  assert.match(proof.text, /return 7/);
  assert.deepEqual(agent.evidence.get(proof.evidence), { revision: 0, file: deep, line: 3, endLine: 3 });
  assert.match(
    (await createAgentSources(r1).call("read_file", { file: deep, line: 3, count: 1 })).text,
    /return 9/,
  );
  assert.equal(agent.coverage().read, 1);
  assert.equal(agent.coverage().unreadable, 1);
  assert.ok(agent.coverage().remaining > 240);
  for (const file of [
    ".env",
    "../outside/outside.py",
    "blob",
    "too-large.txt",
    "a_visible/new.py",
    ...(symlinked ? ["linked/outside.py"] : []),
  ]) {
    await assert.rejects(agent.call("read_file", { file }), /unavailable/);
  }
});

test("classification respects actual declared CLI entries, explicit overrides and source-backed tooling imports", async () => {
  const session = new Session();
  const r0 = session.capture({
    "package.json": '{"bin":{"export-data":"scripts/build_dataset.ts"}}',
    ".logic-workbench.json": '{"scope":{"custom":"test","custom/final.py":"product"}}',
    "scripts/build_dataset.ts": "export const cli = true;\n",
    "custom/a.py": "pass\n",
    "custom/final.py": "main()\n",
    "src/main.ts": "import {state} from '../tools/state';\n",
    "tools/state.ts": "export const state = {};\n",
    "src/logic.test.ts": "runTest();\n",
  });
  assert.deepEqual(session.architecture().auxiliary, ["custom/a.py", "src/logic.test.ts", "tools/state.ts"]);
  const source = (file) => ({ file, line: 1, endLine: 1 });
  session.finishIndex(r0, "script", {
    issues: [],
    structure: {
      files: [],
      entries: [],
      links: [{ kind: "import", label: "state", source: source("src/main.ts"), target: source("tools/state.ts") }],
    },
  });
  const r1 = session.capture({ ...r0.files, "notes.rst": "A new project document.\n" });
  assert.equal(session.reuseIndex(r1, "script"), true);
  assert.deepEqual(session.architecture().auxiliary, ["custom/a.py", "src/logic.test.ts"]);
  const agent = createAgentSources(r1);
  assert.equal(agent.group("scripts/build_dataset.ts"), "product");
  assert.equal(agent.group("custom/a.py"), "test");
  assert.equal(agent.group("custom/final.py"), "product");
  assert.equal(agent.group("tools/state.ts"), "product");
  assert.equal(agent.group("src/logic.test.ts"), "test");
  const relations = await agent.call("find_relations", { file: "tools/state.ts", direction: "incoming" });
  assert.equal(relations.items[0].source.file, "src/main.ts");
  assert.equal(relations.items[0].source.revision, r1.id);
  const prodRoot = await agent.call("list_files", { group: "product" });
  assert.deepEqual(prodRoot.items.find((item) => item.path === "custom").groups, { product: 1 });
  await assert.rejects(agent.call("search_text", { query: "anything" }, AbortSignal.abort()));
});

test("project source snapshots honor the selected Git subdirectory and its repository ignore rules", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbench-subproject-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  try {
    execFileSync("git", ["init", "--quiet", root], { windowsHide: true });
  } catch (error) {
    if (error?.code === "ENOENT") return t.skip("Git is unavailable");
    throw error;
  }
  const scope = join(root, "client");
  const trackedFolder = join(scope, "nested");
  await mkdir(trackedFolder, { recursive: true });
  await Promise.all([
    writeFile(join(root, "server.go"), "package server\n"),
    writeFile(join(root, ".gitignore"), "client/private.txt\n"),
    writeFile(join(scope, "app.ts"), "export const open = 'workbench';\n"),
    writeFile(join(trackedFolder, "tool.ts"), "export const tool = true;\n"),
    writeFile(join(scope, "private.txt"), "this file is ignored by the parent repo\n"),
  ]);
  execFileSync("git", ["add", "--", "client/nested/tool.ts"], { cwd: root, windowsHide: true });
  const snapshot = await captureProjectSnapshot(scope, undefined, new Map());
  assert.equal(snapshot.inventory.gitFiltered, true);
  assert.deepEqual(Object.keys(snapshot.files), ["app.ts", "nested/tool.ts"]);
  await rm(join(trackedFolder, "tool.ts"));
  await rm(trackedFolder, { recursive: true });
  const afterRemoval = await captureProjectSnapshot(scope, snapshot, new Map([["nested", true]]));
  assert.deepEqual(Object.keys(afterRemoval.files), ["app.ts"]);

  const script =
    "import { captureProjectSnapshot } from " +
    JSON.stringify(new URL("../src/projectSnapshot.ts", import.meta.url).href) +
    "; await captureProjectSnapshot(process.argv[1],undefined,new Map())";
  assert.throws(
    () =>
      execFileSync(process.execPath, ["--input-type=module", "-e", script, scope], {
        windowsHide: true,
        stdio: "pipe",
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.ignorecase",
          GIT_CONFIG_VALUE_0: "invalid-boolean",
        },
      }),
    /无法确认 Git 文件范围/,
  );
});

test("an unreadable current file preserves only a pending canvas relation and refuses stale Agent evidence", async () => {
  const main = "main.py",
    dependency = "dependency.py";
  const session = new Session();
  const r0 = session.capture({ [main]: "import dependency\n", [dependency]: "old content\n" });
  const source = (file) => ({ file, line: 1, endLine: 1 });
  session.finishIndex(r0, "python", {
    issues: [],
    structure: {
      files: [],
      entries: [],
      links: [{ kind: "import", label: "dependency", source: source(main), target: source(dependency) }],
    },
  });
  const r1 = session.capture(r0.files, {
    gitFiltered: false,
    unavailable: [dependency],
    excluded: 0,
    byteLimitReached: false,
  });
  assert.equal(session.reuseIndex(r1, "python"), true);
  assert.equal(session.architecture().links[0].pending, true);
  assert.equal(session.architecture().links[0].target.revision, 0);
  const agent = createAgentSources(r1);
  assert.equal(agent.coverage().unreadable, 1);
  await assert.rejects(agent.call("read_file", { file: dependency }), /unavailable/);
  assert.deepEqual((await agent.call("find_relations", { file: main })).items, []);
});
