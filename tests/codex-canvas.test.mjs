import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test(
  "packaged live canvas follows saved files and keeps its original snapshot",
  { timeout: 180_000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "flowcarto-canvas-"));
    const project = join(temp, "实时 shop");
    const folder = join(project, "checkout");
    let child;
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
      await rm(temp, { recursive: true, force: true });
    });
    execFileSync(process.execPath, ["scripts/package-codex.mjs", temp]);
    // The canvas icon is bundled and must not rely on the marketplace folder layout.
    await rm(join(temp, "plugins/flowcarto/flowcarto.png"));
    await cp("examples/checkout", folder, { recursive: true });
    await writeFile(join(project, ".env"), "DEMO=true");
    const script = join(temp, "plugins/flowcarto/skills/flowcarto/scripts/canvas.cjs");
    const failNextScan = join(temp, "fail-next-scan");
    const emptyListing = join(temp, "empty-listing");
    const preload = join(temp, "inject-scan-error.cjs");
    await writeFile(
      preload,
      `const fs = require("node:fs");
       const fsp = require("node:fs/promises");
       const readdir = fsp.readdir;
       fsp.readdir = async function (root, ...args) {
         if(root===${JSON.stringify(project)} && fs.existsSync(${JSON.stringify(emptyListing)})) return [];
         return readdir.call(this,root,...args);
       };
       const realpath = fsp.realpath;
       fsp.realpath = async function (path, ...args) {
         if (path === ${JSON.stringify(project)} && fs.existsSync(${JSON.stringify(failNextScan)})) {
           fs.unlinkSync(${JSON.stringify(failNextScan)});
           throw Error("synthetic scan I/O timeout");
         }
         return realpath.call(this, path, ...args);
       };`,
    );
    child = spawn(process.execPath, ["--require", preload, script, project], {
      windowsHide: true,
      env: { ...process.env, FLOWCARTO_DESIGN_HOME: join(temp, "definitions") },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const [line] = await once(child.stdout, "data", { signal: AbortSignal.timeout(15000) });
    const { origin, hash, hostname } = new URL(line.toString().trim());
    assert.equal(hostname, "127.0.0.1");
    const headers = { Authorization: "Bearer " + hash.slice(1) };
    const request = (path, options = {}) =>
      fetch(origin + path, { headers, signal: AbortSignal.timeout(20000), ...options });
    assert.equal((await request("/updates", { headers: {} })).status, 403);
    assert.equal(
      (await request("/updates", { headers: { ...headers, Origin: "https://example.invalid" } })).status,
      403,
    );
    for (const file of ["/", "/viewer.js", "/viewer.css", "/icon.png"]) {
      const res = await request(file, { headers: {} });
      assert.ok(res.ok && (await res.arrayBuffer()).byteLength > 0);
    }
    assert.equal((await request("/design", { headers: {} })).status, 403);
    assert.equal((await request("/reviews", { headers: {} })).status, 403);
    const review = { key: "a".repeat(20), version: "c".repeat(20), value: "confirmed" };
    const postReview = async (patch) =>
      (
        await request("/reviews", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ patch }),
        })
      ).json();
    assert.deepEqual(await postReview([review]), [review]);
    assert.ok((await postReview([{ ...review, key: "invalid" }])).error);
    assert.deepEqual(await (await request("/reviews")).json(), [review]);
    const before = await (await request("/design")).json();
    assert.deepEqual(before.design.operations, []);
    const save = async (guidance) =>
      (
        await request("/design", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ revision: before.revision, design: { ...before.design, guidance } }),
        })
      ).json();
    const currentDesign = await save("将审核与结算分组");
    assert.notEqual(currentDesign.revision, before.revision);
    assert.match((await save("stale")).error, /其他进程更新/);
    assert.deepEqual(await (await request("/design")).json(), currentDesign);
    let serial = -1,
      revision = -1;
    async function next() {
      const result = await (await request("/updates?since=" + serial)).json();
      assert.ok(result.serial > serial);
      assert.equal(result.error, undefined);
      serial = result.serial;
      // Evidence can complete independently, without a file change.
      if (result.business?.evidenceReport)
        assert.equal(result.business.evidenceReport.revision, result.snapshot.revision);
      if (!result.snapshot || result.snapshot.revision === revision) return next();
      assert.ok(result.snapshot.revision > revision);
      revision = result.snapshot.revision;
      return result.snapshot;
    }
    assert.equal((await request("/business/enable", { method: "POST", headers: {} })).status, 403);
    assert.equal((await request("/business/enable")).status, 404);
    assert.equal((await request("/evidence?revision=0&file=checkout%2Fshipping.js")).status, 409);
    const start = await next();
    assert.equal((await (await request("/updates")).json()).business.enabled, false);
    assert.equal(start.project, "实时 shop");
    assert.equal(start.calls.length, 4);
    const file = "checkout/shipping.js";
    const src = join(project, file);
    const original = await readFile(src, "utf8");
    const current = original.replace("99", "129");
    const source = (rev, name = file) => request("/file?revision=" + rev + "&file=" + encodeURIComponent(name));
    assert.equal((await source(start.revision, ".env")).status, 404);
    const entry = (s) => s.files.find((f) => f.path === file);
    assert.ok(entry(start).symbols.some((s) => s.name === "shippingFee"));

    async function untilUpdate(matches) {
      for (;;) {
        const update = await (await request("/updates?since=" + serial)).json();
        serial = update.serial;
        if (matches(update)) return update;
      }
    }
    await writeFile(failNextScan, "");
    await writeFile(src, original);
    const interrupted = await untilUpdate((update) => !!update.error);
    assert.equal(interrupted.snapshot.revision, start.revision);
    const recovered = await untilUpdate((update) => !update.error);
    assert.equal(recovered.snapshot.revision, start.revision);
    // A transient empty folder listing while the files still exist must
    // never become a synthetic project-wide deletion, even on manual retry.
    const op = (action) => request("/business/" + action, { method: "POST" });
    await writeFile(emptyListing, "");
    await op("rescan");
    const held = await untilUpdate((update) => !!update.error && typeof update.rescan === "number");
    assert.match(held.error, /未读到原有源码/);
    assert.deepEqual(held.snapshot, start);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await op("review");
    const repeated = await untilUpdate(
      (update) => !!update.error && typeof update.rescan === "number" && update.rescan > held.rescan,
    );
    assert.equal(repeated.business.enabled, false);
    assert.equal(repeated.snapshot.revision, start.revision);
    assert.equal(repeated.business.retryBuild, undefined);
    await rm(emptyListing);
    await op("rescan");
    assert.equal((await untilUpdate((update) => !update.error)).snapshot.revision, start.revision);
    await writeFile(src, current);
    const modified = await next();
    assert.equal(entry(modified).change, "修改");
    let decision;
    for (;;) {
      const update = await (await request("/updates")).json();
      const evidence = update.business?.evidenceReport;
      if (evidence?.revision === modified.revision && !evidence.pending) {
        decision = evidence.decisions?.rows.find((r) => r.source.file === file);
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.match(decision.change, /99.*129/);
    assert.ok(decision.callers.length);
    assert.equal(
      (await request("/business/decision/" + start.revision + "/" + decision.key, { method: "POST" })).status,
      409,
    );
    assert.equal((await source(start.revision)).status, 409);
    assert.deepEqual(await (await source(modified.revision)).json(), { original, current });
    await rm(src);
    const removed = await next();
    assert.equal(entry(removed).change, "删除");
    assert.deepEqual(await (await source(removed.revision)).json(), { original });
    assert.ok(!removed.calls.some((c) => c.target.file === file));
    await writeFile(src, original);
    const restored = await next();
    assert.equal(entry(restored).change, undefined);
    assert.deepEqual(restored.calls, start.calls);
    await writeFile(join(project, "extra.ts"), "export const x=1;");
    assert.equal((await next()).files.find((f) => f.path === "extra.ts").change, "新增");
    const exited = once(child, "exit");
    assert.deepEqual(await (await request("/stop", { method: "POST" })).json(), { stopped: true });
    assert.equal((await exited)[0], 0);
  },
);
