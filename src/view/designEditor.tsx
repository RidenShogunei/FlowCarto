import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AppliedModule, Capability, Design, DesignOp } from "../designRules";
import { applyDesign, deterministicGroupId, editDesign, interpretDesign } from "../designRules";
import "./designEditor.css";

export type DesignEditorProps = {
  design: Design;
  modules: Capability[];
  onSave: (design: Design) => Promise<void>;
  onExport: (draft: Design) => Promise<void>;
  onImport: () => Promise<Design | undefined>;
  onClose: () => void;
};

type Section =
  | "guidance"
  | "rename"
  | "describe"
  | "group"
  | "ungroup"
  | "assign"
  | "split"
  | "forbid"
  | "allow"
  | "phrase";

type PreviewState = { ops: DesignOp[]; lines: string[] };

function designsEqual(a: Design, b: Design): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function asChoices(modules: AppliedModule[]): Capability[] {
  return modules.map(({ id, title, files }) => ({ id, title, files }));
}

function titleOf(id: string, modules: AppliedModule[]): string {
  return modules.find((m) => m.id === id)?.title ?? id;
}

function shortPaths(paths: string[], limit = 4): string {
  if (paths.length <= limit) return paths.join("、") || "（无）";
  return paths.slice(0, limit).join("、") + " 等 " + paths.length + " 个文件";
}

function describeOp(op: DesignOp, modules: AppliedModule[]): string {
  switch (op.op) {
    case "rename":
      return `将「${titleOf(op.id, modules)}」重命名为「${op.title}」`;
    case "group":
      return op.members.length
        ? `建立分组「${op.title}」，纳入 ${op.members.map((id) => titleOf(id, modules)).join("、")}`
        : `新建空分组「${op.title}」（id：${op.id}），随后可划入文件`;
    case "ungroup":
      return `解散分组「${titleOf(op.id, modules)}」，保留子模块与文件`;
    case "assign":
      return `把 ${shortPaths(op.files)} 划归「${titleOf(op.id, modules)}」`;
    case "forbid":
      return `禁止「${titleOf(op.id, modules)}」直接依赖「${titleOf(op.target, modules)}」`;
    case "allow":
      return `允许「${titleOf(op.id, modules)}」直接依赖「${titleOf(op.target, modules)}」`;
    case "describe":
      return `为「${titleOf(op.id, modules)}」补充说明：${op.detail.slice(0, 80)}${op.detail.length > 80 ? "…" : ""}`;
  }
}

function previewConsequences(
  draft: Design,
  modules: Capability[],
  ops: DesignOp[],
): { lines: string[]; error?: string } {
  const before = applyDesign(draft, modules);
  const lines = ops.map((op) => describeOp(op, before.modules));
  try {
    const afterDesign = editDesign(draft, ops, modules);
    const after = applyDesign(afterDesign, modules);
    if (after.unresolved.length) {
      lines.push(
        `注意：第 ${after.unresolved.map((i) => i + 1).join("、")} 条操作可能无法完全生效（未知模块或文件）。`,
      );
    }
    const addedConstraints = after.constraints.length - before.constraints.length;
    if (addedConstraints > 0) {
      lines.push(`将新增 ${addedConstraints} 条直接依赖限制。`);
    }
    return { lines };
  } catch (error) {
    return { lines, error: error instanceof Error ? error.message : String(error) };
  }
}

function newSplitGroupId(): string {
  return "G-SPLIT-" + Date.now().toString(36).toUpperCase();
}

function moduleTree(modules: AppliedModule[]): AppliedModule[] {
  const roots = modules.filter((m) => !m.parent);
  const out: AppliedModule[] = [];
  const walk = (mod: AppliedModule, depth: number): Set<string> => {
    const files = new Set(mod.files);
    const row = { ...mod, title: "　".repeat(depth) + mod.title };
    out.push(row);
    for (const child of modules.filter((c) => c.parent === mod.id))
      for (const f of walk(child, depth + 1)) files.add(f);
    row.files = [...files];
    return files;
  };
  for (const root of roots) walk(root, 0);
  return out;
}

export function DesignEditor({ design, modules, onSave, onExport, onImport, onClose }: DesignEditorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState(design);
  const [undoStack, setUndoStack] = useState<Design[]>([]);
  const [section, setSection] = useState<Section>("guidance");
  const [alert, setAlert] = useState<{ text: string; kind?: "warn" | "error" }>();
  const [preview, setPreview] = useState<PreviewState>();
  const [saving, setSaving] = useState(false);
  const [confirmSave, setConfirmSave] = useState(false);
  const [confirmImport, setConfirmImport] = useState<Design>();

  const hasModules = modules.length > 0;
  const applied = useMemo(() => applyDesign(draft, modules), [draft, modules]);
  const choices = useMemo(() => asChoices(applied.modules), [applied.modules]);
  const dirty = !designsEqual(draft, design);

  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  useEffect(() => {
    if (!hasModules) setSection("guidance");
  }, [hasModules]);

  const pushDraft = useCallback(
    (next: Design) => {
      if (!designsEqual(draft, next)) setUndoStack((stack) => [...stack.slice(-49), draft]);
      setDraft(next);
      setAlert(undefined);
    },
    [draft],
  );

  const requestPreview = useCallback(
    (ops: DesignOp[]) => {
      setAlert(undefined);
      const { lines, error } = previewConsequences(draft, modules, ops);
      if (error) {
        setAlert({ text: error });
        return;
      }
      setPreview({ ops, lines });
    },
    [draft, modules],
  );

  const confirmPreview = useCallback(() => {
    if (!preview) return;
    try {
      const next = editDesign(draft, preview.ops, modules);
      pushDraft(next);
      setPreview(undefined);
    } catch (error) {
      setAlert({ text: error instanceof Error ? error.message : String(error) });
    }
  }, [draft, modules, preview, pushDraft]);

  const undo = useCallback(() => {
    const previous = undoStack.at(-1);
    if (previous) {
      setDraft(previous);
      setUndoStack((stack) => stack.slice(0, -1));
    } else if (draft.operations.length) {
      const ops = draft.operations.slice(0, -1),
        prev = ops.at(-1),
        last = draft.operations.at(-1);
      if (prev?.op === "group" && !prev.members.length && last?.op === "assign" && prev.id === last.id) ops.pop();
      setDraft({ ...draft, operations: ops });
    }
    setPreview(undefined);
    setAlert(undefined);
  }, [draft, undoStack]);

  const save = useCallback(async () => {
    setSaving(true);
    setAlert(undefined);
    try {
      await onSave(draft);
      setConfirmSave(false);
      onClose();
    } catch (error) {
      setAlert({
        text: error instanceof Error ? error.message : "保存失败，请稍后重试或检查是否有版本冲突。",
      });
    } finally {
      setSaving(false);
    }
  }, [draft, onClose, onSave]);

  const beginImport = useCallback(async () => {
    setAlert(undefined);
    try {
      const imported = await onImport();
      if (!imported) return;
      setConfirmImport(imported);
    } catch (error) {
      setAlert({ text: error instanceof Error ? error.message : String(error) });
    }
  }, [onImport]);

  const applyImport = useCallback(() => {
    if (!confirmImport) return;
    pushDraft(confirmImport);
    setConfirmImport(undefined);
    setPreview(undefined);
  }, [confirmImport, pushDraft]);

  useEffect(() => {
    if (confirmSave || confirmImport || preview) confirmRef.current?.focus();
  }, [confirmSave, confirmImport, preview]);

  const pendingSummary = useMemo(() => {
    if (!dirty) return [];
    const base = applyDesign(design, modules);
    const lines: string[] = [];
    if (draft.guidance !== design.guidance) {
      lines.push("更新了整体指导说明。");
    }
    if (draft.operations.length > design.operations.length) {
      const newOps = draft.operations.slice(design.operations.length);
      for (const op of newOps) lines.push(describeOp(op, base.modules));
    } else if (draft.operations.length < design.operations.length) {
      lines.push(`移除了 ${design.operations.length - draft.operations.length} 条历史操作。`);
    }
    return lines;
  }, [design, draft, modules, dirty]);

  const guidanceId = useId();
  const formId = useId();

  return (
    <dialog
      ref={dialog}
      className="de-dialog"
      aria-labelledby={guidanceId + "-title"}
      onCancel={(e) => {
        e.preventDefault();
        if (dirty && !window.confirm("有未保存的修改，确定关闭吗？")) return;
        onClose();
      }}
    >
      <div className="de-head">
        <div>
          <h1 id={guidanceId + "-title"}>项目模块设计</h1>
          <p>
            {hasModules
              ? "调整名称、分组、文件归属和依赖边界。每项修改都可以先预览。"
              : "可先写下分组偏好。建图后可继续细化模块设计。"}
          </p>
        </div>
        <button
          type="button"
          className="de-close"
          onClick={() => {
            if (dirty && !window.confirm("有未保存的修改，确定关闭吗？")) return;
            onClose();
          }}
        >
          关闭
        </button>
      </div>

      <div className="de-body">
        {alert && (
          <p className="de-alert" role="alert" data-kind={alert.kind === "warn" ? "warn" : undefined}>
            {alert.text}
          </p>
        )}

        {!hasModules && (
          <div className="de-panel">
            <fieldset>
              <legend>分析前的整体指导</legend>
              <p className="de-hint">下次建图时会将偏好发给所选模型。可以指定合并或分开的能力，请勿填写凭据。</p>
              <GuidanceField
                draft={draft}
                setDraft={setDraft}
                onGuidanceCommit={(prior) => setUndoStack((stack) => [...stack.slice(-49), prior])}
              />
            </fieldset>
          </div>
        )}

        {hasModules && (
          <div className="de-layout">
            <div role="navigation" className="de-nav" aria-label="设计操作">
              {(
                [
                  ["guidance", "整体指导"],
                  ["rename", "重命名"],
                  ["describe", "补充说明"],
                  ["group", "合并分组"],
                  ["ungroup", "解散分组"],
                  ["assign", "划归文件"],
                  ["split", "拆出新组"],
                  ["forbid", "禁止依赖"],
                  ["allow", "允许依赖"],
                  ["phrase", "一句话"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-current={section === key ? "page" : undefined}
                  onClick={() => {
                    setSection(key);
                    setPreview(undefined);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="de-panel">
              {section === "guidance" && (
                <GuidancePanel
                  draft={draft}
                  setDraft={setDraft}
                  onGuidanceCommit={(prior) => setUndoStack((stack) => [...stack.slice(-49), prior])}
                />
              )}
              {section === "rename" && (
                <RenamePanel choices={choices} applied={applied.modules} onPreview={requestPreview} />
              )}
              {section === "describe" && <DescribePanel choices={choices} onPreview={requestPreview} />}
              {section === "group" && <GroupPanel choices={choices} onPreview={requestPreview} />}
              {section === "ungroup" && <UngroupPanel modules={applied.modules} onPreview={requestPreview} />}
              {section === "assign" && (
                <AssignPanel choices={choices} allFiles={applied.modules} onPreview={requestPreview} />
              )}
              {section === "split" && <SplitPanel choices={choices} onPreview={requestPreview} />}
              {section === "forbid" && (
                <DependencyPanel kind="forbid" choices={choices} onPreview={requestPreview} />
              )}
              {section === "allow" && (
                <DependencyPanel kind="allow" choices={choices} onPreview={requestPreview} />
              )}
              {section === "phrase" && (
                <PhrasePanel choices={choices} onPreview={requestPreview} setAlert={setAlert} />
              )}

              <div role="region" className="de-summary" aria-labelledby={formId}>
                <h2 id={formId}>当前设计预览</h2>
                <ul>
                  {moduleTree(applied.modules).map((mod) => (
                    <li key={mod.id}>
                      <strong>{mod.title}</strong>
                      {mod.group ? "（组）" : ""} · {mod.files.length} 个文件
                      {mod.detail ? ` · ${mod.detail.slice(0, 40)}${mod.detail.length > 40 ? "…" : ""}` : ""}
                    </li>
                  ))}
                  {applied.constraints.map((c, i) => (
                    <li key={i} data-warn="true">
                      禁止直接调用　{titleOf(c.from, applied.modules)} ↛ {titleOf(c.to, applied.modules)}
                    </li>
                  ))}
                  {applied.unresolved.length > 0 && (
                    <li data-warn="true">有 {applied.unresolved.length} 条操作未能完全解析，保存前请检查。</li>
                  )}
                </ul>
              </div>
            </div>
          </div>
        )}

        {preview && (
          <section className="de-preview" aria-labelledby={formId + "-preview"}>
            <h3 id={formId + "-preview"}>确认加入以下调整</h3>
            <ol>
              {preview.lines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ol>
            <div className="de-preview-actions">
              <button type="button" onClick={() => setPreview(undefined)}>
                取消
              </button>
              <button ref={confirmRef} type="button" className="de-primary" onClick={confirmPreview}>
                确认加入
              </button>
            </div>
          </section>
        )}
      </div>

      <div className="de-foot">
        <span className="de-meta">
          {dirty ? `未保存 · 已记录 ${draft.operations.length} 条操作` : "已与上次保存一致"}
        </span>
        <button type="button" onClick={undo} disabled={!undoStack.length && !draft.operations.length}>
          撤销上一步
        </button>
        <button type="button" onClick={() => void onExport(draft).catch((e) => setAlert({ text: String(e) }))}>
          导出设计
        </button>
        <button type="button" onClick={() => void beginImport()}>
          导入设计
        </button>
        <button
          type="button"
          className="de-primary"
          disabled={saving || !dirty}
          onClick={() => (pendingSummary.length ? setConfirmSave(true) : void save())}
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>

      {confirmSave && (
        <div className="de-confirm" role="alertdialog" aria-modal="true" aria-labelledby={formId + "-save"}>
          <div>
            <h3 id={formId + "-save"}>保存前确认</h3>
            <p>请核对准备保存的修改。</p>
            <ul className="de-hint" style={{ margin: "0 0 12px", paddingLeft: 18 }}>
              {pendingSummary.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
            <hr />
            <p className="de-hint">模块和约束保存后立即应用。整体指导在下次建图时生效。</p>
            <div className="de-confirm-actions">
              <button type="button" onClick={() => setConfirmSave(false)}>
                取消
              </button>
              <button
                ref={confirmRef}
                type="button"
                className="de-primary"
                disabled={saving}
                onClick={() => void save()}
              >
                确认保存
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmImport && (
        <div className="de-confirm" role="alertdialog" aria-modal="true" aria-labelledby={formId + "-import"}>
          <div>
            <h3 id={formId + "-import"}>导入将替换当前编辑</h3>
            <p>
              将预览 {confirmImport.operations.length} 条操作，保存后才会替换项目定义。
              {confirmImport.guidance && "请核对导入的整体指导，下次建图时会发给模型。"}
            </p>
            <div className="de-confirm-actions">
              <button type="button" onClick={() => setConfirmImport(undefined)}>
                取消
              </button>
              <button ref={confirmRef} type="button" className="de-primary" onClick={applyImport}>
                确认导入
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
}

function GuidanceField({
  draft,
  setDraft,
  onGuidanceCommit,
}: {
  draft: Design;
  setDraft: (fn: (d: Design) => Design) => void;
  onGuidanceCommit: (prior: Design) => void;
}) {
  const snapshot = useRef<Design>(draft);
  return (
    <label className="de-field">
      <span>指导说明</span>
      <textarea
        value={draft.guidance}
        onFocus={() => {
          snapshot.current = draft;
        }}
        onChange={(e) => {
          const guidance = e.currentTarget.value;
          setDraft((d) => ({ ...d, guidance }));
        }}
        maxLength={8000}
        onBlur={() => {
          if (snapshot.current.guidance !== draft.guidance) onGuidanceCommit(snapshot.current);
        }}
        placeholder="按业务域划分，把支付和订单分开。单独标出评测工具。"
      />
    </label>
  );
}

function GuidancePanel({
  draft,
  setDraft,
  onGuidanceCommit,
}: {
  draft: Design;
  setDraft: (fn: (d: Design) => Design) => void;
  onGuidanceCommit: (prior: Design) => void;
}) {
  return (
    <fieldset>
      <legend>整体指导</legend>
      <p className="de-hint">下次建立架构图时会将这段偏好发给所选模型。请勿填写凭据。</p>
      <GuidanceField draft={draft} setDraft={setDraft} onGuidanceCommit={onGuidanceCommit} />
    </fieldset>
  );
}

function RenamePanel({
  choices,
  applied,
  onPreview,
}: {
  choices: Capability[];
  applied: AppliedModule[];
  onPreview: (ops: DesignOp[]) => void;
}) {
  const [id, setId] = useState(choices[0]?.id ?? "");
  const [title, setTitle] = useState("");
  useEffect(() => {
    if (!choices.some((c) => c.id === id)) setId(choices[0]?.id ?? "");
  }, [choices, id]);
  return (
    <fieldset>
      <legend>重命名模块</legend>
      <label className="de-field">
        <span>模块</span>
        <select value={id} onChange={(e) => setId(e.target.value)}>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {titleOf(c.id, applied)}
            </option>
          ))}
        </select>
      </label>
      <label className="de-field">
        <span>新名称</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="新的显示名称" />
      </label>
      <button
        type="button"
        className="de-primary"
        disabled={!id || !title.trim()}
        onClick={() => onPreview([{ op: "rename", id, title: title.trim() }])}
      >
        预览
      </button>
    </fieldset>
  );
}

function DescribePanel({ choices, onPreview }: { choices: Capability[]; onPreview: (ops: DesignOp[]) => void }) {
  const [id, setId] = useState(choices[0]?.id ?? "");
  const [detail, setDetail] = useState("");
  useEffect(() => {
    if (!choices.some((c) => c.id === id)) setId(choices[0]?.id ?? "");
  }, [choices, id]);
  return (
    <fieldset>
      <legend>补充模块说明</legend>
      <label className="de-field">
        <span>模块</span>
        <select value={id} onChange={(e) => setId(e.target.value)}>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <label className="de-field">
        <span>说明</span>
        <textarea
          value={detail}
          onChange={(e) => setDetail(e.target.value)}
          placeholder="该模块的职责、边界或注意事项"
        />
      </label>
      <button
        type="button"
        className="de-primary"
        disabled={!id || !detail.trim()}
        onClick={() => onPreview([{ op: "describe", id, detail: detail.trim() }])}
      >
        预览
      </button>
    </fieldset>
  );
}

function GroupPanel({ choices, onPreview }: { choices: Capability[]; onPreview: (ops: DesignOp[]) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  return (
    <fieldset>
      <legend>合并为分组</legend>
      <p className="de-hint">至少选择两个模块。组名可自拟。</p>
      <MotionChipRow choices={choices} picked={picked} toggle={toggle} />
      <label className="de-field">
        <span>组名称</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：核心域" />
      </label>
      <button
        type="button"
        className="de-primary"
        disabled={picked.length < 2 || !title.trim()}
        onClick={() =>
          onPreview([
            {
              op: "group",
              id: deterministicGroupId(picked),
              title: title.trim(),
              members: picked,
            },
          ])
        }
      >
        预览
      </button>
    </fieldset>
  );
}

function MotionChipRow({
  choices,
  picked,
  toggle,
}: {
  choices: Capability[];
  picked: string[];
  toggle: (id: string) => void;
}) {
  return (
    <div className="de-chip-row" role="group" aria-label="选择模块">
      {choices.map((c) => (
        <button key={c.id} type="button" aria-pressed={picked.includes(c.id)} onClick={() => toggle(c.id)}>
          {c.title}
        </button>
      ))}
    </div>
  );
}

function UngroupPanel({ modules, onPreview }: { modules: AppliedModule[]; onPreview: (ops: DesignOp[]) => void }) {
  const groups = modules.filter((m) => m.group);
  const [id, setId] = useState(groups[0]?.id ?? "");
  useEffect(() => {
    if (!groups.some((g) => g.id === id)) setId(groups[0]?.id ?? "");
  }, [groups, id]);
  if (!groups.length) return <p className="de-empty">当前没有可解散的分组。</p>;
  return (
    <fieldset>
      <legend>解散分组</legend>
      <label className="de-field">
        <span>分组</span>
        <select value={id} onChange={(e) => setId(e.target.value)}>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.title}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="de-primary"
        disabled={!id}
        onClick={() => onPreview([{ op: "ungroup", id }])}
      >
        预览
      </button>
    </fieldset>
  );
}

function AssignPanel({
  choices,
  allFiles,
  onPreview,
}: {
  choices: Capability[];
  allFiles: AppliedModule[];
  onPreview: (ops: DesignOp[]) => void;
}) {
  const [target, setTarget] = useState(choices[0]?.id ?? "");
  const [files, setFiles] = useState<string[]>([]);
  const pool = useMemo(() => {
    const set = new Set<string>();
    for (const m of allFiles) for (const f of m.files) set.add(f);
    return [...set].sort();
  }, [allFiles]);
  useEffect(() => {
    if (!choices.some((c) => c.id === target)) setTarget(choices[0]?.id ?? "");
  }, [choices, target]);
  const toggle = (path: string) =>
    setFiles((f) => (f.includes(path) ? f.filter((x) => x !== path) : [...f, path]));
  return (
    <fieldset>
      <legend>划归文件</legend>
      <label className="de-field">
        <span>目标模块</span>
        <select value={target} onChange={(e) => setTarget(e.target.value)}>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <span className="de-hint">选择要移动到目标模块的文件（从全局文件池）。</span>
      <FileChoices pool={pool} selected={files} toggle={toggle} />
      <button
        type="button"
        className="de-primary"
        disabled={!target || !files.length}
        onClick={() => onPreview([{ op: "assign", id: target, files }])}
      >
        预览
      </button>
    </fieldset>
  );
}

function SplitPanel({ choices, onPreview }: { choices: Capability[]; onPreview: (ops: DesignOp[]) => void }) {
  const [source, setSource] = useState(choices[0]?.id ?? "");
  const sourceMod = choices.find((c) => c.id === source);
  const [files, setFiles] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  useEffect(() => {
    if (!choices.some((c) => c.id === source)) setSource(choices[0]?.id ?? "");
    setFiles([]);
  }, [choices, source]);
  const toggle = (path: string) =>
    setFiles((f) => (f.includes(path) ? f.filter((x) => x !== path) : [...f, path]));
  if (!sourceMod?.files.length) {
    return <p className="de-empty">请先在有余文件的模块上操作，或改用「划归文件」。</p>;
  }
  return (
    <fieldset>
      <legend>拆出子集为新组</legend>
      <p className="de-hint">先创建空分组，再把选定文件划入新组。</p>
      <label className="de-field">
        <span>来源模块</span>
        <select value={source} onChange={(e) => setSource(e.target.value)}>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <label className="de-field">
        <span>新组名称</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="新分组名称" />
      </label>
      <FileChoices pool={sourceMod.files} selected={files} toggle={toggle} />
      <button
        type="button"
        className="de-primary"
        disabled={!title.trim() || !files.length}
        onClick={() => {
          const gid = newSplitGroupId();
          onPreview([
            { op: "group", id: gid, title: title.trim(), members: [] },
            { op: "assign", id: gid, files },
          ]);
        }}
      >
        预览
      </button>
    </fieldset>
  );
}

function FileChoices({
  pool,
  selected,
  toggle,
}: {
  pool: string[];
  selected: string[];
  toggle: (path: string) => void;
}) {
  if (!pool.length) return <p className="de-hint">暂无可选文件。</p>;
  return (
    <div className="de-file-list" role="group" aria-label="文件列表">
      {pool.map((path) => (
        <label key={path}>
          <input type="checkbox" checked={selected.includes(path)} onChange={() => toggle(path)} />
          <code>{path}</code>
        </label>
      ))}
    </div>
  );
}

function DependencyPanel({
  kind,
  choices,
  onPreview,
}: {
  kind: "forbid" | "allow";
  choices: Capability[];
  onPreview: (ops: DesignOp[]) => void;
}) {
  const [from, setFrom] = useState(choices[0]?.id ?? "");
  const [to, setTo] = useState(choices[1]?.id ?? choices[0]?.id ?? "");
  useEffect(() => {
    if (!choices.some((c) => c.id === from)) setFrom(choices[0]?.id ?? "");
    if (!choices.some((c) => c.id === to)) setTo(choices[1]?.id ?? choices[0]?.id ?? "");
  }, [choices, from, to]);
  return (
    <fieldset>
      <legend>{kind === "forbid" ? "禁止直接依赖" : "允许直接依赖"}</legend>
      <label className="de-field">
        <span>来源模块</span>
        <select value={from} onChange={(e) => setFrom(e.target.value)}>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <label className="de-field">
        <span>目标模块</span>
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="de-primary"
        disabled={!from || !to || from === to}
        onClick={() => onPreview([{ op: kind, id: from, target: to }])}
      >
        预览
      </button>
    </fieldset>
  );
}

function PhrasePanel({
  choices,
  onPreview,
  setAlert,
}: {
  choices: Capability[];
  onPreview: (ops: DesignOp[]) => void;
  setAlert: (a: { text: string; kind?: "warn" | "error" } | undefined) => void;
}) {
  const [text, setText] = useState("");
  return (
    <fieldset>
      <legend>一句话说明</legend>
      <p className="de-hint">每次输入一项调整。可输入“把订单和库存合并为交易”或“禁止页面依赖数据库”。</p>
      <label className="de-field">
        <span>语句</span>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} />
      </label>
      <button
        type="button"
        className="de-primary"
        disabled={!text.trim()}
        onClick={() => {
          setAlert(undefined);
          try {
            const ops = interpretDesign(text.trim(), choices);
            onPreview(ops);
          } catch (error) {
            setAlert({ text: error instanceof Error ? error.message : String(error) });
          }
        }}
      >
        解析并预览
      </button>
    </fieldset>
  );
}
