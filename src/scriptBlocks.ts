import ts from "typescript";
import type { CodePart } from "./logicDrill";

// Preserve the syntax tree's containment, including anonymous event handlers.
// Line numbers, not model-supplied labels, decide when decomposition is finished.
export function scriptBlocks(file: string, text: string): CodePart[] {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const line = (offset: number) => tree.getLineAndCharacterOfPosition(offset).line + 1;
  function collect(parent: ts.Node): CodePart[] {
    const parts: CodePart[] = [];
    function add(n: ts.Node) {
      if (ts.isBlock(n) || ts.isModuleBlock(n)) {
        n.forEachChild(add);
        return;
      }
      const fn = ts.isFunctionLike(n);
      const declaration = fn || ts.isClassDeclaration(n);
      if (
        !declaration &&
        !ts.isStatement(n) &&
        !ts.isCaseClause(n) &&
        !ts.isDefaultClause(n) &&
        !ts.isCatchClause(n) &&
        !ts.isPropertyDeclaration(n)
      ) {
        n.forEachChild(add);
        return;
      }
      const start = line(n.getStart(tree)),
        end = line(Math.max(0, n.end - 1));
      if (ts.isImportDeclaration(n) || ts.isEmptyStatement(n)) return;
      const first = n
        .getText(tree)
        .split(/\r?\n/, 1)[0]
        .trim()
        .replace(/[\s;{]+$/, "")
        .slice(0, 98);
      const name = declaration ? n.name?.getText(tree) : undefined;
      const directCall =
        ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) ? n.expression : undefined;
      const callback =
        directCall && directCall.arguments.some((arg) => ts.isFunctionExpression(arg) || ts.isArrowFunction(arg));
      const variable = ts.isVariableStatement(n) ? n.declarationList.declarations[0] : undefined;
      const initializer = variable?.initializer;
      const title =
        name ??
        (callback
          ? "注册回调 · " + directCall!.expression.getText(tree).slice(0, 54)
          : initializer && ts.isCallExpression(initializer)
            ? "调用 " + initializer.expression.getText(tree).split(".").at(-1)
            : ts.isIfStatement(n)
              ? "判断 " + n.expression.getText(tree).slice(0, 64)
              : ts.isReturnStatement(n)
                ? "返回 " + (n.expression?.getText(tree) ?? "").slice(0, 48)
                : ts.isThrowStatement(n)
                  ? "抛出异常"
                  : first);
      const raw = start === end ? [] : collect(n);
      // Skip wrapper syntax such as an arrow covering the entire call expression.
      const flatten = (p: CodePart): CodePart[] => (p.start === start && p.end === end ? p.children : [p]);
      const children = raw.flatMap(flatten).filter((p) => p.start >= start && p.end <= end);
      parts.push({ start, end, title: title || first || "源码", children, definition: !!name });
    }
    parent.forEachChild(add);
    return parts;
  }
  return collect(tree);
}
