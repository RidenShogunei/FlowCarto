import { createHash } from "node:crypto";
import ts from "typescript";
import type { DataPort } from "./architecture";
import type { parameterWrites } from "./scriptFlow";
import type { SourceRef } from "./model";

type Position = (file: ts.SourceFile, node?: ts.Node) => SourceRef;
type Resolve = (symbol?: ts.Symbol) => ts.Declaration | undefined;
const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
const writes = new Set(["emit", "publish", "set", "enqueue", "put", "send"]);
const methods = new Set([...writes, "on", "once", "subscribe", "get", "dequeue", "receive"]);
const keyPattern = /^[\p{L}\p{N}_./:@-]{1,100}$/u;

function localName(fn: ts.Node) {
  if (ts.isFunctionDeclaration(fn)) return fn.name?.text;
  if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) return fn.parent.name.text;
}
function ownerOf(node: ts.Node) {
  let owner = node.parent;
  while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
  return owner && ts.isFunctionLike(owner) ? owner : undefined;
}

export function dataInspector(
  checker: ts.TypeChecker,
  resolve: Resolve,
  position: Position,
  reassigned: ReturnType<typeof parameterWrites>,
) {
  const printer = ts.createPrinter({ removeComments: true });
  const text = (n: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, n, n.getSourceFile());
  const where = (n: ts.Node) => position(n.getSourceFile(), n);
  const declaration = (n: ts.Expression) =>
    resolve(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(n) ? n.name : n));
  function constant(n: ts.Expression) {
    const d = declaration(n);
    return d &&
      ts.isVariableDeclaration(d) &&
      ts.isVariableDeclarationList(d.parent) &&
      !!(d.parent.flags & ts.NodeFlags.Const) &&
      ts.isIdentifier(d.name) &&
      d.initializer
      ? d
      : undefined;
  }
  function value(n: ts.Expression, depth = 0): ts.Expression {
    if (depth > 6) return n;
    const d = ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) ? constant(n) : undefined;
    return d?.initializer ? value(d.initializer, depth + 1) : n;
  }
  function channel(arg?: ts.Expression) {
    const v = arg && value(arg);
    return v && ts.isStringLiteralLike(v) && keyPattern.test(v.text) ? v.text : undefined;
  }

  return function inspect(node: ts.CallExpression, conditions?: string[]): DataPort | undefined {
    if (!ts.isPropertyAccessExpression(node.expression)) return;
    const operation = node.expression.name.text;
    if (!methods.has(operation)) return;
    let decl = constant(node.expression.expression);
    for (let i = 0; i < 6 && decl?.initializer && ts.isIdentifier(decl.initializer); i++)
      decl = constant(decl.initializer);
    if (!decl?.initializer || !ts.isSourceFile(decl.parent.parent.parent) || !ts.isIdentifier(decl.name)) return;
    const init = decl.initializer;
    if (!ts.isNewExpression(init) && !ts.isCallExpression(init)) return;
    const ctor = declaration(init.expression);
    const type =
      ctor && ts.isClassDeclaration(ctor) ? ctor.name?.text : init.expression.getText().split(".").at(-1);
    if (!type) return;
    let kind: DataPort["kind"] | undefined;
    if (
      ["emit", "on", "once", "publish", "subscribe"].includes(operation) &&
      /(?:emitter|eventbus|events|broker|pubsub|messagebus|channel|redis|mqtt)$/i.test(type)
    )
      kind = "event";
    if (["get", "set"].includes(operation) && /(?:map|cache|redis|store)$/i.test(type)) kind = "store";
    if (
      ["put", "get", "enqueue", "dequeue", "send", "receive"].includes(operation) &&
      /(?:queue|mailbox)$/i.test(type)
    )
      kind = "queue";
    if (!kind) return;
    const write = writes.has(operation);
    const args = node.arguments;
    const key = kind === "queue" ? undefined : channel(args[0]);
    const owner = ownerOf(node);
    const definition = where(decl),
      name = decl.name.text;
    const port: DataPort = {
      kind,
      direction: write ? "write" : "read",
      operation,
      source: where(node),
      column: node.getStart(),
      resource: JSON.stringify([definition.file, name]),
      definition,
      name,
      channel: key,
      conditions,
      owner: owner && where(owner),
      ownerColumn: owner?.getStart(),
      ownerName: owner && localName(owner),
      fingerprint: "",
    };
    if (kind !== "queue" && !key) port.pending = "通道或键由运行时决定，无法确认两端使用同一个值";
    const parts = [text(node), ...(conditions ?? [])];
    const proofs: NonNullable<DataPort["proofs"]> = [];
    const inputs: NonNullable<DataPort["inputs"]> = [];
    if (!write && kind === "event") {
      const callback = args[1],
        d =
          callback &&
          (ts.isIdentifier(callback) || ts.isPropertyAccessExpression(callback)
            ? declaration(callback)
            : callback);
      const handler = d && ts.isVariableDeclaration(d) ? d.initializer : d;
      if (
        handler &&
        (ts.isFunctionDeclaration(handler) || ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
        !handler.getSourceFile().isDeclarationFile
      ) {
        port.owner = where(handler);
        port.ownerColumn = handler.getStart();
        port.ownerName = localName(handler) ?? "事件处理函数";
        proofs.push({ label: "接收函数", ref: port.owner });
        parts.push(text(handler));
        const param = handler.parameters[0]?.name;
        if (param && ts.isObjectBindingPattern(param) && !param.elements.some((e) => !!e.dotDotDotToken)) {
          const keys = param.elements.map((e) => e.propertyName ?? e.name);
          if (keys.every(ts.isIdentifier)) port.fields = keys.map((k) => k.text);
        }
      } else port.pending ??= "订阅位置已找到，接收函数尚未解析";
    } else if (!write && kind === "store") {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        port.fields = [parent.name.text];
        parts.push(parent.name.text);
      }
    }
    if (write) {
      const payload = args[kind === "queue" ? 0 : 1];
      const content = payload && value(payload);
      const seen = new Set<ts.Node>();
      function collect(n: ts.Node, field?: string, depth = 0, member?: string) {
        if (depth > 12 || seen.size > 160 || inputs.length >= 24 || seen.has(n)) return;
        seen.add(n);
        if (ts.isCallExpression(n)) {
          const label = ts.isPropertyAccessExpression(n.expression)
            ? n.expression.name.text
            : ts.isIdentifier(n.expression)
              ? n.expression.text
              : "函数";
          const parent = n.parent;
          const reads = member
            ? [member]
            : ts.isPropertyAccessExpression(parent) && parent.expression === n
              ? [parent.name.text]
              : undefined;
          inputs.push({ field, ref: where(n), column: n.getStart(), label, reads });
          parts.push(text(n));
          for (const a of n.arguments) collect(a, field, depth + 1);
        } else if (ts.isIdentifier(n)) {
          const d = ts.isShorthandPropertyAssignment(n.parent)
            ? resolve(checker.getShorthandAssignmentValueSymbol(n.parent))
            : declaration(n);
          const param = owner?.parameters[0];
          if (
            d &&
            param &&
            owner &&
            !reassigned(owner, n.text) &&
            (d === param || (ts.isBindingElement(d) && d.parent === param.name))
          ) {
            const fieldName = ts.isBindingElement(d) ? (d.propertyName ?? d.name) : undefined;
            const read = fieldName && ts.isIdentifier(fieldName) ? fieldName.text : member;
            inputs.push({
              field,
              ref: where(n),
              label: n.text,
              reads: read ? [read] : undefined,
              parameter: true,
            });
          }
          if (
            d &&
            ts.isVariableDeclaration(d) &&
            d.initializer &&
            ownerOf(d) === owner &&
            ts.isVariableDeclarationList(d.parent) &&
            d.parent.flags & ts.NodeFlags.Const
          ) {
            proofs.push({ label: "写入值来源 · " + n.text, ref: where(d) });
            parts.push(text(d.initializer));
            collect(d.initializer, field, depth + 1, member);
          }
        } else if (ts.isPropertyAccessExpression(n)) collect(n.expression, field, depth + 1, n.name.text);
        else if (!ts.isFunctionLike(n)) ts.forEachChild(n, (c) => collect(c, field, depth + 1));
      }
      if (content && ts.isObjectLiteralExpression(content)) {
        const hashes: Record<string, string> = Object.create(null);
        let known = true;
        for (const p of content.properties) {
          if (
            !(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) ||
            !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ||
            !keyPattern.test(p.name.text)
          ) {
            known = false;
            continue;
          }
          seen.clear();
          const first = parts.length;
          collect(ts.isPropertyAssignment(p) ? p.initializer : p.name, p.name.text);
          hashes[p.name.text] = short(JSON.stringify([text(p), parts.slice(first)]));
        }
        if (known && Object.keys(hashes).length) {
          port.fields = Object.keys(hashes);
          port.fieldHashes = hashes;
        }
        if (content !== payload) {
          proofs.push({ label: "写入内容", ref: where(content) });
          parts.push(text(content));
        }
      } else if (payload) collect(payload);
      if (kind === "event" && args.length > 2) {
        port.fields = undefined;
        port.fieldHashes = undefined;
      }
    }
    if (proofs.length) port.proofs = proofs;
    if (inputs.length) port.inputs = inputs;
    port.fingerprint = short(JSON.stringify(parts));
    return port;
  };
}
