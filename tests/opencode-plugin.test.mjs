import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test(
  "installed OpenCode skill upgrades independently and shares the Codex project canvas",
  { timeout: 180000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "flowcarto-opencode-"));
    let address;
    t.after(async () => {
      if (address)
        await fetch(address.origin + "/stop", {
          method: "POST",
          headers: { Authorization: "Bearer " + address.hash.slice(1) },
        }).catch(() => {});
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    const bundle = join(root, "安装包 bundle");
    const config = join(root, "用户 config");
    const project = join(root, "示例 shop");
    execFileSync(process.execPath, ["scripts/package-opencode.mjs", bundle]);
    execFileSync(process.execPath, ["scripts/package-codex.mjs", join(root, "codex")]);
    const { installOpenCode } = await import(pathToFileURL(join(bundle, "install.mjs")));
    await mkdir(config, { recursive: true });
    await writeFile(join(config, "opencode.json"), '{"unrelated":true}');
    const result = await installOpenCode(bundle, config);
    assert.equal(result.version, JSON.parse(await readFile("package.json", "utf8")).version);
    const skill = join(config, "skills/flowcarto");
    await writeFile(join(skill, "old-runtime.cjs"), "old file");
    await installOpenCode(bundle, config);
    await assert.rejects(readFile(join(skill, "old-runtime.cjs")), { code: "ENOENT" });
    assert.equal(await readFile(join(config, "opencode.json"), "utf8"), '{"unrelated":true}');
    const unmanaged = join(root, "unmanaged");
    await mkdir(join(unmanaged, "skills/flowcarto"), { recursive: true });
    await writeFile(join(unmanaged, "skills/flowcarto/SKILL.md"), "user custom skill");
    await assert.rejects(installOpenCode(bundle, unmanaged), /同名技能/);
    assert.equal(await readFile(join(unmanaged, "skills/flowcarto/SKILL.md"), "utf8"), "user custom skill");
    await cp("examples/checkout", project, { recursive: true });
    const inspect = JSON.parse(
      execFileSync(process.execPath, [join(skill, "scripts/inspect.cjs"), project, "--focus", "shipping.js"], {
        encoding: "utf8",
      }),
    );
    assert.equal(inspect.matchingCalls, 4);
    const start = (script) =>
      execFileSync(process.execPath, [script, project, "--start"], { encoding: "utf8", timeout: 90000 }).trim();
    address = new URL(start(join(skill, "scripts/canvas.cjs")));
    const other = start(join(root, "codex/plugins/flowcarto/skills/flowcarto/scripts/canvas.cjs"));
    assert.equal(other, address.href);
    const response = await fetch(address.origin + "/updates", {
      headers: { Authorization: "Bearer " + address.hash.slice(1) },
    });
    assert.equal(response.status, 200);
    const identity = await fetch(address.origin + "/instance");
    assert.equal(identity.headers.get("x-flowcarto-version"), result.version);
  },
);
