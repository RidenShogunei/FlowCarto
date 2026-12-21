import assert from "node:assert/strict";
import test from "node:test";
import { Session } from "../src/session.ts";
import { architecturePaths } from "../src/architecturePaths.ts";
import { responsibilityMap } from "../src/responsibilityMap.ts";
import { emptyStructure } from "../src/liveArchitecture.ts";
import { scriptStructure } from "../src/scriptStructure.ts";
import {
  availableScenes,
  collectScenes,
  impactOf,
  placeAt,
  resolvePlace,
  scenesAt,
  validScenes,
} from "../src/sceneMap.ts";

function project(age = 12) {
  return {
    "app/trial/page.tsx":
      'import {accept} from "../../check";\nexport default function Trial(){return accept(15);}',
    "app/adult/page.tsx":
      'import {accept} from "../../check";\nexport default function Adult(){return accept(35);}',
    "app/health/page.tsx":
      'import {health} from "../../check";\nexport default function Status(){return health();}',
    "check.ts":
      "export function accept(age:number){if(age < " +
      age +
      ")return false;return true;}\nexport function health(){return 1;}",
  };
}
const manifest = { "package.json": '{"dependencies":{"next":"*"}}' };
function save(s, files) {
  const revision = s.capture({ ...files, ...manifest });
  const { issues, ...structure } = scriptStructure(files, manifest);
  assert.deepEqual(issues, []);
  s.finishIndex(revision, "script", { structure, issues });
  s.finishIndex(revision, "python", { structure: emptyStructure, issues: [] });
  s.skip(revision);
  return s.architecture();
}
const ref = (file, line, revision = 0) => ({ file, line, endLine: line, revision });
function report() {
  const flows = ["trial", "adult", "health"].map((id, index) => {
    const entry = ref("app/" + id + "/page.tsx", 2);
    return {
      id,
      title: "业务 " + id,
      verification: { entry },
      steps: [
        { title: "处理 " + id, evidence: [entry] },
        { title: index === 2 ? "检查状态" : "校验资格", evidence: [ref("check.ts", index === 2 ? 2 : 1)] },
      ],
    };
  });
  return { generationId: "g1", flows, modules: [] };
}

test("both views resolve the same step, but a shared declaration needs an entry or a user choice", () => {
  const data = save(new Session(), project());
  const sample = collectScenes(data, report(), true);
  assert.ok(validScenes(sample, data, 0));
  const items = availableScenes(data, sample);
  assert.equal(items.length, 3);
  const shared = placeAt(data, ref("check.ts", 1));
  assert.deepEqual(
    scenesAt(items, shared).map((h) => h.scene.id),
    ["trial", "adult"],
  );
  const hits = scenesAt(items, shared, items[1].entry);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].scene.id, "adult");
  assert.equal(hits[0].step.index, 1);
  assert.equal(scenesAt(items, shared, items[2].entry).length, 0);
  assert.equal(scenesAt(items, placeAt(data, ref("check.ts", 2)))[0].scene.id, "health");
});

test("current impacts use independent argument evidence even when both scenes cite the same helper", () => {
  const s = new Session();
  const sample = collectScenes(save(s, project()), report());
  const data = save(s, project(18));
  const items = availableScenes(data, sample);
  const checks = architecturePaths(data, responsibilityMap(data)).checks;
  const [trial, adult, health] = items.map((i) => impactOf(data, i, checks));
  assert.equal(trial.affected, true);
  assert.match(trial.checks[0].reason, /15/);
  assert.equal(adult.affected, false);
  assert.equal(adult.checks[0].status, "bypassed");
  assert.equal(health.affected, false);
  assert.equal(health.changes.length, 0);
  const undo = save(s, project());
  assert.ok(availableScenes(undo, sample).every((i) => !impactOf(undo, i, []).affected));
});

test("moving a function updates the selected source, removals and ambiguous names never reuse its old line", () => {
  const s = new Session(),
    first = save(s, project());
  const sample = collectScenes(first, report());
  const saved = sample.items[0].steps[1].place;
  const moved = save(s, { ...project(), "check.ts": "// comment\n" + project()["check.ts"] });
  const rebound = resolvePlace(moved, saved);
  assert.deepEqual(rebound.source, ref("check.ts", 2, 1));
  assert.equal(saved.source.line, 1);
  assert.equal(resolvePlace({ ...moved, partial: true }, saved), undefined);
  assert.equal(resolvePlace({ ...moved, pending: true }, saved), undefined);
  const copy = structuredClone(moved);
  const f = copy.files.find((file) => file.file === "check.ts");
  f.procedures.push({ ...f.procedures[0], line: 9, endLine: 10 });
  assert.equal(resolvePlace(copy, saved), undefined);
  const removed = save(s, { ...project(), "check.ts": "export function other(){return 1;}" });
  assert.equal(resolvePlace(removed, saved), undefined);
  assert.equal(availableScenes(removed, sample)[0].steps.length, 1);
  const view = availableScenes(removed, sample)[0];
  assert.equal(impactOf(removed, view, [], sample.items[0]).removed[0].revision, 0);
  assert.equal(availableScenes(first, { ...sample, revision: 1 }).length, 0);
});

test("branch-specific selections survive line shifts and cannot cross sibling HTTP requests", () => {
  function view(shift, revision) {
    return {
      revision,
      files: [
        {
          file: "api.py",
          symbols: [],
          procedures: [{ name: "do_GET", line: 2 + shift, endLine: 9 + shift }],
          requests: [
            { title: "GET /pay", line: 3 + shift, endLine: 5 + shift, handler: 2 + shift },
            { title: "GET /status", line: 6 + shift, endLine: 9 + shift, handler: 2 + shift },
          ],
        },
      ],
      entries: [],
      links: [],
    };
  }
  const start = view(0, 0),
    data = view(4, 1);
  const sample = collectScenes(start, {
    flows: [4, 7].map((n) => ({
      id: "f" + n,
      title: "步骤",
      verification: { entry: ref("api.py", n) },
      steps: [{ title: "处理", evidence: [ref("api.py", n)] }],
    })),
    modules: [],
  });
  const items = availableScenes(data, sample);
  const pay = placeAt(data, ref("api.py", 6, 1), "GET /pay");
  assert.equal(scenesAt(items, pay)[0].scene.id, "f4");
  assert.equal(scenesAt(items, pay).length, 1);
  assert.equal(scenesAt(items, placeAt(data, ref("api.py", 6, 1))).length, 0);
  assert.equal(placeAt(data, ref("api.py", 6, 1), "GET /missing"), undefined);
  const changed = view(4, 2);
  changed.files[0].requests.shift();
  assert.equal(resolvePlace(changed, pay), undefined);
});

test("bad archive references, mixed evidence and stale reports are not navigation targets", () => {
  const data = save(new Session(), project());
  const original = report();
  original.flows[0].steps[1].evidence.push(ref("check.ts", 2));
  original.flows[1].steps[1].evidence = [ref("check.ts", 1, 9)];
  const map = collectScenes(data, original);
  assert.equal(map.items[0].steps.length, 1);
  assert.equal(map.items[1].steps.length, 1);
  assert.equal(collectScenes({ ...data, pending: true }, report()), undefined);
  assert.ok(validScenes(map, data, 0));
  map.items[0].entry.source.file = "../other.ts";
  assert.equal(validScenes(map, data, 0), false);
});
