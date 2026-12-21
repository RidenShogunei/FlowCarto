import type { SourceRef } from "./model";
import type { Revision } from "./session";
import { owner, type collectStructures } from "./programSlices";
import { restrictedLine } from "./businessEvidence";

type Index = ReturnType<typeof collectStructures>;
type Use = { at: SourceRef; why: string };
export type Metadata = { field: string; names: string[]; keys: string[]; title: string };
const code = /\.(?:py|[cm]?[jt]sx?)$/i;
const nameOf = (file: string) => file.split("/").at(-1)!;
const moduleName = (file: string) => nameOf(file).replace(/\.\w+$/, "");
const escaped = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
const member = (s: string) => new RegExp("\\b" + escaped(s) + "\\b");
const reference = (file: string, line: number, revision: number) => ({ file, line, endLine: line, revision });
const uses = (s: string) => !restrictedLine(s) && !s.trimStart().match(/^(?:#|\/\/|from\s|import\s)/);
const scalar =
  /^\s*"(unit|label|note|format|type|minimum|maximum|required|description|precision|scale)"\s*:\s*("(?:[^"\\]|\\.){0,200}"|-?\d+(?:\.\d+)?|true|false|null)\s*,?\s*$/;
const units: Record<string, string> = {
  m: "米",
  cm: "厘米",
  mm: "毫米",
  km: "千米",
  kg: "千克",
  s: "秒",
  ms: "毫秒",
  g: "克",
  unconfirmed: "未确认",
};

// Treat a change as schema metadata only for known, individually readable
// field attributes. Never include neighbouring JSON or arbitrary data values.
function fieldAt(lines: string[], line: number) {
  const indent = lines[line - 1]?.search(/\S/) ?? 0;
  for (let i = line - 2; i >= Math.max(0, line - 161); i--) {
    if (!lines[i].trim() || lines[i].search(/\S/) >= indent) continue;
    const start = lines[i].match(/^(\s*)"([\w.-]{1,80})"\s*:\s*\{\s*$/);
    if (!start || restrictedLine(start[2])) return;
    for (let j = line; j < Math.min(lines.length, i + 160); j++) {
      if (lines[j].search(/\S/) !== start[1].length || !lines[j].trim().startsWith("}")) continue;
      try {
        const v = JSON.parse("{" + lines.slice(i + 1, j).join("\n") + "}");
        const names = [v.label, ...(Array.isArray(v.aliases) ? v.aliases : [])].filter(
          (s): s is string => typeof s === "string" && s.length <= 60 && !restrictedLine(s),
        );
        if (!names.length && !v.type && !v.unit) return;
        return { field: start[2], names: [...names.slice(0, 16), start[2]], unit: v.unit };
      } catch {
        return;
      }
    }
    return;
  }
}
export function metadata(
  a: string[],
  b: string[],
  os: number,
  ol: number,
  ns: number,
  nl: number,
): Metadata | undefined {
  if (ol + nl === 0 || ol + nl > 16) return;
  const all = [...a.slice(os - 1, os - 1 + ol), ...b.slice(ns - 1, ns - 1 + nl)];
  const keys = new Set<string>();
  for (const s of all) {
    const m = s.match(scalar);
    if (!m || restrictedLine(s)) return;
    keys.add(m[1]);
  }
  const old = fieldAt(a, os),
    now = fieldAt(b, ns);
  if (!old || !now || old.field !== now.field) return;
  const alias =
    now.names.find((n) => n !== now.names[0] && n.length >= 3 && now.names[0].endsWith(n)) ?? now.names[0];
  const unit = typeof now.unit === "string" && /^[\w%/.-]{1,16}$/.test(now.unit) ? now.unit : undefined;
  const title =
    keys.has("unit") && unit !== old.unit && unit && !restrictedLine(unit)
      ? alias + "单位改为" + (Object.hasOwn(units, unit) ? units[unit] : unit)
      : alias + "的字段定义调整";
  return { field: now.field, names: now.names, keys: [...keys], title };
}

// Indirect evidence is deliberately separate from proven source overlap.
// Scan in-scope readers lazily, only for changed symbols or schema fields.
export class ChangeClues {
  private readonly codeFiles: string[];
  private readonly lines = new Map<string, string[]>();
  private readonly readers = new Map<string, string[]>();
  private readonly memo = new Map<string, Use[]>();
  constructor(
    private revision: Revision,
    private index: Index,
    files: Set<string>,
  ) {
    this.codeFiles = [...files].filter((f) => code.test(f));
  }
  private source(file: string) {
    if (!this.lines.has(file)) this.lines.set(file, this.revision.files[file].split(/\r?\n/));
    return this.lines.get(file)!;
  }
  private find(key: string, search: (emit: (file: string, line: number, why: string) => void) => void) {
    const cached = this.memo.get(key);
    if (cached) return cached;
    const result: Use[] = [];
    search((file, line, why) => {
      if (result.length < 24) result.push({ at: reference(file, line, this.revision.id), why });
    });
    if (this.memo.size > 512) this.memo.clear();
    this.memo.set(key, result);
    return result;
  }
  private imports(file: string, dep: string) {
    const mod = moduleName(dep);
    return (
      /^[\w-]+$/.test(mod) &&
      new RegExp("(?:^|\\n)\\s*(?:import|from|(?:const|let|var) .*?require\\().*?\\b" + escaped(mod) + "\\b").test(
        this.revision.files[file],
      )
    );
  }
  schemaReaders(path: string) {
    if (!this.readers.has(path)) {
      const file = nameOf(path);
      const unique = Object.keys(this.revision.files).filter((p) => nameOf(p) === file).length === 1;
      const ref = new RegExp(
        "[\"'](?:(?:[.\\\\/\\w-]*[\\\\/])?" + escaped(path) + (unique ? "|" + escaped(file) : "") + ")[\"']",
      );
      this.readers.set(
        path,
        this.codeFiles.filter(
          (f) => this.revision.files[f].includes(file) && this.source(f).some((l) => uses(l) && ref.test(l)),
        ),
      );
    }
    return this.readers.get(path)!;
  }
  schema(path: string, meta: Metadata) {
    return this.find(JSON.stringify([path, meta.field, meta.keys]), (emit) => {
      const readers = this.schemaReaders(path);
      const access = new RegExp("(?:\\.get\\(\\s*|\\[\\s*)[\"'](" + meta.keys.join("|") + ")[\"']");
      const field = member(meta.field);
      for (const file of this.codeFiles) {
        const loader = readers.find((f) => f === file || this.imports(file, f));
        if (!loader) continue;
        this.source(file).forEach((line, i) => {
          if (!uses(line)) return;
          const attr = line.match(access)?.[1];
          if (!field.test(line) && !attr) return;
          emit(file, i + 1, "字段 " + meta.field + " 经 " + nameOf(loader) + " 读取" + (attr ? " " + attr : ""));
        });
      }
    });
  }
  constant(file: string, start: number) {
    if (!Object.hasOwn(this.revision.files, file)) return [];
    const lines = this.source(file);
    for (let i = Math.min(start - 1, lines.length - 1); i >= Math.max(0, start - 321); i--) {
      const s = lines[i];
      if (!s.trim() || /^(?:\s|#|\/\/)/.test(s)) continue;
      const symbol = s.match(/^(?:(?:export\s+)?(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*(?::[^=]*)?=(?!=)/)?.[1];
      if (!symbol || symbol.length < 3 || restrictedLine(symbol)) return [];
      return this.find(JSON.stringify(["constant", file, symbol]), (emit) => {
        const token = member(symbol);
        for (const path of this.codeFiles) {
          if (!this.revision.files[path].includes(symbol) || (path !== file && !this.imports(path, file)))
            continue;
          this.source(path).forEach((l, k) => {
            if (!uses(l) || !token.test(l) || (file === path && i === k)) return;
            const fn = owner(this.index.nodes, reference(path, k + 1, this.revision.id));
            if (fn && fn.name !== path) emit(path, k + 1, "常量 " + symbol + " → " + fn.name);
          });
        }
      });
    }
    return [];
  }
  dispatch(file: string, symbol: string) {
    if (!/^\w+$/.test(symbol) || restrictedLine(symbol)) return [];
    return this.find(JSON.stringify(["dispatch", file, symbol]), (emit) => {
      const lines = this.source(file);
      const assignment = new RegExp(
        "(?:^|,\\s*|\\s)([a-zA-Z_]\\w*)\\s*=\\s*(?:.*?,\\s*)?" + escaped(symbol) + "\\s*;?\\s*$",
      );
      lines.forEach((s, i) => {
        if (!s.includes(symbol) || !uses(s)) return;
        const name = s.match(assignment)?.[1];
        if (!name) return;
        const fn = owner(this.index.nodes, reference(file, i + 1, this.revision.id));
        if (!fn || fn.name === file) return;
        const call = new RegExp("\\b" + escaped(name) + "\\s*\\(");
        for (let j = i + 1; j < Math.min(fn.source.endLine, i + 180); j++) {
          if (!uses(lines[j]) || !call.test(lines[j])) continue;
          emit(file, j + 1, "函数分派 " + symbol + " → " + name + "() · 赋值 L" + (i + 1));
          break;
        }
      });
    });
  }
}
