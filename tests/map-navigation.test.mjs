import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
  stdin: {
    contents: `
export {CanvasSidebar, canvasOutline} from "./src/view/canvasSidebar";
export {LayerContext} from "./src/view/layerContext";
export {MapOverview} from "./src/view/mapOverview";
export {logicChanges, logicSummary} from "./src/view/logicChanges";
export {MapReview} from "./src/view/mapReview";
export {MapPath} from "./src/view/mapPath";
export {mapData} from "./src/view/mapData";
export {moduleProjection} from "./src/view/moduleProjection";
export {emptyDesign} from "./src/designRules";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  write: false,
  loader: { ".css": "empty" },
});
const instance = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  instance,
  instance.exports,
  createRequire(import.meta.url),
);
const { CanvasSidebar, canvasOutline, MapOverview, MapPath, MapReview, mapData, moduleProjection, emptyDesign } =
  instance.exports;
const ref = { file: "entry.ts", line: 2, endLine: 2, revision: 5 };
function fixture() {
  const node = (id, title, files) => ({ id, title, rule: "流程", evidence: [], capability: { key: id, files } });
  const layer = {
    nodes: [
      node("a", "下单", ["entry.ts"]),
      node("b", "发货", ["delivery.ts"]),
      { id: "extra", title: "重试", addition: "branch", evidence: [ref] },
    ],
    edges: [
      { from: 0, to: 2, integration: "branch", label: "推断分支", evidence: [ref] },
      { from: 0, to: 1, label: "传递订单", evidence: [] },
    ],
    architecture: { paths: [], dependencies: [], unassigned: ["other.ts"] },
  };
  const item = {
    key: "one",
    file: "entry.ts",
    kind: "added",
    headline: "下单前校验",
    direct: [],
    possible: [],
    after: ref,
  };
  const cross = {
    ...item,
    key: "both",
    headline: "交接检查",
    direct: [{ id: "b/child" }],
    after: { ...ref, line: 12, endLine: 12 },
  };
  const orphan = { ...item, key: "three", file: "other.ts", after: undefined, headline: "无法归属" };
  const items = [item, cross, orphan];
  const model = moduleProjection(layer, emptyDesign(), { items });
  const data = mapData(model, items);
  const review = { items, status: () => "new" };
  return { data, review, layer, model, current: data.modules[0] };
}
test("overview keeps module, branch and gap evidence distinct and preserves original edge indices", () => {
  const props = fixture(),
    { data } = props;
  assert.equal(data.modules.length, 2);
  assert.deepEqual(data.relations, [{ from: "a", to: "b", label: "传递订单", index: 1 }]);
  assert.deepEqual(
    data.modules.map((m) => m.items.length),
    [2, 1],
  );
  assert.deepEqual(data.branches, [data.items[0]]);
  assert.deepEqual(data.modules[0].branches, data.branches);
  assert.deepEqual(data.unplaced, [data.items[2]]);
  const html = renderToStaticMarkup(createElement(MapOverview, props));
  assert.match(html, /2 个主模块/);
  assert.match(html, /1 未读/);
  assert.match(html, /待定位改动/);
});
test("the parent and its actual upstream and downstream stay visible during drill-down", () => {
  const { layer } = fixture();
  const render = (index) =>
    renderToStaticMarkup(
      createElement(instance.exports.LayerContext, { shell: { path: "project", index, layer } }),
    );
  assert.match(render(0), /上层节点.*下单.*下游.*发货/);
  assert.match(render(1), /上游.*下单.*上层节点.*发货/);
  assert.doesNotMatch(render(0), /推断分支|重试|上游/);
  layer.nodes.push({ title: "归档" });
  assert.doesNotMatch(render(3), /同层|下游|上游/);
  layer.edges.push({ from: 0, to: 3 }, { from: 0, to: 3 }, { from: 3, to: 0, resume: true });
  assert.match(render(0), /切换下游节点.*发货.*归档/);
  assert.doesNotMatch(render(0), /上游|下游 · 3/);
});
test("one-sided paths only show real peers and preserve the module entry", () => {
  const p = fixture();
  const html = renderToStaticMarkup(createElement(MapPath, p));
  assert.match(html, /下游/);
  assert.match(html, /传递订单/);
  assert.doesNotMatch(html, />上游</);
  assert.match(html, /AI 分支 1/);
});
test("cross-module review retains chosen module and anchored item, supports gaps and branches", () => {
  const p = fixture();
  const render = (start) => renderToStaticMarkup(createElement(MapReview, { ...p, start }));
  const html = render({ moduleId: "b", itemKey: "both" });
  assert.match(html, /显示 1 \/ 3/);
  assert.match(html, /<h3>交接检查<\/h3>/);
  assert.match(render({ scope: "unplaced" }), /待定位改动 · 待核对 1 项/);
  assert.match(render({ scope: "branches" }), /AI 分支 · 待核对 1 项/);
  assert.match(render({ moduleId: "a", itemKey: "both" }), /<h3>交接检查<\/h3>/);
  p.review.status = () => "confirmed";
  assert.match(render({ unread: true }), /无符合筛选/);
});

test("business rules and source precede review, including when there are many changes", () => {
  const { model, review } = fixture();
  const step = { id: "accept", title: "确认库存", rule: "库存为零时拒绝下单", evidence: [ref] };
  const data = mapData(model, review.items, (i) => (i === 0 ? { nodes: [step] } : undefined));
  assert.deepEqual(data.modules[0].steps, [step]);
  assert.deepEqual(data.modules[1].steps, []);
  const render = (current) =>
    renderToStaticMarkup(
      createElement(MapPath, {
        data,
        current,
        review,
        renderEvidence: (refs) => createElement("pre", null, refs[0].file + ":" + refs[0].line),
      }),
    );
  const html = render(data.modules[0]);
  assert.match(html, /库存为零时拒绝下单/);
  assert.match(html, /aria-pressed="true">源码依据/);
  assert.match(html, /<pre>entry.ts:2<\/pre>/);
  assert.doesNotMatch(html, /下单前校验|接着审阅/);
  assert.match(render(data.modules[1]), /delivery.ts/);
  assert.match(render({ ...data.modules[1], pending: "尚缺证据", evidence: [ref] }), /尚缺证据[\s\S]*entry.ts:2/);
  const detail = renderToStaticMarkup(
    createElement(MapReview, { data, review, start: { itemKey: "one", moduleId: "a" } }),
  );
  assert.match(detail, /看业务逻辑 · 下单/);
  assert.match(detail, /查看源码 · entry.ts:2/);
});

test("the paired sidebar uses the same module definitions and exposes files before the first map", () => {
  const { layer } = fixture();
  const snapshot = {
    project: "商店",
    revision: 6,
    files: [{ path: "entry.ts", symbols: [], secret: "not part of the outline" }],
  };
  const render = (outline) => renderToStaticMarkup(createElement(CanvasSidebar, { outline }));
  const plain = canvasOutline(snapshot, undefined, emptyDesign());
  assert.match(render(plain), /暂无架构模块/);
  assert.match(render(plain), /entry.ts/);
  assert.ok(!JSON.stringify(plain).includes("secret"));
  const outline = canvasOutline(
    snapshot,
    { revision: 5, partial: true, layers: { project: layer } },
    emptyDesign(),
  );
  assert.deepEqual(
    outline.modules.map((m) => m.title),
    ["下单", "发货"],
  );
  assert.match(render(outline), /源码 R6 · 业务图 R5 · 部分覆盖/);
  assert.match(render(outline), /搜索模块、文件或函数/);
  assert.match(render(outline), /下单/);
});

test("176 hunks across 71 files become rule and dependency reviews, keeping every source once", () => {
  const { data, review } = fixture();
  const files = Array.from({ length: 71 }, (_, i) => "part" + i + ".ts");
  data.modules[0].files = files;
  const items = Array.from({ length: 176 }, (_, i) => ({
    ...data.items[0],
    key: String(i),
    topic: "save" + i,
    touched: i,
    file: files[i % 71],
    oldText: "private-source",
    newText: "new-source",
    direct: [{ id: "a/" + (i % 6), title: "规则" + (i % 6) }],
    fact: { summary: "数量 > 5 → 8", effect: "6 到 8 不再拦截" },
  }));
  const link = {
    action: "removed",
    kind: "call",
    caller: "submit",
    callee: "deliver",
    site: { file: files[0] },
    target: { file: "delivery.ts" },
  };
  items[0].connections = [link, { ...link, action: "added", callee: "schedule" }];
  items[1].fact = undefined;
  items[1].possible = [{ id: "b", title: "发货" }];
  items[2].explanation = { what: "新逻辑", risk: "可能延后发货" };
  const groups = instance.exports.logicChanges(items, data.modules);
  assert.equal(instance.exports.logicSummary(groups), "架构 1 项 · 逻辑 6 项 · 待核对 1 项");
  assert.deepEqual(
    groups.flatMap((g) => g.items).sort((a, b) => Number(a.key) - Number(b.key)),
    items,
  );
  assert.equal(groups.at(-1).items[0], items[1]);
  assert.equal(groups[0].points[0], "移除调用 · submit → 发货 · deliver");
  const html = renderToStaticMarkup(createElement(MapReview, { data: { ...data, items }, review, start: {} }));
  assert.match(html, /新增调用 · submit → 发货 · schedule/);
  assert.match(html, /数量 &gt; 5 → 8/);
  assert.match(html, /整项标为已读/);
  assert.doesNotMatch(html, /private-source|new-source|mr-diff/);
  assert.equal((html.match(/class="lr-entry"/g) ?? []).length, 8);
});

test("distinct rules stay reachable beyond the initial 12 and unread filtering keeps whole groups", () => {
  const { data, review } = fixture();
  data.items = Array.from({ length: 16 }, (_, i) => ({
    ...data.items[0],
    key: String(i),
    direct: [{ id: "a/" + (i % 15), title: "规则" + (i % 15) }],
    fact: { summary: "调整上限" },
  }));
  const render = (start) => renderToStaticMarkup(createElement(MapReview, { data, review, start }));
  const html = render({});
  assert.equal((html.match(/class="lr-entry"/g) ?? []).length, 12);
  assert.match(html, /还有 3 项/);
  review.status = (c) => (c.key === "15" ? "again" : "confirmed");
  const unread = render({ unread: true });
  assert.match(unread, /再次修改/);
  assert.match(unread, /1 个文件 · 2 处/);
  assert.equal((unread.match(/class="lr-entry"/g) ?? []).length, 1);
});
