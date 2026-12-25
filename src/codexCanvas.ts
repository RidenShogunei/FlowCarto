import { connectRuntime, instanceId, runtimeVersionHeader } from "./projectRuntime";
import { composeName } from "./evidenceWorker";
declare const FLOWCARTO_ICON: string;
declare const FLOWCARTO_VERSION: string;
import { reviews } from "./reviewStore";
import { readDesign, saveDesign } from "./designStore";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, statSync, watch } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { basename, join, resolve } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { CanvasCache, cachedView, sourceHash } from "./canvasCache";
import { CanvasModels } from "./canvasModels";
import type { ModelProfile } from "./modelCompletion";
import { CanvasBusiness, canvasRevision } from "./canvasBusiness";
import { CanvasIndex } from "./canvasIndex";
import { localChanges, projectRules, ruleEdits } from "./canvasRules";
import { indexInputsDisappeared } from "./liveArchitecture";
import { isScript, isProjectMetadata, scanSources, confirmedOutsideIndex } from "./workspaceSources";
import { projectPathExcluded } from "./projectSnapshot";
import type { BusinessView, CanvasSnapshot, CanvasUpdate, FileText } from "./canvasProtocol";

type Sources = Record<string, string>;
type Result = { snapshot: CanvasSnapshot; source: Sources; evidence?: Sources; cachedOnly?: boolean };
const supported = (file: string) => isScript(file) || file.endsWith(".py");

async function monitor(root: string) {
  let selected: ModelProfile | undefined = workerData.profile,
    problem = "";
  let publishing = false,
    closing = false;
  let serviceKey: string | undefined = workerData.serviceKey;
  const ai = new CanvasBusiness(
    (business, evidence) => {
      if (!publishing) parentPort!.postMessage({ business, evidence });
    },
    () => {
      if (!selected) throw Error(problem || "请先配置模型");
      return selected;
    },
    220,
    (map) => cache.write({ ...map, serviceKey }),
    () => readDesign(root).design.guidance,
    { root, analyzer: join(__dirname, "analyzer") },
  );
  const cache = new CanvasCache(workerData.projectKey, (error, time) => ai.cacheStatus(error, time));
  const index = new CanvasIndex(workerData.projectKey, (message) =>
    parentPort!.postMessage({ indexError: message }),
  );
  const opening = index.open();
  let resume = await cache.forService(serviceKey, workerData.legacyKeys);
  let baseline: Sources | undefined,
    previous: Sources | undefined,
    revision = 0;
  let busy = false,
    queued = false,
    failed = false,
    inventory = "";
  let timer: NodeJS.Timeout | undefined, scanning: Promise<void> | undefined;
  let missingSince: number | undefined;
  async function rescan() {
    await scanning;
    clearTimeout(timer);
    timer = undefined;
    scanning = scan();
    await scanning;
    return !failed && !closing;
  }
  function schedule() {
    if (closing) return;
    if (busy) {
      queued = true;
      return;
    }
    timer ??= setTimeout(() => {
      timer = undefined;
      scanning = scan();
    }, 65);
  }
  async function scan() {
    busy = true;
    try {
      const result = await scanSources(root, true);
      if (closing) return;
      const files = result.files;
      const priorFiles = previous ?? resume?.map.baseline.files;
      const lost = priorFiles ? indexInputsDisappeared(priorFiles, files) : [];
      if (lost.length) {
        // A single empty listing must not generate an entire project's worth
        // of deletions or overwrite its last good revision, even on restart.
        const firstMissing = missingSince === undefined;
        missingSince ??= Date.now();
        const remaining = lost.filter((file) => !result.excludedPaths.has(file));
        if (
          Date.now() - missingSince < 1000 ||
          (remaining.length && !(await confirmedOutsideIndex(root, remaining, result.gitIndexed)))
        ) {
          failed = true;
          if (resume && !previous && firstMissing) {
            const { map, time } = resume;
            parentPort!.postMessage({
              snapshot: {
                project: basename(root),
                revision: map.baseline.id,
                time,
                files: [],
                calls: [],
                warnings: [],
              },
              source: {},
              cachedOnly: true,
              evidence: map.baseline.files,
              business: { ...ai.view, atlas: cachedView(map), restored: true, cachedAt: time },
            });
          }
          parentPort!.postMessage({
            error: "此次扫描未读到原有源码，已保留上次结果。正在重新扫描，请检查项目目录和 Git 忽略规则。",
          });
          return;
        }
        if (closing) return;
      }
      missingSince = undefined;
      const availability = JSON.stringify([result.unavailable, result.notice]);
      if (
        !resume &&
        previous &&
        availability === inventory &&
        Object.keys(previous).length === Object.keys(files).length &&
        Object.keys(files).every((k) => files[k] === previous![k])
      ) {
        // An I/O retry can recover the current snapshot without a source
        // change. Keep its revision and any architecture request pinned to it.
        if (failed) {
          failed = false;
          parentPort!.postMessage({ error: undefined });
        }
        return;
      }
      const source = Object.fromEntries(Object.entries(files).filter(([file]) => supported(file)));
      const saved = resume;
      if (saved) {
        const { map, time } = saved;
        revision = map.last.id + Number(sourceHash(files) !== map.last.hash);
        const snapshot: CanvasSnapshot = {
          project: basename(root),
          revision,
          time: Date.now(),
          indexing: true,
          warnings: [],
          calls: [],
          files: Object.keys(source)
            .sort()
            .map((path) => ({ path, symbols: [], entry: false })),
        };
        const business: BusinessView = {
          ...ai.view,
          atlas: cachedView(map),
          restored: true,
          cachedAt: time,
          imported: map.imported,
          busy: "正在核对磁盘变化",
        };
        const edits =
          !result.unavailable.length &&
          !result.inventory.byteLimitReached &&
          ruleEdits(map.baseline, files, revision);
        if (edits && edits.length && business.atlas) {
          business.localBase = map.baseline.id;
          business.changes = localChanges(map.baseline.id, revision, edits);
          business.atlas = projectRules(business.atlas, revision, edits);
        }
        parentPort!.postMessage({
          snapshot,
          source,
          business,
          evidence: business.localBase !== undefined ? files : map.baseline.files,
        });
      }
      if (previous && !result.unavailable.length && !result.inventory.byteLimitReached) {
        const business = ai.preview(files, revision);
        if (business) {
          const snapshot: CanvasSnapshot = {
            project: basename(root),
            revision,
            time: Date.now(),
            indexing: true,
            warnings: [],
            calls: [],
            files: Object.keys(source)
              .sort()
              .map((path) => ({
                path,
                change: baseline?.[path] !== source[path] ? "修改" : undefined,
                symbols: [],
                entry: false,
              })),
          };
          parentPort!.postMessage({ snapshot, source, business, evidence: files });
        }
      }
      const parsed: string[] = [],
        baselineParsed: string[] = [];
      const raw = saved?.map.baseline;
      await opening;
      await index.prepare(files, raw?.files);
      if (closing) return;
      if (saved !== resume) {
        queued = true;
        return;
      }
      const input = raw && { ...result, files: raw.files, inventory: raw.inventory ?? result.inventory };
      const prior = input && raw.id !== revision ? index.analyze(input, baselineParsed) : undefined;
      const review = saved?.map.review?.baseline;
      const reviewInput = review && {
        ...result,
        files: review.files,
        inventory: review.inventory ?? result.inventory,
      };
      const original =
        review &&
        reviewInput &&
        canvasRevision(review.id, reviewInput, index.analyze(reviewInput, baselineParsed));
      const marker = saved?.map.round;
      const roundInput = marker && {
        ...result,
        files: marker.files,
        inventory: marker.inventory ?? result.inventory,
      };
      const round =
        marker && marker.id !== revision && roundInput
          ? canvasRevision(marker.id, roundInput, index.analyze(roundInput, baselineParsed))
          : undefined;
      const analysis = index.analyze(result, parsed);
      const stats = index.finish(result, raw?.files ?? ai.baselineFiles, parsed, baselineParsed);
      const { graph, calls, resolved, issues, warnings } = analysis;
      if (calls.length > resolved.length) warnings.push(calls.length - resolved.length + " 处调用未解析");
      const indexed = new Map(graph.files.map((f) => [f.file, f]));
      const entries = new Set(graph.entries.map((e) => e.source.file));
      if (issues.length) warnings.push(issues.length + " 处语法问题，调用图可能不完整");
      const unavailable = new Set(result.unavailable);
      const start = baseline ?? source;
      const paths = [...new Set([...Object.keys(source), ...Object.keys(start)])].filter(
        (p) => !unavailable.has(p),
      );
      const snapshot: CanvasSnapshot = {
        project: basename(root),
        time: Date.now(),
        revision: revision++,
        warnings,
        index: stats,
        files: paths.sort().map((path) => ({
          path,
          entry: entries.has(path),
          change: !Object.hasOwn(source, path)
            ? "删除"
            : !Object.hasOwn(start, path)
              ? "新增"
              : start[path] !== source[path]
                ? "修改"
                : undefined,
          symbols: (indexed.get(path)?.symbols ?? []).map(({ name, source }) => ({
            name,
            line: source.line,
            endLine: source.endLine,
          })),
        })),
        calls: resolved.map(({ source, target, label }) => ({
          source,
          target: target!,
          label: label.slice(0, 100),
        })),
      };
      publishing = true;
      try {
        if (resume) {
          const { map, time } = resume;
          resume = undefined;
          try {
            const base = canvasRevision(map.baseline.id, input!, prior ?? analysis);
            base.createdAt = map.baseline.createdAt;
            const current =
              base.id === snapshot.revision ? base : canvasRevision(snapshot.revision, result, analysis, base);
            ai.restored(map, base, current, time, original, marker?.id === current.id ? current : round);
            if (map.serviceKey !== serviceKey) ai.modelChanged();
          } catch {
            ai.clear();
            ai.cacheStatus("本地业务图与当前项目不兼容，请重新启用分析。");
            ai.update(canvasRevision(snapshot.revision, result, analysis));
          }
        } else ai.update(canvasRevision(snapshot.revision, result, analysis, ai.revision));
      } finally {
        publishing = false;
      }
      parentPort!.postMessage({ snapshot, source, business: ai.view, evidence: ai.evidence });
      baseline = start;
      previous = files;
      inventory = availability;
      failed = false;
    } catch {
      failed = true;
      parentPort!.postMessage({ error: "暂时无法读取项目，保留上次结果，正在重试" });
    } finally {
      busy = false;
      if (queued) {
        queued = false;
        schedule();
      }
    }
  }
  let watching = true;
  function pollInstead() {
    if (!watching) return;
    watching = false;
    parentPort!.postMessage({ polling: true });
  }
  try {
    const watcher = watch(root, { recursive: true }, (_, name) => {
      const path = name?.replaceAll("\\", "/");
      if (path && composeName.test(path)) {
        ai.evidenceQueue?.refresh();
        return;
      }
      if (
        !path ||
        path === ".git/index" ||
        path === ".git/HEAD" ||
        (!projectPathExcluded(path) &&
          (supported(path) ||
            isProjectMetadata(path) ||
            path.endsWith(".gitignore") ||
            !basename(path).includes(".")))
      )
        schedule();
    });
    watcher.on("error", () => {
      pollInstead();
      watcher.close();
    });
  } catch {
    pollInstead();
  }
  // Periodic reconciliation catches missed notifications and replacements of whole directories.
  let lastCheck = Date.now();
  setInterval(() => {
    if (!busy && (!watching || failed || Date.now() - lastCheck >= 20000)) {
      lastCheck = Date.now();
      schedule();
    }
  }, 2000);
  await scan();
  // Serialize lifecycle operations, including writes for the outgoing model.
  let controls = Promise.resolve();
  parentPort!.on("message", (action) => {
    controls = controls
      .then(async () => {
        if (action === "shutdown") {
          closing = true;
          ai.evidenceQueue?.dispose();
          const shutdown = ai.shutdown();
          await Promise.all([cache.flush(), index.flush(), shutdown]);
          process.exit(0);
        } else if (action === "clear") {
          resume = undefined;
          ai.clear();
          await Promise.all([cache.clear(), index.clear()]);
          ai.cacheStatus();
        } else if (action?.type === "modelChanged") {
          await scanning;
          selected = undefined;
          serviceKey = action.key;
          ai.modelChanged();
          await cache.flush();
          // Re-selecting an old API model can identify a legacy map whose
          // configuration was overwritten before the upgrade.
          if (!ai.baselineFiles && serviceKey) {
            const saved = await cache.forService(serviceKey, [], true);
            if (saved) {
              await scanning;
              resume = saved;
              await rescan();
            }
          }
        } else if (action === "wake") ai.resumeFollowing();
        else if (action?.type === "round") ai.startRound(action.revision);
        else if (action?.type === "decisionReview") {
          void ai.reviewDecision(action.revision, action.key, action.profile);
        } else if (action?.type === "sourceMode") ai.setFullSource(action.enabled);
        else if (action === "retry") ai.retryNotes();
        else if (action === "rescan" || action?.type === "enable") {
          try {
            if (!(await rescan()) || action === "rescan") return;
            selected = action.profile;
            problem = action.problem;
            ai.enable(action.expand);
          } finally {
            parentPort!.postMessage({ rescan: Date.now() });
          }
        } else ai.pause(action === "pause");
      })
      .catch(() => ai.cacheStatus("本地业务图操作失败，请检查文件权限。"));
  });
}

const html =
  '<!doctype html><html lang="zh-CN" data-workbench-theme="paper"><head><meta charset="UTF-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>FlowCarto · 实时画布</title>' +
  '<link rel="icon" href="/icon.png"><link rel="stylesheet" href="/viewer.css"></head>' +
  '<body><div id="root">正在读取本地项目…</div><script src="/viewer.js"></script></body></html>';

async function serve(root: string) {
  const models = new CanvasModels();
  await models.load(root);
  const token = randomBytes(32).toString("hex");
  const assets = new Map<string, [string, string | Buffer]>([
    ["/", ["text/html; charset=utf-8", html]],
    ["/viewer.js", ["text/javascript", readFileSync(join(__dirname, "viewer.js"))]],
    ["/viewer.css", ["text/css", readFileSync(join(__dirname, "viewer.css"))]],
  ]);
  // A source-only build without the icon can still serve the workbench.
  if (typeof FLOWCARTO_ICON === "string")
    assets.set("/icon.png", ["image/png", Buffer.from(FLOWCARTO_ICON, "base64")]);
  let host = "",
    lastVisit = Date.now(),
    idlePaused = false,
    state: CanvasUpdate = { serial: 0, modelLabel: models.label };
  let current: Sources = {},
    original: Sources | undefined,
    evidence: Sources = {};
  const clients = new Set<ServerResponse>();
  const settings = new Set<AbortController>();
  const json = (res: ServerResponse, value: unknown) => {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(value));
  };
  function publish(change: Partial<CanvasUpdate>) {
    state = { ...state, ...change, serial: state.serial + 1 };
    for (const client of clients) json(client, state);
    clients.clear();
  }
  let profile: ModelProfile | undefined;
  try {
    profile = models.profile;
  } catch {
    /* The saved diagram is still usable offline. */
  }
  const worker = new Worker(__filename, {
    workerData: {
      root,
      serviceKey: models.serviceKey,
      legacyKeys: models.legacyKeys,
      profile,
      projectKey: models.projectKey,
    },
  });
  const stopped = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
  let closing = false;
  function shutdown() {
    if (!closing) worker.postMessage("shutdown");
    closing = true;
    return stopped;
  }
  worker.on(
    "message",
    (
      msg:
        | (Result & { business: BusinessView })
        | { business: BusinessView; evidence?: Sources }
        | { rescan: number }
        | { error: string | undefined }
        | { indexError: string | undefined }
        | { polling: true },
    ) => {
      if ("polling" in msg) {
        publish({ polling: true });
        return;
      }
      if ("indexError" in msg) {
        publish({ indexError: msg.indexError });
        return;
      }
      if ("error" in msg || "rescan" in msg) {
        publish(msg);
        return;
      }
      if (msg.evidence) evidence = msg.evidence;
      if (!("snapshot" in msg)) {
        publish({ business: msg.business });
        return;
      }
      current = msg.source;
      if (!msg.cachedOnly) original ??= current;
      publish({
        snapshot: msg.snapshot,
        business: msg.business,
        error: undefined,
        rescan: state.rescan === "reading" ? "reading" : undefined,
      });
    },
  );
  worker.on("error", () => publish({ error: "本地索引进程已停止，请重新打开画布", rescan: undefined }));
  function close() {
    for (const op of settings) op.abort();
    server.close();
    server.closeAllConnections();
    void shutdown();
    clearInterval(idle);
  }
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    const reject = (code = 403) => {
      res.writeHead(code);
      res.end();
    };
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host))
      return reject();
    const asset = assets.get(req.url ?? "");
    if (asset && req.method === "GET") {
      res.writeHead(200, { "Content-Type": asset[0] });
      res.end(asset[1]);
      return;
    }
    if (req.method === "GET" && req.url === "/instance") {
      res.setHeader("Content-Type", "text/plain");
      res.setHeader(runtimeVersionHeader, FLOWCARTO_VERSION);
      res.end(instanceId(token));
      return;
    }
    if (req.headers.authorization !== "Bearer " + token) return reject();
    if (closing && req.url !== "/stop") return reject(503);
    lastVisit = Date.now();
    if (idlePaused && req.method === "GET" && req.url?.startsWith("/updates")) {
      idlePaused = false;
      worker.postMessage("wake");
    }
    const reviewing = req.url === "/reviews";
    if ((reviewing || req.url === "/design") && (req.method === "GET" || req.method === "POST")) {
      try {
        if (req.method === "GET") {
          json(res, reviewing ? reviews(root) : readDesign(root));
          return;
        }
        if (req.headers["content-type"] !== "application/json") return reject(415);
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const part of req) {
          if ((bytes += part.length) > 524288) return reject(413);
          chunks.push(part);
        }
        const { revision, design, patch } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        json(res, reviewing ? reviews(root, patch) : saveDesign(root, revision, design));
      } catch (e) {
        json(res, { error: e instanceof Error ? e.message : "架构定义保存失败。" });
      }
      return;
    }
    if (req.method === "POST" && req.url === "/stop") {
      await shutdown();
      res.once("finish", close);
      json(res, { stopped: true });
      return;
    }
    const page = req.url?.match(/^\/business\/decision\/(\d+)\/(\d{1,6})$/);
    if (page && req.method === "POST") {
      if (state.snapshot?.revision !== Number(page[1])) return reject(409);
      worker.postMessage({ type: "decisionReview", revision: Number(page[1]), key: Number(page[2]) });
      json(res, { ok: true });
      return;
    }
    const review = req.url?.match(/^\/business\/decision\/(\d+)\/([a-f0-9]{24})$/);
    if (review && req.method === "POST") {
      if (state.snapshot?.revision !== Number(review[1])) return reject(409);
      const task = { type: "decisionReview", revision: Number(review[1]), key: review[2] };
      try {
        worker.postMessage({ ...task, profile: models.profile });
      } catch {
        worker.postMessage(task);
      }
      json(res, { ok: true });
      return;
    }
    const round = req.url?.match(/^\/business\/round\/(\d+)$/);
    if (req.method === "POST" && round) {
      if (state.snapshot?.revision !== Number(round[1])) {
        json(res, { ok: false });
        return;
      }
      worker.postMessage({ type: "round", revision: Number(round[1]) });
      json(res, { ok: true });
      return;
    }
    if (
      req.method === "POST" &&
      (req.url === "/business/source/full" || req.url === "/business/source/filtered")
    ) {
      worker.postMessage({ type: "sourceMode", enabled: req.url.endsWith("/full") });
      json(res, { ok: true });
      return;
    }
    if (req.method === "POST" && (req.url === "/business/retry" || req.url === "/business/rescan")) {
      if (req.url === "/business/retry") worker.postMessage("retry");
      else if (state.rescan !== "reading") {
        publish({ rescan: "reading" });
        worker.postMessage("rescan");
      }
      json(res, { ok: true });
      return;
    }
    if (req.method === "POST" && req.url === "/business/clear") {
      worker.postMessage("clear");
      json(res, { ok: true });
      return;
    }
    const expand =
      req.url === "/business/review"
        ? "review"
        : req.url === "/business/next"
          ? "next"
          : req.url === "/business/all"
            ? "all"
            : undefined;
    if (req.method === "POST" && (expand || req.url === "/business/enable" || req.url === "/business/pause")) {
      if (expand || req.url === "/business/enable") {
        if (state.rescan === "reading") return json(res, { ok: false });
        publish({ rescan: "reading" });
        try {
          worker.postMessage({ type: "enable", profile: models.profile, expand });
        } catch (error) {
          worker.postMessage({
            type: "enable",
            problem: error instanceof Error ? error.message : "无法读取模型配置",
          });
        }
      } else worker.postMessage("pause");
      json(res, { ok: true });
      return;
    }
    if (req.url === "/settings" && req.method === "POST") {
      if (req.headers["content-type"] !== "application/json") return reject(415);
      const op = new AbortController();
      settings.add(op);
      res.once("close", () => op.abort());
      try {
        const parts: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          if ((size += chunk.length) > 32768) return reject(413);
          parts.push(chunk);
        }
        const message = JSON.parse(Buffer.concat(parts).toString("utf8"));
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        await models.handle(
          message,
          op.signal,
          (reply) => {
            if (!op.signal.aborted) res.write(JSON.stringify(reply) + "\n");
          },
          () => {
            worker.postMessage({ type: "modelChanged", key: models.serviceKey });
            publish({ modelLabel: models.label });
          },
        );
        res.end();
      } catch {
        if (!res.headersSent) reject(400);
        else res.end();
      } finally {
        settings.delete(op);
      }
      return;
    }
    if (req.method !== "GET") return reject(405);
    const [path, query] = (req.url ?? "").split("?");
    const params = new URLSearchParams(query);
    if (path === "/updates") {
      if (params.get("since") !== String(state.serial)) return json(res, state);
      clients.add(res);
      const timeout = setTimeout(() => {
        clients.delete(res);
        json(res, { serial: state.serial });
      }, 18000);
      res.once("close", () => {
        clearTimeout(timeout);
        clients.delete(res);
      });
      return;
    }
    if (path === "/evidence") {
      const atlas = state.business?.atlas,
        file = params.get("file") ?? "";
      if (!atlas || params.get("revision") !== String(atlas.revision)) return reject(409);
      if (!supported(file) || !Object.hasOwn(evidence, file)) return reject(404);
      return json(res, {
        current: evidence[file],
        matchingRevision:
          Object.hasOwn(current, file) && current[file] === evidence[file] ? state.snapshot?.revision : undefined,
      } satisfies FileText);
    }
    if (path === "/file") {
      if (params.get("revision") !== String(state.snapshot?.revision)) return reject(409);
      const file = params.get("file") ?? "";
      if (!state.snapshot?.files.some((f) => f.path === file)) return reject(404);
      return json(res, {
        current: Object.hasOwn(current, file) ? current[file] : undefined,
        original: original && Object.hasOwn(original, file) ? original[file] : undefined,
      } satisfies FileText);
    }
    reject(404);
  });
  const idle = setInterval(() => {
    if (clients.size) return;
    const elapsed = Date.now() - lastVisit;
    if (elapsed > 600000) close();
    else if (elapsed > 60000 && state.business?.enabled && !idlePaused) {
      idlePaused = true;
      worker.postMessage("idle");
    }
  }, 30000);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("无法打开本地端口");
    host = "127.0.0.1:" + address.port;
    const url = "http://" + host + "/#" + token;
    if (process.send) process.send(url, () => process.disconnect());
    else console.log(url);
  });
}

if (!isMainThread) void monitor(workerData.root);
else {
  const [folder, flag] = process.argv.slice(2);
  if (!folder || (flag && flag !== "--start") || !statSync(folder).isDirectory())
    throw Error("node canvas.cjs <root> [--start]");
  const root = resolve(folder);
  if (!flag) void serve(root);
  else
    void connectRuntime(
      root,
      () =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(process.execPath, [__filename, root], {
            detached: true,
            windowsHide: true,
            stdio: ["ignore", "ignore", "ignore", "ipc"],
          });
          const timer = setTimeout(() => {
            child.kill();
            reject(Error("启动超时"));
          }, 60000);
          child.once("error", (e) => {
            clearTimeout(timer);
            reject(e);
          });
          child.once("exit", () => {
            clearTimeout(timer);
            reject(Error("画布未能启动"));
          });
          child.once("message", (url) => {
            clearTimeout(timer);
            child.unref();
            resolve(String(url));
          });
        }),
      undefined,
      FLOWCARTO_VERSION,
    ).then(
      (url) => console.log(url),
      (error) => {
        console.error(error instanceof Error ? error.message : "无法连接项目画布，请检查本地服务与缓存权限。");
        process.exitCode = 1;
      },
    );
}
