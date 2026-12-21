"""Local storage and messaging endpoints. Do not load a database, broker, or project."""
import ast
import hashlib
import re

from procedure_facts import owner_info
from project_data import query_tables, resolve_value, sqlalchemy, table_reference, tables
from source_index import FUNCTION, head, ref


def digest(parts):
    return hashlib.sha256(repr(parts).encode()).hexdigest()[:24]


def literal(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str) and re.fullmatch(r"[\w./:@-]{1,100}", node.value):
        return node.value


def payload_fields(node):
    if isinstance(node, ast.Dict) and all(literal(key) for key in node.keys):
        return {key.value: value for key, value in zip(node.keys, node.values)}
    return {}


def projection(index, catalog, scope, query, table, write):
    node = query
    selected = set()
    while isinstance(node, ast.Call):
        if write and isinstance(node.func, ast.Attribute) and node.func.attr == "values":
            if node.args:
                return payload_fields(node.args[0])
            return {k.arg: k.value for k in node.keywords if k.arg} if all(k.arg for k in node.keywords) else {}
        if not write:
            for arg in node.args:
                if table_reference(index, catalog, scope, arg) == table and not (
                        isinstance(arg, ast.Attribute) and isinstance(arg.value, ast.Attribute) and arg.value.attr == "c"):
                    return {}
                for field in ast.walk(arg):
                    if (isinstance(field, ast.Attribute) and isinstance(field.value, ast.Attribute)
                            and field.value.attr == "c" and table_reference(index, catalog, scope, field) == table):
                        selected.add(field.attr)
        if not isinstance(node.func, ast.Attribute) or sqlalchemy(index, scope, node.func) == "select":
            break
        node = node.func.value
    return dict.fromkeys(sorted(selected))


def record(scope, call, guards, operation, kind, name, symbol, definition, write):
    port = dict(kind=kind, direction="write" if write else "read", operation=operation, name=name,
                resource=symbol, definition=definition, source=ref(scope, call), column=call.col_offset,
                conditions=[text for text, _ in guards],
                proofs=[dict(label="执行条件", ref=ref(scope, test)) for _, test in guards])
    if isinstance(scope.node, FUNCTION):
        port.update(owner=head(scope, scope.node), ownerName=scope.node.name)
    return port


def describe(port, scope, statement, fields, payload=None):
    evidence = []
    seen = set()
    args = [*scope.node.args.posonlyargs, *scope.node.args.args] if isinstance(scope.node, FUNCTION) else []

    def visit(node, field, stack, reads=None):
        if node is None or node in seen or len(seen) >= 160 or len(stack) > 12:
            return
        seen.add(node)
        if (isinstance(node, ast.Name) and args and args[0].arg == node.id and node.id in owner_info(scope.node)[0]):
            item = dict(ref=ref(scope, node), label=node.id, parameter=True)
            if reads:
                item["reads"] = reads
            if field:
                item["field"] = field
            port.setdefault("inputs", []).append(item)
        elif isinstance(node, ast.Name) and node.id not in stack and node.id not in scope.parameters:
            values = scope.values.get(node.id, [])
            if len(values) == 1 and values[0].lineno <= node.lineno:
                value = values[0]
                port["proofs"].append(dict(label="写入值来源 · " + node.id, ref=ref(scope, value)))
                evidence.append(ast.dump(value))
                visit(value, field, stack + [node.id], reads)
        elif isinstance(node, ast.Attribute):
            visit(node.value, field, stack + [""], [node.attr])
        elif isinstance(node, ast.Subscript):
            visit(node.value, field, stack + [""], [literal(node.slice)] if literal(node.slice) else None)
        elif isinstance(node, ast.Call):
            label = getattr(node.func, "attr", getattr(node.func, "id", "函数"))
            source = dict(ref=ref(scope, node), label=label, column=node.col_offset)
            if field:
                source["field"] = field
            if reads:
                source["reads"] = reads
            port.setdefault("inputs", []).append(source)
            # The result comes from the query. The connection object and SQL
            # expression are evidence at the read endpoint, not payload values.
            if label == "execute" and isinstance(node.func, ast.Attribute):
                return
            if isinstance(node.func, ast.Attribute):
                visit(node.func.value, field, stack + [""], reads)
            for arg in [*node.args, *node.keywords]:
                visit(arg, field, stack + [""])
        elif not isinstance(node, ast.Lambda):
            for child in ast.iter_child_nodes(node):
                visit(child, field, stack + [""])

    if fields:
        port["fields"] = list(fields)
    if port["direction"] == "write":
        hashes = {}
        for name, value in fields.items():
            first = len(evidence)
            seen.clear()
            visit(value, name, [])
            hashes[name] = digest([ast.dump(value), *evidence[first:]])
        if hashes:
            port["fieldHashes"] = hashes
        else:
            visit(payload, None, [])
    port["fingerprint"] = digest([ast.dump(statement), port["conditions"], port.get("fieldHashes"), *evidence])


def ports(index):
    catalog = tables(index)
    result = []
    writers = {"publish", "emit", "put", "put_nowait", "set", "send"}
    for scope in index.scopes.values():
        for call, guards in scope.calls:
            if not isinstance(call.func, ast.Attribute):
                continue
            method = call.func.attr
            if method == "execute" and catalog:
                stmt = call.args[0] if call.args else next((kw.value for kw in call.keywords if kw.arg == "statement"), None)
                if stmt is None:
                    continue
                owner, query = resolve_value(index, scope, stmt)
                op, refs = query_tables(index, catalog, owner, query)
                for symbol in refs:
                    table = catalog[symbol]
                    write = op != "select"
                    port = record(scope, call, guards, op, "table", table["name"], symbol, table["source"], write)
                    port["proofs"].append(dict(label="查询语句", ref=ref(owner, query)))
                    fields = projection(index, catalog, owner, query, symbol, write)
                    describe(port, owner, query, fields)
                    result.append(port)
                continue
            if method not in writers | {"subscribe", "on", "once", "get", "get_nowait", "receive"}:
                continue
            bound = index.binding(scope, call.func.value)
            for _ in range(6):
                if not bound or len(bound[0].values[bound[1]]) != 1:
                    break
                target = bound[0].values[bound[1]][0]
                if not isinstance(target, (ast.Name, ast.Attribute)):
                    break
                bound = index.binding(bound[0], target)
            if not bound:
                continue
            owner, name = bound
            if owner.parent or len(owner.values[name]) != 1:
                continue
            creation = owner.values[name][0]
            if not isinstance(creation, ast.Call):
                continue
            factory = index.symbol(owner, creation.func).split(".")[-1].lower()
            if factory.endswith(("queue", "mailbox")) and method in {"put", "put_nowait", "get", "get_nowait", "send", "receive"}:
                kind = "queue"
            elif factory.endswith(("broker", "eventbus", "pubsub", "emitter", "messagebus", "redis", "channel")) and method in {
                    "publish", "emit", "subscribe", "on", "once"}:
                kind = "event"
            elif factory.endswith(("redis", "store", "cache")) and method in {"set", "get"}:
                kind = "store"
            else:
                continue
            write = method in writers
            port = record(scope, call, guards, method, kind, name, owner.key + "." + name, ref(owner, creation), write)
            if kind != "queue":
                key = literal(resolve_value(index, scope, call.args[0])[1]) if call.args else None
                if key:
                    port["channel"] = key
                else:
                    port["pending"] = "通道或键由运行时决定，无法确认两端使用同一个值"
            if not write and kind == "event":
                handler = index.function(scope, call.args[1]) if len(call.args) >= 2 else None
                if handler:
                    port.update(owner=head(handler, handler.node), ownerName=handler.node.name)
                    port["proofs"].append(dict(label="接收函数", ref=port["owner"]))
                else:
                    port["pending"] = "订阅位置已找到，接收函数尚未解析"
            at = 0 if kind == "queue" else 1
            payload = call.args[at] if write and len(call.args) > at else None
            source, content = resolve_value(index, scope, payload) if payload else (scope, None)
            fields = payload_fields(content)
            if fields and payload is not content:
                port["proofs"].append(dict(label="写入内容", ref=ref(source, content)))
            describe(port, source if fields else scope, call, fields, payload)
            result.append(port)
    return result
