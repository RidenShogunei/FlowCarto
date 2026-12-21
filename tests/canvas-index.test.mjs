import { build } from "esbuild";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

const code = await build({
  stdin: {
    contents: 'export * from "./src/canvasIndex"; export * from "./src/codexAnalysis";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const mod = { exports: {} };
new Function("require", "module", "exports", "__dirname", "__filename", code.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
  process.cwd(),
  join(process.cwd(), "index.cjs"),
);
const { CanvasIndex, analyzeSnapshot } = mod.exports;
const clean = (value) => JSON.parse(JSON.stringify(value));
const files = {
  "view.tsx": 'import {Bill} from "@/exports"; export const view=<Bill total={1}/>;',
  "entry.js": 'import {pay} from "./billing"; export function start(){return pay(15)}',
  "exports.ts": 'export {Bill} from "./billing"',
  "billing.tsx":
    "export function Bill({total}){return pay(total)}\nexport function pay(amount=10){if(amount>9)return 1;return 0}",
  "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }),
  "main.py": "from finance import pay\n\ndef order():\n    return pay(3)\n",
  "finance.py": "def pay(amount=3):\n    return amount > 2\n",
  "literal.py": "B=b'abc'\nX=3j\nY=...\nZ=12345678901234567890123\n",
};

test(
  "saved script and Python trees relink like a fresh program without reparsing unchanged files",
  { timeout: 180_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "flowcarto-structures-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const key = "b".repeat(64),
      errors = [];
    const open = () => new CanvasIndex(key, (e) => errors.push(e), dir);
    let index = open();
    async function scan(input, expected) {
      const parsed = [],
        snapshot = { files: input, inventory: {}, unavailable: [] };
      await index.prepare(input);
      const answer = index.analyze(snapshot, parsed);
      const stats = index.finish(snapshot, undefined, parsed, []);
      assert.deepEqual(stats.parsed.sort(), expected.sort());
      assert.ok(answer.pythonIndex);
      const cold = analyzeSnapshot(snapshot);
      assert.deepEqual(clean(answer), clean(cold));
      return answer;
    }
    await index.open();
    const sources = Object.keys(files).filter((f) => !f.endsWith(".json"));
    const orig = await scan(files, sources);
    assert.ok(orig.resolved.some((e) => e.source.file === "entry.js" && e.target.file === "billing.tsx"));
    await index.flush();
    index = open();
    await index.open();
    await scan(files, []);
    const moved = { ...files, "billing.tsx": "\n" + files["billing.tsx"].replace("amount=10", "amount=40") };
    const revision = await scan(moved, ["billing.tsx"]);
    assert.ok(revision.resolved.some((e) => e.source.file === "entry.js" && e.target.line === 3));
    await index.flush();
    index = open();
    await index.open();
    const python = { ...moved, "finance.py": "\n" + files["finance.py"] };
    await scan(python, ["finance.py"]);
    const deleted = { ...python };
    delete deleted["billing.tsx"];
    delete deleted["finance.py"];
    const gone = await scan(deleted, []);
    assert.ok(!gone.resolved.some((e) => e.target.file === "billing.tsx" || e.target.file === "finance.py"));
    const changed = {
      ...deleted,
      "tsconfig.json": "{}",
      "extra.ts": "export const max=3;",
      "bad.py": "def broken(",
    };
    await scan(changed, ["extra.ts", "bad.py"]);
    await scan({ ...changed, "tsconfig.json": files["tsconfig.json"] }, []);
    await index.flush();
    assert.deepEqual(errors, []);
    await writeFile(join(dir, key + ".gz"), "damaged");
    index = open();
    await index.open();
    await scan(changed, []);
    assert.ok(errors.some((e) => e.includes("不可读")));
    await index.clear();
    await scan(files, sources);
    await index.flush();
  },
);
