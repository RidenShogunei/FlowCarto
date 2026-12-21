import type { AnalysisPathScope } from "./model";

export const emptyPathScope: AnalysisPathScope = Object.freeze({ include: [], exclude: [] }) as AnalysisPathScope;
const pathLimit = 4096;
const lengthLimit = 1024;

/** Root-relative forward-slash path, or undefined when it cannot name a project location. */
export function normalizeScopePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > lengthLimit || /\0/.test(value)) return;
  const text = value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/");
  if (
    !text ||
    text === "." ||
    text.startsWith("/") ||
    /^[A-Za-z]:/.test(text) ||
    text.split("/").some((part) => part === ".." || part === ".")
  )
    return;
  return text;
}

function pathList(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > pathLimit) return;
  const result = new Set<string>();
  for (const item of value) {
    const path = normalizeScopePath(item);
    if (path === undefined) return;
    result.add(path);
  }
  return [...result].sort();
}

/** Validates an untrusted webview value; undefined means the value is malformed. */
export function validPathScope(value: unknown): AnalysisPathScope | undefined {
  if (value === undefined) return { include: [], exclude: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { include, exclude, grant } = value as Record<string, unknown>;
  const included = pathList(include),
    excluded = pathList(exclude),
    granted = pathList(grant);
  if (!included || !excluded || !granted) return;
  return granted.length
    ? { include: included, exclude: excluded, grant: granted }
    : { include: included, exclude: excluded };
}

export function pathMatches(file: string, path: string) {
  return file === path || file.startsWith(path + "/");
}

/**
 * The most specific rule decides, so a file included by name stays selected inside an excluded folder.
 * Without include rules the whole project is the base selection. An exclude wins a tie.
 */
export function pathScopeFilter(scope: AnalysisPathScope = emptyPathScope) {
  const include = new Set(scope.include),
    exclude = new Set(scope.exclude),
    granted = new Set(scope.grant);
  return (file: string) => {
    if (granted.has(file)) return true;
    let path = file;
    for (;;) {
      if (exclude.has(path)) return false;
      if (include.has(path)) return true;
      const slash = path.lastIndexOf("/");
      if (slash < 0) return include.size === 0;
      path = path.slice(0, slash);
    }
  };
}

/**
 * Files a run may read. Unscoped runs keep their whole-project access; explicit scopes only cover the
 * files the preview lists. Files the user names one by one are kept regardless of the scene group.
 */
export function scopeMembership(
  paths: AnalysisPathScope,
  group: "product" | "all",
  isProduct: (file: string) => boolean,
) {
  if (pathScopeEmpty(paths)) return () => true;
  const selected = pathScopeFilter(paths);
  const named = new Set([...paths.include, ...(paths.grant ?? [])]);
  return (file: string) => selected(file) && (group === "all" || named.has(file) || isProduct(file));
}

/** Adds one file the user allowed to the scope without changing what the include/exclude rules select. */
export function grantPath(scope: AnalysisPathScope, file: string): AnalysisPathScope {
  return {
    include: [...scope.include],
    exclude: [...scope.exclude],
    grant: [...new Set([...(scope.grant ?? []), file])].sort(),
  };
}

/** Withdraws one earlier grant. */
export function revokePath(scope: AnalysisPathScope, file: string): AnalysisPathScope {
  const grant = (scope.grant ?? []).filter((path) => path !== file);
  return grant.length
    ? { include: [...scope.include], exclude: [...scope.exclude], grant }
    : { include: [...scope.include], exclude: [...scope.exclude] };
}

export function samePathScope(a: AnalysisPathScope = emptyPathScope, b: AnalysisPathScope = emptyPathScope) {
  const same = (x: string[], y: string[]) => {
    const left = [...x].sort(),
      right = [...y].sort();
    return left.length === right.length && left.every((item, i) => item === right[i]);
  };
  return same(a.include, b.include) && same(a.exclude, b.exclude) && same(a.grant ?? [], b.grant ?? []);
}

export function pathScopeEmpty(scope?: AnalysisPathScope) {
  return !scope || (!scope.include.length && !scope.exclude.length && !scope.grant?.length);
}
