import test from "node:test";
import assert from "node:assert/strict";
import { classifyProject } from "../src/projectClassification.ts";

const classify = (names, links = [], overrides = {}) => {
  const files = Object.fromEntries(names.map((f) => [f, "pass"]));
  const entries = names.map((file) => ({ kind: "script", source: { file, line: 1, endLine: 1 } }));
  return classifyProject({ files, indexes: { python: { structure: { entries, links } } } }, overrides);
};
test("only independent maintenance scripts leave formal coverage when a separate product exists", () => {
  const names = [
    "app/main.py",
    "scripts/package_release.py",
    "scripts/verify_data.py",
    "scripts/demo.py",
    "scripts/acceptance.py",
    "scripts/custom.py",
  ];
  const groups = classify(names);
  assert.deepEqual(
    names.map((f) => groups.get(f).group),
    ["product", "development", "development", "development", "development", "product"],
  );
  assert.equal(classify(["scripts/verify.py"]).get("scripts/verify.py").group, "product");
  assert.equal(classify(names, [], { "scripts/demo.py": "product" }).get("scripts/demo.py").group, "product");
  const links = [{ kind: "call", source: { file: names[0] }, target: { file: names[2] } }];
  assert.equal(classify(names, links).get(names[2]).group, "product");
});
