import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
  stdin: {
    contents: `
export {MapOverview} from "./src/view/mapOverview";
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
const { MapOverview, MapPath, MapReview, mapData, moduleProjection, emptyDesign } = instance.exports;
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
  return { data, review, current: data.modules[0] };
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
  assert.match(html, /待定位改动/);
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
  assert.match(render({ scope: "unplaced" }), /<h3>无法归属<\/h3>/);
  assert.match(render({ scope: "branches" }), /<h3>下单前校验<\/h3>/);
  assert.match(render({ moduleId: "a", itemKey: "both" }), /<h3>交接检查<\/h3>/);
  p.review.status = () => "confirmed";
  assert.match(render({ unread: true }), /无符合筛选/);
});
