import { createHash } from "node:crypto";
import ts from "typescript";
import type { ProcedureFacts, Rule } from "./architecture";

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);
const comparisons = new Set(["<", "<=", ">", ">=", "===", "!==", "==", "!="]);

/** Read syntax, never evaluate a project expression or expose arbitrary string literals. */
export function scriptFacts(fn: ts.FunctionLikeDeclaration, file: ts.SourceFile): ProcedureFacts {
  const body = fn.body;
  const statements = body && ts.isBlock(body) ? body.statements : undefined;
  const first = statements?.[0];
  const returned =
    first && ts.isReturnStatement(first) ? first.expression : body && !ts.isBlock(body) ? body : undefined;
  const literal = (n?: ts.Node) =>
    n &&
    (ts.isNumericLiteral(n) ||
      n.kind === ts.SyntaxKind.FalseKeyword ||
      n.kind === ts.SyntaxKind.TrueKeyword ||
      n.kind === ts.SyntaxKind.NullKeyword)
      ? n.getText(file)
      : undefined;
  const param = (n: ts.Node) =>
    ts.isIdentifier(n) && fn.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === n.text)
      ? n.text
      : undefined;
  let rule: Rule | undefined, masked: ts.Node | undefined;
  function mark(node: ts.Node, valueNode: ts.Node, fields: Omit<Rule, "line" | "endLine" | "value">) {
    const value = literal(valueNode);
    if (value === undefined || value.length > 32) return;
    masked = valueNode;
    rule = {
      ...fields,
      value,
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      endLine: file.getLineAndCharacterOfPosition(node.getEnd() - 1).line + 1,
    };
  }
  if (
    returned &&
    ts.isBinaryExpression(returned) &&
    returned.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
    param(returned.left)
  ) {
    const parameter = param(returned.left);
    const initialized = fn.parameters.some(
      (p) => p.initializer && ts.isIdentifier(p.name) && p.name.text === parameter,
    );
    mark(returned, returned.right, { kind: "coalesce", parameter, direct: !initialized });
  }
  function outcome(branch?: ts.Statement): string | undefined {
    if (branch && ts.isBlock(branch)) return outcome(branch.statements[0]);
    if (branch && ts.isThrowStatement(branch)) return "抛出异常";
    if (branch && ts.isReturnStatement(branch))
      return "返回 " + (literal(branch.expression) ?? (branch.expression ? "表达式结果" : "undefined"));
  }
  if (
    returned &&
    ts.isBinaryExpression(returned) &&
    comparisons.has(returned.operatorToken.getText(file)) &&
    param(returned.left)
  ) {
    mark(returned, returned.right, {
      kind: "guard",
      parameter: param(returned.left),
      operator: returned.operatorToken.getText(file),
      effect: "返回 true",
      otherwise: "返回 false",
      direct: true,
    });
  }
  if (returned && ts.isConditionalExpression(returned) && ts.isBinaryExpression(returned.condition)) {
    const test = returned.condition,
      operator = test.operatorToken.getText(file);
    const yes = literal(returned.whenTrue),
      no = literal(returned.whenFalse);
    if (yes && no && comparisons.has(operator) && param(test.left))
      mark(test, test.right, {
        kind: "guard",
        parameter: param(test.left),
        operator,
        effect: "返回 " + yes,
        otherwise: "返回 " + no,
        direct: true,
      });
  }
  if (first && ts.isIfStatement(first) && ts.isBinaryExpression(first.expression)) {
    const test = first.expression,
      operator = test.operatorToken.getText(file);
    const effect = outcome(first.thenStatement),
      otherwise = outcome(first.elseStatement ?? statements?.[1]);
    if (comparisons.has(operator) && param(test.left)) {
      mark(test, test.right, {
        kind: "guard",
        parameter: param(test.left),
        operator,
        effect,
        otherwise,
        direct: true,
      });
    }
  }
  for (const p of fn.parameters) {
    if (!rule && p.initializer && ts.isIdentifier(p.name)) {
      mark(p, p.initializer, { kind: "default", parameter: p.name.text, direct: true });
    }
  }
  if (!rule && returned) mark(returned, returned, { kind: "return" });

  // The tree (including statement boundaries) distinguishes e.g. a newline after
  // return from ordinary whitespace. Do not compare source lines with comments stripped.
  const exits = new Map<ts.Node, Rule>();
  if (rule?.kind === "guard" && first && ts.isIfStatement(first)) {
    const then = ts.isBlock(first.thenStatement) ? first.thenStatement.statements[0] : first.thenStatement;
    const other = first.elseStatement ?? statements?.[1];
    const otherwise = other && ts.isBlock(other) ? other.statements[0] : other;
    for (const [n, negated] of [
      [then, false],
      [otherwise, true],
    ] as const) {
      if (
        !n ||
        !ts.isReturnStatement(n) ||
        !n.expression ||
        !then ||
        (!ts.isReturnStatement(then) && !ts.isThrowStatement(then))
      )
        continue;
      const value = literal(n.expression);
      if (value !== undefined && value.length <= 32)
        exits.set(n.expression, {
          kind: "return",
          value,
          line: file.getLineAndCharacterOfPosition(n.expression.getStart(file)).line + 1,
          endLine: file.getLineAndCharacterOfPosition(n.expression.getEnd() - 1).line + 1,
          when: { parameter: rule.parameter!, operator: rule.operator!, value: rule.value, negated },
          direct: true,
        });
    }
  }
  const exitSlots = new Map<number, Rule>();
  const parts: string[] = [];
  let slot = -1,
    operatorSlot = -1;
  function walk(node: ts.Node) {
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(file);
    if (!children.length) {
      if (node === masked) slot = parts.length;
      if (exits.has(node)) exitSlots.set(parts.length, exits.get(node)!);
      if (
        rule?.kind === "guard" &&
        ts.isBinaryExpression(node.parent) &&
        node.parent.right === masked &&
        node === node.parent.operatorToken
      ) {
        operatorSlot = parts.length;
      }
      parts.push(JSON.stringify([node.kind, node.getText(file)]));
    } else {
      parts.push("(" + node.kind);
      for (const child of children) walk(child);
      parts.push(")");
    }
  }
  walk(fn);
  const hash = digest(parts.join(" "));
  if (!rule || slot === -1) return { hash };
  const alternatives = [...exitSlots].map(([i, exit]) => {
    const original = parts[i];
    parts[i] = "?";
    const mask = digest(parts.join(" "));
    parts[i] = original;
    return { mask, rule: exit };
  });
  parts[slot] = "?";
  if (operatorSlot >= 0) parts[operatorSlot] = "operator";
  return { hash, mask: digest(parts.join(" ")), rule, ...(alternatives.length ? { exits: alternatives } : {}) };
}
