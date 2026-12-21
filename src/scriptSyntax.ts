import ts from "typescript";

// Persist the parser's unbound tree only. A checked program contains mutable
// symbols, resolution caches and links into other files and cannot be reused.
// The codec is pinned to the bundled compiler; incompatible data is a miss.
export const syntaxVersion = ts.version;
type Factory = { prototype: object };
// Only the optional AST cache depends on these compiler internals. Never
// probe them when loading the module or when analyzing a Python-only project.
let cachedPrototypes: (object | null)[] | null | undefined;
function syntaxPrototypes() {
  if (cachedPrototypes !== undefined) return cachedPrototypes;
  try {
    const allocator = (ts as unknown as { objectAllocator?: Record<string, () => Factory> }).objectAllocator;
    const nodes = ["Node", "Token", "Identifier", "PrivateIdentifier", "SourceFile"].map((name) => {
      const prototype = allocator?.["get" + name + "Constructor"]?.()?.prototype;
      if (!prototype || typeof prototype !== "object") throw Error("不支持的语法节点");
      return prototype;
    });
    cachedPrototypes = [Object.prototype, Array.prototype, Map.prototype, null, ...nodes];
  } catch {
    cachedPrototypes = null;
  }
  return cachedPrototypes;
}

export function syntaxCacheReady() {
  return syntaxPrototypes() !== null;
}
type Value = number | string | boolean | null;
type Shape = [number, string[]];
export type ScriptSyntax = { shapes: Shape[]; rows: Value[][] };

export function packSyntax(source: ts.SourceFile): ScriptSyntax {
  const prototypes = syntaxPrototypes();
  if (!prototypes) throw Error("语法缓存不可用");
  const shapes: Shape[] = [],
    rows: Value[][] = [];
  const ids = new Map<object, number>(),
    types = new Map<string, number>();
  const pending: object[] = [];
  function ref(value: object) {
    let id = ids.get(value);
    if (id === undefined) {
      id = pending.length;
      ids.set(value, id);
      pending.push(value);
    }
    return id;
  }
  ref(source);
  for (const item of pending) {
    const type = prototypes.indexOf(Object.getPrototypeOf(item));
    if (type < 0) throw Error("不支持的语法节点");
    const names: string[] = [],
      values: Value[] = [];
    const fields = item instanceof Map ? { entries: [...item] } : item;
    for (const key of Object.keys(fields)) {
      if (item === source && key === "text") continue;
      const value = (fields as Record<string, unknown>)[key];
      if (value === undefined || typeof value === "function") continue;
      const link = value !== null && typeof value === "object";
      names.push(link ? "@" + key : key);
      values.push(link ? ref(value) : (value as Value));
    }
    const signature = type + " " + names.join(" ");
    let shape = types.get(signature);
    if (shape === undefined) {
      shape = shapes.length;
      shapes.push([type, names]);
      types.set(signature, shape);
    }
    rows.push([shape, ...values]);
  }
  return { shapes, rows };
}

export function unpackSyntax(data: ScriptSyntax, file: string, text: string): ts.SourceFile {
  const prototypes = syntaxPrototypes();
  if (!prototypes) throw Error("语法缓存不可用");
  const shapes = data.shapes.map(([type, names]) => {
    if (!Object.hasOwn(prototypes, type)) throw Error("无效的节点类型");
    return {
      type,
      keys: names.map((name) => {
        const link = name.startsWith("@"),
          key = link ? name.slice(1) : name;
        if (["__proto__", "constructor", "prototype"].includes(key)) throw Error("无效的节点字段");
        return { link, key };
      }),
    };
  });
  const objects = data.rows.map((row) => {
    const { type } = shapes[Number(row[0])];
    return type === 1 ? [] : type === 2 ? new Map() : Object.create(prototypes[type]);
  });
  const maps = new Map<Map<unknown, unknown>, [unknown, unknown][]>();
  for (let i = 0; i < data.rows.length; i++) {
    const row = data.rows[i],
      item = objects[i];
    const { keys, type } = shapes[Number(row[0])];
    if (row.length !== keys.length + 1) throw Error("无效的语法树");
    for (let j = 0; j < keys.length; j++) {
      const { link, key } = keys[j],
        raw = row[j + 1];
      const value = link ? objects[Number(raw)] : raw;
      if (type === 2) maps.set(item, value);
      else item[key] = value;
    }
  }
  for (const [map, entries] of maps) for (const [k, v] of entries) map.set(k, v);
  const root = objects[0] as ts.SourceFile;
  if (!ts.isSourceFile(root) || root.fileName !== "/" + file || root.end !== text.length)
    throw Error("源码与语法树不匹配");
  root.text = text;
  return root;
}
