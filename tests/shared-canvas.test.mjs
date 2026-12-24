import { build } from "esbuild";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

const bundle = await build({
  stdin: {
    contents: 'export * from "./src/projectRuntime"; export * from "./src/sharedCanvasHost";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["vscode"],
});
const require = createRequire(import.meta.url),
  out = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(out, out.exports, (id) =>
  id === "vscode" ? {} : require(id),
);
const { connectRuntime, instanceId, endpoint, CanvasBridge } = out.exports;

async function serve(t) {
  const token = "a".repeat(64);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization });
    if (req.url === "/instance") {
      res.end(instanceId(token));
      return;
    }
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403);
      res.end();
      return;
    }
    res.end(JSON.stringify({ serial: 42, business: { verified: 3, tasks: 12 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: "http://127.0.0.1:" + server.address().port + "/#" + token, requests };
}

test(
  "simultaneous editor and CLI opens reuse the project service and recover a stale address",
  { timeout: 120000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "fc-shared-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { url, requests } = await serve(t);
    let launches = 0;
    const launch = async () => {
      launches++;
      return url;
    };
    const record = join(dir, "private");
    const open = () => connectRuntime(dir, launch, record);
    assert.deepEqual(await Promise.all([open(), open(), open()]), [url, url, url]);
    assert.equal(launches, 1);
    assert.ok(requests.every((r) => r.path === "/instance" && !r.auth));
    const other = join(dir, "other");
    await connectRuntime(dir, async () => url.replace(/a{64}$/, "b".repeat(64)), other);
    assert.equal(await connectRuntime(dir, launch, other), url);
    assert.equal(launches, 2);
    assert.throws(() => endpoint("http://example.org:80/#" + "a".repeat(64)));
  },
);

test("the trusted editor relay streams the same project state without giving its token to the webview", async (t) => {
  const { url, requests } = await serve(t);
  const replies = [];
  let trusted = true;
  const bridge = new CanvasBridge(
    {
      onDidReceiveMessage: () => ({ dispose() {} }),
      postMessage: async (msg) => {
        replies.push(msg);
        return true;
      },
    },
    endpoint(url),
    () => trusted,
    () => {},
  );
  t.after(() => bridge.dispose());
  const read = { id: 1, type: "canvasRequest", path: "/updates?since=-1", method: "GET" };
  await bridge.receive(read);
  assert.equal(JSON.parse(replies.map((x) => x.chunk ?? "").join("")).business.verified, 3);
  assert.equal(replies.at(-1).end, true);
  assert.ok(!JSON.stringify(replies).includes("a".repeat(64)));
  for (const path of ["//example.org/", "/../settings", "/unknown", "/file/../../"])
    await bridge.receive({ ...read, path });
  trusted = false;
  await bridge.receive(read);
  assert.equal(requests.length, 1);
  assert.equal(replies.filter((x) => x.error).length, 5);
});
