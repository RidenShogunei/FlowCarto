import { build } from "esbuild";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";

const localCacheWrites = { ...fs };
const load = createRequire(import.meta.url);
const code = await build({
  stdin: {
    contents: 'export * from "./src/canvasIndex";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const mod = { exports: {} };
new Function("require", "module", "exports", "__dirname", "__filename", code.outputFiles[0].text)(
  (id) => (id === "node:fs/promises" ? localCacheWrites : load(id)),
  mod,
  mod.exports,
  process.cwd(),
  join(process.cwd(), "index-recovery.cjs"),
);
const { CanvasIndex } = mod.exports;

const key = "c".repeat(64);
const files = {
  "app.js": "export function run(){return 1}",
  "tsconfig.json": "{}",
};

test("transient save failures retry, clear notices on success, and restore the persisted snapshot", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowcarto-index-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const notices = [];
  const original = localCacheWrites.writeFile;
  let attempts = 0;
  localCacheWrites.writeFile = async (...args) => {
    if (++attempts <= 2) {
      const err = new Error("EBUSY");
      err.code = "EBUSY";
      throw err;
    }
    return original(...args);
  };
  t.after(() => {
    localCacheWrites.writeFile = original;
  });
  const index = new CanvasIndex(key, (m) => notices.push(m), dir);
  const snapshot = { files, inventory: {}, unavailable: [] };
  const parsed = [];
  await index.prepare(files);
  index.analyze(snapshot, parsed);
  index.finish(snapshot, undefined, parsed, []);
  await index.flush();
  assert.equal(index.error, undefined);
  assert.deepEqual(notices, []);
  assert.ok(attempts >= 3);
  const restored = new CanvasIndex(key, (m) => notices.push(m), dir);
  await restored.open();
  const reused = [];
  restored.analyze(snapshot, reused);
  assert.deepEqual(reused, []);
});

test("book and syntax failures stay distinct and clear when each store recovers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowcarto-index-faults-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const notices = [];
  const notify = (message) => notices.push(message);
  const original = localCacheWrites.writeFile;
  const py = { ...files, "main.py": "def run():\n    return 1\n" };
  t.after(() => {
    localCacheWrites.writeFile = original;
  });
  let failBook = true;
  localCacheWrites.writeFile = async (path, ...rest) => {
    if (failBook && !String(path).includes("syntax")) {
      const err = new Error("EBUSY");
      err.code = "EBUSY";
      throw err;
    }
    if (String(path).includes("syntax")) {
      const err = new Error("EACCES");
      err.code = "EACCES";
      throw err;
    }
    return original(path, ...rest);
  };
  const index = new CanvasIndex(key, notify, dir);
  await index.open();
  const parsed = [];
  await index.prepare(py);
  const changed = { ...py, "main.py": "def run():\n    return 2\n" };
  const changedSnap = { files: changed, inventory: {}, unavailable: [] };
  await index.prepare(changed);
  index.analyze(changedSnap, parsed);
  index.finish(changedSnap, undefined, parsed, []);
  await index.flush();
  const combined = notices.at(-1);
  assert.ok(combined.includes("结构索引"));
  assert.ok(combined.includes("语法缓存"));

  failBook = false;
  index.finish(changedSnap, undefined, parsed, []);
  await index.flush();
  assert.match(index.error, /语法缓存/);
  assert.doesNotMatch(index.error, /结构索引/);
  localCacheWrites.writeFile = original;
  notices.length = 0;
  index.analyze(changedSnap, parsed);
  index.finish(changedSnap, undefined, parsed, []);
  await index.flush();
  assert.equal(index.error, undefined);
  assert.deepEqual(notices, [undefined]);
});
