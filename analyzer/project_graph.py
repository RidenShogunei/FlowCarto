"""Source-backed FastAPI entry points, local calls and compiled LangGraph transitions."""
import ast
import hashlib
from collections import defaultdict
from copy import deepcopy

from project_data import data_accesses
from source_index import FUNCTION, Index, children, expr, head, ref, statements, test_pair

HTTP = {"get", "post", "put", "patch", "delete", "head", "options"}
INVOKE = {"invoke", "ainvoke", "stream", "astream", "astream_events"}
ROUTERS = {"fastapi.FastAPI", "fastapi.applications.FastAPI", "fastapi.APIRouter", "fastapi.routing.APIRouter"}
BUILDERS = {"langgraph.graph.StateGraph", "langgraph.graph.state.StateGraph"}


def arg(call, pos, *names):
    return call.args[pos] if len(call.args) > pos else next((k.value for k in call.keywords if k.arg in names), None)


def string(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def brief(node, limit=200):
    text = expr(node)
    return text if len(text) <= limit else text[:limit - 1] + "…"


def arguments(index, scope, call, fn):
    params = [*fn.node.args.posonlyargs, *fn.node.args.args]
    if fn.parent and isinstance(fn.parent.node, ast.ClassDef) and params and params[0].arg in {"self", "cls"}:
        params = params[1:]
    pairs = [(params[i].arg if i < len(params) else "*" + str(i + 1), val) for i, val in enumerate(call.args)]
    pairs += [(k.arg or "**", k.value) for k in call.keywords]
    details = []
    for name, val in pairs:
        value = brief(val)
        bound = index.binding(scope, val) if isinstance(val, ast.Name) else None
        if bound and len(bound[0].values[bound[1]]) == 1:
            origin = bound[0].values[bound[1]][0]
            if isinstance(origin, (ast.Call, ast.Subscript)) and origin.lineno < call.lineno:
                expanded = brief(origin, 85)
                value = expanded if name == value else value + " ← " + expanded
        details.append(name + " ← " + value)
    return details


def state_predicate(node, param):
    class RenameState(ast.NodeTransformer):
        def visit_Name(self, n):
            return ast.copy_location(ast.Name(id="state", ctx=n.ctx), n) if n.id == param else n
    return expr(RenameState().visit(deepcopy(node)))


def state_fields(fn):
    if not fn or not fn.node.args.args:
        return [], []
    name = fn.node.args.args[0].arg
    reads, writes = set(), set()
    for stmt, _ in statements(fn.body):
        for n in children(stmt):
            if isinstance(n, ast.Subscript) and isinstance(n.value, ast.Name) and n.value.id == name:
                key = string(n.slice)
                if key:
                    (writes if isinstance(n.ctx, ast.Store) else reads).add(key)
            elif isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id == name and n.attr not in {"get", "items", "keys", "values", "update"}:
                (writes if isinstance(n.ctx, ast.Store) else reads).add(n.attr)
            elif isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Name):
                if n.func.value.id == name and n.func.attr == "get" and n.args and string(n.args[0]):
                    reads.add(string(n.args[0]))
            elif isinstance(n, ast.Return) and isinstance(n.value, ast.Dict):
                writes.update(x for k in n.value.keys if (x := string(k)))
    return sorted(reads), sorted(writes)


def explain(test, truth=True, fields=None):
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        return explain(test.operand, not truth, fields)
    if isinstance(test, ast.BoolOp):
        conjunction = isinstance(test.op, ast.And) == truth
        join = "，并且 " if conjunction else "，或者 "
        return join.join(("（" + explain(v, truth, fields) + "）") if isinstance(v, ast.BoolOp) else explain(v, truth, fields)
                         for v in test.values)
    if isinstance(test, ast.Subscript) and isinstance(test.value, ast.Name) and string(test.slice):
        key = string(test.slice)
        field = (fields or {}).get(key) if test.value.id == "state" else None
        if field == "bool":
            return key + (" 为真" if truth else " 为假")
        if field in {"list", "dict", "tuple", "set", "str", "List", "Dict", "Tuple", "Set"}:
            return key + (" 非空" if truth else " 为空")
        return test.value.id + " 中的 " + key + (" 为真值" if truth else " 为空或假值")
    if isinstance(test, ast.Name):
        return test.id + (" 为真" if truth else " 为假")
    if isinstance(test, ast.Attribute):
        return expr(test) + (" 为真值" if truth else " 为空或假值")
    if isinstance(test, ast.Compare) and len(test.ops) == 1:
        return expr(test) + (" 成立" if truth else " 不成立")
    return expr(test) if truth else "不满足 " + expr(test)


def explain_text(value):
    try:
        return explain(ast.parse(value, mode="eval").body)
    except (SyntaxError, ValueError, RecursionError):
        return value


def lookup_before_return(index, caller, assignment, guard_text):
    """Explain a returned flag only when every matching callee exit has the same proven lookup."""
    target = assignment.targets[0]
    if not isinstance(target, (ast.Tuple, ast.List)):
        return None
    names = [v.id if isinstance(v, ast.Name) else "" for v in target.elts]
    flag = guard_text.removeprefix("not ")
    if flag not in names:
        return None
    callee = index.function(caller, assignment.value.func)
    if not callee:
        return None
    slot, expected = names.index(flag), flag == guard_text
    hits = []
    for stmt, guards in statements(callee.body):
        if not isinstance(stmt, ast.Return):
            continue
        if not isinstance(stmt.value, ast.Tuple) or slot >= len(stmt.value.elts):
            return None
        result = stmt.value.elts[slot]
        if not isinstance(result, ast.Constant) or type(result.value) is not bool:
            return None
        if result.value != expected:
            continue
        hit = None
        for text, test in guards:
            if not isinstance(test, ast.Name) or text != test.id:
                continue
            values = callee.values.get(test.id, [])
            if len(values) != 1 or not isinstance(values[0], ast.Call):
                continue
            query = values[0]
            if not isinstance(query.func, ast.Attribute) or query.func.attr not in {"first", "one_or_none", "scalar_one_or_none"}:
                continue
            chain = query.func.value
            while isinstance(chain, ast.Call) and isinstance(chain.func, ast.Attribute):
                if chain.func.attr == "where":
                    columns = [c.left.attr for c in chain.args if isinstance(c, ast.Compare)
                               and len(c.ops) == 1 and isinstance(c.ops[0], ast.Eq) and isinstance(c.left, ast.Attribute)
                               and isinstance(c.left.value, ast.Attribute) and c.left.value.attr == "c"]
                    if columns:
                        hit = {"fields": columns, "query": ref(callee, query), "result": ref(callee, stmt)}
                        break
                if chain.func.attr in {"execute", "scalars"} and chain.args:
                    chain = chain.args[0]
                else:
                    chain = chain.func.value
        if hit is None:
            return None
        hits.append(hit)
    return hits[0] if hits and all(h == hits[0] for h in hits) else None


def route_exits(fn, index):
    exits = []
    assignments = defaultdict(list)
    for stmt, guards in statements(fn.body):
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                for term in ast.walk(target):
                    if isinstance(term, ast.Name) and isinstance(term.ctx, ast.Store):
                        assignments[term.id].append((stmt, guards))
        if not isinstance(stmt, (ast.Return, ast.Raise)):
            continue
        returns = isinstance(stmt, ast.Return)
        value = stmt.value if returns else stmt.exc
        exits.append({"kind": "return" if returns else "raise", "value": brief(value) or ("None" if returns else "raise"),
                      "source": ref(fn, stmt), "reasons": [explain_text(test) for test, _ in guards],
                      "proofs": [ref(fn, predicate) for _, predicate in guards]})
        if returns and isinstance(value, ast.Name) and len(assignments[value.id]) == 1:
            statement, binding_guards = assignments[value.id][0]
            if tuple(binding_guards) == tuple(guards[:len(binding_guards)]) and isinstance(statement.value, ast.Call):
                producer = {"expression": brief(statement.value), "source": ref(fn, statement)}
                lookup = lookup_before_return(index, fn, statement, guards[-1][0]) if guards else None
                if lookup:
                    producer["lookup"] = lookup
                exits[-1]["producer"] = producer
    return exits


class ProjectMap:
    def __init__(self, modules):
        self.index = Index(modules)
        self.nodes, self.edges, self.starts = {}, [], []
        # Keep AST references local to indexing. They never enter the project report.
        self.call_sites = {}
        self.graphs, self.routers = {}, {}
        self.notices = []
        self.serial = defaultdict(int)
        self.actions = {}
        self.fields = {}
        self.state_types = {}

    def string_value(self, scope, node, seen=frozenset()):
        if string(node) is not None:
            return string(node)
        symbol = self.index.symbol(scope, node)
        if symbol in {"langgraph.graph.START", "langgraph.constants.START"}:
            return "__start__"
        if symbol in {"langgraph.graph.END", "langgraph.constants.END"}:
            return "__end__"
        bound = self.index.variables.get(symbol)
        if bound and symbol not in seen and len(bound[0].values[bound[1]]) == 1:
            return self.string_value(bound[0], bound[0].values[bound[1]][0], seen | {symbol})
        return None

    def value(self, scope, node, depth=0):
        bound = self.index.binding(scope, node) if isinstance(node, (ast.Name, ast.Attribute)) else None
        if bound and depth < 8 and len(bound[0].values[bound[1]]) == 1:
            return self.value(bound[0], bound[0].values[bound[1]][0], depth + 1)
        return scope, node

    def node(self, key, kind, title, scope, n, **extra):
        self.nodes[key] = dict(id=key, kind=kind, title=title, source=head(scope, n), **extra)
        return key

    def edge(self, sender, dest, kind, label, scope, n, conditions=(), data=(), proofs=()):
        family = "routing" if kind in {"conditional", "transition"} else kind
        slot = (sender, dest, family)
        occurrence = self.serial[slot]
        self.serial[slot] += 1
        self.edges.append({"id": "|".join(slot) + "|" + str(occurrence), "from": sender, "to": dest, "kind": kind,
                           "label": label, "conditions": list(conditions),
                           "reasons": [explain_text(g) if kind in {"call", "invoke", "conditional"} else g for g in conditions],
                           "data": list(data),
                           "source": ref(scope, n), "proofs": list(proofs)})
        return self.edges[-1]

    def fn_node(self, fn):
        key = "fn:" + fn.key
        if key not in self.nodes:
            parent = fn.parent.node if fn.parent else None
            declared = (isinstance(parent, ast.ClassDef) and any(expr(b).split(".")[-1] == "Protocol" for b in parent.bases)
                        or any(expr(d).split(".")[-1] == "abstractmethod" for d in fn.node.decorator_list))
            digest = hashlib.sha256(ast.dump(fn.node).encode("utf-8")).hexdigest()
            self.node(key, "function", fn.node.name, fn, fn.node, symbol=fn.key,
                      declarationOnly=declared, implementationHash=digest)
        return key

    def inventory(self):
        for key, (owner, name) in self.index.variables.items():
            for val in owner.values[name]:
                if not isinstance(val, ast.Call):
                    continue
                factory = self.index.symbol(owner, val.func)
                if factory in BUILDERS:
                    self.graphs[key] = (owner, val)
                    schema = self.index.scopes.get(self.index.symbol(owner, arg(val, 0, "state_schema")))
                    if schema and isinstance(schema.node, ast.ClassDef):
                        self.state_types[key] = {k: expr(t.value if isinstance(t, ast.Subscript) else t).rsplit(".", 1)[-1]
                                                 for k, t in schema.types.items()}
                elif factory in ROUTERS:
                    prefix = next((kw.value for kw in val.keywords if kw.arg == "prefix"), None)
                    self.routers[key] = (factory.endswith(".FastAPI"), "" if prefix is None else self.string_value(owner, prefix))

    def routes(self):
        mounts = defaultdict(list)
        for scope in self.index.scopes.values():
            for call, _ in scope.calls:
                if isinstance(call.func, ast.Attribute) and call.func.attr == "include_router":
                    parent = self.index.resource(scope, call.func.value, self.routers)
                    child = self.index.resource(scope, arg(call, 0, "router"), self.routers)
                    prefix = next((kw.value for kw in call.keywords if kw.arg == "prefix"), None)
                    if parent and child:
                        mounts[parent].append((child, "" if prefix is None else self.string_value(scope, prefix)))
        prefixes = defaultdict(set)

        def mount(key, prefix, seen):
            own = self.routers[key][1]
            if key in seen or own is None or prefix is None:
                return
            full = prefix + own
            prefixes[key].add(full)
            for child, part in mounts[key]:
                if part is not None:
                    mount(child, full + part, seen | {key})
        for key, (is_app, _) in self.routers.items():
            if is_app:
                mount(key, "", set())
        for fn in self.index.scopes.values():
            if not isinstance(fn.node, FUNCTION):
                continue
            for dec in fn.node.decorator_list:
                if not isinstance(dec, ast.Call) or not isinstance(dec.func, ast.Attribute) or dec.func.attr not in HTTP:
                    continue
                router = self.index.resource(fn.parent, dec.func.value, self.routers)
                path = self.string_value(fn.parent, arg(dec, 0, "path"))
                if router and (path is None or not prefixes[router]):
                    self.notices.append({"text": "路由地址或挂载前缀待确认", "source": ref(fn.parent, dec)})
                if path is None:
                    continue
                for prefix in sorted(prefixes.get(router, ())):
                    title = dec.func.attr.upper() + " " + prefix + path
                    key = "http:" + title + "|" + fn.key
                    self.node(key, "route", title, fn, dec, exits=route_exits(fn, self.index))
                    self.starts.append(key)
                    fields = [a.arg + (" · " + expr(a.annotation) if a.annotation else "") for a in fn.node.args.args]
                    self.edge(key, self.fn_node(fn), "dispatch", "请求参数", fn, dec, [title + " 匹配此路由"], fields)

    def stage(self, graph, name):
        return "lg:" + graph + ":" + name

    def register(self, graph, owner, call):
        first, action = arg(call, 0, "node"), arg(call, 1, "action")
        if action is None:
            action = first
            if not isinstance(action, (ast.Name, ast.Attribute)):
                return
            fn = self.index.function(owner, action)
            name = fn.node.name if fn else None
        else:
            name = self.string_value(owner, first)
            fn = self.index.function(owner, action)
        if not name:
            self.notices.append({"text": "动态节点注册待确认", "source": ref(owner, call)})
            return
        key = self.stage(graph, name)
        self.node(key, "stage", name, owner, call)
        self.actions[key] = fn
        if fn:
            self.nodes[key]["implementation"] = ref(fn, fn.node)
            self.fields[key] = state_fields(fn)
            self.edge(key, self.fn_node(fn), "binding", "执行节点函数", owner, call,
                      ["调度到 " + name], ["传入当前共享状态", *self.state_data(None, key)])
        else:
            self.notices.append({"text": name + " 的运行时实现待确认", "source": ref(owner, call)})

    def state_data(self, src, dest):
        read = self.fields.get(dest, ([], []))[0]
        write = self.fields.get(src, ([], []))[1]
        data = []
        if write:
            data.append("上一步可能更新 · " + ", ".join(write))
        if read:
            data.append("接收节点读取 · " + ", ".join(read))
        if dest.endswith(":__end__"):
            data.append("结束此图并交回最终状态")
        return data or ["沿用当前共享状态"]

    def routing_cases(self, owner, router):
        """Return literal route results with the predicates and predicates' source locations."""
        def split(scope, val, guards, param):
            if isinstance(val, ast.IfExp):
                yes, no = test_pair(val.test)
                yield from split(scope, val.body, (*guards, (yes, val.test)), param)
                yield from split(scope, val.orelse, (*guards, (no, val.test)), param)
            else:
                key = self.string_value(scope, val)
                if key is None and isinstance(val, ast.Constant):
                    key = val.value
                predicates = []
                for text, predicate in guards:
                    original = expr(predicate)
                    normalized = state_predicate(predicate, param)
                    if text == original:
                        predicates.append(normalized)
                    elif isinstance(predicate, ast.UnaryOp) and isinstance(predicate.op, ast.Not) and text == expr(predicate.operand):
                        predicates.append(state_predicate(predicate.operand, param))
                    else:
                        predicates.append(text.replace(original, normalized))
                evidence = [ref(scope, p) for _, p in guards] or [ref(scope, val)]
                yield key, predicates, evidence, state_predicate(val, param)
        if isinstance(router, ast.Lambda):
            yield from split(owner, router.body, (), router.args.args[0].arg if router.args.args else "")
        else:
            fn = self.index.function(owner, router)
            if fn:
                for stmt, guards in statements(fn.body):
                    if isinstance(stmt, ast.Return) and stmt.value:
                        yield from split(fn, stmt.value, guards, fn.node.args.args[0].arg if fn.node.args.args else "")

    def conditional(self, graph, owner, call, src, router, path_map):
        cases = list(self.routing_cases(owner, router))
        scope, mapping = self.value(owner, path_map)
        if isinstance(mapping, ast.Dict):
            pairs = []
            for k, v in zip(mapping.keys, mapping.values):
                key = k.value if isinstance(k, ast.Constant) else self.string_value(scope, k)
                pairs.append((key, self.string_value(scope, v)))
        elif isinstance(mapping, (ast.List, ast.Tuple)):
            pairs = [(self.string_value(scope, v), self.string_value(scope, v)) for v in mapping.elts]
        else:
            pairs = [(k, k) for k in dict.fromkeys(row[0] for row in cases) if isinstance(k, str)] if mapping is None else []
            if pairs and any(k is None for k, *_ in cases):
                self.unknown(src, owner, call, "部分路由结果在运行时确定")
        if not pairs:
            self.unknown(src, owner, call, "条件路由目的地待确认")
        grouped = defaultdict(list)
        for key, target in pairs:
            if key is None or not isinstance(target, str):
                self.unknown(src, owner, call, "动态分支标签待确认")
                continue
            dest = self.stage(graph, target)
            if dest not in self.nodes:
                self.unknown(src, owner, call, "目标节点待确认 · " + target)
                continue
            results = [(guards, proof) for k, guards, proof, _ in cases if k == key]
            for k, guards, proof, value in cases:
                if k is None:
                    results.append(([*guards, value + " == " + repr(key)], proof))
            if not results:
                fn = self.index.function(owner, router)
                evidence = [ref(fn, fn.node)] if fn else [ref(owner, router)]
                results = [([brief(router, 80) + " 返回 " + repr(key) + "（内部条件待确认）"], evidence)]
            for guards, proof in results:
                grouped[dest].append((" and ".join("(" + p + ")" for p in guards) or "路由函数返回 " + repr(key), proof))
        for dest, variants in grouped.items():
            predicate = " or ".join(v for v, _ in variants)
            evidence = [r for _, refs in variants for r in refs]
            edge = self.edge(src, dest, "conditional", "条件分支", owner, call, [predicate], self.state_data(src, dest), evidence)
            try:
                expression = ast.parse(predicate, mode="eval").body
            except (SyntaxError, ValueError, RecursionError):
                continue
            fields = self.state_types.get(graph)
            terms = expression.values if isinstance(expression, ast.BoolOp) and isinstance(expression.op, ast.Or) else [expression]
            edge["reasons"] = [explain(expression, fields=fields)]
            edge["alternatives"] = [{"key": expr(term), "text": explain(term, fields=fields)} for term in terms]

    def unknown(self, sender, owner, call, reason):
        key = "unknown:" + sender + ":" + reason
        self.node(key, "unknown", reason, owner, call)
        self.edge(sender, key, "unknown", "待确认", owner, call, [], [brief(call)])

    def workflow(self):
        for graph, (owner, node) in self.graphs.items():
            for name, kind in (("__start__", "start"), ("__end__", "end")):
                self.node(self.stage(graph, name), kind, "START" if kind == "start" else "END", owner, node)
        connections = []
        for owner in self.index.scopes.values():
            for call, _ in owner.calls:
                if not isinstance(call.func, ast.Attribute):
                    continue
                method = call.func.attr
                if method not in {"add_node", "add_edge", "add_conditional_edges", "set_entry_point", "set_finish_point", "set_conditional_entry_point"}:
                    continue
                graph = self.index.resource(owner, call.func.value, self.graphs)
                if not graph:
                    continue
                if method == "add_node":
                    self.register(graph, owner, call)
                else:
                    connections.append((graph, owner, call, method))
        for graph, owner, call, method in connections:
            first = arg(call, 0, "start_key", "source", "key", "path")
            second = arg(call, 1, "end_key", "path")
            if method == "set_conditional_entry_point":
                self.conditional(graph, owner, call, self.stage(graph, "__start__"), first, arg(call, 1, "path_map"))
                continue
            if method == "add_conditional_edges":
                name = self.string_value(owner, first)
                if name and self.stage(graph, name) in self.nodes and second is not None:
                    self.conditional(graph, owner, call, self.stage(graph, name), second, arg(call, 2, "path_map"))
                continue
            sources = first.elts if isinstance(first, (ast.List, ast.Tuple)) else [first]
            names = [self.string_value(owner, item) for item in sources]
            target = self.string_value(owner, second)
            if method == "set_entry_point":
                target, names = names[0], ["__start__"]
            elif method == "set_finish_point":
                target = "__end__"
            if not target or not all(names):
                self.notices.append({"text": "动态转移待确认", "source": ref(owner, call)})
                continue
            dest = self.stage(graph, target)
            condition = "等待 " + "、".join(names) + " 全部完成" if len(names) > 1 else "上一步完成后"
            for name in names:
                src = self.stage(graph, name)
                if src in self.nodes and dest in self.nodes:
                    self.edge(src, dest, "transition", "转移", owner, call, [condition], self.state_data(src, dest))

    def calls(self):
        for scope in self.index.scopes.values():
            if not isinstance(scope.node, FUNCTION):
                continue
            sender = self.fn_node(scope)
            for call, guards in scope.calls:
                reasons = [test for test, _ in guards]
                proofs = [ref(scope, test) for _, test in guards]
                if isinstance(call.func, ast.Attribute) and call.func.attr in INVOKE:
                    resource = self.index.resource(scope, call.func.value, self.graphs, compiled=True)
                    if resource:
                        data = arg(call, 0, "input")
                        _, initial = self.value(scope, data)
                        fields = [brief(k) + " ← " + brief(v, 100) for k, v in zip(initial.keys, initial.values)] if isinstance(initial, ast.Dict) else [brief(data) or "状态输入待确认"]
                        self.edge(sender, self.stage(resource, "__start__"), "invoke", "传入初始状态", scope, call, reasons, fields, proofs)
                        continue
                fn = self.index.function(scope, call.func)
                fallback = self.index.fallback_call(scope, call.func) if not fn else None
                if fallback:
                    fn, override = fallback
                    reasons.append("not " + override.id)
                    proofs.append(ref(scope, override))
                if fn:
                    edge = self.edge(sender, self.fn_node(fn), "call", "备用调用" if fallback else "调用",
                                     scope, call, reasons, arguments(self.index, scope, call, fn), proofs)
                    self.call_sites[edge["id"]] = (scope.node, call, fn.node, guards)
                elif isinstance(call.func, ast.Attribute) and call.func.attr in INVOKE:
                    self.unknown(sender, scope, call, "运行对象待确认")

    def build(self):
        self.inventory()
        self.routes()
        self.workflow()
        self.calls()
        return {"routes": sorted(self.starts), "nodes": list(self.nodes.values()),
                "edges": self.edges, "notices": self.notices, "data": data_accesses(self.index, self.nodes)}
