import { EvidencePanel } from "./evidencePanel";
import { useReview } from "./useReview";
import { useDesign } from "./designBridge";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ArchitectureView } from "../architecture";
import { architecturePaths } from "../architecturePaths";
import { emptyPathScope } from "../analysisScope";
import type { AnalysisPathScope, ModelView, ProjectOverview } from "../model";
import { overlaps, pathFor, type LogicAction, type LogicLayer, type LogicWire } from "../projectLogic";
import { responsibilityMap } from "../responsibilityMap";
import { RulePanel } from "./architectureReading";
import { HistoryPanel } from "./architectureHistory";
import { Source, type Send } from "./sourceControl";
import { ScopePicker, readProgress, useScopePreview } from "./scopePicker";
import { stage } from "./requestProgress";
import "./projectLogic.css";

import { LogicPlot, transition, nameKey, wireKey, type Camera, type Housing } from "./instrumentPlot";
import { Icon } from "./instruments";
import { reviewTargets } from "./reviewTargets";
import {
  ChangeBar,
  ChangeDetail,
  ChangeList,
  LayerNotice,
  changeFlags,
  layerChanges,
  type Filter,
} from "./liveChanges";
import { topicsFor, type Topic } from "../changeTopics";
import { moduleAtlas, withAddition } from "./growthGraph";
import { GrowthBar, GrowthPanel } from "./growthPanel";
import { LiveSources } from "./liveSources";
function displayEdges(layer: LogicLayer) {
  if (layer.architecture) return layer.edges;
  const groups = new Map<string, LogicWire[]>();
  for (const edge of layer.edges) {
    const key = JSON.stringify([edge.from, edge.to, edge.resume]);
    const group = groups.get(key);
    if (group) group.push(edge);
    else groups.set(key, [edge]);
  }
  return Array.from(groups.values(), (group) =>
    group.length === 1
      ? group[0]
      : {
          ...group[0],
          label: group.length + " 个交接条件",
          when: group.map((e) => e.label + " · " + e.when).join("\n"),
          evidence: group.flatMap((e) => e.evidence),
        },
  );
}

type Props = { data: ArchitectureView; model?: ModelView; live: boolean; send: Send; configure: () => void };

const moreRoutes = { support: "辅助功能", example: "演示与样例", test: "测试", development: "开发工具" };

function Overview({ brief, revision, send }: { brief: ProjectOverview; revision: number; send: Send }) {
  const first = brief.entries[0].source;
  const docs = brief.evidence.filter((ref) => ref.file !== first.file);
  const verified = brief.entries.filter((item) => item.scene).length;
  return (
    <section className="pl-brief" aria-label="项目总览">
      <div className="pl-intro">
        <h2>{brief.name ?? brief.kind}</h2>
        {brief.name && <span>{brief.kind}</span>}
        <small>面向{brief.audience}</small>
      </div>
      <p>{brief.purpose}</p>
      <div className="pl-jump">
        <Source r={first} label="主入口" revision={revision} send={send} />
        {docs.slice(0, 1).map((ref) => (
          <Source key={ref.file} r={ref} label="项目说明" revision={revision} send={send} />
        ))}
        <details>
          <summary>
            已核对 {verified}/{brief.entries.length} 个入口
          </summary>
          <div className="pl-ref-list">
            {brief.entries.map(({ source, title, scene }, i) => (
              <Source
                key={i}
                r={source}
                revision={revision}
                send={send}
                label={(scene ? "" : "待核对 · ") + title}
              />
            ))}
            {brief.evidence
              .filter(
                (ref) => !brief.entries.some(({ source }) => source.file === ref.file && source.line === ref.line),
              )
              .map((ref, i) => (
                <Source key={"ref" + i} label="总览依据" r={ref} revision={revision} send={send} />
              ))}
          </div>
        </details>
      </div>
    </section>
  );
}

export function ProjectLogic({ data, model, live, send, configure }: Props) {
  const logic = data.reading?.logic;
  const reportAtlas = logic?.atlas?.origin === "report" ? logic.atlas : undefined;
  const { design, control } = useDesign(reportAtlas?.layers.project);
  const [browseModules, setBrowseModules] = useState(false);
  const localOnly = live && !!model?.localModules?.length && (!reportAtlas || browseModules);
  const full =
    live &&
    !localOnly &&
    reportAtlas?.business &&
    model?.liveChanges &&
    model.liveChanges.base <= reportAtlas.revision &&
    model.liveChanges.revision === data.revision
      ? reviewTargets(reportAtlas, model.liveChanges)
      : undefined;
  const [additionId, selectAddition] = useState<string>();
  const [hidden, hideAddition] = useState(false);
  const choices = localOnly ? model?.localModules : full?.additions;
  const recent = full?.round?.items ?? full?.items ?? data.round?.changes;
  const flow =
    choices?.find((a) => a.id === additionId) ??
    choices?.find((a) => a.module?.files.some((r) => recent?.some((i) => i.file === r.file))) ??
    choices?.[0];
  const atlas = useMemo(() => {
    if (localOnly && choices) return moduleAtlas(choices, data.revision);
    if (!reportAtlas || !choices || hidden) return reportAtlas;
    return choices.reduce(
      (view, item) => (item.module || item.branch || item === flow ? withAddition(view, item) : view),
      reportAtlas,
    );
  }, [reportAtlas, hidden, localOnly, choices, data.revision, flow]);
  const [route, selectRoute] = useState<string>();
  const [diagram, showDiagram] = useState(true);
  const supplement = (revision: number, key: string | number) =>
    model && send({ type: "decisionReview", revision, key, target: model.target });
  const [trace, traceRoute] = useState<string>();
  const [handoffs, setHandoffs] = useState(false);
  const [wide, widen] = useState(false);
  const [trail, navigate] = useState<string[]>([]);
  const [picked, pick] = useState<string>();
  const [changeKey, focusChange] = useState<string>();
  const [isolated, isolate] = useState<string>();
  const [feed, showFeed] = useState(false);
  const [filter, filterBy] = useState<Filter>("round");
  const [impact, showImpact] = useState(false);
  const [pin, setPin] = useState<{ id?: string; serial: number }>({ serial: 0 });
  const [inspect, inspectParent] = useState(false);
  const [wire, pickWire] = useState<string>();
  const [requested, request] = useState<{ node: string; path: string; generation?: string; revision: number }>();
  const [scopeOverride, setScope] = useState<"product" | "all">();
  const [pathsOverride, setPaths] = useState<AnalysisPathScope>();
  const cameras = useRef(new Map<string, Camera>());
  const checks = useMemo(
    () =>
      data.pending || data.partial || data.round?.pending
        ? []
        : architecturePaths(data, responsibilityMap(data)).checks,
    [data],
  );
  const selection = model?.followScope;
  const scope = scopeOverride ?? selection?.scope ?? "product";
  const paths = pathsOverride ?? selection?.paths ?? emptyPathScope;
  const busy = model?.running != null;
  const automatic = model?.automatic;
  function updateAuto(enable: boolean, group = scope, selectionPaths = paths) {
    if (model && automatic)
      send({ type: "modelAuto", enable, target: model.target, scope: group, paths: selectionPaths });
  }
  const draft = model?.draft;
  const currentDraft = draft?.revision === data.revision ? draft : undefined;
  const taskProgress = currentDraft?.report.business ? currentDraft.report.coverage?.analysis : undefined;
  const remaining =
    taskProgress?.remainingTasks ?? (taskProgress ? taskProgress.paths - taskProgress.verifiedPaths : 0);
  const limited = !!taskProgress && !currentDraft?.report.coverage?.complete && remaining === 0;
  const resumable =
    !limited && currentDraft?.status !== "running" && !!currentDraft?.resumable && !!currentDraft.paths;
  const canStart = !!model?.model && !!model.available && live && !busy;
  const preview = useScopePreview(send, model?.model ? data.revision : undefined, scope, paths);
  const routes = atlas?.routes ?? [];
  const brief = atlas?.overview;
  const main = brief ? routes.filter((item) => item.category === "core") : routes;
  const entry = routes.find((item) => item.id === route);
  const fresh = atlas?.revision === data.revision;
  const tracking = filter === "all" ? full : (full?.round ?? full);
  const review = useReview(tracking?.items ?? []);
  const topics = useMemo(() => topicsFor(tracking?.items ?? [], filter === "recent"), [tracking, filter]);
  const displayedChange = tracking?.items.find((item) => item.key === changeKey);
  const selectedTopic = displayedChange && topics.find((t) => t.key === displayedChange.topic);
  const filtered = selectedTopic?.key === isolated ? selectedTopic : undefined;
  const flags = useMemo(
    () => changeFlags(filtered ? [filtered] : topics, !!filtered && impact, filter === "recent", !hidden),
    [filtered, topics, impact, filter, hidden],
  );
  useEffect(() => {
    if (changeKey && !selectedTopic) {
      focusChange(undefined);
      showImpact(false);
      pick(undefined);
    }
  }, [filter, changeKey, selectedTopic]);
  const roundId = full?.round?.base;
  useEffect(() => {
    if (roundId !== undefined) {
      filterBy("round");
      focusChange(undefined);
      showImpact(false);
      showFeed(false);
      pick(undefined);
    }
  }, [roundId]);
  const position = selectedTopic && (pin.id ?? selectedTopic.anchor?.id);
  const positionPath: string[] = [];
  if (atlas && position) {
    let at = "project";
    for (const id of position.split("/").slice(1)) {
      const layer = atlas.layers[at];
      const index = layer?.nodes.findIndex((n) => n.id?.split("/").at(-1) === id) ?? -1;
      if (index < 0) break;
      positionPath.push(layer.nodes[index].title);
      at = pathFor(at, index);
    }
  }
  const machine = !!atlas?.layers.machine;
  const active = routes.find((item) => item.id === trace);
  const basePath = entry?.path ?? (machine && !handoffs ? "machine" : atlas?.project ? "project" : undefined);
  let shell: Housing | undefined;
  let path = basePath;
  let parent: LogicAction | undefined;
  const crumbs: { key: string; title: string }[] = [];
  for (const key of trail) {
    if (!atlas || !path) break;
    const layer: LogicLayer = atlas.layers[path];
    const at = layer.nodes.findIndex((node) => nameKey(node) === key);
    const next = pathFor(path, at);
    if (at < 0 || !atlas.layers[next]) break;
    shell = { layer, index: at, path };
    parent = layer.nodes[at];
    crumbs.push({ key, title: parent.title });
    path = next;
  }
  const projectRoot = path === "project";
  const original = atlas && path ? atlas.layers[path] : undefined;
  const layer = useMemo(() => original && { ...original, edges: displayEdges(original) }, [original]);
  const node =
    (!requested ? layer?.nodes.find((n) => nameKey(n) === picked) : undefined) ?? (inspect ? parent : undefined);
  const edge = layer?.edges.find((item) => wireKey(layer, item) === wire);
  const inside = !!flow && parent?.id === flow.id;
  const integration =
    edge?.integration && layer
      ? [layer.nodes[edge.from], layer.nodes[edge.to]].find((n) => !n.addition)?.id
      : undefined;
  const attached =
    edge && layer ? [layer.nodes[edge.from], layer.nodes[edge.to]].find((n) => n.addition)?.id : undefined;
  const proofId = attached ?? (node?.addition === "branch" ? node.id : undefined);
  const proofFlow = proofId ? choices?.find((c) => c.id === proofId) : flow;
  const growthProof = !!flow && (!!integration || !!node?.addition);
  const growthBar = !!flow && (!!flow.module || (!feed && !displayedChange)) && (projectRoot || inside);
  useEffect(() => {
    // While the local index is rebuilding, module IDs can disappear for one snapshot.
    if (trail[0]?.startsWith("addition-") && !inside && !data.pending && !data.round?.pending) {
      navigate([]);
      pick(undefined);
      pickWire(undefined);
      inspectParent(false);
    }
  }, [inside, trail, data.pending, data.round?.pending]);
  const related = routes.filter((item) => node?.scenes?.includes(item.id));
  const refs = edge?.evidence ?? node?.evidence ?? [];
  const extraRefs = atlas?.business
    ? refs.filter(
        (ref) =>
          !node?.code?.some(
            ({ ref: shown }) =>
              shown.file === ref.file &&
              shown.revision === ref.revision &&
              shown.line <= ref.line &&
              shown.endLine >= ref.endLine,
          ),
      )
    : refs;
  const rules =
    !tracking && !localOnly && fresh && !data.pending && !data.round?.pending ? (data.round?.rules ?? []) : [];
  const flag = (item: LogicAction) => (item.id ? flags.get(item.id) : undefined);
  const summary =
    parent?.id && layer
      ? layerChanges(
          flags,
          parent.id,
          layer.nodes.map((n) => n.id),
        )
      : undefined;
  const levelOnly = summary && !summary.direct && !summary.related ? parent?.title : undefined;
  const hasChange = (item: LogicAction | LogicWire) =>
    tracking
      ? "from" in item
        ? !!layer && [item.from, item.to].every((i) => !!flag(layer.nodes[i]))
        : flag(item)?.kind === "direct" || flag(item)?.kind === "nested"
      : rules.some((rule) => rule.kind !== "unchanged" && item.evidence.some((ref) => overlaps(ref, rule.source)));
  const impacts =
    fresh && entry?.entry
      ? checks.filter(
          (check) =>
            overlaps(check.entry, entry.entry!) && (check.status === "candidate" || check.status === "unknown"),
        )
      : [];
  const affected = (item: LogicAction) =>
    tracking
      ? flag(item)?.kind === "possible" || flag(item)?.kind === "candidate"
      : path === entry?.path && item === layer?.nodes[0] && impacts.length > 0;
  const changes = rules.filter(
    (rule) =>
      rule.kind !== "unchanged" &&
      (refs.some((ref) => overlaps(ref, rule.source)) ||
        (!!node && affected(node) && impacts.some((check) => check.change === rule))),
  );
  const key = JSON.stringify([
    atlas?.revision,
    atlas?.generation,
    [basePath, entry?.id, !atlas?.business && !!atlas?.partial],
    ...crumbs.map((crumb) => crumb.key),
  ]);
  if (!cameras.current.has(key)) {
    if (cameras.current.size >= 72) cameras.current.delete(cameras.current.keys().next().value!);
    cameras.current.set(key, {
      x: 0,
      y: 0,
      zoom: 1,
      slots: !atlas?.business && (atlas?.partial || projectRoot) ? new Map() : undefined,
      projectSlots: !atlas?.business && projectRoot ? new Map() : undefined,
    });
  }

  function setFilter(value: Filter) {
    filterBy(value);
    focusChange(undefined);
    showImpact(false);
    pick(undefined);
    pickWire(undefined);
  }
  function backTo(depth: number, selected?: string) {
    focusChange(undefined);
    isolate(undefined);
    inspectParent(false);
    navigate(crumbs.slice(0, depth).map((crumb) => crumb.key));
    pick(selected);
    pickWire(undefined);
    request(undefined);
  }

  function openAddition(id: string, mode: "diagram" | "evidence" | "overview", file?: string) {
    transition(() => {
      if (localOnly) setBrowseModules(true);
      selectAddition(id);
      hideAddition(false);
      showFeed(false);
      selectRoute(undefined);
      traceRoute(undefined);
      backTo(0, mode === "evidence" ? id : undefined);
      if (mode === "diagram") {
        navigate([id]);
        const index = choices?.find((c) => c.id === id)?.steps.findIndex((s) => s.refs[0].file === file);
        if (index !== undefined && index >= 0) pick(id + "/" + file);
        else if (file) inspectParent(true);
      }
    });
  }
  function jumpToRule(id: string) {
    const parts = id.split("/");
    transition(() => {
      backTo(0, id);
      selectRoute(undefined);
      traceRoute(undefined);
      showFeed(false);
      navigate(parts.slice(1, -1).map((_, i) => parts.slice(0, i + 2).join("/")));
      setPin((p) => ({ id, serial: p.serial + 1 }));
    });
  }

  function locate(topic: Topic, action: "locate" | "impact", id = topic.anchor?.id, item = topic.items[0]) {
    review.see(item);
    const addition = choices?.find((a) =>
      a.branch
        ? a.branch.key === item.key
        : a.file === item.file || a.module?.files.some((r) => r.file === item.file),
    );
    if (addition?.branch) {
      openAddition(addition.id, action === "impact" ? "evidence" : "diagram");
      return;
    }
    if (addition?.module && action === "locate") {
      openAddition(addition.id, "diagram", item.file);
      return;
    }
    if (addition && action === "locate") {
      openAddition(addition.id, "evidence");
      return;
    }
    const parts = id?.split("/") ?? [];
    const keys = parts.slice(1, -1).map((_, i) => parts.slice(0, i + 2).join("/"));
    transition(() => {
      const global = action === "impact";
      showFeed(false);
      showImpact(global);
      showDiagram(true);
      selectRoute(undefined);
      traceRoute(undefined);
      backTo(0, global ? undefined : id);
      navigate(global ? [] : keys);
      focusChange(item.key);
      isolate(topic.key);
      setPin((p) => ({ id, serial: p.serial + 1 }));
    });
  }

  function start(resume = false) {
    if (!model || !canStart) return;
    selectRoute(undefined);
    traceRoute(undefined);
    setHandoffs(false);
    backTo(0);
    send({
      type: "modelRun",
      target: model.target,
      revision: data.revision,
      scope: resume ? (currentDraft?.scope ?? scope) : scope,
      paths: resume ? (currentDraft?.paths ?? paths) : paths,
      resume,
      projectOverview: true,
    });
  }

  function selectFlow(id: string, open = false) {
    if (atlas?.business) {
      if (choices?.some((a) => a.id === id)) {
        openAddition(id, "diagram");
        return;
      }
      transition(() => {
        selectRoute(undefined);
        traceRoute(undefined);
        backTo(0);
        navigate([id]);
        showImpact(false);
      });
      return;
    }
    const full = open || !machine || trace === id;
    transition(() => {
      showDiagram(true);
      setHandoffs(false);
      traceRoute(id);
      selectRoute(full ? id : undefined);
      backTo(0);
    });
  }
  function up() {
    transition(() => {
      if (crumbs.length) backTo(crumbs.length - 1);
      else {
        selectRoute(undefined);
        backTo(0);
      }
    });
  }
  function choose(index: number, sibling?: Housing) {
    if (!layer || !atlas || !path) return;
    const selected = (sibling?.layer ?? layer).nodes[index];
    const ancestors = sibling ? crumbs.slice(0, -1) : crumbs;
    const id = nameKey(selected),
      child = pathFor(sibling?.path ?? path, index);
    if (selected.addition === "branch" || selected.addition === "module" || selected.addition === "local") {
      openAddition(id, "diagram");
      return;
    }
    const match = flag(selected);
    const drilling = !!atlas.layers[child];
    // A click on a container navigates. Only an explicit locate/impact
    // command narrows the map to the selected topic.
    if (!match || !filtered) {
      showImpact(false);
      isolate(undefined);
    }
    focusChange(drilling ? (filtered && match ? changeKey : undefined) : match?.item.key);
    setPin((p) => ({ id: selected.id, serial: p.serial }));
    inspectParent(false);
    pickWire(undefined);
    request(undefined);
    if (drilling) {
      transition(() => {
        navigate([...ancestors.map((c) => c.key), id]);
        pick(undefined);
      });
      return;
    }
    if (sibling) navigate(ancestors.map((c) => c.key));
    pick(id);
    if (selected.terminal || !model || !logic?.enabled) return;
    request({ node: id, path: child, generation: atlas.generation, revision: atlas.revision });
    send({
      type: "projectLogic",
      action: "expand",
      revision: data.revision,
      target: model.target,
      generation: atlas.generation,
      selection: selection ?? { scope, paths },
      path: child,
      node: id,
    });
  }
  useEffect(() => {
    if (!requested) return;
    const answer = layer?.nodes.find((n) => nameKey(n) === requested.node);
    if (
      !answer ||
      !logic?.enabled ||
      !atlas ||
      atlas.generation !== requested.generation ||
      atlas.revision !== requested.revision ||
      answer.terminal ||
      logic?.failed === requested.path
    ) {
      request(undefined);
      return;
    }
    if (atlas.layers[requested.path]) {
      transition(() => {
        request(undefined);
        navigate([...crumbs.map((c) => c.key), requested.node]);
        pick(undefined);
      });
    }
  }, [atlas, requested, layer, logic?.failed, logic?.enabled]);
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        document.querySelector(".pl-theme[open],dialog[open]") ||
        (e.target as HTMLElement)?.closest?.("input,select,textarea,[inert]")
      )
        return;
      if (feed) showFeed(false);
      else if (displayedChange || picked || wire || inspect || requested) {
        focusChange(undefined);
        pick(undefined);
        pickWire(undefined);
        inspectParent(false);
        request(undefined);
      } else if (trail.length || entry) up();
      else if (wide) widen(false);
      else traceRoute(undefined);
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  });

  const proof = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!node && !edge && !displayedChange) return;
    const el = proof.current;
    if (!el) return;
    el.scrollTop = 0;
    el.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [picked, wire, inspect, !!node, !!edge, displayedChange?.key]);
  const progress = draft?.report.coverage?.analysis;
  const checkingRoot = busy && !!automatic?.previousTasks && !!draft?.report.business && !progress?.verifiedPaths;
  const phase = busy
    ? checkingRoot
      ? "核对总览"
      : "生成中"
    : draft?.status === "partial"
      ? "已暂停"
      : draft?.status === "failed"
        ? "失败"
        : draft?.status === "cancelled"
          ? "已取消"
          : localOnly
            ? "本地索引已更新"
            : atlas?.business && atlas.partial
              ? "已保留业务图草稿"
              : atlas?.project && !atlas.projectPending
                ? "模型分析已结束"
                : atlas
                  ? "架构待补全"
                  : undefined;
  const coverage = draft?.report.coverage ?? model?.report?.coverage ?? model?.coverage;
  const reading = readProgress(coverage);
  const activity =
    model?.activity && (busy || model.activity.revision === data.revision) ? model.activity.progress : undefined;
  const selectedIndex = node && layer ? layer.nodes.indexOf(node) : -1;
  const childPath = selectedIndex >= 0 && path ? pathFor(path, selectedIndex) : undefined;
  const leaf = !!childPath && !atlas?.layers[childPath];
  const awaitingProject = !entry && !atlas?.project;
  const previousProject =
    !localOnly && atlas?.project && currentDraft && atlas.generation !== currentDraft.report.generationId;
  const rootTitle =
    entry?.title ??
    (localOnly
      ? "本地模块关系"
      : atlas?.business && !atlas.layers.project?.architecture
        ? "全局业务逻辑"
        : "项目架构");
  const linear =
    !!brief &&
    entry?.category === "core" &&
    !crumbs.length &&
    !!layer &&
    layer.edges.length === layer.nodes.length - 1 &&
    layer.nodes.slice(1).every((_, i) => layer.edges.some((e) => e.from === i && e.to === i + 1));
  const showSteps = linear && !diagram;
  const home = localOnly ? "模块总览" : brief ? "项目总览" : "项目架构";
  const routeButton = (item: (typeof routes)[number]) => {
    const module = choices?.find((a) => a.id === item.id)?.module;
    return (
      <button
        type="button"
        key={item.id}
        aria-pressed={(atlas?.business ? crumbs[0]?.key : (entry?.id ?? active?.id)) === item.id}
        title={item.title}
        onClick={() => selectFlow(item.id)}
      >
        <strong>{item.title}</strong>
        <small>
          {module ? module.files.length + " 个文件" : atlas!.layers[item.path].nodes.length + " 步"}
          {item.generating && busy ? " · 抽取中" : ""}
        </small>
      </button>
    );
  };
  const projectPending = !!atlas?.partial || !!atlas?.projectPending;
  const retained =
    taskProgress && resumable
      ? "已保留 " + taskProgress.verifiedPaths + " 项，继续分析只补未完成的 " + remaining + " 项。"
      : "";
  const status = limited
    ? "已保留可核对的业务，剩余位置缺少进一步拆分的依据。"
    : draft?.pauseReason === "reloaded"
      ? "已恢复上次草稿。" + retained
      : draft?.pauseReason === "no-progress" && retained
        ? retained
        : draft?.pauseReason === "project-incomplete"
          ? "已保留流程证据。继续分析可补齐项目架构。"
          : draft?.pauseReason === "no-progress"
            ? "暂未找到更多能核对的路径，已保留当前结果。"
            : draft?.pauseReason === "round-budget"
              ? "已达到本轮模型请求上限，已保留当前结果。"
              : draft?.pauseReason === "service-interrupted"
                ? "服务多次未返回有效内容，已保留证据。可继续分析或切换模型。"
                : draft?.pauseReason === "service-stalled"
                  ? "模型等待超时，已保留当前结果，可继续分析。"
                  : undefined;

  return (
    <section
      className="pl-root"
      data-wide={wide}
      aria-label="项目逻辑图"
      data-architecture-revision={data.revision}
    >
      <div className="pl-console" data-settled={!!phase && !busy && !draft && !model?.diagnostics?.retryCount}>
        <div className="pl-bar">
          <div className="pl-meta">
            <Icon name="chip" size={17} />
            <strong>{model?.model ?? (localOnly ? "本地浏览" : "选择分析方式")}</strong>
            {(model?.model || localOnly) && (
              <button type="button" className="text-button" onClick={configure}>
                配置模型或 CLI
              </button>
            )}
          </div>
          <div className="pl-actions">
            {live && control}
            {model?.model && live && !busy && (
              <>
                {resumable && (
                  <button
                    className="control primary"
                    type="button"
                    disabled={!canStart}
                    onClick={() => start(true)}
                  >
                    {currentDraft?.pauseReason === "no-progress" ? "重试未完成建图" : "继续分析"}
                  </button>
                )}
                <button
                  className={resumable ? "control" : "control primary"}
                  type="button"
                  disabled={!canStart}
                  onClick={() => start()}
                >
                  {reportAtlas?.business && !reportAtlas.layers.project?.architecture
                    ? "升级为架构图"
                    : reportAtlas || resumable
                      ? "重新分析"
                      : "开始分析"}
                </button>
              </>
            )}
            {live && automatic && (
              <label
                className="pl-follow"
                title="仅在受信任的项目中，首次建图或大范围变化时自动发送所选范围内的源码证据给当前模型，可能产生费用。关闭后仍在本地跟踪保存。"
              >
                <input
                  type="checkbox"
                  checked={automatic.enabled && !automatic.paused}
                  onChange={(e) => updateAuto(e.target.checked)}
                />
                智能更新业务图{automatic.paused && "（暂缓）"}
              </label>
            )}
            {model?.model && live && tracking && (
              <label
                className="pl-follow"
                title="本次会话向当前模型原样发送入选的变更行和邻近源码，可能包含凭据。切换模型后关闭。"
              >
                <input
                  type="checkbox"
                  checked={!!model.fullSource}
                  onChange={(e) =>
                    send({ type: "fullChangeSource", target: model.target, enabled: e.target.checked })
                  }
                />
                原样发送改动
              </label>
            )}
            {model?.model && live && (
              <label
                className="pl-follow"
                title="本地标注始终开启。勾选后将范围内的局部差异、邻近源码和相关业务关系发送给模型，直接在原图显示新增分支和可能影响。"
              >
                <input
                  type="checkbox"
                  checked={!!model.following}
                  disabled={!atlas?.business || !tracking}
                  onChange={(event) =>
                    send({
                      type: "modelFollow",
                      target: model.target,
                      revision: data.revision,
                      enable: event.currentTarget.checked,
                      projectOverview: true,
                    })
                  }
                />
                AI 解读改动并更新原图
              </label>
            )}
          </div>
        </div>
        {live && automatic && (
          <div className="pl-auto" role="status">
            {!automatic.enabled && !busy && !atlas && !currentDraft ? (
              <span>自动更新已关闭。确认范围后点「开始分析」，所选源码片段将发送给模型，可能产生费用。</span>
            ) : automatic.pending ? (
              <>
                <span>
                  {automatic.reason}，保存合并后将自动调用 {model?.model}
                </span>
                <button className="text-button" onClick={() => updateAuto(false)}>
                  暂停自动更新
                </button>
              </>
            ) : busy ? (
              <>
                <span>
                  {automatic.last ? "自动分析" : "分析"} R{model?.running}
                  {automatic.last && " · " + automatic.last}
                </span>
                {model?.running !== data.revision && (
                  <span>
                    当前 R{data.revision} · {automatic.sameSource ? "源码一致，沿用本次分析" : "完成后核对新改动"}
                  </span>
                )}
                {!!automatic.previousTasks && (
                  <span>
                    上次已核对 {automatic.previousTasks} 项 ·{" "}
                    {checkingRoot
                      ? "总览通过后逐项复用"
                      : "本轮已复用 " + (model?.diagnostics?.reusedTasks ?? 0) + " 项"}
                  </span>
                )}
                {!!model?.diagnostics?.rounds && <span>第 {model.diagnostics.rounds} 次请求</span>}
              </>
            ) : full?.impact && full.files ? (
              <span>
                {full.impact.reason}
                {full.impact.mode === "overview" && !automatic.enabled && " · 智能更新已暂停"}
              </span>
            ) : automatic.last && model?.diagnostics ? (
              <span>
                {automatic.last} · 模型请求 {model.diagnostics.rounds ?? 0} 轮 · 复用{" "}
                {model.diagnostics.reusedTasks ?? 0} 项
              </span>
            ) : null}
          </div>
        )}
        {!model?.model && !localOnly && (
          <div className="pl-start">
            <p>配置模型 API 或选择本机 CLI 后，开始抽取项目的业务流程。</p>
            <button className="control primary" type="button" onClick={configure}>
              配置模型或 CLI
            </button>
          </div>
        )}
        {tracking && !busy && !currentDraft
          ? null
          : phase && (
              <div
                className="pl-status"
                data-busy={busy}
                title={
                  coverage?.analysis && !checkingRoot
                    ? "已核对 " +
                      coverage.analysis.verifiedPaths +
                      "/" +
                      coverage.analysis.paths +
                      (atlas?.business ? " 项业务任务" : " 条路径")
                    : undefined
                }
              >
                <strong data-status={draft?.status}>{phase}</strong>
                <span className="pl-status-message" title={status ?? (activity ? stage(activity) : undefined)}>
                  {status ?? (activity ? stage(activity) : "")}
                </span>
                {!!model?.diagnostics?.retryCount && <small>已重试 {model.diagnostics.retryCount} 次</small>}
                {coverage?.analysis && !checkingRoot && (
                  <small className="pl-verified">
                    已核对 {coverage.analysis.verifiedPaths}/{coverage.analysis.paths}{" "}
                    {draft?.report.business || atlas?.business ? "项业务任务" : "条路径"}
                    {busy && !!progress?.blocked && " · " + progress.blocked + " 项缺少依据"}
                  </small>
                )}
                {(draft?.report.business || model?.report?.business) && coverage?.analysis ? (
                  <span className="pl-meter" title={coverage.analysis.next ?? "按已发现的业务职责统计"}>
                    <progress
                      aria-label={checkingRoot ? "正在核对总览" : "已核对的业务任务"}
                      max={coverage.analysis.paths || 1}
                      value={checkingRoot ? undefined : coverage.analysis.verifiedPaths}
                    />
                    <span>
                      {busy && !coverage.prepared && !coverage.read
                        ? "正在选取源码"
                        : "模型取材 " + (coverage.prepared ?? coverage.read) + " 个文件"}
                    </span>
                  </span>
                ) : (
                  reading.total !== undefined && (
                    <span className="pl-meter" title={reading.text}>
                      <progress aria-label="本次文件读取进度" max={reading.total || 1} value={reading.read} />
                      <span>
                        已读 {reading.read}/{reading.total}
                      </span>
                    </span>
                  )
                )}
                {busy && (
                  <button type="button" className="text-button" onClick={() => send({ type: "modelCancel" })}>
                    取消
                  </button>
                )}
              </div>
            )}
      </div>
      {model?.error && (
        <p role="alert" className="notice">
          {model.error}
        </p>
      )}
      {!busy && !!taskProgress?.gaps.length && (
        <details className="pl-gaps">
          <summary>
            {taskProgress.gaps.length} 项需要核对 · {taskProgress.gaps[0].reason}
          </summary>
          <ul>
            {taskProgress.gaps.map((gap, i) => (
              <li key={i}>
                <strong>{gap.module}</strong> · {gap.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {model?.scopeRequests && (
        <ul className="biz-scope-requests" aria-label="范围外依赖">
          {model.scopeRequests.files.map((file) => (
            <li key={file}>
              <span>
                模型请求读取 <code>{file}</code>
              </span>
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  send({ type: "modelScopeDecision", revision: model.scopeRequests!.revision, file, allow: true })
                }
              >
                加入分析范围
              </button>
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  send({ type: "modelScopeDecision", revision: model.scopeRequests!.revision, file, allow: false })
                }
              >
                保持范围
              </button>
            </li>
          ))}
        </ul>
      )}

      {live && !atlas?.layers.project?.architecture && (
        <EvidencePanel
          report={model?.evidenceReport}
          supplement={supplement}
          locate={(file, line = 1) =>
            send({
              type: "source",
              revision: data.revision,
              ref: { file, line, endLine: line, revision: data.revision },
            })
          }
        />
      )}
      {live && (!atlas || (!fresh && !tracking)) && (
        <LiveSources data={data} selection={{ scope, paths }} send={send} />
      )}
      {!live && !atlas && <p className="pl-start">这个修订没有可展示的业务图。</p>}
      {atlas && (
        <>
          {!tracking && (!fresh || previousProject) && (
            <p className="notice">
              {!fresh
                ? "当前展示 R" + atlas.revision + " 的结果。工作区已更新到 R" + data.revision + "。"
                : busy
                  ? "当前显示上一轮架构，本轮仍在抽取。"
                  : "本轮架构尚未补齐，当前显示上一轮架构。"}
            </p>
          )}
          <div className="pl-workspace" data-overview={!entry} data-wide={wide}>
            <nav className="pl-directory" aria-label="业务流程">
              <button
                type="button"
                aria-pressed={!entry && !active && !crumbs.length}
                className="pl-overview"
                onClick={() => {
                  selectRoute(undefined);
                  traceRoute(undefined);
                  setHandoffs(false);
                  backTo(0);
                }}
              >
                <Icon name="grid" />
                {home}
              </button>
              {main.length > 0 && (
                <>
                  <div className="pl-directory-title">
                    <h2>
                      {localOnly
                        ? "本地模块"
                        : atlas.layers.project?.architecture
                          ? "能力模块"
                          : atlas.business
                            ? "可展开的业务"
                            : brief
                              ? "核心流程"
                              : "业务流程"}
                    </h2>
                    <span>{main.length}</span>
                  </div>
                  <div className="pl-route-list">{main.map(routeButton)}</div>
                </>
              )}
              {brief && (
                <div className="pl-groups">
                  {Object.entries(moreRoutes).map(([key, label]) => {
                    const items = routes.filter((item) => (item.category ?? "support") === key);
                    return (
                      items.length > 0 && (
                        <details key={key} data-category={key}>
                          <summary>
                            {label}
                            <span>{items.length}</span>
                          </summary>
                          <div className="pl-route-list">{items.map(routeButton)}</div>
                        </details>
                      )
                    );
                  })}
                </div>
              )}
            </nav>
            <div className="pl-detail">
              {(crumbs.length > 0 || entry) && (
                <nav className="pl-trail" aria-label="当前逻辑层级">
                  <button
                    type="button"
                    onClick={() =>
                      transition(() => {
                        selectRoute(undefined);
                        backTo(0);
                      })
                    }
                  >
                    {home}
                  </button>
                  {entry && (
                    <button type="button" onClick={() => transition(() => backTo(0))}>
                      {entry.title}
                    </button>
                  )}
                  {crumbs.map((crumb, i) => (
                    <button
                      type="button"
                      title={crumb.title}
                      key={i}
                      onClick={() => transition(() => backTo(i + 1))}
                    >
                      {crumb.title}
                    </button>
                  ))}
                  <button type="button" className="pl-back" onClick={up}>
                    ← 返回上层
                  </button>
                </nav>
              )}
              {!entry &&
                !crumbs.length &&
                brief &&
                (atlas.business ? (
                  <section className="pl-brief" aria-label="项目概览">
                    <div className="pl-intro">
                      <h2>{brief.name}</h2>
                      <small>面向{brief.audience}</small>
                    </div>
                    <p>{brief.purpose}</p>
                  </section>
                ) : (
                  <Overview brief={brief} revision={atlas.revision} send={send} />
                ))}
              {!entry && !brief && !atlas.partial && atlas.project && !localOnly && (
                <p className="pl-legacy">此报告没有独立的项目总览。重新分析会根据当前范围查找主入口。</p>
              )}
              <div className="pl-heading" data-summary={!!brief && !entry}>
                <h2>{crumbs.length ? (atlas.business ? parent?.title : "内部结构") : rootTitle}</h2>
                {layer && (
                  <small>
                    {layer.nodes.length} {path === "machine" ? "个组件" : crumbs.length ? "个单元" : "个节点"}
                  </small>
                )}
                {(projectRoot || path === "machine") && projectPending && <small>部分架构</small>}
                <div className="pl-view-tools">
                  {live && reportAtlas && !!model?.localModules?.length && (
                    <button
                      type="button"
                      className="pl-inspect"
                      aria-pressed={localOnly}
                      onClick={() => {
                        backTo(0);
                        selectRoute(undefined);
                        showFeed(false);
                        setBrowseModules(!localOnly);
                      }}
                    >
                      {localOnly ? "返回业务图" : "本地模块 " + model.localModules.length}
                    </button>
                  )}
                  {tracking && (
                    <button
                      type="button"
                      className="lc-toggle"
                      aria-expanded={feed}
                      disabled={!full?.items.length && !full?.round?.items.length}
                      onClick={() => showFeed(!feed)}
                    >
                      {filter === "round" ? "本轮改动" : filter === "recent" ? "最近保存" : "全局累计"}{" "}
                      <b>{topics.length}</b>
                    </button>
                  )}
                  {machine && !entry && !crumbs.length && (
                    <div className="pl-switch" role="group" aria-label="架构视图">
                      <button
                        type="button"
                        aria-pressed={!handoffs}
                        onClick={() => {
                          setHandoffs(false);
                          backTo(0);
                        }}
                      >
                        系统组件
                      </button>
                      <button
                        type="button"
                        aria-pressed={handoffs}
                        onClick={() => {
                          setHandoffs(true);
                          backTo(0);
                        }}
                      >
                        业务关系
                      </button>
                    </div>
                  )}
                  {parent && !inside && (
                    <button
                      type="button"
                      className="pl-inspect"
                      onClick={() => {
                        pick(undefined);
                        pickWire(undefined);
                        inspectParent(!inspect);
                      }}
                    >
                      <Icon name="code" />
                      查看依据
                    </button>
                  )}
                  {linear && (
                    <div className="pl-switch" role="group" aria-label="流程视图">
                      <button
                        type="button"
                        aria-pressed={diagram}
                        onClick={() => {
                          showDiagram(true);
                          backTo(0);
                        }}
                      >
                        关系图
                      </button>
                      <button
                        type="button"
                        aria-pressed={!diagram}
                        onClick={() => {
                          showDiagram(false);
                          backTo(0);
                        }}
                      >
                        步骤
                      </button>
                    </div>
                  )}
                  <button
                    className="pl-wide"
                    type="button"
                    title={wide ? "退出专注" : "专注画布"}
                    aria-label={wide ? "退出专注" : "专注画布"}
                    aria-pressed={wide}
                    onClick={() => widen(!wide)}
                  >
                    <Icon name={wide ? "close" : "focus"} />
                  </button>
                </div>
              </div>
              {full && tracking && (
                <ChangeBar
                  full={full}
                  global={filter === "all"}
                  send={send}
                  active={!!model?.following}
                  target={model?.target ?? 0}
                />
              )}
              {growthBar && flow && choices && (
                <GrowthBar
                  flow={flow}
                  choices={choices}
                  localOnly={localOnly}
                  choose={(id) => openAddition(id, inside ? "diagram" : "overview")}
                  inside={inside}
                  hidden={hidden && !localOnly}
                  hide={() => {
                    backTo(0);
                    hideAddition(!hidden);
                  }}
                  open={() => openAddition(flow.id, "diagram")}
                  details={() => {
                    if (inside) {
                      pick(undefined);
                      pickWire(undefined);
                      inspectParent(true);
                    } else openAddition(flow.id, "evidence");
                  }}
                />
              )}
              {full && tracking && (!growthBar || feed || displayedChange) && (
                <ChangeList
                  see={review.see}
                  live={tracking}
                  full={full}
                  topics={topics}
                  current={selectedTopic}
                  filter={filter}
                  expanded={feed}
                  select={setFilter}
                  toggle={() => showFeed(!feed)}
                  send={send}
                  open={(t, a, i) => locate(t, a, t.anchor?.id, i)}
                />
              )}
              {active && !entry && !crumbs.length && (
                <div className="pl-trace">
                  <Icon name="branch" />
                  <strong>{active.title}</strong>
                  <span>
                    {layer?.nodes.some((n) => n.scenes?.includes(active.id))
                      ? "已标出相关组件"
                      : "当前视图未匹配到组件"}
                  </span>
                  <button type="button" onClick={() => selectFlow(active.id, true)}>
                    查看 {atlas.layers[active.path].nodes.length} 步流程 <Icon name="arrow" size={14} />
                  </button>
                  <button
                    type="button"
                    title="取消高亮"
                    aria-label="取消高亮"
                    onClick={() => traceRoute(undefined)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )}
              {entry && brief && !crumbs.length && entry.entry && (
                <div className="pl-start-point">
                  <Source r={entry.entry} revision={atlas.revision} send={send} label="从这里开始" />
                  <span>{entry.trigger}</span>
                </div>
              )}
              {(localOnly || (inside && flow.module)) && (
                <div className="pl-module-guide">
                  <strong>{inside ? "文件调用图" : "模块调用图"}</strong>
                  <span>箭头从调用方指向被调用方，位置不代表执行顺序。</span>
                  {localOnly && (
                    <span>
                      {busy
                        ? "业务图正在后台核对。"
                        : reportAtlas
                          ? "可切换到业务图查看业务流程。"
                          : "根据当前源码在本地生成。"}
                    </span>
                  )}
                </div>
              )}
              {!(inside && flow.module) &&
                (((entry || parent) && !crumbs.length) || (atlas.business && parent)) && (
                  <p className="pl-flow-input" title={parent?.rule ?? entry?.output}>
                    {parent?.rule ?? entry?.output ?? entry?.trigger}
                  </p>
                )}
              {awaitingProject && (
                <div className="pl-awaiting" role="status">
                  {busy
                    ? "正在抽取项目的入口、核心职责与结果。"
                    : resumable
                      ? "继续分析可从现有证据补齐项目架构。"
                      : "这份结果只包含流程。重新分析可生成项目架构。"}
                </div>
              )}
              {tracking && (!parent || filtered) && (
                <LayerNotice
                  summary={summary}
                  filtered={filtered?.title}
                  live={tracking}
                  send={send}
                  recent={filter === "recent"}
                  reset={() => {
                    focusChange(undefined);
                    isolate(undefined);
                    showImpact(false);
                    pick(undefined);
                  }}
                />
              )}
              {layer && (
                <div className="pl-canvas" data-open={!!(node || edge || displayedChange)} data-guided={!!brief}>
                  {showSteps ? (
                    <ol className="pl-steps" aria-label="核心流程步骤">
                      {layer.nodes.map((step, i) => (
                        <li key={nameKey(step)} data-active={node === step}>
                          <span>{i + 1}</span>
                          <div>
                            <button
                              type="button"
                              className="pl-step"
                              onClick={() => choose(i)}
                              aria-pressed={node === step}
                            >
                              {step.title}
                            </button>
                            <p>{step.rule}</p>
                            <div className="pl-step-refs">
                              {step.evidence.map((r, j) => (
                                <Source
                                  key={j}
                                  r={r}
                                  revision={atlas.revision}
                                  send={send}
                                  label={j === 0 ? "源码" : ""}
                                />
                              ))}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <LogicPlot
                      key={key}
                      projectLayer={atlas.layers.project}
                      reviewParent={parent}
                      design={design}
                      evidenceReport={model?.evidenceReport}
                      supplement={supplement}
                      changes={tracking}
                      review={review}
                      locateFile={(file, line = 1) =>
                        send({
                          type: "source",
                          revision: data.revision,
                          ref: { file, line, endLine: line, revision: data.revision },
                        })
                      }
                      path={path!}
                      shell={shell}
                      onLayout={(report) => send({ type: "layoutReport", report })}
                      scene={active?.id ?? entry?.id}
                      childrenAt={(index) => !!atlas.layers[pathFor(path!, index)]}
                      onContext={(index) => {
                        if (!shell) return;
                        if (index === undefined) up();
                        else choose(index, shell);
                      }}
                      camera={cameras.current.get(key)!}
                      partial={!!atlas.partial}
                      layer={layer}
                      hasChange={hasChange}
                      affected={affected}
                      changeFocus={filtered ? (n) => !!flag(n) : undefined}
                      candidate={(n) => flag(n)?.kind === "candidate"}
                      changeSummary={(n) =>
                        flag(n)?.caption ?? flag(n)?.item.explanation?.what ?? flag(n)?.item.headline
                      }
                      changeLabel={(n) => {
                        const mark = flag(n);
                        if (!mark || !n.id) return;
                        if (mark.badge) return mark.badge;
                        if (mark.kind === "direct" && mark.item.kind === "added") return "新增";
                        if (mark.kind === "nested") return "下层改动";
                        if (mark.kind !== "candidate") return;
                        const t = mark.item;
                        const child = [...t.direct, ...t.possible].some((e) => e.id.startsWith(n.id + "/"));
                        return child
                          ? "下层关联"
                          : t.explanation?.parent === n.id && !t.possible.some((p) => p.id === n.id)
                            ? "AI 推测"
                            : "候选位置";
                      }}
                      center={displayedChange && !impact ? pin.serial : undefined}
                      selected={edge ? wireKey(layer, edge) : picked}
                      onNode={choose}
                      onWire={(index) => {
                        focusChange(undefined);
                        inspectParent(false);
                        pickWire(wireKey(layer, layer.edges[index]));
                        pick(undefined);
                        request(undefined);
                      }}
                    />
                  )}
                  {displayedChange && selectedTopic && tracking ? (
                    <ChangeDetail
                      key={displayedChange.key}
                      item={displayedChange}
                      topic={selectedTopic}
                      live={tracking}
                      send={send}
                      path={positionPath}
                      recent={filter === "recent"}
                      impact={impact}
                      levelOnly={levelOnly}
                      switchItem={(i) => {
                        review.see(i);
                        focusChange(i.key);
                      }}
                      jump={(id) => locate(selectedTopic, "locate", id, displayedChange)}
                      close={() => {
                        focusChange(undefined);
                        pick(undefined);
                      }}
                    />
                  ) : growthProof && proofFlow ? (
                    <GrowthPanel
                      flow={proofFlow}
                      send={send}
                      base={tracking?.base}
                      root={integration}
                      step={node && node !== parent && inside ? selectedIndex : undefined}
                      jump={jumpToRule}
                      close={() => {
                        inspectParent(false);
                        pick(undefined);
                        pickWire(undefined);
                      }}
                    />
                  ) : (
                    (node || edge) && (
                      <aside ref={proof} className="pl-proof" aria-label="业务逻辑详情">
                        <div className="pl-aside-top">
                          <strong>
                            {edge ? edge.label : node?.title}
                            {node?.terminal && node.returnTo == null && node.code?.length
                              ? tracking && !fresh
                                ? " · 原图源码 R" + atlas.revision
                                : " · 源码"
                              : ""}
                          </strong>
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => {
                              inspectParent(false);
                              pick(undefined);
                              pickWire(undefined);
                              request(undefined);
                            }}
                          >
                            收起
                          </button>
                        </div>
                        {edge ? (
                          <p>{edge.when}</p>
                        ) : (
                          node && (
                            <>
                              {node.input && (
                                <p>
                                  <b>输入</b>
                                  {node.input}
                                </p>
                              )}
                              {(!node.code?.length || !node.part) && <p>{node.rule}</p>}
                              {node.pending && (
                                <p className="notice">
                                  {busy || limited ? node.pending : "细节待核对，可继续分析。"}
                                </p>
                              )}
                              {node.output && !node.icon && (
                                <p>
                                  <b>结果</b>
                                  {node.output}
                                </p>
                              )}
                            </>
                          )
                        )}
                        {changes.map((change, i) => (
                          <RulePanel key={i} row={change} data={data} checks={checks} send={send} />
                        ))}
                        {related.length > 0 && !node?.code?.length && (
                          <div className="pl-related" aria-label="相关业务流程">
                            {related.map((item) => (
                              <button
                                key={item.id}
                                type="button"
                                className="control"
                                onClick={() => {
                                  selectFlow(item.id, true);
                                }}
                              >
                                {item.title} →
                              </button>
                            ))}
                          </div>
                        )}
                        {node?.returnTo !== undefined && (
                          <button
                            type="button"
                            className="control"
                            onClick={() => transition(() => backTo(node.returnTo!))}
                          >
                            ↩ 回到已有调用 · {crumbs[node.returnTo]?.title ?? node.title}
                          </button>
                        )}
                        {node?.code?.length === 0 && <p className="notice">当前分析范围没有可展示的源码。</p>}
                        {node?.code?.map(({ ref, lines, clipped }, i) => (
                          <div key={i} className="pl-code">
                            <Source r={ref} revision={atlas.revision} send={send} label="打开源码" />
                            <pre>
                              {lines.map((line, j) => (
                                <span key={j}>
                                  <b>{ref.line + j}</b>
                                  {line}
                                  {"\n"}
                                </span>
                              ))}
                              {clipped && "…"}
                            </pre>
                          </div>
                        ))}
                        {leaf &&
                        !edge &&
                        logic?.explainable &&
                        model &&
                        selection &&
                        node?.code?.length &&
                        childPath ? (
                          <button
                            type="button"
                            className="control pl-explain"
                            disabled={!!logic.busy}
                            title="使用当前模型解读本段及附近的分析范围内源码"
                            onClick={() =>
                              send({
                                type: "projectLogic",
                                action: "explain",
                                revision: data.revision,
                                generation: atlas.generation,
                                target: model.target,
                                selection,
                                path: childPath,
                                node: nameKey(node),
                              })
                            }
                          >
                            {logic.busy === childPath ? "正在解读…" : "用模型解读此处"}
                          </button>
                        ) : null}
                        {childPath && logic?.explanation?.path === childPath && (
                          <section>
                            <b>{logic.explanation.title}</b>
                            {logic.explanation.lines.map((line, i) => (
                              <p key={i}>{line}</p>
                            ))}
                          </section>
                        )}
                        {logic?.error && childPath && childPath === logic.failed && (
                          <p className="notice" role="alert">
                            {logic.error}
                          </p>
                        )}
                        {extraRefs.length > 0 &&
                          (atlas.business || !node?.code?.length || node.code.length < refs.length) && (
                            <details className="pl-notes" open={brief && !atlas.business ? true : undefined}>
                              <summary>查看源码依据</summary>
                              {extraRefs.map((ref, i) => (
                                <Source
                                  key={i}
                                  r={ref}
                                  revision={atlas.revision}
                                  send={send}
                                  label={brief ? "" : ref.file.split("/").at(-1) + " · L" + ref.line}
                                />
                              ))}
                            </details>
                          )}
                      </aside>
                    )
                  )}
                </div>
              )}
              {entry && !crumbs.length && (entry.trigger || entry.input || entry.output) && (
                <details className="pl-options pl-io">
                  <summary>入口、输入与结果</summary>
                  <dl>
                    {[
                      ["触发", entry.trigger],
                      ["输入", entry.input],
                      ["结果", entry.output],
                    ].map(
                      ([label, value]) =>
                        value && (
                          <div key={label}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                          </div>
                        ),
                    )}
                  </dl>
                </details>
              )}
            </div>
          </div>
          <HistoryPanel data={data} live={live} send={send} reset={() => backTo(0)} />
        </>
      )}
      {localOnly && !wide && (
        <details className="pl-options">
          <summary>查看实时源码和调用</summary>
          <LiveSources data={data} selection={{ scope, paths }} send={send} />
        </details>
      )}
      {model?.model && live && !busy && (
        <details className="pl-options" open={(!atlas && !currentDraft) || undefined}>
          <summary>分析范围</summary>
          <div className="pl-scope">
            <select
              className="control"
              aria-label="功能范围"
              value={scope}
              onChange={(e) => {
                const group = e.target.value === "all" ? "all" : "product";
                setScope(group);
                updateAuto(!!automatic?.enabled && !atlas, group);
              }}
            >
              <option value="product">正式功能</option>
              <option value="all">包含辅助场景</option>
            </select>
            <ScopePicker
              send={send}
              revision={data.revision}
              group={scope}
              paths={paths}
              setPaths={(next) => {
                setPaths(next);
                updateAuto(!!automatic?.enabled && !atlas, scope, next);
              }}
              result={preview}
              disabled={false}
            />
          </div>
        </details>
      )}
    </section>
  );
}
