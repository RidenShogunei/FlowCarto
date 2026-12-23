import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
  stdin: {
    contents:
      'export { ReviewBar,feedbackText } from "./src/view/reviewBar";export * from "./src/view/reviewProgress";export * from "./src/view/changeScope";export * from "./src/reviewStore";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  loader: { ".css": "empty" },
  packages: "external",
});
const instance = { exports: {} };
const require = createRequire(import.meta.url);
new Function("module", "exports", "require", bundle.outputFiles[0].text)(instance, instance.exports, (id) =>
  id.endsWith(".css") ? {} : require(id),
);
const { ReviewBar, feedbackText, progress, visitRecord, statusOf, reviews, relatedEdits } = instance.exports;

const sample = {
  key: "a1",
  file: "src/orders.py",
  kind: "edited",
  touched: 2,
  topic: "pricing",
  headline: "调整大单门槛",
  oldText: 'raise ValueError("secret-token-abc")\n',
  newText: "raise ValueError('大单')\n",
  clipped: false,
  direct: [],
  possible: [],
  explanation: {
    what: "大单判定阈值从 100 调整为 200。",
    risk: "可能影响报价分支是否触发。",
    parentTitle: "计算金额",
  },
};

test("ReviewBar renders counters, filters and detail without code hunks", () => {
  const marks = [];
  const focus = [];
  const status = (item) => (item.key === sample.key ? "new" : "seen");
  const html = renderToStaticMarkup(
    createElement(ReviewBar, {
      items: [sample],
      status,
      mark: (item, value) => marks.push([item.key, value]),
      markAll: () => marks.push(["all", "seen"]),
      filter: "all",
      setFilter: () => {},
      onFocus: (item) => focus.push(item?.key ?? null),
      locateFile: () => {},
    }),
  );
  for (const label of ["审阅进度", "未读 1", "有改动", "下一处未读", "复制待办反馈", "[未读]", "调整大单门槛"])
    assert.ok(html.includes(label), label);
  assert.ok(!html.includes("secret-token"), "must not render raw code");
  assert.ok(!html.includes(sample.oldText.trim()), "must not render oldText");
});

test("all module edits remain accessible without colouring unrelated steps or confirming them", () => {
  const { drillScope, localRows, signals } = instance.exports;
  const file = sample.file,
    parent = { id: "o/p", capability: { files: [file] }, title: "业务模块", evidence: [] };
  const source = { file, line: 9, endLine: 9, revision: 1 };
  const child = { id: "o/p/r", title: "发票", evidence: [source] };
  const items = [
    {
      ...sample,
      before: { ...source, line: 1, endLine: 1 },
      possible: [{ id: child.id, title: child.title, why: "同文件" }],
    },
    { ...sample, key: "b", before: source },
    { ...sample, key: "c", file: "other.py" },
  ];
  const scope = drillScope(parent, { nodes: [child] }, { items });
  assert.equal(scope.exact, 1);
  assert.equal(scope.other.length, 1);
  assert.deepEqual(
    scope.rows.map((r) => r.item),
    localRows(parent, { items }),
  );
  assert.equal(signals(items[0]).length, 0);
  const props = {
    items: scope.rows.map((r) => r.item),
    status: () => "new",
    mark: () => assert.fail(),
    filter: "all",
    scope,
    parentTitle: parent.title,
  };
  const html = renderToStaticMarkup(createElement(ReviewBar, props));
  for (const label of ["未定位到步骤 1 处", "业务模块", "已看 0/2", "调整大单门槛", "orders.py"])
    assert.ok(html.includes(label), label);
  assert.ok(!html.includes("other.py"));
  assert.equal(drillScope(parent, { nodes: [] }, { items }).rows.length, 2);
});
test("conditional decisions show the reason while weak hints, exclusions and model suggestions stay off the map", () => {
  const { signals, drillScope } = instance.exports;
  const effect = { id: "o/checkout", status: "conditional", when: "确认订单", reason: "扣减积分" };
  const step = { id: "o/p/r", status: "step", reason: "调整折扣" };
  const edit = {
    ...sample,
    possible: [{ id: "o/z", site: { line: 6 }, why: "同一入口" }],
    explanation: { ...sample.explanation, judgments: [effect, step, { id: "o/z", status: "excluded" }] },
  };
  assert.deepEqual(
    signals(edit).map((s) => s.label),
    ["条件影响", "AI 定位"],
  );
  const result = drillScope(
    { id: "o/p", title: "定价", evidence: [] },
    { nodes: [{ id: "o/p/r", title: "折扣", evidence: [] }] },
    { items: [edit] },
  );
  assert.equal(result.rows[0].label, "AI 定位 · 折扣");
  assert.equal(result.exact, 0);
  assert.equal(result.other.length, 0);
});
test("ReviewBar shows empty state", () => {
  const html = renderToStaticMarkup(
    createElement(ReviewBar, {
      items: [],
      status: () => "new",
      mark: () => {},
      markAll: () => {},
      filter: "all",
      setFilter: () => {},
      onFocus: () => {},
    }),
  );
  assert.ok(html.includes("本轮暂无业务改动"));
});

test("drilling into a group does not read its children; edits reset only the affected child", () => {
  const a = { ...sample, key: "a".repeat(20), reviewVersion: "10", direct: [{ id: "project/2/1" }] };
  const b = { ...a, key: "b".repeat(20), direct: [{ id: "project/2/2" }] };
  const group = { id: "project/2", evidence: [] };
  assert.deepEqual(relatedEdits(group, [a, b]), [a, b]);
  assert.deepEqual(relatedEdits({ ...group, id: "project/2/1" }, [a, b]), [a]);
  const visit = visitRecord(group, [a, b]);
  const records = new Map([[visit.key, visit]]);
  const view = (items, filter = "all") => progress(items, (item) => statusOf(records, item), true, filter);
  assert.equal(view([a, b]).tone, "visited");
  assert.equal(view([a, b]).read, 0);
  assert.deepEqual(visit, visitRecord(group, [b, a]));
  records.set(a.key, { version: "10", value: "seen" });
  assert.equal(view([a, b]).text, "已看 1/2");
  assert.ok(view([a], "unread").dim);
  records.set(b.key, { version: "10", value: "todo" });
  assert.equal(view([a, b]).tone, "todo");
  assert.equal(view([a, b], "unread").dim, true);
  assert.equal(view([a, b], "todo").dim, false);
  const newer = { ...a, reviewVersion: "11" };
  assert.equal(view([newer, b]).tone, "again");
  assert.equal(view([newer, b]).read, 1);
  assert.equal(view([newer, b]).todo, 1);
  assert.equal(view([]).tone, undefined);
  assert.notEqual(visit.version, visitRecord(group, [newer, b]).version);
});
test("review file persists per real project, merges decisions and omits source", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fc-review-"));
  const prev = process.env.FLOWCARTO_DESIGN_HOME;
  process.env.FLOWCARTO_DESIGN_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.FLOWCARTO_DESIGN_HOME;
    else process.env.FLOWCARTO_DESIGN_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  const one = { key: "a".repeat(20), version: "1", value: "confirmed" };
  const two = { ...one, key: "b".repeat(20), value: "todo" };
  assert.deepEqual(reviews(dir, [{ ...one, source: sample.oldText }]), [one]);
  assert.deepEqual(reviews(dir, [two]), [one, two]);
  assert.deepEqual(reviews(dir, [{ ...one, value: "seen" }]), [one, two]);
  assert.deepEqual(reviews(join(dir, "other")), []);
  assert.throws(() => reviews(dir, [{ ...two, value: "bad" }]));
  assert.deepEqual(reviews(dir, [{ ...one, value: "new" }]), [two]);
  assert.deepEqual(reviews(dir), [two]);
  const later = { ...two, version: "later", value: "confirmed" };
  assert.deepEqual(reviews(dir, [later]), [two, later]);
  assert.deepEqual(reviews(dir, [{ ...two, value: "seen" }]), [two, later]);
  assert.deepEqual(reviews(dir, [{ ...two, value: "new" }]), [later]);
  const previous = { ...two, value: "seen" };
  assert.deepEqual(reviews(dir, [previous]), [later, previous]);
  const all = instance.exports.reviewIndex(reviews(dir));
  assert.equal(instance.exports.statusOf(all, { key: two.key, reviewVersion: "later" }), "confirmed");
  assert.equal(instance.exports.statusOf(all, { key: two.key, reviewVersion: "1" }), "seen");
  assert.equal(instance.exports.statusOf(all, { key: two.key, reviewVersion: "other" }), "again");
});
test("feedback includes only manually flagged locations with no snippets or explanations", () => {
  const text = feedbackText([sample, { ...sample, file: "other.js", key: "not-read" }], (i) =>
    i === sample ? "todo" : "new",
  );
  assert.match(text, /orders.py:1/);
  assert.doesNotMatch(text, /secret-token|other.js|ValueError|大单/);
});
