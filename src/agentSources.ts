import type { StructureEntry, StructureLink, StructureSymbol } from "./architecture";
import type { AnalysisPathScope, ScopeBrowse, ScopeBrowseItem, ScopePreview, SourceRef } from "./model";
import { grantPath, pathMatches, pathScopeEmpty, pathScopeFilter, scopeMembership } from "./analysisScope.ts";
import type { Revision } from "./session";
import { classifyProject, type SourceGroup, type SourceRole, type SourceScope } from "./projectClassification.ts";
import { projectPathExcluded } from "./projectSnapshot.ts";

export type { SourceGroup, SourceRole, SourceScope } from "./projectClassification.ts";

export interface AgentSourceCoverage {
  files: number;
  read: number;
  production: number;
  auxiliary: number;
  scopeFiles: number;
  excluded: number;
  unreadable: number;
  remaining: number;
  pathFiles: number;
  gitFiltered: boolean;
  readFiles: string[];
  unreviewed: string[];
  groups: Record<SourceGroup, number>;
}

interface SavedSourceEvidence {
  keys: string[];
  declined: string[];
}

interface Options {
  focus?: SourceRef;
  scope?: SourceScope;
  overrides?: Readonly<Record<string, SourceGroup>>;
  /** User-selected include/exclude paths. In an explicit scope, tools only expose the files the preview lists. */
  paths?: AnalysisPathScope;
  /**
   * Asks the user about a file outside the explicit scope. The reading tool waits for resolve();
   * without a listener such reads are refused at once.
   */
  onScopeRequest?: (file: string) => void;
  /** Called after the user allows a file, once it belongs to the scope. */
  onGrant?: (file: string) => void;
}

const scopeRequestLimit = 12;
const previewPage = 200;
const browsePage = 200;

function projectFiles(revision: Revision) {
  const unreadable = new Set(revision.inventory?.unavailable);
  return Object.keys(revision.files).filter((file) => !projectPathExcluded(file) && !unreadable.has(file));
}

/**
 * The files a run covers. Explicit scopes count exactly the files tools may read; unscoped runs keep
 * whole-project access and count the chosen scene group.
 */
function scopeSelection(
  revision: Revision,
  group: "product" | "all",
  paths: AnalysisPathScope,
  overrides?: Readonly<Record<string, SourceGroup>>,
) {
  const classified = classifyProject(revision, overrides);
  const isProduct = (file: string) => (classified.get(file)?.group ?? "development") === "product";
  const member = scopeMembership(paths, group, isProduct);
  const explicit = !pathScopeEmpty(paths);
  const counted = (file: string) => (explicit ? member(file) : group === "all" || isProduct(file));
  return { classified, files: projectFiles(revision).sort((a, b) => a.localeCompare(b)), member, counted };
}

/** Membership test for a run's selection, for checks made before a run starts. */
export function scopeMember(revision: Revision, group: "product" | "all", paths: AnalysisPathScope) {
  const { files, member } = scopeSelection(revision, group, paths);
  const known = new Set(files);
  return (file: string) => known.has(file) && member(file);
}

/** Only the selected files may enter an automatic diff, even when an
 * interactive agent would have permission to ask about more files. */
export function selectedFiles(revision: Revision, group: "product" | "all", paths: AnalysisPathScope) {
  const { files, counted } = scopeSelection(revision, group, paths);
  return new Set(files.filter(counted));
}

/** Resolves the files a run would cover before it starts; the list is paged so every file can be inspected. */
export function previewScope(
  revision: Revision,
  group: "product" | "all",
  paths: AnalysisPathScope,
  page: { offset?: number; query?: string } = {},
  overrides?: Readonly<Record<string, SourceGroup>>,
): ScopePreview {
  const { files, counted } = scopeSelection(revision, group, paths, overrides);
  const pathFiles = files.filter(pathScopeFilter(paths));
  const chosen = files.filter(counted);
  const query = page.query?.trim().toLowerCase().slice(0, 200) || undefined;
  const listed = query ? chosen.filter((file) => file.toLowerCase().includes(query)) : chosen;
  const offset = Math.min(Math.max(0, page.offset ?? 0), listed.length);
  return {
    revision: revision.id,
    group,
    paths,
    projectFiles: files.length,
    pathFiles: pathFiles.length,
    files: chosen.length,
    groupExcluded: pathFiles.filter((file) => !counted(file)).length,
    list: listed.slice(offset, offset + previewPage),
    listOffset: offset,
    listTotal: listed.length,
    listNext: offset + previewPage < listed.length ? offset + previewPage : null,
    query,
    unmatched: [...paths.include, ...paths.exclude].filter(
      (path) => !files.some((file) => pathMatches(file, path)),
    ),
  };
}

/** Lists one project directory with the share of each child that the current selection covers. */
export function browseScope(
  revision: Revision,
  group: "product" | "all",
  paths: AnalysisPathScope,
  directory: string,
  offset = 0,
  overrides?: Readonly<Record<string, SourceGroup>>,
): ScopeBrowse {
  const { files, counted } = scopeSelection(revision, group, paths, overrides);
  const prefix = directory ? directory + "/" : "";
  const children = new Map<string, ScopeBrowseItem>();
  for (const file of files) {
    if (prefix && !file.startsWith(prefix)) continue;
    const rest = file.slice(prefix.length);
    const slash = rest.indexOf("/");
    const path = prefix + (slash < 0 ? rest : rest.slice(0, slash));
    let item = children.get(path);
    if (!item) children.set(path, (item = { path, directory: slash >= 0, files: 0, selected: 0 }));
    item.files++;
    if (counted(file)) item.selected++;
  }
  const items = [...children.values()].sort(
    (a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path),
  );
  const start = Math.min(Math.max(0, offset), items.length);
  return {
    revision: revision.id,
    directory,
    items: items.slice(start, start + browsePage),
    offset: start,
    total: items.length,
    next: start + browsePage < items.length ? start + browsePage : null,
  };
}

const randomAccess = {
  type: "string",
  description: "Root-relative file or directory with forward slashes.",
};
const start = { type: "integer", minimum: 0, description: "Cursor from the previous page." };
const groupFilter = { type: "string", enum: ["product", "test", "example", "development", "all"] };
const lineNumber = { type: "integer", minimum: 1 };
const toolDefinitions = {
  list_files: {
    description:
      "List the immediate child files/directories of a project directory, with scope and classification.",
    properties: { directory: randomAccess, offset: start, group: groupFilter },
    required: [],
  },
  search_text: {
    description:
      "Find text in project files. Returns matching lines and their evidence IDs. Use exact names to trace definitions, uses and configuration.",
    properties: { query: { type: "string" }, directory: randomAccess, offset: start, group: groupFilter },
    required: ["query"],
  },
  read_file: {
    description:
      "Read an exact range from a fixed project revision. Refer to the issued evidence ID when citing the source.",
    properties: {
      file: randomAccess,
      line: lineNumber,
      count: { ...lineNumber, maximum: 80 },
      column: lineNumber,
    },
    required: ["file"],
  },
  find_symbols: {
    description:
      "Find declarations by name using the available language index. For unindexed files also use search_text.",
    properties: { query: { type: "string" }, file: randomAccess, offset: start },
    required: ["query"],
  },
  find_relations: {
    description:
      "Find indexed incoming and outgoing calls, references, imports and entry links for a file or symbol.",
    properties: {
      file: randomAccess,
      symbol: { type: "string" },
      direction: { type: "string", enum: ["incoming", "outgoing", "both"] },
      offset: start,
    },
    required: ["file"],
  },
};

export const agentSourceTools = Object.entries(toolDefinitions).map(([name, definition]) => ({
  type: "function" as const,
  function: {
    name,
    description: definition.description,
    parameters: {
      type: "object",
      properties: definition.properties,
      required: definition.required,
      additionalProperties: false,
    },
  },
}));

function argumentsFor(name: string, value: unknown) {
  if (!Object.hasOwn(toolDefinitions, name)) throw new Error("Unknown source tool: " + name);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Tool arguments must be an object.");
  const args = value as Record<string, unknown>;
  const definitions = toolDefinitions[name as keyof typeof toolDefinitions];
  const keys = Object.keys(args);
  if (keys.some((key) => !Object.hasOwn(definitions.properties, key)))
    throw new Error("Unsupported tool argument.");
  for (const key of definitions.required)
    if (!Object.hasOwn(args, key)) throw new Error("Missing argument: " + key);
  return args;
}

function argumentText(value: unknown, length: number, optional = false) {
  if (optional && value === undefined) return "";
  if (typeof value !== "string" || !value.trim() || value.length > length || /\0/.test(value)) {
    throw new Error("Invalid text argument.");
  }
  return value;
}

function integer(value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("Invalid numeric argument.");
  }
  return value;
}

function directory(value: unknown) {
  if (value === "" || value === undefined || value === ".") return "";
  const text = argumentText(value, 4096).replace(/\/$/, "");
  if (projectPathExcluded(text)) throw new Error("Directory is outside the available project scope.");
  return text;
}

function addGroupFilter(value: unknown, group: (file: string) => SourceGroup) {
  if (value === "all" || value === undefined) return () => true;
  if (value !== "product" && value !== "test" && value !== "example" && value !== "development") {
    throw new Error("Unknown project group.");
  }
  const chosen: SourceGroup = value;
  return (file: string) => group(file) === chosen;
}

function page<T>(items: readonly T[], offset: number, limit: number) {
  return {
    items: items.slice(offset, offset + limit),
    next: offset + limit < items.length ? offset + limit : null,
    total: items.length,
  };
}

function manifestSummary(file: string, content: string) {
  const releaseFields = /^(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|readme(?:\..*)?)$/i;
  if (!releaseFields.test(file.split("/").at(-1)!)) return;
  if (!file.endsWith("package.json")) return { file };
  try {
    const data = JSON.parse(content.replace(/^\uFEFF/, ""));
    const descriptor = (value: unknown) => (typeof value === "string" ? value.slice(0, 120) : undefined);
    const commands = Array.isArray(data?.contributes?.commands)
      ? data.contributes.commands.slice(0, 12).map((command: Record<string, unknown> | null) => ({
          id: descriptor(command?.command),
          title: descriptor(command?.title),
        }))
      : undefined;
    return {
      file,
      name: descriptor(data?.name),
      description: descriptor(data?.description),
      entry: descriptor(data?.main) ?? descriptor(data?.module),
      commands,
    };
  } catch {
    return { file };
  }
}

function yieldToHost() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export function createAgentSources(revision: Revision, options: Options = {}) {
  const classified = classifyProject(revision, options.overrides);
  const scope = options.scope ?? "production";
  const unreadable = new Set(revision.inventory?.unavailable);
  const group = (file: string): SourceGroup => classified.get(file)?.group ?? "development";
  const role = (file: string): SourceRole => (group(file) === "product" ? "production" : "auxiliary");
  const files = projectFiles(revision);
  const knownFiles = new Set(files);
  let paths: AnalysisPathScope = {
    include: [...(options.paths?.include ?? [])],
    exclude: [...(options.paths?.exclude ?? [])],
    ...(options.paths?.grant?.length ? { grant: [...options.paths.grant] } : {}),
  };
  const explicit = !pathScopeEmpty(paths);
  const sceneGroup = scope === "all" ? "all" : "product";
  let member = scopeMembership(paths, sceneGroup, (file) => group(file) === "product");
  const requested = new Map<string, { answer: Promise<boolean>; settle: (allow: boolean) => void }>();
  const declined = new Set<string>();
  let requestCount = 0;
  const available = (file: string) => knownFiles.has(file) && member(file);
  const inGroup = (file: string) => scope === "all" || role(file) === scope;
  // An explicit scope already applies the scene group, keeping files the user named one by one.
  const inScope = (file: string) => available(file) && (explicit || inGroup(file));
  const rankedFiles = files.sort((a, b) => Number(inGroup(b)) - Number(inGroup(a)) || a.localeCompare(b));
  const scopeFiles = rankedFiles.filter(inScope);
  const scopeSet = new Set(scopeFiles);
  const groups: Record<SourceGroup, number> = { product: 0, test: 0, example: 0, development: 0 };
  const countGroups = () => {
    for (const key of Object.keys(groups) as SourceGroup[]) groups[key] = 0;
    for (const file of rankedFiles) if (available(file)) groups[group(file)]++;
  };
  countGroups();

  const entries: StructureEntry[] = [];
  const symbols: StructureSymbol[] = [];
  const links: StructureLink[] = [];
  const current = (ref: SourceRef, captured = revision.id) =>
    knownFiles.has(ref.file) && (ref.revision === captured || ref.revision === undefined);
  const atRevision = (ref: SourceRef) => ({ ...ref, revision: revision.id });
  for (const index of [revision.indexes?.python, revision.indexes?.script, revision.indexes?.http]) {
    if (!index) continue;
    const valid = (ref: SourceRef) => current(ref, index.revision);
    for (const entry of index.structure.entries) {
      if (!entry.pending && valid(entry.source)) entries.push({ ...entry, source: atRevision(entry.source) });
    }
    for (const file of index.structure.files)
      for (const symbol of file.symbols) {
        if (valid(symbol.source)) symbols.push({ ...symbol, source: atRevision(symbol.source) });
      }
    for (const link of index.structure.links) {
      if (link.pending || !valid(link.source) || (link.target && !valid(link.target))) continue;
      links.push({
        ...link,
        source: atRevision(link.source),
        target: link.target && atRevision(link.target),
        proofs: link.proofs
          ?.filter((proof) => valid(proof.ref))
          .map((proof) => ({ ...proof, ref: atRevision(proof.ref) })),
      });
    }
  }

  const readFiles = new Set<string>();
  const evidence = new Map<string, SourceRef>();
  const evidenceIds = new Map<string, string>();
  let evidenceIndex = 0;
  const record = (file: string, line: number, endLine: number, variation?: number | string) => {
    const key = JSON.stringify([file, line, endLine, variation]);
    let id = evidenceIds.get(key);
    if (!id) {
      id = "E" + ++evidenceIndex;
      evidenceIds.set(key, id);
      evidence.set(id, { revision: revision.id, file, line, endLine });
    }
    readFiles.add(file);
    return id;
  };
  const restore = (saved: SavedSourceEvidence) => {
    const lineCounts = new Map<string, number>();
    for (const key of saved.keys) {
      const [file, line, endLine, variation] = JSON.parse(key);
      if (!available(file)) throw new Error("缓存证据不在当前分析范围内。");
      if (!lineCounts.has(file)) lineCounts.set(file, revision.files[file].split(/\r?\n/).length);
      if (
        !Number.isSafeInteger(line) ||
        !Number.isSafeInteger(endLine) ||
        line < 1 ||
        line > endLine ||
        endLine > lineCounts.get(file)!
      )
        throw new Error("缓存证据的源码行号无效。");
      record(file, line, endLine, variation ?? undefined);
    }
    for (const file of saved.declined) if (knownFiles.has(file) && !available(file)) declined.add(file);
  };
  const coverage = (): AgentSourceCoverage => {
    const pending = scopeFiles.filter((file) => !readFiles.has(file));
    const visible = rankedFiles.filter(available).length;
    return {
      files: rankedFiles.length,
      read: readFiles.size,
      production: groups.product,
      pathFiles: visible,
      auxiliary: visible - groups.product,
      scopeFiles: scopeFiles.length,
      remaining: pending.length,
      excluded: revision.inventory?.excluded ?? 0,
      unreadable: unreadable.size,
      gitFiltered: revision.inventory?.gitFiltered ?? false,
      readFiles: [...readFiles].slice(-30),
      unreviewed: pending.slice(0, 30),
      groups: { ...groups },
    };
  };

  function listFiles(prefix: string, offset: number, accept: (file: string) => boolean) {
    const listing = new Map<
      string,
      {
        path: string;
        directory: boolean;
        files: number;
        groups: Partial<Record<SourceGroup, number>>;
        reason?: string;
      }
    >();
    for (const file of rankedFiles) {
      if (prefix && !file.startsWith(prefix + "/")) continue;
      if (!available(file) || !accept(file)) continue;
      const segments = file.slice(prefix ? prefix.length + 1 : 0).split("/");
      const child = (prefix ? prefix + "/" : "") + segments[0];
      let item = listing.get(child);
      if (!item)
        listing.set(
          child,
          (item = {
            path: child,
            directory: segments.length > 1,
            files: 0,
            groups: {},
            reason: segments.length === 1 ? classified.get(child)?.reason : undefined,
          }),
        );
      const fileGroup = group(file);
      item.files++;
      item.groups[fileGroup] = (item.groups[fileGroup] ?? 0) + 1;
    }
    return page([...listing.values()], offset, 24);
  }

  async function requireFile(value: unknown, signal?: AbortSignal) {
    const file = argumentText(value, 4096);
    if (!knownFiles.has(file)) throw new Error("This path is unavailable in the fixed project revision.");
    if (!available(file)) await permit(file, signal);
    return file;
  }

  /** Waits for the user to allow a file outside the explicit scope; refuses it otherwise. */
  async function permit(file: string, signal?: AbortSignal) {
    const declinedText =
      "该文件在用户选定的分析范围之外，用户已选择保持原范围。只使用范围内的源码，并在步骤文字中说明这项外部依赖。";
    if (declined.has(file)) throw new Error(declinedText);
    let waiting = requested.get(file);
    if (!waiting) {
      if (!options.onScopeRequest || requestCount >= scopeRequestLimit) {
        throw new Error("该文件在用户选定的分析范围之外。只使用范围内的源码。");
      }
      signal?.throwIfAborted();
      requestCount++;
      let settle!: (allow: boolean) => void;
      const answer = new Promise<boolean>((done) => {
        settle = done;
      });
      waiting = { answer, settle };
      requested.set(file, waiting);
      options.onScopeRequest(file);
    }
    let allowed: boolean;
    if (!signal) allowed = await waiting.answer;
    else {
      let abort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      try {
        allowed = await Promise.race([waiting.answer, aborted]);
      } catch (error) {
        // A cancelled run withdraws its question so no stale prompt remains.
        requested.delete(file);
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    if (!allowed) throw new Error(declinedText);
  }

  function resolve(file: string, allow: boolean) {
    const waiting = requested.get(file);
    if (!waiting) return false;
    requested.delete(file);
    if (!allow) declined.add(file);
    else {
      paths = grantPath(paths, file);
      member = scopeMembership(paths, sceneGroup, (candidate) => group(candidate) === "product");
      countGroups();
      if (inScope(file) && !scopeSet.has(file)) {
        scopeSet.add(file);
        scopeFiles.push(file);
      }
      options.onGrant?.(file);
    }
    waiting.settle(allow);
    return true;
  }

  async function readFile(args: Record<string, unknown>, signal?: AbortSignal) {
    const file = await requireFile(args.file, signal);
    const lines = revision.files[file].split(/\r?\n/);
    const line = integer(args.line, 1, 1, lines.length);
    const count = integer(args.count, 32, 1, 80);
    const column = integer(args.column, 1, 1, lines[line - 1].length + 1);
    const output: string[] = [];
    let charCount = 0;
    let nextColumn = 1;
    for (const raw of lines.slice(line - 1, line - 1 + count)) {
      const text = output.length === 0 ? raw.slice(column - 1) : raw;
      const allowance = 7800 - charCount;
      if (allowance <= 0 || (output.length > 0 && text.length > allowance)) break;
      const chunk = text.slice(0, allowance);
      output.push(chunk);
      charCount += chunk.length + 1;
      if (chunk.length < text.length) {
        nextColumn = column + chunk.length;
        break;
      }
    }
    const endLine = line + output.length - 1;
    return {
      file,
      line,
      endLine,
      column,
      totalLines: lines.length,
      group: group(file),
      evidence: record(file, line, endLine, column === 1 ? undefined : column),
      text: output.join("\n"),
      next:
        nextColumn > 1
          ? { line, column: nextColumn }
          : endLine < lines.length
            ? { line: endLine + 1, column: 1 }
            : null,
    };
  }

  async function searchText(args: Record<string, unknown>, signal?: AbortSignal) {
    const prefix = directory(args.directory);
    const accept = addGroupFilter(args.group, group);
    const query = argumentText(args.query, 240).toLowerCase();
    const offset = integer(args.offset, 0, 0);
    const matches = [];
    let matched = 0;
    let lastYield = performance.now();
    for (const file of rankedFiles) {
      signal?.throwIfAborted();
      if (performance.now() - lastYield >= 12) {
        await yieldToHost();
        lastYield = performance.now();
      }
      if ((prefix && !file.startsWith(prefix + "/") && file !== prefix) || !available(file) || !accept(file))
        continue;
      const lines = revision.files[file].split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        const found = lines[index].toLowerCase().indexOf(query);
        if (found < 0 || matched++ < offset) continue;
        if (matches.length >= 14) return { items: matches, next: offset + matches.length };
        const left = Math.max(0, found - 90);
        const line = index + 1;
        matches.push({
          file,
          line,
          column: found + 1,
          group: group(file),
          evidence: record(file, line, line, "search:" + left),
          text: lines[index].slice(left, left + 460),
          truncated: left > 0 || left + 460 < lines[index].length,
        });
      }
    }
    return { items: matches, next: null };
  }

  async function call(name: string, value: unknown, signal?: AbortSignal): Promise<object> {
    signal?.throwIfAborted();
    const args = argumentsFor(name, value);
    switch (name) {
      case "list_files":
        return listFiles(directory(args.directory), integer(args.offset, 0, 0), addGroupFilter(args.group, group));
      case "read_file":
        return readFile(args, signal);
      case "search_text":
        return searchText(args, signal);
      case "find_symbols": {
        const query = argumentText(args.query, 200).toLowerCase();
        const file = args.file === undefined ? undefined : await requireFile(args.file, signal);
        const result = symbols.filter(
          (symbol) =>
            (!file || file === symbol.source.file) &&
            available(symbol.source.file) &&
            symbol.name.toLowerCase().includes(query),
        );
        return { ...page(result, integer(args.offset, 0, 0), 24), scope: "static-index" };
      }
      case "find_relations": {
        const file = await requireFile(args.file, signal);
        const symbol = argumentText(args.symbol, 200, true);
        const direction = args.direction ?? "both";
        if (direction !== "both" && direction !== "incoming" && direction !== "outgoing")
          throw new Error("Unknown relation direction.");
        const ranges = symbol
          ? symbols.filter((item) => item.source.file === file && item.name === symbol).map((item) => item.source)
          : [];
        const inside = (ref?: SourceRef) =>
          !!ref &&
          ref.file === file &&
          (!symbol || ranges.some((range) => ref.line >= range.line && ref.line <= range.endLine));
        const related = links.filter(
          (link) =>
            (direction !== "incoming" && inside(link.source)) || (direction !== "outgoing" && inside(link.target)),
        );
        const visible = (link: StructureLink) =>
          available(link.source.file) && (!link.target || available(link.target.file));
        const result = related
          .filter(visible)
          .map((link) => ({ ...link, proofs: link.proofs?.filter((proof) => available(proof.ref.file)) }));
        // Only count relations that leave the selection; their paths stay hidden like the rest of the project.
        const hidden = related.length - result.length;
        return {
          ...page(result, integer(args.offset, 0, 0), 18),
          scope: "static-index",
          ...(hidden ? { outsideScope: hidden } : {}),
        };
      }
      default:
        throw new Error("Unknown source tool.");
    }
  }

  // Rebuilt for each turn so files the user allows later appear in the opening context.
  const initial = () => ({
    revision: revision.id,
    scope,
    focus: options.focus && current(options.focus) && available(options.focus.file) ? options.focus : undefined,
    paths: { ...paths },
    coverage: coverage(),
    project: listFiles("", 0, () => true),
    manifests: rankedFiles
      .filter(available)
      .flatMap((file) => {
        const summary = manifestSummary(file, revision.files[file]);
        return summary ? [summary] : [];
      })
      .slice(0, 16),
    entries: entries.filter((entry) => inScope(entry.source.file)).slice(0, 28),
    relations: links
      .filter((link) => link.target && inScope(link.source.file) && available(link.target.file))
      .slice(0, 16)
      .map(({ source, target, kind, label }) => ({ source, target, kind, label: label.slice(0, 120) })),
  });
  const classifications = (["product", "test", "example", "development"] as const).flatMap((chosen) =>
    rankedFiles
      .filter((file) => group(file) === chosen && available(file))
      .slice(0, 20)
      .flatMap((file) => {
        const entry = classified.get(file);
        return entry ? [{ file, ...entry }] : [];
      }),
  );
  return {
    initial,
    call,
    coverage,
    evidence,
    group,
    role,
    classifications,
    scopeFiles,
    scopeSet,
    restore,
    snapshot: (): SavedSourceEvidence => ({ keys: [...evidenceIds.keys()], declined: [...declined] }),
    hasRead: (file: string) => readFiles.has(file),
    available,
    resolve,
    scopeRequests: () => [...requested.keys()],
    explicit,
    paths: (): AnalysisPathScope => ({
      include: [...paths.include],
      exclude: [...paths.exclude],
      ...(paths.grant?.length ? { grant: [...paths.grant] } : {}),
    }),
    scope: () => ({
      include: [...paths.include],
      exclude: [...paths.exclude],
      extended: [...(paths.grant ?? [])],
      declined: [...declined],
    }),
  };
}
