import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmedOutsideIndex, scanSources } from "../src/workspaceSources.ts";
import assert from "node:assert/strict";
import { scriptStructure } from "../src/scriptStructure.ts";
import { relationChanges } from "../src/relationChanges.ts";
import { httpArchitecture } from "../src/httpArchitecture.ts";
import { Session } from "../src/session.ts";
import { LatestWork } from "../src/latestWork.ts";
import { architectureMermaid, evidenceJson, scenesMarkdown } from "../src/analysisExport.ts";

test("new JS and TS modules produce source-backed links before a server exists", () => {
  const source = {
    "src/view/entry.ts":
      "import { convert as format } from '@logic/format';\nimport type { Input } from '@logic/types';\nexport const run = (value: Input) => format(value.text);\n",
    "src/logic/format.ts": "export function convert(raw: string) { return raw.trim(); }\n",
    "src/logic/types.ts": "export interface Input { text: string }\n",
    "src/missing.js": "import { impossible } from './missing-file.js';\n",
  };
  const settings = {
    "tsconfig.json": '{ /* JSONC */ "compilerOptions":{"paths":{"@logic/*":["src/logic/*"]}} }',
    "package.json": JSON.stringify({ main: "./src/view/entry.ts" }),
  };
  const found = scriptStructure(source, settings);
  const call = found.links.find((link) => link.kind === "call");
  assert.equal(call.label, "format");
  assert.deepEqual(call.details, ["raw ← value.text"]);
  assert.deepEqual(call.source, { file: "src/view/entry.ts", line: 3, endLine: 3, column: 37, endColumn: 55 });
  assert.equal(call.target.file, "src/logic/format.ts");
  assert.equal(found.links.find((l) => l.kind === "type").target.file, "src/logic/types.ts");
  assert.equal(found.links.find((l) => l.label === "./missing-file.js").unresolved, true);
  assert.equal(found.entries[0].source.file, "src/view/entry.ts");
});

test("TanStack file-route entries use the declared route id and point to the exporting declaration", () => {
  const files = {
    "routes/internal.tsx":
      "import {createFileRoute as route} from '@tanstack/react-router';\nexport const Route=route('/_layout/item')({});",
    "routes/unrelated.ts": "import {route} from 'other-router';\nexport const Route=route('/wrong')({});",
    "routes/local.tsx":
      "import {createFileRoute} from '@tanstack/react-router';\nconst Route=createFileRoute('/private')({});",
  };
  assert.deepEqual(scriptStructure(files, {}).entries, [
    {
      title: "页面路由 /_layout/item",
      kind: "page",
      source: { file: "routes/internal.tsx", line: 2, endLine: 2 },
    },
  ]);
});

test("exports include snapshot identity and line citations and escape graph labels and Markdown", () => {
  const revision = {
    id: 7,
    parent: 6,
    createdAt: 0,
    git: { kind: "git", branch: "current", commit: "a".repeat(40), dirty: true },
  };
  const evidence = { revision: 6, file: "src/warehouse.py", line: 3, endLine: 4 };
  const target = { file: "src/count.py", line: 1, endLine: 1 };
  const arch = {
    revision: 7,
    files: [
      { file: evidence.file, language: "Python", symbols: [] },
      { file: target.file, language: "Python", symbols: [] },
    ],
    links: [{ kind: "call", source: evidence, target, label: 'check("|")' }],
    entries: [],
    documents: [],
    changes: [],
    issues: [],
    notes: [],
  };
  const report = {
    flows: [{ title: "<script>", steps: [{ title: "盘点", detail: "得到库存", evidence: [evidence] }] }],
    modules: [],
  };
  const graph = architectureMermaid(revision, arch);
  assert.match(graph, /^flowchart LR\n  %% R7 current/);
  assert.match(graph, /f1 -->\|"call · check\(#34;#124;#34;\)"\| f2/);
  assert.match(graph, /warehouse\.py L3 @ R6/);
  const md = scenesMarkdown(revision, report, true);
  assert.match(md, /R7.*草稿/);
  assert.match(md, /&lt;script&gt;/);
  assert.match(md, /R6 src\/warehouse\.py L3–4/);
  const json = JSON.parse(evidenceJson(revision, arch, report, true));
  assert.deepEqual(json.revision, revision);
  assert.deepEqual(json.business.report.flows[0].steps[0].evidence, [evidence]);
});

test("the index retains Next page layouts, cross-directory renders and request calls", () => {
  const source = {
    "frontend/app/layout.tsx": "export default function Base({children}:any){return <main>{children}</main>}",
    "frontend/app/page.tsx": `
import Panel from "../components/panel";
import {post} from "../lib/api";
export default function Home({tab}: {tab:string}) {
  const payload = {goal:"review"};
  if (tab === "runs") void post("/runs", payload);
  return <><div hidden={tab !== "teacher"}><Panel active={tab === "teacher"}/></div>
    {tab === "jobs" && <Panel active item={payload}/>}</>;
}`,
    "frontend/app/(work)/history/page.tsx": "export default function History(){return <div/>}",
    "frontend/app/_private/page.tsx": "export default function Hidden(){return <div/>}",
    "frontend/components/panel.tsx": "export default function Panel(props:any){return <div/>}",
    "frontend/lib/api.ts": "export const post = (path: string, data: unknown) => ({path, data});",
  };
  const settings = { "frontend/package.json": JSON.stringify({ dependencies: { next: "*" } }) };
  const indexed = scriptStructure(source, settings);
  assert.deepEqual(
    indexed.entries.filter((entry) => entry.kind === "page").map((entry) => entry.title),
    ["页面 /", "页面 /history"],
  );
  const page = "frontend/app/page.tsx",
    layout = "frontend/app/layout.tsx";
  assert.ok(
    indexed.links.some(
      (link) => link.source.file === layout && link.target?.file === page && link.kind === "render",
    ),
  );
  const links = indexed.links.filter((link) => link.source.file === page);
  const renders = links.filter(
    (link) => link.target?.file === "frontend/components/panel.tsx" && link.kind === "render",
  );
  assert.equal(renders.length, 2);
  assert.equal(renders[0].conditions, undefined);
  assert.deepEqual(renders[0].details, ['父容器 hidden ← tab !== "teacher"', 'active ← tab === "teacher"']);
  assert.deepEqual(renders[1].conditions, ['tab === "jobs"']);
  assert.deepEqual(renders[1].details, ["active ← true", "item ← payload"]);
  const request = links.find((link) => link.target?.file === "frontend/lib/api.ts" && link.kind === "call");
  assert.equal(request.label, 'post("/runs")');
  assert.deepEqual(request.conditions, ['tab === "runs"']);
  assert.deepEqual(request.details, ['path ← "/runs"', "data ← payload"]);
  assert.equal(request.proofs[0].ref.file, page);
  const after = scriptStructure(
    { ...source, [page]: source[page].replace('tab === "jobs"', 'tab === "openings"') },
    settings,
  );
  assert.equal(
    relationChanges(indexed, after).files.find((change) => change.to === "frontend/components/panel.tsx").status,
    "edited",
  );
  assert.equal(scriptStructure(source, {}).entries.length, 0);
});

test("architecture updates distinguish new, changed and removed connections from shifted source lines", () => {
  const names = ["src/ui/view.ts", "src/ui/state.ts", "api/serve.ts", "format/theme.ts", "log/writer.ts"];
  const files = names.map((file) => ({ file, language: "TypeScript", symbols: [] }));
  const ref = (i, line = 1) => ({ file: names[i], line, endLine: line });
  const before = {
    files,
    entries: [],
    links: [
      { source: ref(0), target: ref(1), kind: "call", label: "state", details: ["value ← old"] },
      { source: ref(1), target: ref(2), kind: "import", label: "api" },
      { source: ref(2), target: ref(3), kind: "call", label: "theme" },
    ],
  };
  const after = {
    files,
    entries: [],
    links: [
      { ...before.links[0], source: ref(0, 4), details: ["value ← edited"] },
      { ...before.links[1], source: ref(1, 10), target: ref(2, 5) },
      { source: ref(3), target: ref(4), kind: "call", label: "log" },
    ],
  };
  const { modules, files: deltas } = relationChanges(before, after);
  assert.deepEqual(
    modules.map((link) => [link.from, link.to, link.status]),
    [
      ["format", "log", "added"],
      ["api", "format", "removed"],
    ],
  );
  assert.deepEqual(
    deltas.map((link) => [link.from, link.to, link.status]),
    [
      [names[0], names[1], "edited"],
      [names[3], names[4], "added"],
      [names[2], names[3], "removed"],
    ],
  );
  assert.deepEqual(deltas[0].previous, [before.links[0]]);
});

test("only exported Next rewrites with a documented local backend and matching route add HTTP edges", () => {
  const file = "ui/next.config.ts";
  const text = `
const ignored = { rewrites() { return [{source: '/wrong', destination: 'http://127.0.0.1:8091/api/:part*'}]; } };
const next = { async rewrites() { return [{source: '/api/:part*', destination: 'http://127.0.0.1:8091/api/:part*'}]; } };
export default next;`;
  const parsed = scriptStructure({ [file]: text }, {});
  assert.equal(parsed.rewrites.length, 1);
  const source = { file: "src/mail/server.py", line: 7, endLine: 7 };
  const graph = {
    routes: ["route"],
    nodes: [{ id: "route", title: "GET /api/letter", kind: "route", source }],
    edges: [],
    notices: [],
  };
  const readme = "python -m uvicorn mail.server:app --app-dir src --port 8091";
  const joined = httpArchitecture(parsed.rewrites, { "README.md": readme }, graph);
  assert.equal(joined[0].source.file, file);
  assert.deepEqual(joined[0].target, source);
  assert.equal(joined[0].proofs[0].ref.file, "README.md");
  assert.equal(httpArchitecture(parsed.rewrites, {}, graph).length, 0);
  assert.equal(
    httpArchitecture(
      parsed.rewrites,
      { "README.md": readme + "\n" + readme.replace("mail.server", "other.app") },
      graph,
    ).length,
    0,
  );
  assert.equal(
    httpArchitecture(
      parsed.rewrites.map((r) => ({ ...r, destination: r.destination.replace("/api/", "/private/") })),
      { "README.md": readme },
      graph,
    ).length,
    0,
  );
});

test("Git workspaces keep new source and tracked files while excluding ignored source copies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbench-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true });
  try {
    git("init", "--quiet");
  } catch (error) {
    if (error?.code === "ENOENT") return t.skip("Git is unavailable");
    throw error;
  }
  await mkdir(join(root, "generated"));
  await writeFile(join(root, ".gitignore"), "generated/\n");
  await writeFile(join(root, "generated", "stale.py"), "pass\n");
  await writeFile(join(root, "generated", "tracked.py"), "pass\n");
  await writeFile(join(root, "new.ts"), "export const ready = true;\n");
  git("add", "-f", "generated/tracked.py");
  const expected = ["generated/tracked.py", "new.ts"];
  const found = await scanSources(root, true);
  assert.deepEqual(Object.keys(found.files).sort(), expected);
  const env = { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesfile" };
  delete env.GIT_CONFIG_VALUE_0;
  const source = new URL("../src/workspaceSources.ts", import.meta.url).href;
  const program =
    "import {scanSources} from " +
    JSON.stringify(source) +
    "; const result=await scanSources(" +
    JSON.stringify(root) +
    ",true);" +
    " console.log(JSON.stringify(Object.keys(result.files).sort()));";
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", program], {
    env,
    windowsHide: true,
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(result), expected);
  await writeFile(join(root, ".gitignore"), "");
  const unignored = await scanSources(root, true);
  assert.ok(unignored.files["generated/stale.py"]);
  assert.equal(await confirmedOutsideIndex(root, ["generated/stale.py"], true), false);
  await writeFile(join(root, ".gitignore"), "generated/\n");
  assert.equal(await confirmedOutsideIndex(root, ["generated/stale.py", "missing.py"], true), true);
  assert.equal(await confirmedOutsideIndex(root, ["generated/tracked.py"], true), false);
});

test("live files precede indexing and partial indexing preserves original evidence", () => {
  const session = new Session();
  const a = "app/main.py",
    b = "app/dependency.py",
    c = "app/new.py";
  const ref = (file) => ({ file, line: 1, endLine: 1 });
  const edge = (source, target) => ({ kind: "call", label: "call", source: ref(source), target: ref(target) });
  const result = (links, issues = []) => ({ structure: { files: [], entries: [], links }, issues });
  const opening = session.capture({ [a]: "main", [b]: "function" });
  session.finishIndex(opening, "python", result([edge(a, b)]));
  session.finish(0, { files: 2, flows: [], issues: [] });
  const edited = session.capture({ ...opening.files, [c]: "new helper", [b]: "def broken(" });
  const preliminary = session.architecture();
  assert.equal(preliminary.revision, 1);
  assert.equal(preliminary.pending, true);
  assert.ok(preliminary.files.some((file) => file.file === c));
  assert.deepEqual(
    preliminary.changes.map((file) => file.file),
    [b, c],
  );
  const issues = [{ file: b, line: 1, message: "syntax error" }];
  session.finish(1, { files: 3, flows: [], issues });
  session.finishIndex(edited, "python", result([edge(a, c)], issues));
  const partial = session.architecture();
  assert.equal(partial.partial, true);
  assert.equal(partial.links.find((link) => link.target.file === b).target.revision, 0);
  assert.equal(partial.links.find((link) => link.target.file === b).pending, true);
  assert.equal(partial.links.find((link) => link.target.file === c).source.revision, 1);
  assert.equal(partial.relationChanges.files.find((change) => change.to === c).status, "added");
  assert.equal(session.selectGraph().id, 0);
  session.select(0);
  const fixed = session.capture({ ...edited.files, [b]: "fixed" });
  session.finishIndex(fixed, "python", result([edge(a, c)]));
  assert.equal(session.architecture().links[0].target.file, b);
  session.select(null);
  assert.equal(session.architecture().revision, 2);
  assert.equal(session.architecture().relationChanges.files.find((change) => change.to === b).status, "removed");
});

test("a relation resolved after the next file batch still receives a change marker", () => {
  const session = new Session();
  const ref = (file) => ({ file, line: 1, endLine: 1 });
  const first = session.capture({ "main.py": "baseline", "helper.py": "helper" });
  session.finishIndex(first, "python", { structure: { files: [], entries: [], links: [] }, issues: [] });
  const connecting = session.capture({ ...first.files, "main.py": "now calls helper" });
  const later = session.capture({ ...connecting.files, "unrelated.py": "pass" });
  session.finishIndex(connecting, "python", {
    structure: {
      files: [],
      entries: [],
      links: [{ kind: "call", source: ref("main.py"), target: ref("helper.py"), label: "call" }],
    },
    issues: [],
  });
  const live = session.architecture();
  assert.equal(live.revision, later.id);
  assert.equal(live.links[0].source.revision, connecting.id);
  assert.equal(live.relationChanges.files[0].status, "added");
});

test("an active result publishes while later writes are coalesced", async () => {
  const done = [],
    skipped = [];
  let release, idle;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  const finished = new Promise((resolve) => {
    idle = resolve;
  });
  const lane = new LatestWork(
    async ({ item }) => {
      if (item === 1) await waiting;
      done.push(item);
    },
    (item) => skipped.push(item),
    () => idle(),
  );
  lane.submit(1);
  await Promise.resolve();
  lane.submit(2);
  lane.submit(3);
  release();
  await finished;
  assert.deepEqual(done, [1, 3]);
  assert.deepEqual(skipped, [2]);
});

function viewportContainsBounds(view, bounds, viewWidth, viewHeight, paddingRatio = 0.06) {
  const left = -view.x / view.zoom,
    top = -view.y / view.zoom;
  const right = (viewWidth - view.x) / view.zoom,
    bottom = (viewHeight - view.y) / view.zoom;
  return (
    left <= bounds.x && top <= bounds.y && right >= bounds.x + bounds.width && bottom >= bounds.y + bounds.height
  );
}
