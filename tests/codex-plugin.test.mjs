import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("packaged Codex skill traces saved changes without running project code", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "flowcarto-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync(process.execPath, ["scripts/package-codex.mjs", root]);
  const catalog = JSON.parse(await readFile(join(root, ".agents/plugins/marketplace.json"), "utf8"));
  const plugin = join(root, catalog.plugins[0].source.path);
  const folder = join(root, "示例 shop");
  await cp("examples/checkout", folder, { recursive: true });
  const inspect = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [join(plugin, "skills/flowcarto/scripts/inspect.cjs"), folder, ...args], {
        encoding: "utf8",
      }),
    );
  const git = (...args) => execFileSync("git", args, { cwd: folder, stdio: "pipe" });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Example", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline");
  assert.equal(inspect("--changed").matchingCalls, 0);
  const shipping = join(folder, "shipping.js");
  await writeFile(shipping, (await readFile(shipping, "utf8")).replace("99", "129"));
  const changed = inspect("--changed");
  assert.deepEqual(changed.seeds, ["shipping.js"]);
  assert.deepEqual(
    changed.entries.map((entry) => entry.file),
    ["demo.js"],
  );
  assert.equal(changed.matchingCalls, 4);
  assert.deepEqual(
    changed.calls
      .filter((c) => c.target.file === "shipping.js")
      .map((c) => c.source.file)
      .sort(),
    ["cart.js", "checkout.js"],
  );
  git("add", "shipping.js");
  await writeFile(join(folder, "ignored.py"), "raise RuntimeError()\n");
  await writeFile(join(folder, ".gitignore"), "ignored.py\n");
  await writeFile(join(folder, "rules.py"), "def price(): return 8\n");
  await writeFile(join(folder, "order.py"), "from rules import price\nprice()\nraise RuntimeError()\n");
  await writeFile(join(folder, "app.ts"), "import { shippingFee } from './shipping.js'; shippingFee(100);\n");
  await writeFile(join(folder, "start.py"), "from rules import price\nif __name__ == '__main__':\n    price()\n");
  const mixed = inspect("--changed");
  assert.deepEqual(mixed.seeds, ["app.ts", "order.py", "rules.py", "shipping.js", "start.py"]);
  assert.deepEqual(mixed.warnings, []);
  assert.ok(
    mixed.calls.some((c) => c.source.file === "order.py" && c.source.line === 2 && c.target.file === "rules.py"),
  );
  assert.equal(mixed.calls.filter((c) => c.source.file === "start.py" && c.target.file === "rules.py").length, 1);
  assert.ok(inspect("--focus", "shipping.js").calls.some((c) => c.source.file === "app.ts"));
  assert.ok(!inspect().files.includes("ignored.py"));
});
