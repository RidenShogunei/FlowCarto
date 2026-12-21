import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, readFile, writeFile, rm, stat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.ts";
import { scriptStructure } from "../src/scriptStructure.ts";
import { emptyStructure } from "../src/liveArchitecture.ts";
import { packHistory, unpackHistory } from "../src/historyArchive.ts";

const bundle = await build({
  stdin: {
    contents: 'export * from "./src/workspaceCache";export * from "./src/modelAnalysis";',
    resolveDir: process.cwd(),
  },
  platform: "node",
  format: "esm",
  bundle: true,
  write: false,
});
const { WorkspaceCache, ModelAnalysis } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
const inv = { gitFiltered: true, unavailable: [], excluded: 0, byteLimitReached: false };
const git = { kind: "git", branch: "main", commit: "a".repeat(40), dirty: true };
const profile = { endpoint: "http://localhost:8000/v1", model: "fixture", key: "must-not-be-stored" };
function files(n) {
  return {
    "store.ts": "export const orders=new Map();",
    "save.ts":
      'import {orders} from "./store";\nexport function pay(){orders.set("order",{price:fee()});}\nfunction fee(){return ' +
      n +
      ";}",
    "read.ts": 'import {orders} from "./store";\nexport function charge(){return orders.get("order").price;}',
  };
}
function capture(session, source, restored, identity = git) {
  const rev = session.capture(source, inv, identity, restored, restored?.history);
  if (restored?.indexes.script) {
    for (const kind of ["script", "python"]) session.finishIndex(rev, kind, restored.indexes[kind]);
  } else {
    const { issues, ...structure } = scriptStructure(source, {});
    assert.deepEqual(issues, []);
    session.finishIndex(rev, "script", { structure, issues });
    session.finishIndex(rev, "python", { issues: [], structure: emptyStructure });
  }
  session.skip(rev);
  return session.architecture();
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "workbench-evolution-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "project.json"),
    records = [];
  const disk = (budget = 1024 * 1024) =>
    new WorkspaceCache(path, () => budget, { record: (r) => records.push(r) });
  return { dir, path, disk, records };
}
async function persist(c, s, readings) {
  c.remember(
    s.current(),
    "model",
    () => ({ profile: "fake", report: { title: "latest only" } }),
    s.historySnapshot(),
    readings,
  );
  await c.flush();
}
test("reload restores historical sources, all evidence locations, comparison base, prior data impacts and deletions", async (t) => {
  const { disk, dir, path } = await fixture(t);
  const original = new Session();
  capture(original, { ...files(30), "gone.ts": "export const old=1;" });
  capture(original, files(20));
  assert.ok(original.startArchitectureRound());
  capture(original, files(7));
  capture(original, files(3));
  assert.ok(original.compareArchitecture(3, 0, 2));
  await persist(disk(), original);
  assert.deepEqual(await readdir(dir), ["project.json"]);
  const raw = await readFile(path, "utf8");
  assert.equal((raw.match(/export const orders=new Map/g) ?? []).length, 1);
  const restored = await disk().restore(files(3), inv, git, true);
  const s = new Session();
  const data = capture(s, files(3), restored);
  assert.deepEqual([data.revision, data.round.base, data.history.custom, data.history.restored], [3, 1, false, 3]);
  assert.deepEqual(
    data.history.points.map((p) => p.id),
    [0, 1, 2, 3],
  );
  assert.equal(data.round.rules.find((r) => r.name === "fee").before.value, "20");
  assert.equal(s.get(0).files["gone.ts"], "export const old=1;");
  assert.ok(s.compareArchitecture(3, 0, 2));
  const view = s.architecture();
  assert.equal(view.lineage.handoffs[0].origins[0].revision, 2);
  assert.equal(view.lineage.handoffs[0].reader.source.revision, 2);
  assert.equal(view.round.rules.find((r) => r.name === "fee").before.value, "30");
  assert.equal(s.architectureRoundDiff(2, "gone.ts", 0).change.kind, "deleted");
  s.select(null);
  const undo = capture(s, files(20));
  assert.equal(undo.revision, 4);
  assert.deepEqual(undo.round.changes, []);
  await persist(disk(), s);
  const again = capture(new Session(), files(20), await disk().restore(files(20), inv, git, true));
  assert.deepEqual(
    again.history.points.map((p) => p.id),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(again.round.changes, []);
});

test("identical files across a branch change keep candidates without importing branch history", async (t) => {
  const { disk } = await fixture(t),
    s = new Session(),
    c = disk();
  capture(s, files(7));
  const priorTasks = {
    business: { version: 1, tasks: { overview: { layer: {} } } },
    scope: { group: "product", include: [], exclude: [], extended: [] },
  };
  c.remember(
    s.current(),
    "prior",
    () => ({ profile: "source-backed-analysis-v1", priorTasks }),
    s.historySnapshot(),
  );
  await c.flush();
  const branch = { ...git, branch: "feature" };
  const next = await disk().restore(files(7), inv, branch, true);
  assert.equal(next.history, undefined);
  assert.equal(next.model.report, undefined);
  assert.deepEqual(next.model.priorTasks, priorTasks);
  assert.equal(await disk().restore(files(6), inv, branch, true), undefined);
});

test("closed-editor changes stay on the same branch and never inherit a draft or stale index", async (t) => {
  const { disk } = await fixture(t);
  const s = new Session();
  capture(s, files(10));
  capture(s, files(9));
  await persist(disk(), s);
  const next = { ...git, dirty: false, commit: "b".repeat(40) };
  assert.equal(await disk().restore(files(7), inv, next), undefined);
  const saved = await disk().restore(files(7), inv, next, true);
  assert.equal(saved.id, 2);
  assert.deepEqual(saved.indexes, {});
  assert.equal(saved.model, undefined);
  const data = capture(new Session(), files(7), saved, next);
  assert.equal(data.history.restored, 2);
  assert.equal(data.history.points[2].delta.from, 1);
  assert.match(data.history.points[2].delta.labels[0], /9.*7/);
  for (const identity of [
    { ...git, branch: "topic" },
    { ...git, detached: true },
    { kind: "none", dirty: false },
  ]) {
    assert.equal(await disk().restore(files(7), inv, identity, true), undefined);
  }
  assert.equal(await disk().restore(files(9), { ...inv, unavailable: ["read.ts"] }, git, true), undefined);
  assert.equal(await disk().restore(files(9), { ...inv, byteLimitReached: true }, git, true), undefined);
});

test("changing only the comparison checkpoint invalidates the cache and notes stay profile-bound", async (t) => {
  const { disk, path } = await fixture(t);
  const s = new Session(),
    c = disk();
  capture(s, files(10));
  capture(s, files(9));
  const model = new ModelAnalysis(profile, () => {});
  const ref = { file: "save.ts", line: 3, endLine: 3, revision: 1 };
  const state = s.architecture();
  model.latestChanged(s.current());
  const view = model.view(s.current(), true);
  const evidence = { title: "计算费用", detail: "按费率计算", evidence: [ref] };
  model.architectureReading(
    s.current(),
    state,
    { ...view, revision: 1, draft: { revision: 1, report: { flows: [{ steps: [evidence] }], modules: [] } } },
    true,
  );
  const notes = model.readingSnapshot();
  assert.ok(notes);
  await persist(c, s, notes);
  assert.ok(s.startArchitectureRound());
  await persist(c, s, notes);
  const stored = await disk().restore(files(9), inv, git, true);
  assert.equal(stored.history.base, 1);
  const restart = new Session();
  const current = capture(restart, files(9), stored);
  assert.equal(current.round.base, 1);
  assert.doesNotMatch(await readFile(path, "utf8"), /must-not-be-stored/);
  const other = new ModelAnalysis({ ...profile, model: "different" }, () => {});
  other.restoreReadings(stored.history.readings);
  assert.equal(other.readingSnapshot(), undefined);
  const same = new ModelAnalysis(profile, () => {});
  same.restoreReadings(stored.history.readings);
  same.latestChanged(restart.current());
  const result = same.architectureReading(restart.current(), current, same.view(restart.current(), true), true);
  assert.equal(result.enabled, false);
  assert.equal(result.notes[0].title, "计算费用");
  assert.equal(result.notes[0].source.revision, 1);
  assert.equal(result.busy, false);
});

test("size limits, clearing and corrupt archives never restore invalid earlier code", async (t) => {
  const { disk, path, dir } = await fixture(t);
  const s = new Session();
  for (let i = 1; i <= 8; i++) capture(s, files(i));
  const off = disk(0);
  await persist(off, s);
  assert.deepEqual(await readdir(dir), []);
  const c = disk();
  await persist(c, s);
  const limit = (await stat(path)).size - 700;
  await persist(disk(limit), s);
  assert.ok((await stat(path)).size <= limit);
  const restored = await disk(limit).restore(s.current().files, inv, git, true);
  assert.equal(restored.history.truncated, true);
  assert.ok(restored.history.points.length < 8);
  const damaged = packHistory(s.historySnapshot(), s.current().files, git, 100000);
  damaged.items[0].files.push(["../outside.ts", "x"]);
  assert.throws(() => unpackHistory(damaged, s.current().files, git, 7));
  const raw = await readFile(path, "utf8");
  await writeFile(path, raw + "!");
  assert.equal(await c.restore(s.current().files, inv, git, true), undefined);
  await c.clear();
  await persist(c, s);
  assert.deepEqual(await readdir(dir), []);
  capture(s, files(11));
  await persist(c, s);
  const fresh = await disk().restore(files(11), inv, git, true);
  assert.deepEqual(
    fresh.history.points.map((p) => p.id),
    [8],
  );
});

test("gaps stay visible and a full rollback to the same content is a distinct durable revision", async (t) => {
  const { disk } = await fixture(t);
  const s = new Session();
  capture(s, files(7));
  const bad = s.capture({ ...files(7), "save.ts": "(" }, inv, git);
  s.finishIndex(bad, "script", {
    structure: emptyStructure,
    issues: [{ file: "save.ts", line: 1, message: "syntax" }],
  });
  s.skip(bad);
  capture(s, files(7));
  await persist(disk(), s);
  const restored = capture(new Session(), files(7), await disk().restore(files(7), inv, git, true));
  assert.deepEqual(
    restored.history.points.map((p) => p.id),
    [0, 2],
  );
  assert.equal(restored.history.points[1].delta.from, 0);
  assert.deepEqual(restored.round.changes, []);
});

test("a business field named revision survives archive reference rebasing", async (t) => {
  const { disk } = await fixture(t);
  const s = new Session();
  const source = (n) => {
    const f = files(n);
    f["save.ts"] = f["save.ts"].replace("price:fee()", "revision:" + n + ",price:1");
    return f;
  };
  capture(s, source(20));
  capture(s, source(7));
  await persist(disk(), s);
  const live = capture(new Session(), source(7), await disk().restore(source(7), inv, git, true));
  const h = live.lineage.handoffs[0];
  assert.ok(h.previous.writer.fieldHashes.revision);
  assert.equal(h.previous.writer.source.revision, 0);
  assert.deepEqual(h.reasons, []);
});

test("saved scene labels rejoin moved functions after reload without making the earlier model report current", async (t) => {
  const { disk } = await fixture(t);
  const s = new Session();
  const first = capture(s, files(30));
  const model = new ModelAnalysis(profile, () => {});
  const source = { file: "save.ts", line: 3, endLine: 3, revision: 0 };
  const report = {
    generationId: "original",
    flows: [
      {
        id: "pay",
        title: "支付订单",
        verification: { entry: source },
        steps: [{ title: "计算应付金额", detail: "原规则", evidence: [source] }],
      },
    ],
    modules: [],
  };
  model.latestChanged(s.current());
  const note = model.architectureReading(s.current(), first, { ...model.view(s.current(), true), report }, true);
  assert.equal(note.scenes.items[0].title, "支付订单");
  const version = files(7);
  version["save.ts"] = "// moved\n" + version["save.ts"];
  const moved = capture(s, version);
  model.latestChanged(s.current());
  const current = model.architectureReading(s.current(), moved, model.view(s.current(), true), true);
  assert.equal(current.scenes.revision, 0);
  assert.deepEqual(current.notes, []);
  await persist(disk(), s, model.readingSnapshot());
  const saved = await disk().restore(version, inv, git, true);
  const after = new Session(),
    data = capture(after, version, saved);
  const restart = new ModelAnalysis(profile, () => {});
  restart.restoreReadings(saved.history.readings);
  restart.latestChanged(after.current());
  const view = restart.view(after.current(), true);
  assert.equal(view.report, undefined);
  const reading = restart.architectureReading(after.current(), data, view, true);
  assert.equal(reading.scenes.generation, "original");
  assert.equal(reading.scenes.items[0].steps[0].place.source.line, 3);
  const { availableScenes } = await import("../src/sceneMap.ts");
  const live = availableScenes(data, reading.scenes)[0];
  assert.equal(live.steps[0].place.source.line, 4);
  assert.equal(live.steps[0].place.source.revision, 1);
  assert.equal(reading.enabled, false);
  const other = new ModelAnalysis({ ...profile, model: "other" }, () => {});
  other.restoreReadings(saved.history.readings);
  assert.equal(
    other.architectureReading(after.current(), data, other.view(after.current(), true), true).scenes,
    undefined,
  );
});

test("changing analysis scope cannot republish the previous result or draft in the new scene index", () => {
  const s = new Session(),
    data = capture(s, files(30));
  const model = new ModelAnalysis(profile, () => {});
  model.latestChanged(s.current());
  const view = model.view(s.current(), true);
  const source = { file: "save.ts", line: 3, endLine: 3, revision: 0 };
  const scope = { group: "product", include: [], exclude: [], extended: [], files: 2, projectFiles: 2 };
  const report = {
    generationId: "first",
    scope,
    flows: [
      {
        id: "pay",
        title: "支付",
        verification: { entry: source },
        steps: [{ title: "保存金额", detail: "原步骤", evidence: [source] }],
      },
    ],
    modules: [],
  };
  const draft = { revision: 0, scope: "product", paths: { include: [], exclude: [] }, report };
  const read = (fields) =>
    model.architectureReading(s.current(), data, { ...view, report, draft, ...fields }, true);
  assert.equal(read({}).scenes.generation, "first");
  const paths = { include: ["save.ts"], exclude: [], grant: ["read.ts"] };
  const followScope = { scope: "product", paths };
  const filtered = read({ followScope });
  assert.equal(filtered.scenes, undefined);
  assert.deepEqual(filtered.notes, []);
  const current = {
    ...report,
    generationId: "current",
    scope: { ...scope, include: paths.include, extended: paths.grant },
  };
  const now = read({ followScope, report: current });
  assert.equal(now.scenes.generation, "current");
  assert.equal(now.notes[0].origin, "report");
  assert.equal(read({ followScope: { scope: "all", paths }, report: current }).scenes, undefined);
});

test("only the explicitly enabled workspace reader survives closing the last panel, and pinning the latest is still history", (t) => {
  const s = new Session(),
    model = new ModelAnalysis(profile, () => {});
  t.after(() => model.stop());
  capture(s, files(30));
  capture(s, files(7));
  model.latestChanged(s.current());
  const view = model.view(s.current(), true);
  assert.equal(model.readingActive, false);
  model.readArchitecture({
    type: "architectureReading",
    action: "start",
    revision: 1,
    target: view.target,
    selection: view.followScope,
  });
  assert.equal(model.readingActive, true);
  model.stopForeground();
  assert.equal(model.readingActive, true);
  assert.equal(s.isLive, true);
  assert.ok(s.compareArchitecture(1, 0, 1));
  assert.equal(s.isLive, false);
  assert.equal(s.active(), s.current());
  const historical = model.architectureReading(s.current(), s.architecture(), view, s.isLive);
  assert.equal(historical.busy, false);
  model.stop(true);
  assert.equal(model.readingActive, false);
});

test("a long round keeps the earlier business baseline through journal restore and opening index refresh", async (t) => {
  const { disk } = await fixture(t),
    cache = disk(8 * 1024 * 1024);
  const s = new Session();
  capture(s, files(0));
  capture(s, files(1));
  const release = s.hold(s.current());
  for (let i = 2; i <= 36; i++) {
    capture(s, files(i));
    if (i === 4) assert(s.startArchitectureRound());
  }
  cache.remember(
    s.current(),
    "model",
    () => ({
      profile: "source-backed-analysis-v1",
      baseline: { revision: 1, round: 4, report: { business: { version: 1 } } },
    }),
    s.historySnapshot(),
  );
  await cache.flush();
  release();
  const saved = await disk(8 * 1024 * 1024).restore(files(36), inv, git, true);
  assert.equal(saved.history.base, 4);
  const reopened = new Session();
  capture(reopened, files(36), saved);
  assert.deepEqual({ ...reopened.get(1).files }, files(1));
  assert.deepEqual({ ...reopened.get(4).files }, files(4));
  assert(reopened.historySnapshot().points.length <= 28);
});
