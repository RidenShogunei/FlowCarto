export type Capability = { id: string; title: string; files: string[] };

export type DesignOp =
  | { op: "rename"; id: string; title: string }
  | { op: "group"; id: string; title: string; members: string[] }
  | { op: "ungroup"; id: string }
  | { op: "assign"; id: string; files: string[] }
  | { op: "forbid"; id: string; target: string }
  | { op: "allow"; id: string; target: string }
  | { op: "describe"; id: string; detail: string };

export type Design = {
  version: 1;
  guidance: string;
  operations: DesignOp[];
  anchors?: { id: string; files: string[] }[];
};

export type AppliedModule = Capability & { detail?: string; parent?: string; group?: boolean };

const MAX_OPS = 500;
const MAX_GUIDANCE = 8_000;
const MAX_TITLE = 200;
const MAX_ID = 120;
const MAX_FILES_PER_OP = 500;
const MAX_FILES_TOTAL = 10_000;
const MAX_MEMBERS = 200;
const MAX_DETAIL = 8_000;
const MAX_STRING = 8_000;

const OP_KEYS: Record<DesignOp["op"], readonly string[]> = {
  rename: ["op", "id", "title"],
  group: ["op", "id", "title", "members"],
  ungroup: ["op", "id"],
  assign: ["op", "id", "files"],
  forbid: ["op", "id", "target"],
  allow: ["op", "id", "target"],
  describe: ["op", "id", "detail"],
};

function fail(message: string): never {
  throw new Error(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function readString(value: unknown, label: string, max = MAX_STRING): string {
  if (typeof value !== "string") fail(`设计无效：${label} 必须是字符串。`);
  if (!value || value.length > max) fail(`设计无效：${label} 长度必须在 1～${max} 之间。`);
  return value;
}

function readId(value: unknown, label: string): string {
  const id = readString(value, label, MAX_ID);
  if (!/^[\w.-]+$/.test(id)) fail(`设计无效：${label} 只能包含字母、数字、点、下划线和连字符。`);
  return id;
}

/** Reject absolute paths, traversal, and null bytes without dynamic RegExp. */
function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 500) return false;
  if (path.includes("\0")) return false;
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (path.length >= 2 && path.charAt(1) === ":") {
    const first = path.charCodeAt(0);
    if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) return false;
  }
  const parts = path.split(/[/\\]/);
  for (const part of parts) {
    if (part === ".." || part === "") return false;
  }
  return true;
}

function readPathList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) fail(`设计无效：${label} 必须是数组。`);
  if (value.length > MAX_FILES_PER_OP) fail(`设计无效：${label} 最多 ${MAX_FILES_PER_OP} 项。`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const item = readString(value[i], `${label}[${i}]`, 500);
    if (!isSafeRelativePath(item)) fail(`设计无效：路径 "${item}" 必须是相对的且不能包含 ..。`);
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function readMembers(value: unknown): string[] {
  if (!Array.isArray(value)) fail("设计无效：group.members 必须是数组。");
  if (value.length > MAX_MEMBERS) fail(`设计无效：group.members 最多 ${MAX_MEMBERS} 项。`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const id = readId(value[i], `members[${i}]`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function parseOp(raw: unknown, index: number): DesignOp {
  if (!isPlainObject(raw)) fail(`设计无效：operations[${index}] 必须是对象。`);
  const obj = Object.assign(Object.create(null) as Record<string, unknown>, raw);
  const op = readString(obj.op, "operations[" + index + "].op", 20);
  if (!Object.hasOwn(OP_KEYS, op)) fail("不支持此设计操作。");
  if (!hasOnlyKeys(obj, OP_KEYS[op as DesignOp["op"]])) fail("设计操作包含未知字段。");
  switch (op) {
    case "rename":
      return {
        op: "rename",
        id: readId(obj.id, `operations[${index}].id`),
        title: readString(obj.title, `operations[${index}].title`, MAX_TITLE),
      };
    case "group":
      return {
        op: "group",
        id: readId(obj.id, `operations[${index}].id`),
        title: readString(obj.title, `operations[${index}].title`, MAX_TITLE),
        members: readMembers(obj.members),
      };
    case "ungroup":
      return { op: "ungroup", id: readId(obj.id, `operations[${index}].id`) };
    case "assign":
      return {
        op: "assign",
        id: readId(obj.id, `operations[${index}].id`),
        files: readPathList(obj.files, `operations[${index}].files`),
      };
    case "forbid":
      return {
        op: "forbid",
        id: readId(obj.id, `operations[${index}].id`),
        target: readId(obj.target, `operations[${index}].target`),
      };
    case "allow":
      return {
        op: "allow",
        id: readId(obj.id, `operations[${index}].id`),
        target: readId(obj.target, `operations[${index}].target`),
      };
    case "describe":
      return {
        op: "describe",
        id: readId(obj.id, `operations[${index}].id`),
        detail: readString(obj.detail, `operations[${index}].detail`, MAX_DETAIL),
      };
    default:
      fail(`设计无效：operations[${index}].op 不受支持。`);
  }
}

export function emptyDesign(): Design {
  return { version: 1, guidance: "", operations: [] };
}

export function parseDesign(input: unknown): Design {
  if (!isPlainObject(input)) fail("设计无效：根对象必须是 JSON 对象。");
  const root = Object.assign(Object.create(null) as Record<string, unknown>, input);
  if (!hasOnlyKeys(root, ["version", "guidance", "operations", "anchors"])) {
    fail("设计无效：根对象包含未知字段。");
  }
  const version = root.version;
  if (version !== 1) fail("设计无效：仅支持 version 为 1。");
  const guidance =
    root.guidance === undefined || root.guidance === "" ? "" : readString(root.guidance, "guidance", MAX_GUIDANCE);
  if (!Array.isArray(root.operations)) fail("设计无效：operations 必须是数组。");
  if (root.operations.length > MAX_OPS) fail(`设计无效：operations 最多 ${MAX_OPS} 项。`);
  const operations: DesignOp[] = [];
  for (let i = 0; i < root.operations.length; i++) {
    operations.push(parseOp(root.operations[i], i));
  }
  const design: Design = { version: 1, guidance, operations };
  if (root.anchors !== undefined) {
    if (!Array.isArray(root.anchors) || root.anchors.length > MAX_OPS) fail("模块锚点无效。");
    const ids = new Set<string>();
    design.anchors = root.anchors.map((item) => {
      if (!isPlainObject(item) || !hasOnlyKeys(item, ["id", "files"])) fail("模块锚点包含未知字段。");
      const id = readId(item.id, "anchor");
      if (ids.has(id)) fail("模块锚点重复。");
      ids.add(id);
      return { id, files: readPathList(item.files, "anchor.files") };
    });
  }
  const total =
    operations.reduce((v, op) => v + (op.op === "assign" ? op.files.length : 0), 0) +
    (design.anchors ?? []).reduce((v, a) => v + a.files.length, 0);
  if (total > MAX_FILES_TOTAL) fail("设计中引用的文件过多。");
  return design;
}

function cloneModules(modules: Capability[]): AppliedModule[] {
  return modules.map((m) => ({ id: m.id, title: m.title, files: [...m.files] }));
}

function indexById(modules: AppliedModule[]): Map<string, AppliedModule> {
  return new Map(modules.map((m) => [m.id, m]));
}

function ancestors(id: string, modules: AppliedModule[]): Set<string> {
  const byId = indexById(modules);
  const seen = new Set<string>();
  let current: string | undefined = id;
  while (current) {
    if (seen.has(current)) break;
    seen.add(current);
    current = byId.get(current)?.parent;
  }
  return seen;
}

function groupEntity(modules: AppliedModule[], id: string): AppliedModule | undefined {
  const mod = indexById(modules).get(id);
  return mod?.group ? mod : undefined;
}

function assertNoGroupCycle(groupId: string, members: string[], modules: AppliedModule[]): void {
  if (members.includes(groupId)) fail("分组无效：组不能包含自身。");
  const gAncestors = ancestors(groupId, modules);
  for (const member of members) {
    if (gAncestors.has(member)) fail("分组无效：成员不能是组的祖先。");
  }
}

function assertGroupIdAvailable(groupId: string, modules: AppliedModule[]): void {
  const existing = indexById(modules).get(groupId);
  if (existing && !existing.group) {
    fail(`无法分组：id "${groupId}" 已作为普通模块存在。`);
  }
}

function allKnownFiles(modules: AppliedModule[]): Set<string> {
  const files = new Set<string>();
  let count = 0;
  for (const mod of modules) {
    for (const file of mod.files) {
      if (!files.has(file)) {
        files.add(file);
        count++;
        if (count > MAX_FILES_TOTAL) fail("模块文件过多。");
      }
    }
  }
  return files;
}

function ensureGroupApply(
  modules: AppliedModule[],
  operation: { id: string; title: string; members: string[] },
  knownIds: Set<string>,
): void {
  assertGroupIdAvailable(operation.id, modules);
  for (const member of operation.members) {
    if (!knownIds.has(member)) fail(`无法分组：未知模块 id "${member}"。`);
    if (member === operation.id) fail("分组无效：组不能包含自身。");
  }
  assertNoGroupCycle(operation.id, operation.members, modules);
}

// Reattach a definition only when both sides have a unique majority of files
// in common. Ambiguous splits and merges remain visible for manual review.
function remap(design: Design, modules: Capability[]) {
  const ids = new Set(modules.map((m) => m.id));
  const anchors = design.anchors ?? [];
  const reserved = new Set(anchors.filter((a) => ids.has(a.id)).map((a) => a.id));
  const matches = new Map<string, string[]>();
  for (const a of anchors) {
    if (ids.has(a.id)) continue;
    const files = new Set(a.files);
    const candidates = modules.filter(
      (m) =>
        m.id !== "unassigned" &&
        !reserved.has(m.id) &&
        m.files.filter((f) => files.has(f)).length * 2 > Math.max(a.files.length, m.files.length),
    );
    if (candidates.length !== 1) continue;
    const target = candidates[0].id;
    matches.set(target, [...(matches.get(target) ?? []), a.id]);
  }
  const aliases = new Map(
    [...matches].flatMap(([target, keys]) => (keys.length === 1 ? [[keys[0], target] as const] : [])),
  );
  const find = (id: string) => aliases.get(id) ?? id;
  return (op: DesignOp): DesignOp => {
    const id = find(op.id);
    if (op.op === "group") return { ...op, members: op.members.map(find) };
    if (op.op === "forbid" || op.op === "allow") return { ...op, id, target: find(op.target) };
    return { ...op, id };
  };
}

function applyOne(
  modules: AppliedModule[],
  constraints: { from: string; to: string }[],
  operation: DesignOp,
  knownIds: Set<string>,
): void {
  const byId = indexById(modules);
  switch (operation.op) {
    case "rename": {
      byId.get(operation.id)!.title = operation.title;
      break;
    }
    case "group": {
      let group = byId.get(operation.id);
      if (!group) {
        group = { id: operation.id, title: operation.title, files: [], group: true };
        modules.push(group);
        knownIds.add(operation.id);
      } else {
        group.title = operation.title;
        group.group = true;
      }
      const keep = new Set(operation.members);
      for (const mod of modules) {
        if (mod.parent === operation.id && !keep.has(mod.id)) delete mod.parent;
      }
      for (const member of operation.members) {
        byId.get(member)!.parent = operation.id;
      }
      break;
    }
    case "ungroup": {
      const group = groupEntity(modules, operation.id);
      if (!group) return;
      for (const mod of modules) {
        if (mod.parent === operation.id) delete mod.parent;
      }
      const index = modules.findIndex((m) => m.id === operation.id);
      if (index >= 0) modules.splice(index, 1);
      knownIds.delete(operation.id);
      for (let i = constraints.length - 1; i >= 0; i--)
        if (constraints[i].from === operation.id || constraints[i].to === operation.id) constraints.splice(i, 1);
      break;
    }
    case "assign": {
      const target = byId.get(operation.id)!;
      for (const mod of modules) {
        mod.files = mod.files.filter((f) => !operation.files.includes(f));
      }
      const owned = new Set(target.files);
      for (const file of operation.files) owned.add(file);
      target.files = [...owned];
      break;
    }
    case "forbid": {
      const key = operation.id + "\0" + operation.target;
      if (!constraints.some((c) => c.from + "\0" + c.to === key)) {
        constraints.push({ from: operation.id, to: operation.target });
      }
      break;
    }
    case "allow": {
      const key = operation.id + "\0" + operation.target;
      for (let i = constraints.length - 1; i >= 0; i--) {
        if (constraints[i].from + "\0" + constraints[i].to === key) constraints.splice(i, 1);
      }
      break;
    }
    case "describe": {
      byId.get(operation.id)!.detail = operation.detail;
      break;
    }
  }
}

export function applyDesign(
  design: Design,
  modules: Capability[],
): {
  modules: AppliedModule[];
  constraints: { from: string; to: string }[];
  unresolved: number[];
} {
  const state = cloneModules(modules);
  const knownIds = new Set(state.map((m) => m.id));
  const constraints: { from: string; to: string }[] = [];
  const unresolved: number[] = [];

  const resolve = remap(design, modules);
  for (let index = 0; index < design.operations.length; index++) {
    const op = resolve(design.operations[index]);
    try {
      assertOpApply(op, state, knownIds);
    } catch {
      unresolved.push(index);
      continue;
    }
    applyOne(state, constraints, op, knownIds);
  }

  return { modules: state, constraints, unresolved };
}

function assertUngroupApply(groupId: string, modules: AppliedModule[]): void {
  const group = groupEntity(modules, groupId);
  if (!group) fail(`无法解散分组：id "${groupId}" 不是分组。`);
  if (group.files.length > 0) {
    fail(`无法解散分组「${group.title}」：请先把直接划入该组的文件迁到其他模块。`);
  }
}

function assertOpApply(op: DesignOp, modules: AppliedModule[], knownIds: Set<string>): void {
  const requireId = (id: string, label: string) => {
    if (!knownIds.has(id)) fail(`无法应用 ${label}：未知模块 id "${id}"。`);
  };

  switch (op.op) {
    case "rename":
      requireId(op.id, "重命名");
      break;
    case "group":
      ensureGroupApply(modules, op, knownIds);
      break;
    case "ungroup":
      assertUngroupApply(op.id, modules);
      break;
    case "assign": {
      requireId(op.id, "分配文件");
      const files = allKnownFiles(modules);
      for (const file of op.files) {
        if (!files.has(file)) fail(`无法分配文件：未在任何模块中找到 "${file}"。`);
      }
      break;
    }
    case "forbid":
      requireId(op.id, "禁止依赖");
      requireId(op.target, "禁止依赖");
      break;
    case "allow":
      requireId(op.id, "允许依赖");
      requireId(op.target, "允许依赖");
      break;
    case "describe":
      requireId(op.id, "说明");
      break;
  }
}

export function editDesign(design: Design, ops: DesignOp[], modules: Capability[]): Design {
  const anchors = [...(design.anchors ?? [])];
  const targets = new Set(
    ops.flatMap((op) => (op.op === "group" ? op.members : "target" in op ? [op.id, op.target] : [op.id])),
  );
  for (const { id, files } of modules) {
    if (
      id !== "unassigned" &&
      targets.has(id) &&
      files.length &&
      files.length <= MAX_FILES_PER_OP &&
      !anchors.some((a) => a.id === id)
    )
      anchors.push({ id, files });
  }
  const next = parseDesign({
    ...design,
    operations: [...design.operations, ...ops],
    ...(anchors.length ? { anchors } : {}),
  });
  const { modules: current } = applyDesign(design, modules);
  const working = current.map((m) => ({
    ...m,
    files: [...m.files],
  }));
  const knownIds = new Set(working.map((m) => m.id));
  for (const op of next.operations.slice(design.operations.length)) {
    assertOpApply(op, working, knownIds);
    applyOne(working, [], op, knownIds);
  }
  return next;
}

function stripQuotes(text: string) {
  return text
    .trim()
    .replace(/^(?:「(.+)」|“(.+)”|"(.+)"|'(.+)')$/, (_, a, b, c, d) => a ?? b ?? c ?? d)
    .trim();
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function deterministicGroupId(memberIds: string[]): string {
  const sorted = [...memberIds].sort();
  const digest = fnv1a32(sorted.join("\0")).toString(36).toUpperCase();
  const body = ("00000000" + digest).slice(-8);
  return "G-" + body;
}

// Intentionally local, with exact names and a preview. Free text is never
// evaluated as a command or forwarded to a model to perform an edit.
export function interpretDesign(text: string, modules: Capability[]): DesignOp[] {
  const line = text
    .trim()
    .replace(/[。.!！]$/, "")
    .replace(/^(?:请)?(?:把|将)?\s*/, "");
  if (!line || line.length > 500) fail("请输入一条不超过 500 字的调整。");
  function resolve(raw: string) {
    const title = stripQuotes(raw);
    const matches = modules.filter((m) => m.title.trim() === title);
    if (!matches.length) fail("未找到标题为「" + title + "」的模块，请使用完整名称。");
    if (matches.length > 1) fail("多个模块同名，请在列表里选择。");
    return matches[0].id;
  }
  const rename = line.match(/^(.+?)(?:改名为|重命名为|改称|更名为)(.+)$/) ?? line.match(/^重命名\s*(.+?)为(.+)$/);
  if (rename) return [{ op: "rename", id: resolve(rename[1]), title: stripQuotes(rename[2]) }];
  const ungroup = line.match(/^(?:解散分组|取消分组|解散)\s*(.+)$/);
  if (ungroup) return [{ op: "ungroup", id: resolve(ungroup[1]) }];
  const explicit = line.match(/^(禁止|不允许|允许)(.+?)(?:直接)?(?:调用|读取|访问|依赖)(.+)$/);
  if (explicit)
    return [
      { op: explicit[1] === "允许" ? "allow" : "forbid", id: resolve(explicit[2]), target: resolve(explicit[3]) },
    ];
  const forbid = line.match(
    /^(.+?)(?:(?:应当|应该|应)?独立于|(?:不能|不得|不应|不要)(?:直接)?(?:调用|读取|依赖|访问))(.+)$/,
  );
  if (forbid) return [{ op: "forbid", id: resolve(forbid[1]), target: resolve(forbid[2]) }];
  const group = line.match(
    /^(.+?)(?:合并为|分为一组[，,]?\s*命名为|组成|归在|归入|放到(?:一个)?(?:名叫|叫|名为)?)(.+?)(?:的上级模块下面|下面|之下|下)?$/,
  );
  if (group) {
    const pieces = group[1].match(/「[^」]+」|“[^”]+”|[^「」“”与和、,，]+/g) ?? [];
    const members = [...new Set(pieces.filter((p) => p.trim()).map(resolve))];
    if (members.length < 2) fail("请选择两个或更多模块分组。");
    return [{ op: "group", id: deterministicGroupId(members), title: stripQuotes(group[2]), members }];
  }
  fail("暂时支持改名、分组、解散分组和允许或禁止直接依赖。也可以从列表选择操作。");
}
