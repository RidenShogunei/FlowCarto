"""Collect module declarations and source-backed links without loading project code."""
import ast
import importlib.util
import sys

from data_ports import ports
from procedure_facts import call_flow, facts
from source_index import FUNCTION, children, head, ref, stops


def at(file, line=1):
    return {"file": file, "line": line, "endLine": line}


def procedure(node):
    """Small lexical bounds for walking callers, including methods and local functions."""
    item = {"name": node.name, "line": node.lineno, "endLine": node.end_lineno, "facts": facts(node)}
    # Output hints are syntax facts, never evaluation of values or function calls.
    signals = set()
    for stmt in node.body:
        for part in children(stmt):
            if isinstance(part, ast.Call):
                fn = part.func
                if isinstance(fn, ast.Name) and fn.id == "print":
                    signals.add("终端输出")
                if isinstance(fn, ast.Attribute) and fn.attr == "send_header" and len(part.args) >= 2:
                    key, value = part.args[:2]
                    if (isinstance(key, ast.Constant) and isinstance(value, ast.Constant)
                            and str(key.value).lower() == "content-type"):
                        mime = str(value.value).lower().split(";")[0]
                        if mime == "text/event-stream":
                            signals.add("事件流")
                        elif mime == "application/json":
                            signals.add("JSON 响应")
            elif isinstance(part, (ast.Yield, ast.YieldFrom)):
                signals.add("逐项产出")
            elif isinstance(part, ast.Return) and part.value:
                if isinstance(part.value, ast.Dict):
                    signals.add("返回字典")
                elif isinstance(part.value, ast.List):
                    signals.add("返回列表")
                elif isinstance(part.value, ast.Name):
                    signals.add("返回 " + part.value.id)
    if signals:
        item["output"] = next((s for s in ("事件流", "JSON 响应", "终端输出", "逐项产出") if s in signals),
                              next(iter(signals)) if len(signals) == 1 else "多种返回值")
    return item


def handler_paths(owner, fn):
    """Only label literal path branches in standard library HTTP handlers."""
    if not isinstance(owner, ast.ClassDef) or not any(
            (isinstance(b, ast.Name) and b.id in {"BaseHTTPRequestHandler", "SimpleHTTPRequestHandler"})
            or (isinstance(b, ast.Attribute) and b.attr in {"BaseHTTPRequestHandler", "SimpleHTTPRequestHandler"})
            for b in owner.bases):
        return
    verb = fn.name.removeprefix("do_")
    if fn.name == verb or verb not in {"GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"}:
        return
    for parent in ast.walk(fn):
        if parent is not fn and not isinstance(parent, (ast.Try, ast.If, ast.With)):
            continue
        blocks = [parent.body, parent.orelse] if isinstance(parent, ast.If) else [parent.body]
        for block in blocks:
            yield from path_block(block, fn, verb)


def path_block(body, fn, verb):
    for i, stmt in enumerate(body):
        if not isinstance(stmt, ast.If) or not isinstance(stmt.test, ast.Compare) or len(stmt.test.ops) != 1:
            continue
        test = stmt.test
        if ast.unparse(test.left) not in {"path", "self.path", "url.path", "parsed.path"}:
            continue
        op, right = test.ops[0], test.comparators[0]
        block = stmt.body
        if isinstance(op, (ast.NotEq, ast.NotIn)):
            if not stops(block):
                continue
            block = stmt.orelse or body[i + 1:]
        if not block:
            continue
        if isinstance(op, (ast.Eq, ast.NotEq)):
            values = [right]
        elif isinstance(op, (ast.In, ast.NotIn)) and isinstance(right, (ast.Tuple, ast.List, ast.Set)):
            values = right.elts
        else:
            continue
        for val in values:
            if (isinstance(val, ast.Constant) and isinstance(val.value, str) and val.value.startswith("/")
                    and val.value.isprintable() and len(val.value) <= 140):
                yield {"title": verb + " " + val.value, "line": block[0].lineno,
                       "endLine": block[-1].end_lineno, "handler": fn.lineno}


def discover(modules, mapping):
    index = mapping.index
    files, links, entries = [], [], []
    module_links = []
    flow_cache = {}
    for module in modules:
        scope = index.scopes[module.name]
        symbols = [{"name": name, "kind": "class" if isinstance(index.scopes[key].node, ast.ClassDef) else "function",
                    "source": ref(scope, index.scopes[key].node)}
                   for name, key in scope.definitions.items()]
        doc = ast.get_docstring(ast.Module(body=module.body, type_ignores=[]))
        definitions = [n for n in index.scopes.values() if n.file == module.path]
        fns = [n for n in definitions if isinstance(n.node, FUNCTION)]
        symbol_spans = {(symbol["source"]["line"], symbol["source"]["endLine"]) for symbol in symbols}
        for fn in fns:
            source = ref(fn, fn.node)
            span = (source["line"], source["endLine"])
            if span not in symbol_spans:
                symbols.append({"name": fn.node.name, "kind": "function", "source": source})
                symbol_spans.add(span)
        requests = [route for n in fns for route in handler_paths(n.parent.node, n.node)]
        descriptions = set()
        for owner in definitions:
            for call, _ in owner.calls:
                symbol = index.symbol(owner, call.func)
                if symbol == "argparse.ArgumentParser":
                    for kw in call.keywords:
                        if kw.arg == "description" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                            descriptions.add(kw.value.value.strip())
                # A resolved class construction is a file dependency. Do not
                # turn the import or a possible instance method into a call.
                target = index.scopes.get(symbol)
                if target and isinstance(target.node, ast.ClassDef) and target.file != module.path:
                    links.append({"kind": "construct", "label": target.node.name, "source": ref(owner, call),
                                  "target": head(target, target.node)})
        for edge in mapping.edges:
            if edge["kind"] != "dispatch":
                continue
            entry, target = mapping.nodes[edge["from"]], mapping.nodes[edge["to"]]
            if entry["kind"] == "route" and target["source"]["file"] == module.path:
                node = index.scopes[target["symbol"]].node
                requests.append({"title": entry["title"], "line": node.lineno,
                                 "endLine": node.end_lineno, "handler": node.lineno})
        files.append({"file": module.path, "language": "Python", "symbols": symbols,
                      **({"commandDescription": next(iter(descriptions))} if len(descriptions) == 1 else {}),
                      "procedures": [procedure(n.node) for n in fns],
                      **({"requests": requests} if requests else {}),
                      **({"summary": doc.splitlines()[0][:240]} if doc else {})})
        startup_blocks = []
        for stmt in module.body:
            if isinstance(stmt, ast.If) and ast.unparse(stmt.test) in {"__name__ == '__main__'", "'__main__' == __name__"}:
                entries.append({"title": "Python 启动入口", "kind": "script", "source": ref(scope, stmt)})
                startup_blocks.append(stmt)
        module_links.extend(module_calls(index, scope, startup_blocks))
        package = module.name if module.path.endswith("/__init__.py") else module.name.rpartition(".")[0]
        for layer in definitions:
            for stmt in layer.body:
                for node in children(stmt):
                    if isinstance(node, (ast.Import, ast.ImportFrom)):
                        links.extend(imports(index, layer, node, package))
    for edge in mapping.edges:
        if edge["kind"] != "call":
            continue
        sender, target = mapping.nodes[edge["from"]], mapping.nodes[edge["to"]]
        owner = index.scopes[target["symbol"]].parent
        qualified = owner.node.name + "." + target["title"] if isinstance(owner.node, ast.ClassDef) else target["title"]
        link = {"kind": "call", "label": sender["title"] + " → " + qualified,
                "source": edge["source"], "target": target["source"],
                "details": [*edge["data"], *edge["reasons"]]}
        link["flow"] = call_flow(*mapping.call_sites[edge["id"]], flow_cache)
        if edge["conditions"]:
            link["conditions"] = edge["conditions"]
        if edge["label"] == "备用调用":
            link["proofs"] = [{"label": "备用调用条件", "ref": edge["proofs"][-1]}]
        links.append(link)
    data = ports(index)
    return {"files": files, "links": links + module_links, "entries": entries, **({"ports": data} if data else {})}


def module_calls(index, scope, startup_blocks):
    for call, guards in scope.calls:
        entry_test = next((block.test for block in startup_blocks
                           if block.body[0].lineno <= call.lineno <= block.body[-1].end_lineno), None)
        target = index.function(scope, call.func)
        if target is None:
            continue
        proofs = [{"label": "分支条件", "ref": ref(scope, test)} for _, test in guards if test is not entry_test]
        yield {"kind": "call", "label": ("Python 启动入口" if entry_test else "模块顶层") + " → " + target.node.name,
               "source": ref(scope, call), "target": head(target, target.node),
               "flow": call_flow(None, call, target.node, guards, {}),
               **({"proofs": proofs} if proofs else {})}


def imports(index, scope, node, package):
    if isinstance(node, ast.ImportFrom):
        try:
            name = importlib.util.resolve_name("." * node.level + (node.module or ""), package)
        except (ValueError, ImportError):
            yield {"kind": "import", "label": ast.unparse(node), "source": ref(scope, node), "unresolved": True}
            return
    for item in node.names:
        base = name if isinstance(node, ast.ImportFrom) else item.name
        module_name = base.split(".")[0]
        full = base + "." + item.name if isinstance(node, ast.ImportFrom) else base
        normalized = index.normalize(full)
        destination = index.scopes.get(normalized) or index.scopes.get(index.normalize(base))
        label = (("." * node.level + (node.module or "")) + " → " + item.name
                 if isinstance(node, ast.ImportFrom) else item.name)
        if item.asname:
            label += " as " + item.asname
        link = {"kind": "import", "label": label, "source": ref(scope, node)}
        if destination and destination.file != scope.file:
            link["target"] = head(destination, destination.node) if destination.node else at(destination.file)
        elif destination:
            continue
        elif isinstance(node, ast.ImportFrom) and node.level:
            link["unresolved"] = True
        elif module_name in sys.stdlib_module_names:
            continue
        else:
            link["label"] = module_name
        yield link
