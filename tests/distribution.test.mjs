import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const text = (path) => readFileSync(path, "utf8");

test("the extension keeps its upgrade identity and ships the advertised assets", () => {
  const pkg = JSON.parse(text("package.json"));
  assert.equal(pkg.publisher + "." + pkg.name, "logic-workbench.business-logic-workbench");
  const lock = JSON.parse(text("package-lock.json"));
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(lock.packages[""].license, "MIT");
  assert.equal(pkg.license, "MIT");
  const codex = JSON.parse(text("codex/plugin.json"));
  assert.equal(codex.version, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(pkg.repository.url, "https://github.com/RidenShogunei/FlowCarto.git");
  assert.ok(text("README.md").includes("flowcarto-codex-" + pkg.version + ".zip"));
  assert.ok(text("README.md").includes("flowcarto-opencode-" + pkg.version + ".zip"));
  assert.match(text("README.md"), /开源内测版/);
  assert.match(text("LICENSE"), /^MIT License/);
  assert.ok(text("README.md").includes(pkg.name + "-" + pkg.version + ".vsix"));
  const includes = text(".vscodeignore").split(/\r?\n/);
  for (const file of [
    pkg.icon,
    pkg.contributes.viewsContainers.activitybar[0].icon,
    "media/cover.jpg",
    "LICENSE",
    "THIRD_PARTY_NOTICES.txt",
  ]) {
    assert.ok(includes.includes("!" + file), file);
    assert.ok(readFileSync(file).length > 0, file);
  }
  const png = readFileSync(pkg.icon);
  assert.equal(png.toString("ascii", 1, 4), "PNG");
  assert.equal(png.readUInt32BE(16), png.readUInt32BE(20));
  assert.ok(png.readUInt32BE(16) >= 128);
});

test("the example cart and checkout agree at the free shipping threshold", async () => {
  const { cartHint } = await import("../examples/checkout/cart.js");
  const { checkout } = await import("../examples/checkout/checkout.js");
  for (const amount of [98, 99, 109, 128, 129]) {
    const fee = amount >= 99 ? 0 : 8;
    assert.deepEqual(checkout(amount), { fee, total: amount + fee });
    assert.equal(cartHint(amount), fee ? "需付运费" : "已包邮");
  }
});
