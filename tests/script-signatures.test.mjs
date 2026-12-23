import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";

const bundle = await build({
  entryPoints: ["src/scriptStructure.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const mod = { exports: {} };
const require = createRequire(import.meta.url);
new Function("module", "exports", "require", bundle.outputFiles[0].text)(mod, mod.exports, (id) => require(id));
const { scriptStructure } = mod.exports;

const call = (structure, file, label) =>
  structure.links.find(
    (link) => link.kind === "call" && link.target && link.source.file === file && (!label || link.label === label),
  );

test("resolved signatures prefer a local implementation, including import aliases", () => {
  const source = {
    "src/view/entry.ts":
      "import { convert as format } from '@logic/format';\nexport const run = (value: string) => format(value);\n",
    "src/logic/format.ts": "export function convert(raw: string) { return raw.trim(); }\n",
  };
  const settings = {
    "tsconfig.json": '{"compilerOptions":{"paths":{"@logic/*":["src/logic/*"]}}}',
  };
  const { links } = scriptStructure(source, settings);
  const edge = call({ links }, "src/view/entry.ts");
  assert.equal(edge.label, "format");
  assert.equal(edge.target.file, "src/logic/format.ts");
  const row = source["src/view/entry.ts"].split("\n")[1];
  const fragment = "format(value)";
  assert.equal(edge.source.line, 2);
  assert.equal(edge.source.column, row.indexOf(fragment));
  assert.equal(edge.source.endColumn, row.indexOf(fragment) + fragment.length);
});

test("object shorthand and factory-returned members resolve to executable bodies", () => {
  const source = {
    "src/a.ts": [
      "function run(x: string) { return x; }",
      "const boxed = { run };",
      "export const useShorthand = () => boxed.run('x');",
      "function create() { return { go(n: number) { return n + 1; } }; }",
      "export const useFactory = () => create().go(2);",
    ].join("\n"),
  };
  const { links } = scriptStructure(source, {});
  const shorthand = call({ links }, "src/a.ts", "boxed.run");
  const factory = call({ links }, "src/a.ts", "create().go");
  assert.equal(shorthand.target.file, "src/a.ts");
  assert.equal(factory.target.file, "src/a.ts");
  assert.equal(shorthand.target.line, 1);
  assert.equal(factory.target.line, 4);
});

test("overload resolution follows the implementation body", () => {
  const source = {
    "src/pick.ts": [
      "export function pick(x: string): string;",
      "export function pick(x: number): number;",
      "export function pick(x: string | number) { return String(x); }",
      "export const run = () => pick('hi');",
    ].join("\n"),
  };
  const { links } = scriptStructure(source, {});
  const edge = call({ links }, "src/pick.ts");
  assert.equal(edge.label, "pick");
  assert.equal(edge.target.line, 3);
  assert.equal(edge.target.endLine, 3);
});

test("declarations without bodies, interfaces and ambiguous unions do not emit call edges", () => {
  const source = {
    "src/types.d.ts": "export declare function external(x: string): string;\n",
    "src/iface.ts": [
      "export interface Service { run(): void; }",
      "export function invoke(s: Service) { s.run(); }",
    ].join("\n"),
    "src/union.ts": [
      "type Fn = ((x: string) => void) | ((x: number) => void);",
      "declare const choose: Fn;",
      "export const run = () => choose('a');",
    ].join("\n"),
    "src/main.ts":
      "import { external } from './types'; import { invoke } from './iface'; export const boot = () => { external('x'); invoke({ run() {} }); };",
  };
  const { links } = scriptStructure(source, {});
  assert.equal(call({ links }, "src/main.ts", "external"), undefined);
  assert.equal(call({ links }, "src/iface.ts", "s.run"), undefined);
  assert.equal(call({ links }, "src/union.ts"), undefined);
  assert.ok(links.some((l) => l.source.file === "src/iface.ts" && l.unresolved && !l.target));
  const local = call({ links }, "src/main.ts", "invoke");
  assert.equal(local.target.file, "src/iface.ts");
});

test("require calls keep import wiring and skip definite external targets", () => {
  const source = {
    "src/loader.js": "const mod = require('./local.js');\nexport const load = () => mod.ready();\n",
    "src/local.js": "exports.ready = function ready() { return true; };",
  };
  const { links } = scriptStructure(source, {});
  assert.ok(links.some((link) => link.kind === "import" && link.label === "./local.js"));
  const edge = call({ links }, "src/loader.js", "mod.ready");
  assert.equal(edge.target.file, "src/local.js");
  assert.equal(edge.label, "mod.ready");
});

test("call source locations use UTF-16 columns with CRLF and non-ascii identifiers", () => {
  const crlf =
    "import { 处理 as format } from './svc.ts'\r\n" + "export const run = (值: string) => format(值 + '🙂')\r\n";
  const source = {
    "src/app.ts": crlf,
    "src/svc.ts": "export function 处理(输入: string) { return 输入; }\n",
  };
  const { links } = scriptStructure(source, {});
  const edge = call({ links }, "src/app.ts");
  assert.equal(edge.label, "format");
  const row = crlf.split("\r\n")[1];
  const fragment = "format(值 + '🙂')";
  assert.equal(edge.source.line, 2);
  assert.equal(edge.source.column, row.indexOf(fragment));
  assert.equal(edge.source.endColumn, row.indexOf(fragment) + fragment.length);
});

test("incremental reuse keeps file snapshots while links stay source-backed", () => {
  const text = "export function helper() { return 1; }\nexport const run = () => helper();\n";
  const name = "src/reuse.ts";
  const reusable = new Map([
    [
      name,
      {
        file: name,
        language: "TypeScript",
        symbols: [{ name: "cached-only", kind: "value", source: { file: name, line: 1, endLine: 1 } }],
      },
    ],
  ]);
  const { files, links } = scriptStructure({ [name]: text }, {}, undefined, reusable);
  assert.equal(files[0].symbols[0].name, "cached-only");
  const edge = call({ links }, name);
  assert.equal(edge.target.file, name);
  assert.equal(edge.source.column, edge.source.endColumn - "helper()".length);
});
