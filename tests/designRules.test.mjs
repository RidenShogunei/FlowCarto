import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
const bundle = await build({
  stdin: {
    contents: 'export * from "./src/designStore";export * from "./src/designRules";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const lib = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  lib,
  lib.exports,
  createRequire(import.meta.url),
);
const {
  applyDesign,
  deterministicGroupId,
  editDesign,
  emptyDesign,
  interpretDesign,
  parseDesign,
  projectStorageKey,
  readDesign,
  saveDesign,
} = lib.exports;

const modules = [
  { id: "ui", title: "前端页面", files: ["src/ui.tsx"] },
  { id: "svc", title: "订单服务", files: ["src/order.ts", "src/cart.ts"] },
  { id: "db", title: "数据库", files: ["src/db.ts"] },
];

const mlModules = [
  { id: "sft", title: "SFT", files: ["train/sft.py"] },
  { id: "memory", title: "Memory", files: ["train/memory.py"] },
  { id: "pipe", title: "训练管线", files: ["train/pipeline.py"] },
];

test("parseDesign rejects proto keys, traversal paths and oversize payloads", () => {
  const base = emptyDesign();
  assert.deepEqual(parseDesign(base), base);
  assert.throws(() => parseDesign({ version: 1, guidance: "", operations: [], extra: 1 }), /未知字段/);
  assert.throws(
    () =>
      parseDesign({
        version: 1,
        guidance: "",
        operations: [{ op: "assign", id: "ui", files: ["../secret"] }],
      }),
    /\.\./,
  );
  const polluted = JSON.parse(
    '{"version":1,"guidance":"","operations":[{"op":"rename","id":"ui","title":"x","constructor":1}]}',
  );
  assert.throws(() => parseDesign(polluted), /未知字段/);
});

test("applyDesign applies rename, empty group split, assign, forbid and unresolved indices", () => {
  const split = {
    version: 1,
    guidance: "split demo",
    operations: [
      { op: "group", id: "split-a", title: "拆分A", members: [] },
      { op: "assign", id: "split-a", files: ["src/order.ts"] },
      { op: "rename", id: "missing", title: "不存在" },
      { op: "forbid", id: "ui", target: "db" },
      { op: "describe", id: "svc", detail: "核心流程" },
    ],
  };
  const result = applyDesign(split, modules);
  assert.deepEqual(result.unresolved, [2]);
  assert.deepEqual(result.constraints, [{ from: "ui", to: "db" }]);
  const group = result.modules.find((m) => m.id === "split-a");
  assert.equal(group?.group, true);
  assert.deepEqual(group?.files, ["src/order.ts"]);
  assert.deepEqual(result.modules.find((m) => m.id === "svc")?.files, ["src/cart.ts"]);
  assert.equal(result.modules.find((m) => m.id === "svc")?.detail, "核心流程");
});

test("replay of new ops on original base matches editDesign plus applyDesign", () => {
  const design = emptyDesign();
  const newOps = [
    { op: "rename", id: "ui", title: "界面" },
    {
      op: "group",
      id: deterministicGroupId(["svc", "ui"]),
      title: "核心域",
      members: ["svc", "ui"],
    },
    { op: "assign", id: "svc", files: ["src/ui.tsx"] },
  ];
  const edited = editDesign(design, newOps, modules);
  const merged = applyDesign(edited, modules);
  const replay = applyDesign({ version: 1, guidance: "", operations: newOps }, modules);
  assert.deepEqual(replay.unresolved, []);
  assert.deepEqual(
    merged.modules.map(({ id, title, files, parent, group, detail }) => ({
      id,
      title,
      files,
      parent,
      group,
      detail,
    })),
    replay.modules.map(({ id, title, files, parent, group, detail }) => ({
      id,
      title,
      files,
      parent,
      group,
      detail,
    })),
  );
  assert.deepEqual(merged.constraints, replay.constraints);
});

test("nested groups and ungroup keep child modules and their files", () => {
  const gidOuter = "outer";
  const gidInner = "inner";
  const design = {
    version: 1,
    guidance: "",
    operations: [
      { op: "group", id: gidInner, title: "内组", members: ["ui", "svc"] },
      { op: "group", id: gidOuter, title: "外组", members: [gidInner, "db"] },
    ],
  };
  let { modules: state } = applyDesign(design, modules);
  assert.equal(state.find((m) => m.id === "ui")?.parent, gidInner);
  assert.equal(state.find((m) => m.id === gidInner)?.parent, gidOuter);

  const dissolved = applyDesign(
    { version: 1, guidance: "", operations: [...design.operations, { op: "ungroup", id: gidOuter }] },
    modules,
  );
  assert.ok(!dissolved.modules.some((m) => m.id === gidOuter));
  assert.ok(dissolved.modules.some((m) => m.id === gidInner && m.group));
  assert.equal(dissolved.modules.find((m) => m.id === "ui")?.parent, gidInner);
  assert.deepEqual(dissolved.modules.find((m) => m.id === "svc")?.files, modules[1].files);
});

test("ungroup rejects virtual groups with directly assigned files", () => {
  const base = {
    version: 1,
    guidance: "",
    operations: [
      { op: "group", id: "g1", title: "带文件组", members: [] },
      { op: "assign", id: "g1", files: ["src/db.ts"] },
    ],
  };
  assert.throws(() => editDesign(base, [{ op: "ungroup", id: "g1" }], modules), /迁到/);
  const movable = editDesign(
    base,
    [
      { op: "assign", id: "ui", files: ["src/db.ts"] },
      { op: "ungroup", id: "g1" },
    ],
    modules,
  );
  const after = applyDesign(movable, modules);
  assert.ok(!after.modules.some((m) => m.id === "g1"));
  assert.deepEqual(after.modules.find((m) => m.id === "ui")?.files, ["src/ui.tsx", "src/db.ts"]);
});

test("editDesign rejects colliding group id and group cycles", () => {
  assert.throws(
    () => editDesign(emptyDesign(), [{ op: "group", id: "ui", title: "坏组", members: ["svc", "db"] }], modules),
    /普通模块/,
  );
  const nested = editDesign(
    emptyDesign(),
    [
      { op: "group", id: "g1", title: "一层", members: ["ui", "svc"] },
      { op: "group", id: "g2", title: "二层", members: ["g1", "db"] },
    ],
    modules,
  );
  assert.throws(
    () => editDesign(nested, [{ op: "group", id: "g1", title: "环", members: ["g2"] }], modules),
    /循环|祖先/,
  );
});

test("editDesign validates new operations and keeps immutable history", () => {
  const design = emptyDesign();
  const rename = { op: "rename", id: "ui", title: "界面" };
  const next = editDesign(design, [rename], modules);
  assert.notEqual(next.operations, design.operations);
  assert.deepEqual(next.operations, [rename]);
  assert.throws(
    () => editDesign(design, [{ op: "assign", id: "ui", files: ["missing.ts"] }], modules),
    /未在任何模块中找到/,
  );
});

test("interpretDesign maps Chinese instructions without applying them", () => {
  const rename = interpretDesign("将「订单服务」重命名为「下单流程」", modules);
  assert.deepEqual(rename, [{ op: "rename", id: "svc", title: "下单流程" }]);
  const group = interpretDesign("将「订单服务」「前端页面」分为一组，命名为「核心域」", modules);
  assert.equal(group.length, 1);
  assert.equal(group[0].op, "group");
  assert.equal(group[0].id, deterministicGroupId(["svc", "ui"]));
  assert.match(group[0].id, /^G-[0-9A-Z]+$/);
  assert.deepEqual(group[0].members, ["svc", "ui"]);
  const forbid = interpretDesign("禁止「前端页面」依赖「数据库」", modules);
  assert.deepEqual(forbid, [{ op: "forbid", id: "ui", target: "db" }]);
  assert.throws(() => interpretDesign("重命名 不存在 为 新名", modules), /未找到标题/);

  const parentGroup = interpretDesign("把 SFT 和 Memory 放到一个叫个性化能力的上级模块下面", mlModules);
  assert.equal(parentGroup.length, 1);
  assert.equal(parentGroup[0].title, "个性化能力");
  assert.deepEqual(parentGroup[0].members, ["sft", "memory"]);
  const independent = interpretDesign("Memory 应该独立于训练管线", mlModules);
  assert.deepEqual(independent, [{ op: "forbid", id: "memory", target: "pipe" }]);
});

test("instructions in the editor preserve the full name and the dependency direction", () => {
  const names = [
    { ...modules[0], title: "订单" },
    { ...modules[1], title: "库存" },
  ];
  assert.equal(interpretDesign("把订单和库存合并为交易", names)[0].title, "交易");
  assert.equal(interpretDesign("把 SFT 和 Memory 归在个性化能力下。", mlModules)[0].title, "个性化能力");
  assert.equal(interpretDesign("把库存改名为存货", names)[0].title, "存货");
  assert.equal(interpretDesign("禁止订单访问库存", names)[0].target, "svc");
  assert.deepEqual(interpretDesign("训练管线不能直接读取 Memory", mlModules), [
    { op: "forbid", id: "pipe", target: "memory" },
  ]);
  assert.throws(
    () => parseDesign({ version: 1, operations: [{ op: "rename", id: "db", title: "test", files: [] }] }),
    /未知字段/,
  );
});
test("portable relative anchors reattach only to unique matches after a rebuild", () => {
  const edited = editDesign(emptyDesign(), [{ op: "rename", id: "svc", title: "下单" }], modules);
  const saved = parseDesign(JSON.parse(JSON.stringify(edited)));
  const changed = { ...modules[1], id: "other", files: [...modules[1].files, "src/price.ts"] };
  assert.equal(applyDesign(saved, [changed]).modules[0].title, "下单");
  assert.deepEqual(applyDesign(saved, [changed, { ...changed, id: "ambiguous" }]).unresolved, [0]);
  assert.deepEqual(applyDesign(saved, [{ ...changed, files: ["src/cart.ts"] }]).unresolved, [0]);
  assert.throws(() => parseDesign({ ...saved, anchors: [{ id: "svc", files: ["../outside"] }] }), /相对/);
});

test("designStore saves and reads with revision compare-and-swap in temp home", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "flowcarto-design-home-"));
  const root = await mkdtemp(join(tmpdir(), "flowcarto-design-root-"));
  t.after(() => rm(home, { recursive: true, force: true }).then(() => rm(root, { recursive: true, force: true })));
  const prev = process.env.FLOWCARTO_DESIGN_HOME;
  process.env.FLOWCARTO_DESIGN_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.FLOWCARTO_DESIGN_HOME;
    else process.env.FLOWCARTO_DESIGN_HOME = prev;
  });

  const first = readDesign(root);
  assert.deepEqual(first.design, emptyDesign());
  const edited = editDesign(first.design, [{ op: "rename", id: "ui", title: "界面" }], modules);
  const saved = saveDesign(root, first.revision, edited);
  assert.notEqual(saved.revision, first.revision);
  const again = readDesign(root);
  assert.equal(again.revision, saved.revision);
  assert.throws(() => saveDesign(root, first.revision, edited), /其他进程更新/);
  assert.throws(() => saveDesign(root, first.revision, again.design), /其他进程更新/);
});

test("designStore rejects corrupt snapshots", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "flowcarto-design-home-"));
  const root = await mkdtemp(join(tmpdir(), "flowcarto-design-root-"));
  t.after(() => rm(home, { recursive: true, force: true }).then(() => rm(root, { recursive: true, force: true })));
  process.env.FLOWCARTO_DESIGN_HOME = home;
  const first = readDesign(root);
  saveDesign(root, first.revision, { ...emptyDesign(), guidance: "ok" });
  const path = join(home, projectStorageKey(root) + ".json");
  const record = JSON.parse(readFileSync(path, "utf8"));
  record.revision = "deadbeef";
  writeFileSync(path, JSON.stringify(record));
  assert.throws(() => readDesign(root), /损坏/);
});
