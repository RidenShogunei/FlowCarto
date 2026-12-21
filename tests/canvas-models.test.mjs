import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sample = [
  "export function shipping(cost) {",
  "  if (cost < 1) throw Error();",
  "  return cost >= 99 ? 0 : 8;",
  "}",
].join("\n");
const node = (id, title, role, line) => ({ id, title, role, detail: title, refs: ["F1:" + line], inspect: [] });
const edge = (from, to, line) => ({ from, to, title: "继续", detail: "金额有效", refs: ["F1:" + line] });
function answer(body) {
  const content = body.messages.at(-1).content;
  if (!content.includes("shipping.js")) return "OK";
  const header = JSON.parse(content.split("\n")[0]);
  if (Array.isArray(header))
    return JSON.stringify({
      items: header.map((q) => ({ id: q.id, title: "最低金额", what: "最低金额提高", risk: "检查小额订单" })),
    });
  if (header.goal) return JSON.stringify({ leaf: "无需继续拆分" });
  return JSON.stringify({
    name: body.model,
    purpose: "计算运费",
    audience: "顾客",
    assign: Object.fromEntries(header.entries.map(([id]) => [id, "start"])),
    nodes: [
      node("start", "接收金额", "entry", 1),
      node("check", "检查金额", "responsibility", 2),
      node("end", "返回运费", "outcome", 3),
    ],
    edges: [edge("start", "check", 2), edge("check", "end", 3)],
  });
}

test(
  "installed canvas shares the project map across providers, keeps consent separate and never rebuilds on a model-only switch",
  { timeout: 180_000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "flowcarto-model-"));
    const project = join(home, "shop"),
      other = join(home, "other");
    const calls = [];
    const secret = randomUUID();
    const server = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      calls.push({
        url: req.url,
        auth: req.headers.authorization === "Bearer " + secret,
        model: body.model,
        note: body.messages.at(-1).content.startsWith("["),
        source: text.includes("shipping.js"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: answer(body) }, finish_reason: "stop" }],
        }),
      );
    });
    let child;
    t.after(async () => {
      server.closeAllConnections();
      server.close();
      if (child?.exitCode === null) {
        const done = once(child, "exit");
        child.kill();
        await done;
      }
      await rm(home, { recursive: true, force: true, maxRetries: 4 });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = "http://127.0.0.1:" + server.address().port + "/v1";
    for (const root of [project, other]) {
      await mkdir(root);
      await writeFile(join(root, "shipping.js"), sample);
    }
    const pack = join(home, "package");
    execFileSync(process.execPath, ["scripts/package-codex.mjs", pack]);
    const script = join(pack, "plugins/flowcarto/skills/flowcarto/scripts/canvas.cjs");
    let request;
    async function launch(root) {
      child = spawn(process.execPath, [script, root], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "inherit"],
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });
      const [line] = await once(child.stdout, "data", { signal: AbortSignal.timeout(18000) });
      const { origin, hash } = new URL(line.toString().trim());
      request = (path, method = "GET", data, headers = {}) =>
        fetch(origin + path, {
          method,
          signal: AbortSignal.timeout(18000),
          headers: { Authorization: "Bearer " + hash.slice(1), "Content-Type": "application/json", ...headers },
          body: data && JSON.stringify(data),
        });
      return until((s) => s.snapshot && !s.snapshot.indexing);
    }
    async function until(condition) {
      let serial = -1;
      while (true) {
        const text = await (await request("/updates?since=" + serial)).text();
        assert.ok(!text.includes(secret));
        const state = JSON.parse(text);
        assert.ok(state.serial > serial);
        assert.ok(
          !state.business?.error || (state.business?.restored && !state.business.enabled),
          state.business?.error,
        );
        if (condition(state)) return state;
        serial = state.serial;
      }
    }
    async function stop() {
      const done = once(child, "exit");
      await request("/stop", "POST");
      await done;
    }
    async function settings(message) {
      const response = await request("/settings", "POST", message);
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.ok(!text.includes(secret));
      return JSON.parse(text.trim().split("\n").at(-1));
    }
    const current = () => settings({ type: "modelSettingsReady" });
    const apply = (action, patch = {}) =>
      settings({
        type: "modelSettingsApply",
        action,
        request: 7,
        draft: { address, model: "sample-one", key: "", removeKey: false, ...patch },
      });
    await launch(project);
    assert.equal((await current()).backend, "cli");
    assert.equal((await request("/settings", "POST", {}, { Authorization: "Bearer invalid" })).status, 403);
    assert.equal((await request("/settings", "POST", {}, { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await apply("save", { address: "http://example.invalid" })).ok, false);
    const accepted = await apply("save", { key: secret });
    assert.equal(accepted.ok, true, accepted.message || accepted.error);
    assert.equal(calls.length, 0);
    assert.equal((await current()).hasKey, true);
    const dir = join(home, ".flowcarto", "codex");
    const disk = await readFile(join(dir, (await readdir(dir))[0]), "utf8");
    assert.ok(!disk.includes(secret));
    assert.equal((await apply("test")).ok, true);
    assert.ok(calls.every((c) => c.auth && !c.source && c.url === "/v1/chat/completions"));
    assert.equal((await apply("test", { address: address + "/other" })).ok, true);
    assert.equal(calls.at(-1).auth, false);
    assert.equal((await current()).model, "sample-one");
    await request("/business/enable", "POST");
    const ready = await until((s) => s.business?.atlas && !s.business.busy);
    assert.equal(ready.business.atlas.overview.name, "sample-one");
    assert.ok(calls.some((c) => c.source && c.auth));
    const before = calls.length;
    const switched = await apply("save", { model: "sample-two" });
    assert.ok(switched.ok, switched.message);
    const changed = await until((s) => s.business?.previousModel);
    assert.equal(changed.business.enabled, false);
    assert.equal(changed.business.atlas.overview.name, "sample-one");
    assert.equal(calls.length, before);
    await request("/business/enable", "POST");
    const reused = await until((s) => s.business?.enabled && !s.business.previousModel && !s.business.busy);
    assert.equal(reused.business.atlas.overview.name, "sample-one");
    assert.equal(reused.business.verified, ready.business.verified);
    assert.equal(reused.business.tasks, ready.business.tasks);
    assert.equal(reused.business.rounds, 0);
    assert.equal(calls.length, before);
    await stop();
    assert.equal((await launch(other)).business.atlas, undefined);
    assert.equal((await current()).backend, "cli");
    await stop();
    const afterBuild = calls.length;
    const restored = await launch(project);
    assert.ok(restored.business.restored);
    assert.equal(restored.business.atlas.overview.name, "sample-one");
    assert.equal(restored.business.rounds, 0);
    assert.equal(calls.length, afterBuild);
    const saved = await current();
    assert.equal(saved.model, "sample-two");
    assert.equal(saved.hasKey, process.platform === "win32");
    if (saved.hasKey) {
      assert.ok((await apply("test")).ok);
      assert.equal(calls.at(-1).auth, true);
    }
    const removed = await apply("save", { removeKey: true });
    assert.ok(removed.ok, removed.message);
    assert.equal((await current()).hasKey, false);
    const beforeSwitch = calls.length;
    await request("/business/enable", "POST");
    await until(
      (s) =>
        s.business?.enabled &&
        s.business.restored &&
        s.business.atlas?.overview.name === "sample-one" &&
        !s.business.busy &&
        !s.business.previousModel,
    );
    assert.equal(calls.length, beforeSwitch);
    await stop();
    const count = calls.length;
    const same = await launch(project);
    assert.ok(same.business.enabled && same.business.restored);
    assert.deepEqual(same.snapshot.index.parsed, []);
    assert.equal(same.snapshot.index.reused, 1);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(calls.length, count);
    await stop();
    await writeFile(join(project, "shipping.js"), sample.replace("cost < 1", "cost < 5"));
    const update = await launch(project);
    assert.equal(update.business.localBase, same.snapshot.revision);
    assert.deepEqual(update.snapshot.index.parsed, ["shipping.js"]);
    assert.deepEqual(update.snapshot.index.baselineParsed, []);
    const reviewed = await until((s) => s.business?.changes?.status === "done");
    assert.equal(reviewed.business.changes.items[0].explanation.what, "最低金额提高");
    assert.equal(calls.length, count + 1);
    assert.equal(calls.at(-1).note, true);
    assert.equal(reviewed.business.rounds, 0);
    await stop();
    const replay = await launch(project);
    assert.equal(replay.business.changes.items[0].explanation.what, "最低金额提高");
    assert.equal(replay.snapshot.revision, reviewed.snapshot.revision);
    assert.deepEqual(replay.snapshot.index.parsed, []);
    await request("/business/source/full", "POST");
    await until((s) => s.business?.fullSource);
    const wrong = await request("/business/round/" + (replay.snapshot.revision - 1), "POST");
    assert.equal((await wrong.json()).ok, false);
    await request("/business/round/" + replay.snapshot.revision, "POST");
    const split = await until((s) => s.business?.changes?.round?.base === replay.snapshot.revision);
    assert.equal(split.business.changes.round.items.length, 0);
    assert.equal(split.business.changes.items.length, 1);
    assert.deepEqual(replay.snapshot.index.baselineParsed, []);
    await request("/business/pause", "POST");
    await until((s) => !s.business.enabled);
    await stop();
    await writeFile(join(project, "shipping.js"), sample);
    const undo = await launch(project);
    assert.ok(undo.business.restored && !undo.business.enabled);
    assert.equal(undo.business.changes.items.length, 0);
    assert.equal(undo.business.fullSource, false);
    assert.equal(undo.business.changes.round.items.length, 1);
    assert.equal(calls.length, count + 1);
    const maps = join(dir, "maps");
    const remaining = await readdir(maps);
    assert.equal(remaining.length, 1);
    const data = await readFile(join(maps, remaining[0]));
    assert.ok(!data.includes(secret));
    await request("/business/clear", "POST");
    await until((s) => !s.business.atlas);
    await stop();
    assert.equal((await launch(project)).business.atlas, undefined);
    await stop();
    assert.deepEqual(await readdir(maps), []);
    await writeFile(join(maps, remaining[0]), "bad cache");
    const corrupt = await launch(project);
    assert.ok(corrupt.business.cacheError && !corrupt.business.atlas);
    assert.equal(calls.length, count + 1);
    await stop();
  },
);
