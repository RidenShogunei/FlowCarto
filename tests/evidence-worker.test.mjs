import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
  stdin: {
    contents: ["evidenceWorker", "flowEvidence", "businessEvidence", "view/evidencePanel"]
      .map((f) => 'export * from "./src/' + f + '"')
      .join(";"),
    resolveDir: process.cwd(),
  },
  platform: "node",
  format: "cjs",
  write: false,
  bundle: true,
  external: ["typescript", "react", "react-dom"],
  loader: { ".css": "empty" },
});
const lib = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  lib,
  lib.exports,
  createRequire(import.meta.url),
);
const { EvidenceQueue, compareEvidence, evidenceByRevision, analyzeEvidence, BusinessEvidence, EvidencePanel } =
  lib.exports;
const ref = (file, line = 1) => ({ file, line, endLine: line });
function snapshot(labels = ["Local.pick"], extra = {}) {
  const targets = labels.map((n) => ref(n + ".py"));
  return {
    snapshot: "test",
    hashes: Object.fromEntries(["app.py", ...targets.map((r) => r.file)].map((f) => [f, f])),
    pycg: true,
    warnings: [],
    findings: [
      {
        consumer: "Checkout.run:store.pick",
        kind: "call",
        producer: { name: "PyCG", rule: "dispatch" },
        status: "candidate",
        site: ref("app.py"),
        targets,
        support: labels.map((_, i) => ref("app.py", 2 + i)),
        conditions: [ref("app.py", 4)],
        conflicts: [],
        labels,
        assembled: true,
        ...extra,
      },
    ],
  };
}
const view = (now, base = snapshot()) => compareEvidence(now, base, 2, 1);
const both = ["Local.pick", "Service.pick"];
test("one consumer with two assembled alternatives preserves the original target", () => {
  const current = snapshot(both);
  const report = view(current);
  const item = report.items[0];
  assert.equal(item.change, "optional");
  assert.deepEqual(item.added, [1]);
  assert.equal(report.calls, 1);
  assert.match(renderToStaticMarkup(createElement(EvidencePanel, { report })), /新增可选实现，原路径仍保留/);
  assert.equal(view(snapshot(both, { assembled: false })).items[0].change, "added");
  assert.equal(view(snapshot(both, { partial: true })).items[0].change, "coverage");
  assert.equal(view({ ...current, warnings: ["unavailable"] }).items[0].change, "coverage");
  assert.equal(view(snapshot(["Service.pick"])).items[0].change, "changed");
  assert.equal(view(snapshot(["Local.pick"], { signature: "different" })).items[0].change, "conditions");
  assert.equal(view(snapshot(both, { consumer: "Other.run:store.pick" })).items[0].change, undefined);
});
test("rename-only and equivalent calls never fabricate a replacement", () => {
  const moved = snapshot();
  moved.hashes["moved.py"] = moved.hashes["Local.pick.py"];
  delete moved.hashes["Local.pick.py"];
  moved.findings[0].targets = [ref("moved.py")];
  assert.deepEqual(view(moved).items, []);
  const ambiguous = snapshot(both);
  ambiguous.findings.push({ ...ambiguous.findings[0], site: ref("app.py", 6) });
  assert.ok(view(ambiguous).items.every((i) => !i.change));
});
test("only scoped evidence identifiers enter model packets and no uncertain edge is confirmed", () => {
  const rev = {
    id: 5,
    files: {
      "app.py": "s.pick()\ns = Local()\ns = Service()\nif mode: pass",
      "Local.pick.py": "def pick(): pass",
      "Service.pick.py": "def pick(): pass",
    },
  };
  const snap = snapshot(both);
  evidenceByRevision.set(rev, snap);
  const packet = new BusinessEvidence(rev, Object.keys(rev.files)).packet();
  assert.equal(packet.discovery.alternatives.length, 1);
  const choice = packet.discovery.alternatives[0];
  assert.equal(choice.targets.length, 2);
  assert.ok(
    [...choice.support, ...choice.targets, ...choice.conditions, choice.site].every((id) => packet.lines.has(id)),
  );
  assert.deepEqual(packet.discovery.calls, []);
  const limited = new BusinessEvidence(rev, ["app.py", "Local.pick.py"]).packet();
  assert.equal(limited.discovery.alternatives, undefined);
  assert.ok(!limited.text.includes("Service.pick.py"));
});
const revision = (id) => ({
  id,
  files: { "app.py": "def run(): pass" },
  indexes: { http: { structure: { links: [], files: [], entries: [] } } },
  changes: [],
});
test("saving while a batch runs skips the stale result and keeps the first baseline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-test-"));
  const runs = [],
    published = [];
  let started, release, done;
  const waiting = new Promise((r) => (started = r)),
    block = new Promise((r) => (release = r)),
    complete = new Promise((r) => (done = r));
  const compute = async (rev) => {
    runs.push(rev.id);
    if (rev.id === 1 && runs.length === 1) {
      started();
      await block;
    }
    return snapshot(rev.id > 1 ? both : undefined);
  };
  const queue = new EvidenceQueue(
    dir,
    dir,
    () => {
      published.push(queue.view);
      done();
    },
    compute,
    1,
  );
  t.after(() => {
    queue.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const scope = { scope: "all", paths: { include: [], exclude: [] } };
  queue.schedule(revision(1), scope);
  await waiting;
  queue.schedule(revision(2), scope);
  queue.schedule(revision(3), scope);
  release();
  await complete;
  assert.equal(published.length, 1);
  assert.equal(published[0].revision, 3);
  assert.equal(published[0].base, 1);
  assert.ok(!runs.includes(2));
  assert.equal(published[0].items[0].change, "optional");
});
test("missing optional runtime leaves the local index usable without running project code", async () => {
  const rev = revision(1);
  const result = await analyzeEvidence(
    rev,
    new Set(["app.py"]),
    {},
    join(tmpdir(), "missing-flowcarto-analyzer"),
    new AbortController().signal,
  );
  assert.equal(result.pycg, false);
  assert.ok(result.warnings.length);
  assert.ok(rev.indexes.http);
});
