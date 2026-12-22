import { homedir } from "node:os";
import { join } from "node:path";
import { LocalCache, sourceHash } from "./canvasCache";
import { analyzeSnapshot, parsePython, type PythonResult, type Snapshot } from "./codexAnalysis";
import { parseScript, scriptStructure } from "./scriptStructure";
import { packSyntax, syntaxCacheReady, syntaxVersion, unpackSyntax } from "./scriptSyntax";
import { digest } from "./businessEvidence";
import { isScript } from "./workspaceSources";
import type { Files } from "./session";
import type { IndexStats } from "./canvasProtocol";

const version = "2/" + syntaxVersion;
type Page<T> = { key: string; ids: string[]; result: T };
type Book = { version: string; scripts: Page<ReturnType<typeof scriptStructure>>[]; python: Page<PythonResult>[] };
type Trees = {
  version: string;
  script: Record<string, string>;
  python: Record<string, unknown>;
  pythonVersion?: number[];
};
const blank = (): Book => ({ version, scripts: [], python: [] });
const empty = (): Trees => ({ version, script: {}, python: {} });
const idOf = (name: string, text: string) => digest(name + "\0" + text);
const config = (file: string) => /(^|\/)(?:package|tsconfig|jsconfig)\.json$/i.test(file);
const keyOf = (files: Files, script: boolean) =>
  sourceHash(
    Object.fromEntries(
      Object.entries(files).filter(([file]) => (script ? isScript(file) || config(file) : file.endsWith(".py"))),
    ),
  );

// Keep the verified baseline and the latest disk revision. Syntax is keyed by
// path and content, independent of the model. Resolution always uses today's
// file set and config, so deletions and moved declarations invalidate callers.
export class CanvasIndex {
  private book = blank();
  private trees?: Trees;
  private store: LocalCache<Book>;
  private syntax: LocalCache<Trees>;
  private dirty = false;
  private scriptTiming?: IndexStats["scriptTiming"];
  private bookFault?: string;
  private syntaxFault?: string;
  error?: string;
  constructor(
    key: string,
    notify: (message?: string) => void,
    dir = join(homedir(), ".flowcarto", "codex", "indexes"),
  ) {
    const relay = () => {
      const combined = [this.bookFault, this.syntaxFault].filter(Boolean).join(" ");
      if ((combined || undefined) === this.error) return;
      this.error = combined || undefined;
      notify(this.error);
    };
    const fault = (slot: "book" | "syntax") => (message?: string) => {
      if (message) this.dirty = true;
      if (slot === "book") this.bookFault = message;
      else this.syntaxFault = message;
      relay();
    };
    this.store = new LocalCache(
      key,
      fault("book"),
      dir,
      (data) => {
        if (data.version !== version || !Array.isArray(data.scripts) || !Array.isArray(data.python)) throw Error();
      },
      "结构索引",
    );
    this.syntax = new LocalCache(
      key,
      fault("syntax"),
      join(dir, "syntax"),
      (data) => {
        if (data.version !== version || !data.script || !data.python) throw Error();
      },
      "语法缓存",
    );
  }
  async open() {
    this.book = (await this.store.read())?.map ?? blank();
  }
  async prepare(files: Files, base?: Files) {
    const missing = (f: Files) =>
      !this.book.scripts.some((p) => p.key === keyOf(f, true)) ||
      (Object.keys(f).some((n) => n.endsWith(".py")) && !this.book.python.some((p) => p.key === keyOf(f, false)));
    if (!this.trees && (missing(files) || (base && missing(base))))
      this.trees = (await this.syntax.read())?.map ?? empty();
  }
  analyze(input: Snapshot, parsed: string[]) {
    this.scriptTiming = undefined;
    const scriptKey = keyOf(input.files, true),
      pyKey = keyOf(input.files, false);
    return analyzeSnapshot(
      input,
      (files, settings) => {
        const found = this.book.scripts.find((p) => p.key === scriptKey);
        if (found) return found.result;
        const trees = (this.trees ??= empty()).script;
        const ids = Object.entries(files).map(([f, s]) => idOf(f, s));
        // Local symbol positions and rule fingerprints are independent of
        // imports. Resolve cross-file calls with the current checker every time.
        const known = new Set(ids);
        const reusable = new Map(
          this.book.scripts.flatMap((page) =>
            page.result.files.flatMap((file, i) => (known.has(page.ids[i]) ? [[file.file, file] as const] : [])),
          ),
        );
        const cacheSyntax = ids.length > 0 && syntaxCacheReady();
        const build = (reuse: boolean) =>
          scriptStructure(
            files,
            settings,
            (name, text) => {
              const id = idOf(name, text);
              if (cacheSyntax && reuse && trees[id]) {
                try {
                  return unpackSyntax(JSON.parse(trees[id]), name, text);
                } catch {
                  delete trees[id];
                }
              }
              parsed.push(name);
              const source = parseScript(name, text);
              if (cacheSyntax) {
                try {
                  trees[id] = JSON.stringify(packSyntax(source));
                } catch {
                  delete trees[id];
                }
              }
              return source;
            },
            reuse ? reusable : undefined,
            (time) => {
              if (ids.length) this.scriptTiming = time;
            },
          );
        let result: ReturnType<typeof scriptStructure>;
        try {
          result = build(true);
        } catch {
          if (!ids.some((id) => trees[id])) throw Error("脚本索引失败");
          result = build(false);
        }
        this.book.scripts.push({ key: scriptKey, ids, result });
        this.dirty = true;
        return result;
      },
      (files) => {
        const found = this.book.python.find((p) => p.key === pyKey);
        if (found) return found.result;
        const trees = (this.trees ??= empty());
        const keys = Object.entries(files).map(([f, s]) => [f, idOf(f, s)]);
        const old = Object.fromEntries(
          keys.filter(([, id]) => trees.python[id]).map(([f, id]) => [f, trees.python[id]]),
        );
        let py: ReturnType<typeof parsePython>;
        try {
          py = parsePython(files, { version: trees.pythonVersion, trees: old });
        } catch {
          py = parsePython(files, {});
        }
        parsed.push(...(py.parsed ?? Object.keys(files)));
        if (py.syntax) {
          if (String(py.syntax.version) !== String(trees.pythonVersion)) trees.python = {};
          trees.pythonVersion = py.syntax.version;
          for (const [file, id] of keys) if (py.syntax.trees[file]) trees.python[id] = py.syntax.trees[file];
        }
        const result = { pythonStructure: py.pythonStructure, project: py.project, issues: py.issues };
        this.book.python.push({ key: pyKey, ids: keys.map(([, id]) => id), result });
        this.dirty = true;
        return result;
      },
    );
  }
  finish(snapshot: Snapshot, base: Files | undefined, parsed: string[], baselineParsed: string[]): IndexStats {
    const files = Object.keys(snapshot.files).filter((f) => isScript(f) || f.endsWith(".py"));
    const stats = {
      scriptTiming: this.scriptTiming,
      parsed,
      reused: files.length - new Set(parsed).size,
      baselineParsed,
      error: this.error,
    };
    const keep = <T>(pages: Page<T>[], script: boolean) => {
      const keys = new Set([keyOf(snapshot.files, script), ...(base ? [keyOf(base, script)] : [])]);
      return pages.filter((p) => keys.has(p.key));
    };
    if (!this.dirty) return stats;
    this.book = { version, scripts: keep(this.book.scripts, true), python: keep(this.book.python, false) };
    if (snapshot.inventory.byteLimitReached || snapshot.unavailable.length) return stats;
    if (this.trees) {
      const prune = (entries: Record<string, unknown>, pages: { ids: string[] }[]) => {
        const ids = new Set(pages.flatMap((p) => p.ids));
        for (const id of Object.keys(entries)) if (!ids.has(id)) delete entries[id];
      };
      prune(this.trees.script, this.book.scripts);
      prune(this.trees.python, this.book.python);
      this.syntax.write(this.trees);
    }
    this.store.write(this.book);
    this.dirty = false;
    return stats;
  }
  async flush() {
    await Promise.all([this.store.flush(), this.syntax.flush()]);
  }
  async clear() {
    await Promise.all([this.store.clear(), this.syntax.clear()]);
    this.trees = undefined;
    this.book = blank();
    this.bookFault = undefined;
    this.syntaxFault = undefined;
    this.error = undefined;
    this.dirty = false;
  }
}
