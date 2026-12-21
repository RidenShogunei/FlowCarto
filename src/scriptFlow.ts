import ts from "typescript";
import type { CallArgument, CallFlow, CallGate } from "./architecture";

const comparisons = new Set(["<", "<=", ">", ">=", "===", "!==", "==", "!="]);
function unwrap(n: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isTypeAssertionExpression(n) ||
    ts.isSatisfiesExpression(n)
  )
    n = n.expression;
  return n;
}
function declaredName(fn?: ts.Node) {
  if (!fn) return;
  if (ts.isFunctionDeclaration(fn)) return fn.name?.text;
  if (
    (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
    ts.isVariableDeclaration(fn.parent) &&
    ts.isIdentifier(fn.parent.name)
  )
    return fn.parent.name.text;
}
function stops(s?: ts.Statement): boolean {
  if (!s) return false;
  if (ts.isBlock(s)) return stops(s.statements.at(-1));
  return ts.isThrowStatement(s) || ts.isReturnStatement(s);
}

/** Share mutation checks across call bindings and event payloads. */
export function parameterWrites() {
  const written = new WeakMap<ts.Node, Set<string>>();
  function writes(owner: ts.Node) {
    let names = written.get(owner);
    if (names) return names;
    names = new Set<string>();
    const collect = (n: ts.Node) => {
      if (ts.isIdentifier(n)) names.add(n.text);
      else ts.forEachChild(n, collect);
    };
    function visit(n: ts.Node) {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      )
        collect(n.left);
      if (
        (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
        (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
      )
        collect(n.operand);
      if (ts.isForOfStatement(n) || ts.isForInStatement(n)) collect(n.initializer);
      if (ts.isVariableDeclaration(n) && n.initializer) collect(n.name);
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "eval")
        names!.add("arguments");
      ts.forEachChild(n, visit);
    }
    visit(owner);
    written.set(owner, names);
    return names;
  }
  return (owner: ts.Node, name: string) => {
    const changed = writes(owner);
    return changed.has(name) || changed.has("arguments");
  };
}

/** Bind only the actual parameter symbol of the owner. A possible write, a
 * nested callback or a shadowed name prevents constant propagation. */
export function callInspector(checker: ts.TypeChecker, reassigned: ReturnType<typeof parameterWrites>) {
  function literal(n: ts.Expression) {
    n = unwrap(n);
    if (ts.isIdentifier(n) && n.text === "undefined" && !checker.getSymbolAtLocation(n)?.valueDeclaration)
      return "undefined";
    if (
      n.kind === ts.SyntaxKind.TrueKeyword ||
      n.kind === ts.SyntaxKind.FalseKeyword ||
      n.kind === ts.SyntaxKind.NullKeyword ||
      ts.isNumericLiteral(n) ||
      (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand))
    ) {
      const text = n.getText();
      if (text.length <= 32) return text;
    }
  }

  return function inspect(call: ts.CallExpression, target?: ts.Node): CallFlow {
    let owner: ts.Node | undefined = call.parent;
    while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
    let parent = call.parent,
      child: ts.Node = call;
    while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isAwaitExpression(parent)) {
      child = parent;
      parent = parent.parent;
    }
    const returned = ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === child);
    const flow: CallFlow = { arguments: [], returned, caller: declaredName(owner), callee: declaredName(target) };
    if (
      !target ||
      !(ts.isFunctionDeclaration(target) || ts.isArrowFunction(target) || ts.isFunctionExpression(target)) ||
      target.parameters.some((p) => p.dotDotDotToken || !ts.isIdentifier(p.name)) ||
      call.arguments.some(ts.isSpreadElement)
    ) {
      return { ...flow, uncertain: true };
    }
    function parameter(n: ts.Expression): string | undefined {
      n = unwrap(n);
      if (!ts.isIdentifier(n) || !owner) return;
      const decl = checker.getSymbolAtLocation(n)?.valueDeclaration;
      if (
        !decl ||
        !ts.isParameter(decl) ||
        !ts.isIdentifier(decl.name) ||
        decl.parent !== owner ||
        (!ts.isSourceFile(owner.parent) &&
          !(
            ts.isVariableDeclaration(owner.parent) &&
            ts.isVariableDeclarationList(owner.parent.parent) &&
            ts.isVariableStatement(owner.parent.parent.parent) &&
            ts.isSourceFile(owner.parent.parent.parent.parent)
          ))
      )
        return;
      if (!reassigned(owner, n.text)) return n.text;
    }
    let index = 0;
    for (const p of target.parameters) {
      if (!ts.isIdentifier(p.name) || p.name.text === "this") continue;
      const arg = call.arguments[index++];
      const slot: CallArgument = { parameter: p.name.text };
      if (p.initializer) slot.defaultValue = literal(p.initializer) ?? null;
      if (!arg) slot.omitted = true;
      else {
        const value = unwrap(arg);
        if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
          const fallback = literal(value.right);
          if (fallback !== undefined) {
            slot.from = parameter(value.left);
            slot.fallback = fallback;
          }
        } else {
          slot.literal = literal(value);
          if (slot.literal === undefined) slot.from = parameter(value);
        }
      }
      flow.arguments.push(slot);
    }
    const gates: CallGate[] = [];
    function guard(expr: ts.Expression, negated: boolean) {
      expr = unwrap(expr);
      if (!ts.isBinaryExpression(expr)) return;
      const name = parameter(expr.left),
        value = literal(expr.right),
        operator = expr.operatorToken.getText();
      if (name && value !== undefined && comparisons.has(operator))
        gates.push({ parameter: name, value, operator, negated });
    }
    for (let n: ts.Node = call; n.parent && n.parent !== owner; n = n.parent) {
      const p: ts.Node = n.parent;
      if (ts.isIfStatement(p) && n !== p.expression) guard(p.expression, n === p.elseStatement);
      if (ts.isConditionalExpression(p) && n !== p.condition) guard(p.condition, n === p.whenFalse);
      if (ts.isBinaryExpression(p) && n === p.right) {
        if (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) guard(p.left, false);
        if (p.operatorToken.kind === ts.SyntaxKind.BarBarToken) guard(p.left, true);
      }
      if (ts.isBlock(p))
        for (const stmt of p.statements) {
          if (stmt === n) break;
          if (ts.isIfStatement(stmt) && stops(stmt.thenStatement) !== stops(stmt.elseStatement))
            guard(stmt.expression, stops(stmt.thenStatement));
        }
    }
    if (gates.length) flow.gates = gates;
    return flow;
  };
}
